'use strict';
/**
 * Riot 公開 API による「試合中」検知（League クライアントが起動していないときの補完）。
 *
 * 公開 API ではフレンドリストやオンライン状態は取れないため、
 * 監視リストの Riot ID を PUUID に解決し、Spectator-V5 で進行中の試合があるかだけを見る。
 * ロビー・キュー・チャンピオン選択は検知できず、試合開始のタイミングで通知される。
 *
 * League クライアントに繋がっている間は動かない（LCU の方が詳細で速いため）。
 * この関数は状態を受け取って新しい状態を返すだけで、保存と通知は呼び出し側（lib/watcher.js）が行う。
 */

const crypto = require('crypto');
const { lastNotified, MAX_ALERTS } = require('./core');

const RIOT_INTERVAL_MS = 60000;   // 確認間隔
const FORCE_MIN_MS = 15000;       // 手動更新でもこれより短い間隔では叩かない
const MAX_PER_RUN = 20;
const PUUID_TTL_MS = 7 * 86400 * 1000;   // 見つかった PUUID のキャッシュ期間
const MISSING_TTL_MS = 3600 * 1000;      // 存在しない Riot ID を覚えておく期間

const REGION = {
  jp1: 'asia', kr: 'asia', oc1: 'asia', sg2: 'asia', tw2: 'asia', vn2: 'asia', th2: 'asia', ph2: 'asia',
  na1: 'americas', br1: 'americas', la1: 'americas', la2: 'americas',
  euw1: 'europe', eun1: 'europe', tr1: 'europe', ru: 'europe', me1: 'europe',
};

const QUEUE_LABEL = {
  0: 'カスタム', 400: 'ノーマル（ドラフト）', 420: 'ランク（ソロ/デュオ）', 430: 'ノーマル（ブラインド）',
  440: 'ランク（フレックス）', 450: 'ARAM', 490: 'クイックプレイ', 700: 'Clash', 900: 'URF',
  1700: 'アリーナ', 1900: 'URF', 830: 'Co-op vs AI', 840: 'Co-op vs AI', 850: 'Co-op vs AI',
};

class RateLimited extends Error {}

async function riotGet(url, apiKey) {
  const res = await fetch(url, {
    headers: { 'X-Riot-Token': apiKey },
    signal: AbortSignal.timeout(8000),
  });
  if (res.status === 429) throw new RateLimited('Riot API のレート制限に達しました');
  if (res.status === 404) return null;
  if (res.status === 401 || res.status === 403) throw new Error(`Riot API キーが無効です（${res.status}）`);
  if (!res.ok) { const e = new Error(`Riot API ${res.status}`); e.status = res.status; throw e; }
  return res.json();
}

/** API キーの識別子。PUUID は API キーごとに暗号化された値なので、キーが変わったらキャッシュを捨てる */
function apiKeyId(apiKey) {
  return crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 16);
}

function riotIdKey(name, tag) { return `${name}#${tag}`.toLowerCase(); }

/** キーが変わったもの・期限切れ・監視リストから外れたものを除いた PUUID キャッシュ */
function freshPuuids(puuids, apiKey, targets, now) {
  const keyId = apiKeyId(apiKey);
  const map = puuids && puuids.keyId === keyId && puuids.map ? { ...puuids.map } : {};
  const keep = new Set(targets.map((w) => riotIdKey(w.name, w.tag)));
  for (const [id, e] of Object.entries(map)) {
    if (!keep.has(id) || !e || !(e.exp > now)) delete map[id];
  }
  return { keyId, map };
}

async function resolvePuuid(cache, name, tag, platform, apiKey, now) {
  const id = riotIdKey(name, tag);
  const cached = cache.map[id];
  if (cached && cached.exp > now) return cached.puuid || null;

  const region = REGION[platform] || 'asia';
  const acc = await riotGet(`https://${region}.api.riotgames.com/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(name)}/${encodeURIComponent(tag)}`, apiKey);
  if (!acc || !acc.puuid) {
    cache.map[id] = { puuid: '', exp: now + MISSING_TTL_MS };
    return null;
  }
  cache.map[id] = { puuid: acc.puuid, exp: now + PUUID_TTL_MS };
  return acc.puuid;
}

async function activeGame(puuid, platform, apiKey) {
  return riotGet(`https://${platform}.api.riotgames.com/lol/spectator/v5/active-games/by-summoner/${encodeURIComponent(puuid)}`, apiKey);
}

/**
 * 登録されたキーが使えるかを確認する（サーバーの稼働状況 API を 1 回叩く）。
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
async function validateApiKey(apiKey, platform) {
  try {
    await riotGet(`https://${platform}.api.riotgames.com/lol/status/v4/platform-data`, apiKey);
    return { ok: true };
  } catch (e) {
    if (e instanceof RateLimited) return { ok: true };   // キー自体は有効
    return { ok: false, error: e.message };
  }
}

function makeRiotAlert(w, game, now) {
  const queue = QUEUE_LABEL[game.gameQueueConfigId] || game.gameMode || '';
  const name = w.tag ? `${w.name}#${w.tag}` : w.name;
  return {
    id: `${w.key}-${now}`,
    key: w.key,
    displayName: name,
    icon: w.icon || 0,
    availability: 'dnd',
    gameStatus: 'inGame',
    inGame: true,
    lolOnline: true,
    productId: 'league_of_legends',
    productLabel: 'League of Legends',
    statusMessage: queue,
    reason: 'online',
    source: 'riot',
    at: new Date(now).toISOString(),
  };
}

/** Riot API で確認する条件がそろっているか */
function riotActive(settings, lcuLive) {
  return !!settings.riotApiKey && !!settings.riotEnabled && !lcuLive;
}

/**
 * Riot API のチェック。
 * @param {object} s { settings, watched, agent, riot, puuids }
 * @param {{ now?: number, force?: boolean, lcuLive?: boolean }} opts
 * @returns {Promise<{ riot: object, puuids: object, alerts: object[] } | null>} 実行しなかった場合は null
 */
async function runRiotCheck(s, { now = Date.now(), force = false, lcuLive = false } = {}) {
  const { settings } = s;
  if (!settings.riotApiKey || !settings.riotEnabled) return null;
  const riot = { lastRunAt: 0, lastError: null, players: {}, notified: {}, alerts: [], ...(s.riot || {}) };

  // League クライアントに繋がっている間は使わない。再開時に古い状態と比べて誤通知しないよう、基準を捨てておく
  if (lcuLive) {
    if (!Object.keys(riot.players).length) return null;
    return { riot: { ...riot, players: {} }, puuids: s.puuids, alerts: [] };
  }

  const minGap = force ? FORCE_MIN_MS : RIOT_INTERVAL_MS;
  if (now - riot.lastRunAt < minGap) return null;

  const platform = settings.riotPlatform || 'jp1';
  const apiKey = settings.riotApiKey;
  const targets = s.watched.filter((w) => w.name && w.tag).slice(0, MAX_PER_RUN);
  const quietMs = settings.quietMinutes * 60 * 1000;
  const cache = freshPuuids(s.puuids, apiKey, targets, now);
  const players = {};
  const alerts = [];
  riot.lastError = null;
  riot.notified = { ...riot.notified };   // 呼び出し元の状態を書き換えないよう複製する

  try {
    for (const w of targets) {
      const prev = riot.players[w.key];
      try {
        const puuid = await resolvePuuid(cache, w.name, w.tag, platform, apiKey, now);
        if (!puuid) { players[w.key] = { inGame: false, checkedAt: now, error: 'Riot ID が見つかりません' }; continue; }
        let game;
        try {
          game = await activeGame(puuid, platform, apiKey);
        } catch (e) {
          // 古い PUUID を復号できないと 400 になる → キャッシュを捨てて次回取り直す
          if (e.status === 400) delete cache.map[riotIdKey(w.name, w.tag)];
          throw e;
        }
        const inGame = !!game;
        players[w.key] = {
          inGame,
          checkedAt: now,
          queue: game ? (QUEUE_LABEL[game.gameQueueConfigId] || game.gameMode || '') : '',
          startedAt: game && game.gameStartTime ? game.gameStartTime : 0,
        };
        // 前回の確認で試合外だった相手が試合に入っていたら通知（初回の確認は基準取得のみ）
        if (inGame && prev && !prev.inGame && !prev.error) {
          const last = lastNotified(w.key, s.agent, riot);
          if (!last || !quietMs || now - last > quietMs) {
            riot.notified[w.key] = now;
            alerts.push(makeRiotAlert(w, game, now));
          }
        }
      } catch (e) {
        if (e instanceof RateLimited) throw e;
        players[w.key] = { ...(prev || { inGame: false }), checkedAt: now, error: e.message };
        if (/API キー/.test(e.message)) throw e;
      }
    }
  } catch (e) {
    riot.lastError = e.message;
    // 取得できなかったプレイヤーは前回の状態を引き継ぐ
    for (const w of targets) if (!players[w.key] && riot.players[w.key]) players[w.key] = riot.players[w.key];
  }

  riot.players = players;
  riot.lastRunAt = now;
  riot.alerts = [...alerts, ...riot.alerts].slice(0, MAX_ALERTS);
  for (const [key, t] of Object.entries(riot.notified)) if (now - t > 86400000) delete riot.notified[key];

  return { riot, puuids: cache, alerts };
}

module.exports = { runRiotCheck, riotActive, validateApiKey, RIOT_INTERVAL_MS };
