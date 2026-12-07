'use strict';
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.KV_REST_API_URL;

const test = require('node:test');
const assert = require('node:assert');
const { runRiotCheck, validateApiKey } = require('../lib/riot');
const { DEFAULT_SETTINGS, k } = require('../lib/users');
const { redis } = require('../lib/redis');

const KEY_A = 'RGAPI-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const KEY_B = 'RGAPI-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

let inGame = false;
const calls = [];
global.fetch = async (url, opts) => {
  const key = opts.headers['X-Riot-Token'];
  calls.push({ url: String(url), key });
  const json = (status, body) => ({ status, ok: status < 400, json: async () => body });
  if (key !== KEY_A && key !== KEY_B) return json(403, {});
  if (url.includes('/lol/status/v4/')) return json(200, {});
  if (url.includes('/riot/account/v1/')) return json(200, { puuid: `enc-${key}` });
  if (url.includes('/spectator/v5/')) return inGame ? json(200, { gameQueueConfigId: 420, gameStartTime: Date.now() }) : json(404, {});
  throw new Error(`unexpected ${url}`);
};

const cfgWith = (riotApiKey) => ({
  watched: [{ key: 'a#jp1', name: 'A', tag: 'JP1' }],
  settings: { ...DEFAULT_SETTINGS, riotApiKey },
});

const accountCalls = () => calls.filter((c) => c.url.includes('/account/')).length;

test('Riot API: キー未登録なら何もしない', async () => {
  assert.strictEqual(await runRiotCheck('u0', cfgWith(''), null, null, { now: 1 }), null);
  assert.strictEqual(calls.length, 0);
});

test('Riot API: 初回は基準のみ → 試合開始で通知 → エージェント稼働中は何もしない', async () => {
  const cfg = cfgWith(KEY_A);
  let t = 1_000_000;
  let r = await runRiotCheck('u1', cfg, null, null, { now: t });
  let riot = r.state;
  assert.strictEqual(riot.alerts.length, 0);
  assert.strictEqual(riot.players['a#jp1'].inGame, false);
  assert.ok(calls[0].url.startsWith('https://asia.api.riotgames.com/riot/account/v1/accounts/by-riot-id/A/JP1'));
  assert.ok(calls[1].url.startsWith('https://jp1.api.riotgames.com/lol/spectator/v5/'));
  assert.ok(calls.every((c) => c.key === KEY_A), 'ユーザーが登録したキーで呼ぶ');

  // 間隔が短いとスキップ
  assert.strictEqual(await runRiotCheck('u1', cfg, null, riot, { now: t + 10_000 }), null);

  // 結果が変わらなければ表示バージョンは更新しない
  t += 61_000;
  r = await runRiotCheck('u1', cfg, null, riot, { now: t });
  riot = r.state;
  assert.strictEqual(r.ver, null);

  inGame = true;
  t += 61_000;
  r = await runRiotCheck('u1', cfg, null, riot, { now: t });
  riot = r.state;
  assert.strictEqual(riot.alerts.length, 1);
  assert.strictEqual(riot.alerts[0].statusMessage, 'ランク（ソロ/デュオ）');
  assert.strictEqual(riot.alerts[0].source, 'riot');
  assert.ok(r.ver, '通知があれば表示バージョンを更新する');
  assert.strictEqual(await redis.getJson(k.ver('u1')), r.ver);

  // PUUID はキャッシュされる
  assert.strictEqual(accountCalls(), 1);

  // エージェントが LCU に繋がっている間は Riot API を使わず、基準を捨てる
  const agent = { connected: true, lastPushAt: t + 61_000 };
  const r2 = await runRiotCheck('u1', cfg, agent, riot, { now: t + 62_000 });
  assert.deepStrictEqual(r2.state.players, {});
  inGame = false;
});

test('Riot API: PUUID は別キーに保存し、riot 状態には入れない', async () => {
  const r = await runRiotCheck('u3', cfgWith(KEY_A), null, null, { now: 9_000_000 });
  assert.strictEqual(r.state.puuids, undefined);
  const doc = await redis.getJson(k.puuids('u3'));
  assert.strictEqual(doc.map['a#jp1'].puuid, `enc-${KEY_A}`);
});

test('Riot API: 旧バージョンで riot 状態に入れた PUUID は取り除く', async () => {
  const old = { lastRunAt: 0, players: {}, notified: {}, alerts: [], puuidKeyId: 'x', puuids: { 'a#jp1': { puuid: 'p', exp: 1e15 } } };
  const r = await runRiotCheck('u5', cfgWith(KEY_A), null, old, { now: 30_000_000 });
  assert.strictEqual(r.state.puuids, undefined);
  assert.strictEqual(r.state.puuidKeyId, undefined);
});

test('Riot API: API キーを変えると PUUID を取り直す', async () => {
  calls.length = 0;
  let t = 10_000_000;
  let riot = (await runRiotCheck('u6', cfgWith(KEY_A), null, null, { now: t })).state;
  t += 61_000;
  riot = (await runRiotCheck('u6', cfgWith(KEY_A), null, riot, { now: t })).state;
  assert.strictEqual(accountCalls(), 1, '同じキーならキャッシュを使う');
  t += 61_000;
  await runRiotCheck('u6', cfgWith(KEY_B), null, riot, { now: t });
  assert.strictEqual(accountCalls(), 2, 'キーが変わったら取り直す');
  const doc = await redis.getJson(k.puuids('u6'));
  assert.strictEqual(doc.map['a#jp1'].puuid, `enc-${KEY_B}`);
});

test('Riot API: 監視リストから外れた Riot ID の PUUID は捨てる', async () => {
  const t = 20_000_000;
  const riot = (await runRiotCheck('u4', cfgWith(KEY_A), null, null, { now: t })).state;
  const cfg = { ...cfgWith(KEY_A), watched: [{ key: 'b#jp1', name: 'B', tag: 'JP1' }] };
  await runRiotCheck('u4', cfg, null, riot, { now: t + 61_000 });
  const doc = await redis.getJson(k.puuids('u4'));
  assert.deepStrictEqual(Object.keys(doc.map), ['b#jp1']);
});

test('Riot API: キーの検証', async () => {
  assert.deepStrictEqual(await validateApiKey(KEY_A, 'jp1'), { ok: true });
  const bad = await validateApiKey('RGAPI-00000000-0000-0000-0000-000000000000', 'jp1');
  assert.strictEqual(bad.ok, false);
  assert.match(bad.error, /無効/);
});
