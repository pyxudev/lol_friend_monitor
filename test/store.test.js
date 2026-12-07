'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../lib/store');
const { DEFAULT_SETTINGS } = require('../lib/settings');

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'lfw-store-')); }

test('初回は既定値でファイルを作り、アクセストークンを発行する', () => {
  const dir = tmpDir();
  const s = new Store(dir);
  const d = s.load();
  assert.deepStrictEqual(d.watched, []);
  assert.deepStrictEqual(d.settings, DEFAULT_SETTINGS);
  assert.match(d.accessToken, /^lfw_/);
  assert.ok(fs.existsSync(s.file));
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(s.file).mode & 0o777, 0o600, '本人だけが読める');
});

test('保存した内容を次回読み込める（トークンも同じ）', () => {
  const dir = tmpDir();
  const a = new Store(dir);
  a.load();
  a.data.watched.push({ key: 'k', name: 'A', tag: 'JP1' });
  a.data.settings.quietMinutes = 3;
  a.flush();
  const b = new Store(dir);
  const d = b.load();
  assert.strictEqual(d.watched[0].key, 'k');
  assert.strictEqual(d.settings.quietMinutes, 3);
  assert.strictEqual(d.accessToken, a.data.accessToken);
});

test('欠けている設定は既定値で埋める', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify({ settings: { lolOnly: false }, accessToken: 'lfw_x' }));
  const d = new Store(dir).load();
  assert.strictEqual(d.settings.lolOnly, false);
  assert.strictEqual(d.settings.quietMinutes, DEFAULT_SETTINGS.quietMinutes);
  assert.deepStrictEqual(d.watched, []);
  assert.strictEqual(d.accessToken, 'lfw_x');
});

test('壊れたファイルは退避して空の状態から始める', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'data.json'), '{ broken');
  const orig = console.warn;
  console.warn = () => {};
  try {
    const d = new Store(dir).load();
    assert.deepStrictEqual(d.watched, []);
  } finally { console.warn = orig; }
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('data.json.broken-')), '元のファイルは残す');
});

test('save は少し待ってまとめて書く', async () => {
  const dir = tmpDir();
  const s = new Store(dir);
  s.load();
  s.data.settings.quietMinutes = 7;
  s.save();
  s.save();
  assert.notStrictEqual(JSON.parse(fs.readFileSync(s.file, 'utf8')).settings.quietMinutes, 7, 'すぐには書かない');
  await new Promise((r) => setTimeout(r, 700));
  assert.strictEqual(JSON.parse(fs.readFileSync(s.file, 'utf8')).settings.quietMinutes, 7);
});
