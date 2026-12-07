'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Store } = require('../lib/store');
const { Watcher } = require('../lib/watcher');
const { createServer, isLocal } = require('../lib/server');

let server;
let port;
let store;

test.before(async () => {
  store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'lfw-server-')));
  store.load();
  const source = { async getFriends() { return []; }, async getCurrentSummoner() { return null; } };
  const watcher = new Watcher({ store, source });
  server = createServer(watcher, { publicDir: path.join(__dirname, '..', 'public'), port: 0, lan: true });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});
test.after(() => new Promise((r) => server.close(r)));

/** headers.host を指定すると Host ヘッダーを差し替える */
function request(method, pathname, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname, headers: { host: `localhost:${port}`, ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch (_) { /* 静的ファイルは JSON ではない */ }
        resolve({ status: res.statusCode, json, text, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (body) req.end(JSON.stringify(body)); else req.end();
  });
}

const API = { 'x-lfw': '1', 'content-type': 'application/json' };

test('この PC のブラウザからはトークン無しで使える', async () => {
  const r = await request('GET', '/api/state', { headers: API });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.lcu.connected, false);
});

test('X-LFW ヘッダーの無い API 呼び出しは拒否する（別サイトからの送信対策）', async () => {
  const r = await request('PUT', '/api/settings', { headers: { 'content-type': 'text/plain' }, body: { quietMinutes: 1 } });
  assert.strictEqual(r.status, 403);
  assert.notStrictEqual(store.data.settings.quietMinutes, 1);
});

test('Host が localhost 以外なら、ループバックからでもトークンが必要（DNS リバインディング対策）', async () => {
  const r = await request('GET', '/api/state', { headers: { ...API, host: `evil.example:${port}` } });
  assert.strictEqual(r.status, 401);
  const ok = await request('GET', '/api/state', {
    headers: { ...API, host: `evil.example:${port}`, authorization: `Bearer ${store.data.accessToken}` },
  });
  assert.strictEqual(ok.status, 200);
  const bad = await request('GET', '/api/state', {
    headers: { ...API, host: `evil.example:${port}`, authorization: 'Bearer lfw_wrong' },
  });
  assert.strictEqual(bad.status, 401);
});

test('アクセストークンの確認と再発行は、この PC のブラウザからだけできる', async () => {
  const local = await request('GET', '/api/access', { headers: API });
  assert.strictEqual(local.status, 200);
  assert.strictEqual(local.json.token, store.data.accessToken);

  const remote = await request('GET', '/api/access', {
    headers: { ...API, host: `192.168.0.10:${port}`, authorization: `Bearer ${store.data.accessToken}` },
  });
  assert.strictEqual(remote.status, 403);
});

test('監視リストの追加と削除', async () => {
  const add = await request('POST', '/api/watch', { headers: API, body: { key: 'k1', name: 'A', tag: 'JP1' } });
  assert.strictEqual(add.status, 200);
  assert.strictEqual(add.json.watched.length, 1);
  const del = await request('DELETE', '/api/watch?key=k1', { headers: API });
  assert.deepStrictEqual(del.json.watched, []);
});

test('画面のファイルを配信し、public の外は読ませない', async () => {
  const page = await request('GET', '/');
  assert.strictEqual(page.status, 200);
  assert.match(page.text, /LoL Friend Watcher/);
  assert.strictEqual(page.headers['x-content-type-options'], 'nosniff');
  const escape = await request('GET', '/..%2fpackage.json');
  assert.notStrictEqual(escape.status, 200);
});

test('isLocal: 送信元と Host の両方がループバックのときだけ', () => {
  const req = (addr, host) => ({ socket: { remoteAddress: addr }, headers: { host } });
  assert.strictEqual(isLocal(req('127.0.0.1', 'localhost:7320')), true);
  assert.strictEqual(isLocal(req('::1', '[::1]:7320')), true);
  assert.strictEqual(isLocal(req('192.168.0.5', 'localhost:7320')), false);
  assert.strictEqual(isLocal(req('127.0.0.1', 'evil.example')), false);
});
