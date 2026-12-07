'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { runRiotCheck, validateApiKey, riotActive } = require('../lib/riot');
const { DEFAULT_SETTINGS } = require('../lib/settings');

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

const stateWith = (riotApiKey, over = {}) => ({
  settings: { ...DEFAULT_SETTINGS, riotApiKey },
  watched: [{ key: 'a#jp1', name: 'A', tag: 'JP1' }],
  agent: null,
  riot: null,
  puuids: null,
  ...over,
});
const accountCalls = () => calls.filter((c) => c.url.includes('/account/')).length;

test('Riot API: キー未登録なら何もしない', async () => {
  assert.strictEqual(await runRiotCheck(stateWith(''), { now: 1 }), null);
  assert.strictEqual(calls.length, 0);
});

test('Riot API: 初回は基準のみ → 試合開始で通知 → クライアント接続中は基準を捨てる', async () => {
  let s = stateWith(KEY_A);
  let t = 1_000_000;
  let r = await runRiotCheck(s, { now: t });
  assert.strictEqual(r.alerts.length, 0);
  assert.strictEqual(r.riot.players['a#jp1'].inGame, false);
  assert.ok(calls[0].url.startsWith('https://asia.api.riotgames.com/riot/account/v1/accounts/by-riot-id/A/JP1'));
  assert.ok(calls[1].url.startsWith('https://jp1.api.riotgames.com/lol/spectator/v5/'));
  assert.ok(calls.every((c) => c.key === KEY_A), '登録したキーで呼ぶ');
  s = { ...s, riot: r.riot, puuids: r.puuids };

  // 間隔が短いとスキップ
  assert.strictEqual(await runRiotCheck(s, { now: t + 10_000 }), null);

  inGame = true;
  t += 61_000;
  r = await runRiotCheck(s, { now: t });
  assert.strictEqual(r.alerts.length, 1);
  assert.strictEqual(r.alerts[0].statusMessage, 'ランク（ソロ/デュオ）');
  assert.strictEqual(r.alerts[0].source, 'riot');
  assert.strictEqual(r.riot.alerts.length, 1);
  assert.strictEqual(accountCalls(), 1, 'PUUID はキャッシュされる');
  s = { ...s, riot: r.riot, puuids: r.puuids };

  const r2 = await runRiotCheck(s, { now: t + 62_000, lcuLive: true });
  assert.deepStrictEqual(r2.riot.players, {});
  assert.strictEqual(await runRiotCheck({ ...s, riot: r2.riot }, { now: t + 63_000, lcuLive: true }), null);
  inGame = false;
});

test('Riot API: 呼び出し元の状態を書き換えない', async () => {
  const riot = { lastRunAt: 0, lastError: null, players: {}, notified: { old: 1 }, alerts: [] };
  const before = JSON.stringify(riot);
  await runRiotCheck(stateWith(KEY_A, { riot }), { now: 200_000_000 });
  assert.strictEqual(JSON.stringify(riot), before);
});

test('Riot API: API キーを変えると PUUID を取り直す', async () => {
  calls.length = 0;
  let t = 10_000_000;
  let r = await runRiotCheck(stateWith(KEY_A), { now: t });
  t += 61_000;
  r = await runRiotCheck(stateWith(KEY_A, { riot: r.riot, puuids: r.puuids }), { now: t });
  assert.strictEqual(accountCalls(), 1, '同じキーならキャッシュを使う');
  t += 61_000;
  r = await runRiotCheck(stateWith(KEY_B, { riot: r.riot, puuids: r.puuids }), { now: t });
  assert.strictEqual(accountCalls(), 2, 'キーが変わったら取り直す');
  assert.strictEqual(r.puuids.map['a#jp1'].puuid, `enc-${KEY_B}`);
});

test('Riot API: 監視リストから外れた Riot ID の PUUID は捨てる', async () => {
  const t = 20_000_000;
  const r = await runRiotCheck(stateWith(KEY_A), { now: t });
  const r2 = await runRiotCheck(stateWith(KEY_A, {
    riot: r.riot, puuids: r.puuids, watched: [{ key: 'b#jp1', name: 'B', tag: 'JP1' }],
  }), { now: t + 61_000 });
  assert.deepStrictEqual(Object.keys(r2.puuids.map), ['b#jp1']);
});

test('Riot API: 使う条件', () => {
  const s = { ...DEFAULT_SETTINGS, riotApiKey: KEY_A };
  assert.strictEqual(riotActive(s, false), true);
  assert.strictEqual(riotActive(s, true), false, 'クライアント接続中は使わない');
  assert.strictEqual(riotActive({ ...s, riotEnabled: false }, false), false);
  assert.strictEqual(riotActive({ ...s, riotApiKey: '' }, false), false);
});

test('Riot API: キーの検証', async () => {
  assert.deepStrictEqual(await validateApiKey(KEY_A, 'jp1'), { ok: true });
  const bad = await validateApiKey('RGAPI-00000000-0000-0000-0000-000000000000', 'jp1');
  assert.strictEqual(bad.ok, false);
  assert.match(bad.error, /無効/);
});
