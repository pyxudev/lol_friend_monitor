'use strict';
/**
 * Riot 公開 API による「試合中」検知（エージェントが動いていないときの補完）。
 *
 * 公開 API ではフレンドリストやオンライン状態は取れないため、
 * 監視リストの Riot ID を PUUID に解決し、Spectator-V5 で進行中の試合があるかだけを見る。
 * ロビー・キュー・チャンピオン選択は検知できず、試合開始のタイミングで通知される。
 *
 * エージェントが LCU のデータを送っている間は動かない（そちらの方が詳細で速いため）。
 *
 * API キーは各ユーザーが設定画面で登録する（settings.riotApiKey）。
 * レート制限もキーごとにかかるので、ユーザー同士で枠を取り合わない。
 */

const crypto = require('crypto');
const { redis } = require('./redis');
const { k, writeVersioned } = require('./users');
const { agentLive, lastNotified, MAX_ALERTS } = require('./core');
const { notifyAll } = require('./notify');

const RIOT_INTERVAL_MS = 60000;   // 1 ユーザーあたりの確認間隔
const FORCE_MIN_MS = 15000;       // 手動更新でもこれより短い間隔では叩かない
const MAX_PER_RUN = 20;
const PUUID_TTL = 7 * 86400;     // 秒
const MISSING_TTL = 3600;        // 秒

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

/** ユーザーが登録した API キー（無ければ空文字） */
function apiKeyOf(cfg) { return (cfg && cfg.settings && cfg.settings.riotApiKey) || ''; }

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

function emptyRiotState() {
  return { lastRunAt: 0, lastError: null, players: {}, notified: {}, alerts: [] };
}

/** 保存・表示する riot 状態。旧バージョンで入れていた PUUID キャッシュは取り除く */
function riotForSave(riot) {
  const { puuids, puuidKeyId, ...rest } = riot;
  return rest;
}

/** API キーの識別子。PUUID は API キーごとに暗号化された値なので、キーが変わったらキャッシュを捨てる */
function apiKeyId(apiKey) {
  return crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 16);
}

function riotIdKey(name, tag) { return `${name}#${tag}`.toLowerCase(); }

/**
 * PUUID のキャッシュ（u:<uid>:puuids = { keyId, map }）を読む。
 * Riot チェックのときだけ 1 回読む。ブラウザの定期取得では読まないので転送量に効かない。
 */
async function loadPuuidCache(uid, apiKey, targets, now) {
  const keyId = apiKeyId(apiKey);
  const stored = await redis.getJson(k.puuids(uid));
  const map = stored && stored.keyId === keyId && stored.map && typeof stored.map === 'object' ? { ...stored.map } : {};
  // 期限切れのものと、監視リストから外れた Riot ID は捨てる
  const keep = new Set(targets.map((w) => riotIdKey(w.name, w.tag)));
  for (const [id, e] of Object.entries(map)) {
    if (!keep.has(id) || !e || !(e.exp > now)) delete map[id];
  }
  return { keyId, map, before: stored ? JSON.stringify(stored) : '' };
}

/**
 * Riot ID → PUUID（キャッシュあり）。
 * TTL: 見つかった PUUID は 7 日（PUUID_TTL）、存在しない Riot ID は 1 時間（MISSING_TTL）。
 */
async function resolvePuuid(cache, name, tag, platform, apiKey, now) {
  const id = riotIdKey(name, tag);
  const cached = cache.map[id];
  if (cached && cached.exp > now) return cached.puuid || null;

  const region = REGION[platform] || 'asia';
  const acc = await riotGet(`https://${region}.api.riotgames.com/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(name)}/${encodeURIComponent(tag)}`, apiKey);
  if (!acc || !acc.puuid) {
    cache.map[id] = { puuid: '', exp: now + MISSING_TTL * 1000 };
    return null;
  }
  cache.map[id] = { puuid: acc.puuid, exp: now + PUUID_TTL * 1000 };
  return acc.puuid;
}

async function activeGame(puuid, platform, apiKey) {
  return riotGet(`https://${platform}.api.riotgames.com/lol/spectator/v5/active-games/by-summoner/${encodeURIComponent(puuid)}`, apiKey);
}

/**
 * 設定画面で登録されたキーが使えるかを確認する（サーバーの稼働状況 API を 1 回叩く）。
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

/**
 * 1 ユーザー分の Riot API チェック。
 * 実行条件を満たさなければ何もしない。状態の保存と Discord 通知まで行う。
 * @returns {Promise<{state: object, ver: string}|null>} 更新後の riot 状態と新しい表示バージョン
 *   （実行しなかった場合は null）
 */
async function runRiotCheck(uid, cfg, agent, riot, { now = Date.now(), force = false } = {}) {
  if (!apiKeyOf(cfg) || !cfg.settings.riotEnabled) return null;
  riot = riotForSave({ ...emptyRiotState(), ...(riot || {}) });

  // エージェントが動いている間は Riot API は使わない。
  // 再開時に古い状態と比べて誤通知しないよう、基準を捨てておく。
  if (agentLive(agent, now)) {
    if (Object.keys(riot.players).length) {
      riot.players = {};
      const ver = await writeVersioned(uid, [[k.riot(uid), riot]]);
      return { state: riot, ver };
    }
    return null;
  }

  const minGap = force ? FORCE_MIN_MS : RIOT_INTERVAL_MS;
  if (now - riot.lastRunAt < minGap) return null;

  // 同じユーザーを複数のリクエストが同時にチェックしないようにロックする
  const got = await redis.cmd('SET', k.riotLock(uid), String(now), 'NX', 'EX', 50);
  if (got !== 'OK') return null;
  try {
    return await checkPlayers(uid, cfg, agent, riot, now);
  } finally {
    await redis.cmd('DEL', k.riotLock(uid)).catch(() => {});
  }
}

async function checkPlayers(uid, cfg, agent, riot, now) {
  const platform = cfg.settings.riotPlatform || 'jp1';
  const apiKey = apiKeyOf(cfg);
  const targets = cfg.watched.filter((w) => w.name && w.tag).slice(0, MAX_PER_RUN);
  const quietMs = cfg.settings.quietMinutes * 60 * 1000;
  const players = {};
  const alerts = [];
  // 前回のエラーが消えたことも「表示の変化」として扱うため、リセット前に取っておく
  const before = displaySignature(riot);
  riot.lastError = null;
  const cache = await loadPuuidCache(uid, apiKey, targets, now);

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
          const last = lastNotified(w.key, agent, riot);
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

  const entries = [[k.riot(uid), riot]];
  const puuidDoc = { keyId: cache.keyId, map: cache.map };
  if (JSON.stringify(puuidDoc) !== cache.before) entries.push([k.puuids(uid), puuidDoc]);
  // 結果が前回と同じ（誰も試合を始めていない）なら v を変えず、ブラウザに読み直させない
  let ver = null;
  if (displaySignature(riot) !== before) ver = await writeVersioned(uid, entries);
  else await redis.msetJson(entries);
  await notifyAll(cfg.settings, alerts);
  return { state: riot, ver };
}

/** 画面に出る部分だけのシグネチャ（確認時刻 checkedAt は毎回変わるので除く） */
function displaySignature(riot) {
  const players = {};
  for (const [key, p] of Object.entries(riot.players || {})) {
    const { checkedAt, ...rest } = p || {};
    players[key] = rest;
  }
  return JSON.stringify({ players, lastError: riot.lastError, alerts: (riot.alerts || []).map((a) => a.id) });
}

module.exports = { runRiotCheck, apiKeyOf, validateApiKey, emptyRiotState, RIOT_INTERVAL_MS };
