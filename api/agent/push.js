'use strict';
/**
 * POST /api/agent/push  PC 上のエージェントから LCU のフレンド状態を受け取る。
 *
 * body: { connected: boolean, error?: string, mock?: boolean, me?: object, friends?: object[] }
 *    または { heartbeat: true, connected: boolean }（前回から変化が無いときの生存通知）
 *
 * エージェントは監視中のフレンドの在席が変わったときは即座に、それ以外の変化は最短 30 秒間隔で、
 * 変化がなくても 60 秒ごとに（heartbeat として）送ってくる。
 * 応答の pollIntervalMs でエージェントのポーリング間隔を指示する。
 *
 * Upstash の転送量を抑えるため、
 *  - heartbeat は hb（数十バイト）だけを書き、cv（監視リスト・設定のバージョン）だけを読む
 *  - 通常の送信でもフレンド一覧は読まず、中身が変わったときだけ書く
 */

const { handler, send, readJson } = require('../../lib/http');
const { authenticate, k, writeVersioned } = require('../../lib/users');
const { redis } = require('../../lib/redis');
const { loadAll, writeHeartbeat, hbEntry } = require('../../lib/state');
const { applyPush, friendsHash } = require('../../lib/core');
const { notifyAll } = require('../../lib/notify');

/** 画面の表示が変わる送信か（変わらなければ v を更新せず、ブラウザに読み直させない） */
function displayChanged(before, after, wroteFriends, alerts) {
  return wroteFriends || alerts.length > 0
    || before.connected !== after.connected
    || before.error !== after.error
    || !!before.mock !== !!after.mock;
}

module.exports = handler({
  async POST(req, res) {
    const { uid } = await authenticate(req, 'agent');
    const payload = await readJson(req);
    const now = Date.now();

    if (payload && payload.heartbeat === true) {
      const cfgVersion = await writeHeartbeat(uid, !!payload.connected, now);
      // 監視リストや設定が変わっていれば、エージェントは cfgVersion の違いを見て全体を送り直す
      send(res, 200, { ok: true, heartbeat: true, cfgVersion });
      return;
    }

    const s = await loadAll(uid);
    const { agent, friendsDoc, alerts } = applyPush(s.cfg, s.agent, s.riot, payload, now);

    const hash = friendsHash(friendsDoc);
    const wroteFriends = hash !== s.agent.friendsHash;
    agent.friendsHash = hash;
    const entries = [[k.agent(uid), agent], hbEntry(uid, agent)];
    if (wroteFriends) entries.push([k.friends(uid), friendsDoc]);
    if (displayChanged(s.agent, agent, wroteFriends, alerts)) await writeVersioned(uid, entries);
    else await redis.msetJson(entries);

    await notifyAll(s.cfg.settings, alerts);
    send(res, 200, {
      ok: true,
      alerts: alerts.length,
      pollIntervalMs: s.cfg.settings.pollIntervalMs,
      watched: s.cfg.watched.length,
      // エージェントは監視中のフレンドの変化だけを即送し、それ以外はまとめて送る
      watchedKeys: s.cfg.watched.map((w) => w.key),
      // このサーバーは { heartbeat: true } を受け付ける（古いサーバーに送ると一覧が消えるため明示する）
      heartbeat: true,
      cfgVersion: s.cfgVer,
    });
  },
});
