'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { applyPush, resyncPresence, normalize, STALE_MS } = require('../lib/core');
const { DEFAULT_SETTINGS } = require('../lib/users');

const cfg = (over = {}) => ({ watched: [{ key: 'p1', name: 'A', tag: 'JP1' }], settings: { ...DEFAULT_SETTINGS, ...over } });
const fr = (availability, gameStatus = 'outOfGame', productId = 'league_of_legends') =>
  ({ puuid: 'p1', gameName: 'A', tagLine: 'JP1', availability, productId, lol: { gameStatus } });
const push = (friends) => ({ connected: true, friends });

function run(c, steps) {
  let agent = null;
  const out = [];
  for (const [t, payload] of steps) {
    const r = applyPush(c, agent, null, payload, t);
    agent = r.agent;
    out.push(r.alerts.length);
  }
  return out;
}

test('初回は基準取得のみで通知しない', () => {
  assert.deepStrictEqual(run(cfg(), [[1000, push([fr('chat')])]]), [0]);
});

test('offline → LoL オンラインで通知', () => {
  assert.deepStrictEqual(run(cfg(), [[1000, push([fr('offline')])], [6000, push([fr('chat')])]]), [0, 1]);
});

test('offline → そのままゲーム中でも通知', () => {
  assert.deepStrictEqual(run(cfg(), [[1000, push([fr('offline')])], [6000, push([fr('dnd', 'inGame')])]]), [0, 1]);
});

test('離席中で見送り → ゲーム中で通知（notifyAwayAsOnline=false）', () => {
  const c = cfg({ notifyAwayAsOnline: false });
  assert.deepStrictEqual(run(c, [
    [1000, push([fr('offline')])], [6000, push([fr('away')])], [11000, push([fr('dnd', 'championSelect')])],
  ]), [0, 0, 1]);
});

test('VALORANT でのオンラインは通知しない', () => {
  assert.deepStrictEqual(run(cfg(), [[1000, push([fr('offline')])], [6000, push([fr('chat', '', 'valorant')])]]), [0, 0]);
});

test('短い切断中のオンライン化は復帰時に通知', () => {
  assert.deepStrictEqual(run(cfg(), [
    [1000, push([fr('offline')])], [6000, { connected: false, error: 'x' }], [30000, push([fr('chat')])],
  ]), [0, 0, 1]);
});

test('長い途切れの後は基準を取り直して通知しない', () => {
  assert.deepStrictEqual(run(cfg(), [
    [1000, push([fr('offline')])], [1000 + STALE_MS + 1, push([fr('chat')])],
  ]), [0, 0]);
});

test('全員オフラインの後でも基準は有効で、オンライン化を通知する', () => {
  // prev には在席している人しか入らないので、全員オフラインだと prev は空になる
  assert.deepStrictEqual(run(cfg(), [
    [1000, push([fr('offline')])], [6000, push([fr('offline')])], [11000, push([fr('chat')])],
  ]), [0, 0, 1]);
});

test('prev は在席している人だけを数値で持つ', () => {
  const c = cfg();
  const other = { puuid: 'p2', gameName: 'B', tagLine: 'JP1', availability: 'offline', productId: 'league_of_legends', lol: {} };
  const r = applyPush(c, null, null, push([fr('chat', 'inGame'), other]), 1000);
  assert.deepStrictEqual(r.agent.prev, { p1: 1 | 4 });
});

test('旧形式の prev（オブジェクト）も読める', () => {
  const old = { lastSuccessAt: 1000, prev: { p1: { present: false, inGame: false, pending: false } } };
  const r = applyPush(cfg(), old, null, push([fr('chat')]), 6000);
  assert.strictEqual(r.alerts.length, 1);
});

test('フレンド一覧は agent 状態ではなく friendsDoc に入る（旧形式の friends も取り除く）', () => {
  const old = { lastSuccessAt: 1000, prev: {}, friends: [{ key: 'x' }], me: { key: 'me' } };
  const r = applyPush(cfg(), old, null, { connected: true, friends: [fr('chat')], me: { puuid: 'me', gameName: 'Me' } }, 6000);
  assert.strictEqual(r.agent.friends, undefined);
  assert.strictEqual(r.agent.me, undefined);
  assert.strictEqual(r.friendsDoc.friends.length, 1);
  assert.strictEqual(r.friendsDoc.me.key, 'me');
});

test('切断中は friendsDoc が空になる', () => {
  const r = applyPush(cfg(), null, null, { connected: false, error: 'x' }, 1000);
  assert.deepStrictEqual(r.friendsDoc, { friends: [], me: null });
});

test('通知ログは 30 件まで', () => {
  const alerts = Array.from({ length: 40 }, (_, i) => ({ id: String(i) }));
  const r = applyPush(cfg(), { lastSuccessAt: 1000, prev: {}, alerts }, null, push([fr('offline')]), 6000);
  assert.strictEqual(r.agent.alerts.length, 30);
});

test('resyncPresence は渡されたフレンド一覧から基準を作る', () => {
  const friends = [normalize(fr('chat')), normalize({ puuid: 'p2', gameName: 'B', availability: 'offline' })];
  const a = resyncPresence({ prev: { p1: 2 }, friends: [{ key: 'old' }] }, friends, cfg().settings);
  assert.deepStrictEqual(a.prev, { p1: 1 });
  assert.strictEqual(a.friends, undefined);
});

test('フレンド一覧が無いときの resyncPresence は、次の接続で基準を取り直させる', () => {
  const a = resyncPresence({ lastSuccessAt: 1000, prev: { p1: 1 } }, [], cfg().settings);
  assert.strictEqual(a.resetBaseline, true);
  const r = applyPush(cfg(), a, null, push([fr('chat')]), 6000);
  assert.strictEqual(r.alerts.length, 0, 'この回は基準を取るだけ');
  assert.strictEqual(r.agent.resetBaseline, undefined);
  const r2 = applyPush(cfg(), r.agent, null, push([fr('offline')]), 11000);
  const r3 = applyPush(cfg(), r2.agent, null, push([fr('chat')]), 16000);
  assert.strictEqual(r3.alerts.length, 1, 'その後は通常どおり通知する');
});

test('再通知の抑制', () => {
  assert.deepStrictEqual(run(cfg(), [
    [1000, push([fr('offline')])], [6000, push([fr('chat')])], [11000, push([fr('offline')])], [16000, push([fr('chat')])],
  ]), [0, 1, 0, 0]);
});
