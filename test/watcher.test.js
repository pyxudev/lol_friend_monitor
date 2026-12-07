'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../lib/store');
const { Watcher } = require('../lib/watcher');

const fr = (availability, gameStatus = 'outOfGame') =>
  ({ puuid: 'p1', gameName: 'A', tagLine: 'JP1', availability, productId: 'league_of_legends', groupName: 'G', lol: { gameStatus } });

/** LCU の代わり。friends を差し替えると次の tick に反映される。null なら未起動扱い */
function fakeSource() {
  const src = {
    friends: [],
    async getFriends() {
      if (src.friends === null) { const e = new Error('no client'); e.code = 'NO_CREDENTIALS'; throw e; }
      return src.friends;
    },
    async getCurrentSummoner() { return { puuid: 'me', gameName: 'Me' }; },
  };
  return src;
}

function setup() {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'lfw-watcher-')));
  store.load();
  const source = fakeSource();
  const watcher = new Watcher({ store, source });
  return { store, source, watcher };
}

// テスト中のログを抑える
const origLog = console.log;
test.before(() => { console.log = () => {}; });
test.after(() => { console.log = origLog; });

test('監視中のプレイヤーがオンラインになったら通知し、画面の状態に出る', async () => {
  const { source, watcher } = setup();
  watcher.addWatch({ key: 'p1', name: 'A', tag: 'JP1' });
  source.friends = [fr('offline')];
  assert.strictEqual((await watcher.tick(1000)).length, 0, '初回は基準取得のみ');
  source.friends = [fr('chat')];
  const alerts = await watcher.tick(6000);
  assert.strictEqual(alerts.length, 1);

  const s = watcher.publicState(6000);
  assert.strictEqual(s.lcu.connected, true);
  assert.strictEqual(s.friends.length, 1);
  assert.strictEqual(s.friends[0].groupName, 'G');
  assert.strictEqual(s.alerts.length, 1);
  assert.strictEqual(s.me.key, 'me');
});

test('クライアント未起動ならフレンド一覧は空で、エラーを返す', async () => {
  const { source, watcher } = setup();
  source.friends = null;
  await watcher.tick(1000);
  const s = watcher.publicState(1000);
  assert.strictEqual(s.lcu.connected, false);
  assert.deepStrictEqual(s.friends, []);
  assert.match(s.lcu.error, /起動していません/);
});

test('フレンド一覧から追加すると、アイコンなどを引き継ぐ。上限を超えるとエラー', async () => {
  const { source, watcher } = setup();
  source.friends = [{ ...fr('chat'), icon: 1234 }];
  await watcher.tick(1000);
  const list = watcher.addWatch({ key: 'p1' });
  assert.strictEqual(list[0].icon, 1234);
  assert.strictEqual(list[0].name, 'A');
  assert.strictEqual(watcher.addWatch({ key: 'p1' }).length, 1, '同じ人は 2 回追加しない');
  for (let i = 0; i < 29; i++) watcher.addWatch({ key: `x${i}` });
  assert.throws(() => watcher.addWatch({ key: 'over' }), { status: 400 });
  assert.strictEqual(watcher.removeWatch('p1').length, 29);
});

test('設定の保存: 不正な値は拒否し、秘密の値は画面に返さない', async () => {
  const { watcher, store } = setup();
  await assert.rejects(watcher.updateSettings({ discordWebhook: 'https://evil.example/hook' }), { status: 400 });
  const pub = await watcher.updateSettings({ discordWebhook: 'https://discord.com/api/webhooks/1/abc', quietMinutes: 5 });
  assert.strictEqual(pub.discordWebhook, '(設定済み)');
  assert.strictEqual(store.data.settings.discordWebhook, 'https://discord.com/api/webhooks/1/abc');
  assert.strictEqual(store.data.settings.quietMinutes, 5);
});

test('lolOnly を変えても、オンラインのままの人を誤通知しない', async () => {
  const { source, watcher } = setup();
  watcher.addWatch({ key: 'p1', name: 'A', tag: 'JP1' });
  source.friends = [fr('chat')];
  await watcher.tick(1000);
  await watcher.updateSettings({ lolOnly: false });
  assert.strictEqual((await watcher.tick(6000)).length, 0);
});

test('再起動しても、3 分以内なら基準を引き継いで通知できる', async () => {
  const { source, watcher, store } = setup();
  watcher.addWatch({ key: 'p1', name: 'A', tag: 'JP1' });
  source.friends = [fr('offline')];
  await watcher.tick(1000);
  store.flush();

  const store2 = new Store(store.dir);
  store2.load();
  const src2 = fakeSource();
  src2.friends = [fr('chat')];
  const w2 = new Watcher({ store: store2, source: src2 });
  assert.strictEqual((await w2.tick(30000)).length, 1);
});

test('アクセストークンを再発行すると値が変わり、ファイルにも保存される', () => {
  const { watcher, store } = setup();
  const before = store.data.accessToken;
  const next = watcher.rotateAccessToken();
  assert.notStrictEqual(next, before);
  assert.strictEqual(JSON.parse(fs.readFileSync(store.file, 'utf8')).accessToken, next);
});
