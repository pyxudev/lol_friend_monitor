#!/usr/bin/env node
'use strict';
/**
 * LoL Friend Watcher（ローカル版）
 *
 * League クライアントが動いている PC で起動すると、
 *   - LCU API からフレンドの状態を取得して、監視中のプレイヤーがオンラインになったら通知する
 *   - http://localhost:7320 で画面を表示する（同じ LAN のスマホからも、アクセストークンを入れれば開ける）
 * データは ~/.lol-friend-watcher/data.json に保存する。
 *
 *   npm start
 *
 * オプション:
 *   --port <n>        画面のポート（既定 7320。環境変数 PORT）
 *   --host <addr>     待ち受けるアドレス（既定 0.0.0.0 = LAN からも開ける。127.0.0.1 でこの PC だけ）
 *   --data-dir <dir>  データの保存先（既定 ~/.lol-friend-watcher。環境変数 LFW_DATA_DIR）
 *   --mock            League クライアントの代わりにダミーデータを使う（動作確認用）
 */

const os = require('os');
const path = require('path');
const { LcuClient } = require('./lcu');
const { MockSource } = require('./mock');
const { Store } = require('../lib/store');
const { Watcher } = require('../lib/watcher');
const { createServer, lanUrls } = require('../lib/server');

function parseArgs(argv) {
  const out = { flags: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const [name, inline] = a.slice(2).split('=', 2);
    if (inline !== undefined) out[name] = inline;
    else if (argv[i + 1] && !argv[i + 1].startsWith('--')) out[name] = argv[++i];
    else out.flags.add(name);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const MOCK = args.flags.has('mock') || process.env.MOCK === '1';
const PORT = Number(args.port || process.env.PORT || 7320);
const HOST = String(args.host || process.env.HOST || '0.0.0.0');
const DATA_DIR = path.resolve(String(args['data-dir'] || process.env.LFW_DATA_DIR || path.join(os.homedir(), '.lol-friend-watcher')));

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error(`--port には 1〜65535 の数値を指定してください: ${args.port}`);
  process.exit(1);
}

const store = new Store(DATA_DIR);
store.load();
const watcher = new Watcher({ store, source: MOCK ? new MockSource() : new LcuClient(), mock: MOCK });
const lan = HOST !== '127.0.0.1' && HOST !== 'localhost' && HOST !== '::1';
const server = createServer(watcher, { publicDir: path.join(__dirname, '..', 'public'), port: PORT, lan });

server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE'
    ? `ポート ${PORT} は使用中です。すでに起動していないか確認するか、--port で別の番号を指定してください。`
    : `画面のサーバーを起動できませんでした: ${e.message}`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  LoL Friend Watcher');
  console.log(`  画面:     http://localhost:${PORT}`);
  if (lan) {
    for (const u of lanUrls(PORT)) console.log(`  LAN:      ${u}（アクセストークンは画面の「設定」→「スマホから開く」で確認）`);
  }
  console.log(`  データ:   ${store.file}`);
  console.log(`  モード:   ${MOCK ? 'モック（デモデータ）' : 'LCU 接続'}`);
  console.log('  Ctrl+C で終了します');
  console.log('');
  watcher.start();
});

function shutdown() {
  console.log('\n終了します');
  watcher.stop();
  server.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
