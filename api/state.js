'use strict';
/**
 * GET /api/state?v=<前回のバージョン>&riot=<0|1>  ブラウザが定期的に取得する現在の状態。
 *
 * v が今のバージョンと同じなら、生存情報だけの軽い応答（{ unchanged: true, ... }）を返す。
 * Upstash の転送量を抑えるため、フレンド一覧などの大きなデータは変化があったときだけ読む。
 *
 * riot=1 はブラウザが「Riot API のチェック時刻が来た」と判断したときに付く。
 * そのときは全体を読み、エージェントが動いていなければ Riot API のチェックも行う
 * （実行するかどうかと間隔は riot.js 側で必ず判定するので、値を偽られても回数は増えない）。
 */

const { handler, send, query } = require('../lib/http');
const { authenticate } = require('../lib/users');
const { loadAll, publicState, unchangedState, ensureVersion } = require('../lib/state');
const { runRiotCheck } = require('../lib/riot');

module.exports = handler({
  async GET(req, res) {
    const { uid } = await authenticate(req, 'user');
    const q = query(req);
    const since = String(q.get('v') || '').slice(0, 64);
    const wantRiot = q.get('riot') === '1';

    if (since && !wantRiot) {
      const light = await unchangedState(uid, since);
      if (light) { send(res, 200, light); return; }
    }

    const s = await loadAll(uid, { withFriends: true });
    await ensureVersion(uid, s);
    try {
      const riot = await runRiotCheck(uid, s.cfg, s.agent, s.riot);
      if (riot) { s.riot = riot.state; if (riot.ver) s.ver = riot.ver; }
    } catch (e) {
      console.error('[riot]', e.message);
    }
    send(res, 200, publicState(s));
  },
});
