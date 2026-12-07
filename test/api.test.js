'use strict';
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.KV_REST_API_URL;

const test = require('node:test');
const assert = require('node:assert');
const { redis } = require('../lib/redis');
const { createAccount, k } = require('../lib/users');
const pushHandler = require('../api/agent/push');
const stateHandler = require('../api/state');
const watchHandler = require('../api/watch');

/** Vercel の関数と同じ形の req / res を作って呼ぶ */
async function call(fn, { method = 'GET', url = '/', token, body } = {}) {
  const req = { method, url, headers: { authorization: `Bearer ${token}` }, body };
  let raw = '';
  const res = {
    statusCode: 200, writableEnded: false, headers: {},
    setHeader(n, v) { this.headers[n] = v; },
    end(s) { raw = s; this.writableEnded = true; },
  };
  await fn(req, res);
  return { status: res.statusCode, json: JSON.parse(raw) };
}

/** Redis との間で読み書きしたバイト数を数える（Upstash の転送量の目安） */
async function measure(fn) {
  const orig = redis.cmd;
  let bytes = 0;
  redis.cmd = async (...args) => {
    bytes += JSON.stringify(args).length;
    const out = await orig(...args);
    bytes += JSON.stringify(out == null ? null : out).length;
    return out;
  };
  try { await fn(); } finally { redis.cmd = orig; }
  return bytes;
}

const friend = (i, availability = 'offline') => ({
  puuid: `puuid-${String(i).padStart(70, '0')}`, gameName: `Player${i}`, tagLine: 'JP1',
  availability, productId: 'league_of_legends', statusMessage: 'よろしくお願いします', lol: { gameStatus: 'outOfGame', level: 100 },
});
const manyFriends = (n) => Array.from({ length: n }, (_, i) => friend(i, i < 20 ? 'chat' : 'offline'));

test('変化が無ければブラウザの取得は軽い応答になり、フレンド一覧を読まない', async () => {
  const { userToken, agentToken } = await createAccount();
  const friends = manyFriends(200);
  assert.strictEqual((await call(pushHandler, { method: 'POST', token: agentToken, body: { connected: true, friends } })).status, 200);

  const first = await call(stateHandler, { url: '/api/state', token: userToken });
  assert.strictEqual(first.json.friends.length, 200);
  assert.ok(first.json.v);

  let light;
  const bytes = await measure(async () => {
    light = await call(stateHandler, { url: `/api/state?v=${first.json.v}`, token: userToken });
  });
  assert.strictEqual(light.json.unchanged, true);
  assert.strictEqual(light.json.agent.connected, true);
  assert.ok(bytes < 1000, `変化が無いときの転送量は小さい（${bytes} bytes）`);
});

test('フレンドの状態が変わると v が変わり、全体を読み直す', async () => {
  const { userToken, agentToken } = await createAccount();
  const friends = manyFriends(50);
  await call(pushHandler, { method: 'POST', token: agentToken, body: { connected: true, friends } });
  const first = await call(stateHandler, { url: '/api/state', token: userToken });

  friends[30] = friend(30, 'chat');
  await call(pushHandler, { method: 'POST', token: agentToken, body: { connected: true, friends } });
  const next = await call(stateHandler, { url: `/api/state?v=${first.json.v}`, token: userToken });
  assert.notStrictEqual(next.json.unchanged, true);
  assert.notStrictEqual(next.json.v, first.json.v);
  assert.strictEqual(next.json.friends.filter((f) => f.online).length, 21);
});

test('内容が同じ送信では v を変えず、フレンド一覧も書き直さない', async () => {
  const { agentToken, uid } = await createAccount();
  const friends = manyFriends(100);
  await call(pushHandler, { method: 'POST', token: agentToken, body: { connected: true, friends } });
  const v1 = await redis.getJson(k.ver(uid));
  const written = [];
  const orig = redis.cmd;
  redis.cmd = async (...args) => { if (args[0] === 'MSET') written.push(...args.filter((_, i) => i % 2 === 1)); return orig(...args); };
  try {
    await call(pushHandler, { method: 'POST', token: agentToken, body: { connected: true, friends } });
  } finally { redis.cmd = orig; }
  assert.strictEqual(await redis.getJson(k.ver(uid)), v1);
  assert.ok(!written.includes(k.friends(uid)));
});

test('heartbeat は hb だけを書き、生存時刻を進める', async () => {
  const { userToken, agentToken, uid } = await createAccount();
  await call(pushHandler, { method: 'POST', token: agentToken, body: { connected: true, friends: manyFriends(10) } });
  const before = await redis.getJson(k.agent(uid));
  const hb = await call(pushHandler, { method: 'POST', token: agentToken, body: { heartbeat: true, connected: true } });
  assert.strictEqual(hb.json.heartbeat, true);
  assert.deepStrictEqual(await redis.getJson(k.agent(uid)), before, 'agent 状態は書き換えない');
  const s = await call(stateHandler, { url: '/api/state', token: userToken });
  assert.strictEqual(s.json.agent.connected, true);
  assert.strictEqual(s.json.friends.length, 10);
});

test('通常の送信の応答で heartbeat 対応と監視キーを伝える', async () => {
  const { userToken, agentToken } = await createAccount();
  await call(watchHandler, { method: 'POST', token: userToken, body: { key: 'p1', name: 'A', tag: 'JP1' } });
  const r = await call(pushHandler, { method: 'POST', token: agentToken, body: { connected: false, error: 'x' } });
  assert.strictEqual(r.json.heartbeat, true);
  assert.deepStrictEqual(r.json.watchedKeys, ['p1']);
});

test('監視リストを変えると v が変わる', async () => {
  const { userToken, agentToken } = await createAccount();
  await call(pushHandler, { method: 'POST', token: agentToken, body: { connected: true, friends: manyFriends(5) } });
  const first = await call(stateHandler, { url: '/api/state', token: userToken });
  const same = await call(stateHandler, { url: `/api/state?v=${first.json.v}`, token: userToken });
  assert.strictEqual(same.json.unchanged, true, '変更前は軽い応答');

  await call(watchHandler, { method: 'POST', token: userToken, body: { key: 'p9', name: 'Z', tag: 'JP1' } });
  const next = await call(stateHandler, { url: `/api/state?v=${first.json.v}`, token: userToken });
  assert.notStrictEqual(next.json.unchanged, true);
  assert.strictEqual(next.json.watched.length, 1);
});

test('エージェントを一度も動かしていなくても、変化が無ければ軽い応答になる', async () => {
  const { userToken } = await createAccount();
  const first = await call(stateHandler, { url: '/api/state', token: userToken });
  assert.ok(first.json.v, 'アカウント作成時に v がある');
  const light = await call(stateHandler, { url: `/api/state?v=${first.json.v}`, token: userToken });
  assert.strictEqual(light.json.unchanged, true);
  assert.strictEqual(light.json.agent.alive, false);
});

test('エージェントが止まっている間は、全体を読んでもフレンド一覧は読まない', async () => {
  const { userToken, agentToken, uid } = await createAccount();
  await call(pushHandler, { method: 'POST', token: agentToken, body: { connected: true, friends: manyFriends(50) } });
  // エージェントが落ちて hb が古くなった状態にする
  await redis.setJson(k.hb(uid), { at: 1, ok: 1, c: true });
  await redis.setJson(k.agent(uid), { ...(await redis.getJson(k.agent(uid))), lastPushAt: 1, lastSuccessAt: 1 });

  const touched = [];
  const orig = redis.cmd;
  redis.cmd = async (...args) => { touched.push(...args.slice(1).map(String)); return orig(...args); };
  let s;
  try {
    s = await call(stateHandler, { url: '/api/state?riot=1', token: userToken });
  } finally { redis.cmd = orig; }
  assert.strictEqual(s.json.agent.connected, false);
  assert.deepStrictEqual(s.json.friends, []);
  assert.ok(!touched.includes(k.friends(uid)), 'u:<uid>:friends を読まない');
});

test('heartbeat の応答で監視リストの変更が分かる', async () => {
  const { userToken, agentToken } = await createAccount();
  const full = await call(pushHandler, { method: 'POST', token: agentToken, body: { connected: true, friends: manyFriends(3) } });
  const hb1 = await call(pushHandler, { method: 'POST', token: agentToken, body: { heartbeat: true, connected: true } });
  assert.strictEqual(hb1.json.cfgVersion, full.json.cfgVersion);
  await call(watchHandler, { method: 'POST', token: userToken, body: { key: 'p1', name: 'A', tag: 'JP1' } });
  const hb2 = await call(pushHandler, { method: 'POST', token: agentToken, body: { heartbeat: true, connected: true } });
  assert.notStrictEqual(hb2.json.cfgVersion, full.json.cfgVersion);
});

test('切断中に lolOnly を変えても、再接続時に誤通知しない', async () => {
  const settingsHandler = require('../api/settings');
  const { userToken, agentToken } = await createAccount();
  await call(watchHandler, { method: 'POST', token: userToken, body: { key: friend(0).puuid, name: 'Player0', tag: 'JP1' } });
  // 監視中の相手は切断の前からずっとオンライン。新たにオンラインになったわけではない
  await call(pushHandler, { method: 'POST', token: agentToken, body: { connected: true, friends: [friend(0, 'chat')] } });
  await call(pushHandler, { method: 'POST', token: agentToken, body: { connected: false, error: 'x' } });
  await call(settingsHandler, { method: 'PUT', token: userToken, body: { lolOnly: false } });
  const r = await call(pushHandler, { method: 'POST', token: agentToken, body: { connected: true, friends: [friend(0, 'chat')] } });
  assert.strictEqual(r.json.alerts, 0);
});

test('旧形式（agent の中にフレンド一覧）のデータも表示できる', async () => {
  const { userToken, uid } = await createAccount();
  const now = Date.now();
  await redis.setJson(k.agent(uid), {
    connected: true, lastPushAt: now, lastSuccessAt: now, prev: {}, notified: {}, alerts: [],
    friends: [{ key: 'legacy', displayName: 'Old#JP1', online: true }], me: null,
  });
  const s = await call(stateHandler, { url: '/api/state', token: userToken });
  assert.strictEqual(s.json.friends[0].key, 'legacy');
});
