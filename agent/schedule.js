'use strict';
/**
 * エージェントがいつサーバーへ送るかの判定。
 *
 * サーバーは送信のたびに Upstash のコマンドを消費するので、
 *  - 監視中のフレンドの在席（通知の判定に関わる値）が変わった → すぐ送る
 *  - それ以外の変化（一覧の表示用） → 前回から MIN_PUSH_MS 経っていれば送る
 *  - 変化なし → HEARTBEAT_MS ごとに生存通知として送る
 */

const { normalize } = require('../lib/core');

const HEARTBEAT_MS = 60000;   // 状態が変わらなくてもこの間隔で送る（サーバーは 180 秒途切れると停止扱い）
const MIN_PUSH_MS = 30000;

/**
 * 通知の判定に関わる部分だけのシグネチャ。
 * watchedKeys が分からない（初回・古いサーバー）ときは全員を対象にして、従来どおり変化のたびに送る。
 */
function urgentSignature(payload, watchedKeys) {
  if (!payload.connected) return JSON.stringify({ connected: false, error: payload.error });
  const parts = [];
  for (const raw of payload.friends || []) {
    const f = normalize(raw);
    if (watchedKeys && !watchedKeys.has(f.key)) continue;
    parts.push(`${f.key}\u0000${f.availability}\u0000${f.productId}\u0000${f.gameStatus}`);
  }
  return JSON.stringify({ connected: true, parts: parts.sort() });
}

/**
 * @param {{ sig: string, urgentSig: string, now: number }} cur 今回の収集結果
 * @param {{ sig: string|null, urgentSig: string|null, pushedAt: number }} last 最後に送れたときの値
 */
function shouldPush(cur, last) {
  const since = cur.now - last.pushedAt;
  if (cur.urgentSig !== last.urgentSig) return true;
  if (cur.sig !== last.sig && since >= MIN_PUSH_MS) return true;
  return since >= HEARTBEAT_MS;
}

/** 生存通知だけでよい全体送信の間隔。監視リストや更新間隔の変更をサーバーから受け取るために時々は全体を送る */
const FULL_REFRESH_MS = 5 * 60000;

/**
 * 内容が前回と同じで、生存通知（{ heartbeat: true }）だけ送ればよいか。
 * サーバーが heartbeat に対応していると応答で示したときだけ使う（古いサーバーに送ると一覧が消えるため）。
 */
function heartbeatOnly(cur, last, { serverSupports, lastFullAt }) {
  return !!serverSupports
    && cur.sig === last.sig
    && cur.urgentSig === last.urgentSig
    && cur.now - lastFullAt < FULL_REFRESH_MS;
}

module.exports = { urgentSignature, shouldPush, heartbeatOnly, HEARTBEAT_MS, MIN_PUSH_MS, FULL_REFRESH_MS };
