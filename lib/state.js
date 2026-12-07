'use strict';
/** ユーザー 1 人分の状態の読み込みと、ブラウザへ返す形への整形 */

const { redis } = require('./redis');
const { k, publicSettings, normalizeCfg, newVersion } = require('./users');
const { HttpError } = require('./http');
const { agentAlive, agentLive, toAgentCore, emptyFriendsDoc, STALE_MS, MAX_ALERTS } = require('./core');
const { apiKeyOf, emptyRiotState } = require('./riot');

/**
 * cfg / agent / riot / hb / v / cv を 1 コマンド（MGET）でまとめて読む。
 * withFriends のときは、エージェントが LCU に繋がっている場合に限り表示用のフレンド一覧
 * （いちばん大きいデータ）も読む。繋がっていなければ画面に出さないので読まない。
 */
async function loadAll(uid, { withFriends = false } = {}) {
  const [cfg, rawAgent, riot, hb, ver, cfgVer] = await redis.mgetJson(
    k.cfg(uid), k.agent(uid), k.riot(uid), k.hb(uid), k.ver(uid), k.cfgVer(uid));
  if (!cfg) throw new HttpError(401, 'アカウントが見つかりません');

  const agent = toAgentCore(rawAgent);
  // 変化のない送信は hb だけを更新するので、生存時刻は hb の方が新しいことがある
  if (hb) {
    if ((hb.at || 0) > agent.lastPushAt) {
      agent.lastPushAt = hb.at;
      agent.connected = !!hb.c;
    }
    agent.lastSuccessAt = Math.max(agent.lastSuccessAt || 0, hb.ok || 0);
  }

  const s = {
    cfg: normalizeCfg(cfg),
    agent,
    riot: { ...emptyRiotState(), ...(riot || {}) },
    ver: typeof ver === 'string' ? ver : '',
    cfgVer: typeof cfgVer === 'string' ? cfgVer : '',
  };
  if (withFriends) {
    s.friendsDoc = emptyFriendsDoc();
    if (agentLive(agent, Date.now())) {
      // 旧形式では agent の中にフレンド一覧があった
      const legacy = rawAgent && Array.isArray(rawAgent.friends)
        ? { friends: rawAgent.friends, me: rawAgent.me || null }
        : null;
      const doc = legacy || await redis.getJson(k.friends(uid));
      s.friendsDoc = { ...s.friendsDoc, ...(doc || {}) };
    }
  }
  return s;
}

/**
 * v がまだ無い（このバージョンより前に作ったアカウント）なら作っておく。
 * 読み込みのあとに別の書き込みが v を作っていたら上書きしないよう NX で書き、
 * 負けたときは空を返してブラウザに次回もう一度全体を読ませる。
 */
async function ensureVersion(uid, s) {
  if (s.ver) return s.ver;
  const ver = newVersion();
  const ok = await redis.cmd('SET', k.ver(uid), JSON.stringify(ver), 'NX');
  s.ver = ok === 'OK' ? ver : '';
  return s.ver;
}

/**
 * 変化のないエージェント送信の記録。hb だけを書く。
 * @returns {Promise<string>} 監視リスト・設定のバージョン（変わっていたらエージェントは全体を送り直す）
 */
async function writeHeartbeat(uid, connected, now) {
  // ok は LCU に繋がっていた最後の時刻。繋がっていないときは 0 にして、loadAll で既存の値を優先させる
  const [, cfgVer] = await Promise.all([
    redis.setJson(k.hb(uid), { at: now, ok: connected ? now : 0, c: !!connected }),
    redis.getJson(k.cfgVer(uid)),
  ]);
  return typeof cfgVer === 'string' ? cfgVer : '';
}

function hbEntry(uid, agent) {
  return [k.hb(uid), { at: agent.lastPushAt, ok: agent.lastSuccessAt, c: !!agent.connected }];
}

function publicAgent(agent, now) {
  const alive = agentAlive(agent, now);
  return {
    alive,                       // エージェントのプロセスが動いている
    connected: agentLive(agent, now),   // League クライアントに繋がっている
    mock: alive && !!agent.mock,
    error: alive ? agent.error : null,
    lastPushAt: agent.lastPushAt ? new Date(agent.lastPushAt).toISOString() : null,
  };
}

function publicState({ cfg, agent, riot, friendsDoc, ver }, now = Date.now()) {
  const live = agentLive(agent, now);
  const hasKey = !!apiKeyOf(cfg);
  const doc = friendsDoc || emptyFriendsDoc();
  const alerts = [...(agent.alerts || []), ...(riot.alerts || [])]
    .sort((a, b) => (a.at < b.at ? 1 : -1))
    .slice(0, MAX_ALERTS);
  return {
    v: ver || '',
    now: new Date(now).toISOString(),
    agent: publicAgent(agent, now),
    riot: {
      available: hasKey,           // API キーが登録されている
      enabled: !!cfg.settings.riotEnabled,
      active: hasKey && !!cfg.settings.riotEnabled && !live,
      lastRunAt: riot.lastRunAt ? new Date(riot.lastRunAt).toISOString() : null,
      lastError: riot.lastError,
      players: riot.players,
    },
    me: live ? doc.me : null,
    friends: live ? doc.friends : [],
    watched: cfg.watched,
    settings: publicSettings(cfg.settings),
    alerts,
  };
}

/**
 * 表示内容が前回から変わっていないときの軽い応答。生存情報だけを返す。
 * hb が無い（エージェントを一度も動かしていない等）ときは停止中として扱う。
 * @returns {object|null} 読み直しが必要なら null
 */
async function unchangedState(uid, since, now = Date.now()) {
  const [ver, hb] = await redis.mgetJson(k.ver(uid), k.hb(uid));
  if (!since || ver !== since) return null;
  const at = (hb && hb.at) || 0;
  const alive = !!at && now - at <= STALE_MS;
  return {
    unchanged: true,
    v: ver,
    now: new Date(now).toISOString(),
    agent: {
      alive,
      connected: alive && !!hb.c,
      lastPushAt: at ? new Date(at).toISOString() : null,
    },
  };
}

module.exports = { loadAll, publicState, unchangedState, ensureVersion, writeHeartbeat, hbEntry };
