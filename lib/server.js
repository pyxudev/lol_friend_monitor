'use strict';
/**
 * 画面（public/）と API を配信する HTTP サーバー。
 *
 * アクセスの扱い:
 *  - この PC のブラウザ（127.0.0.1 から localhost / 127.0.0.1 宛て）はトークン無しで使える
 *  - 同じ LAN のスマホなどは、アクセストークン（Authorization: Bearer）が必要
 *
 * 攻撃への備え:
 *  - API には独自ヘッダー X-LFW: 1 を必須にする。別サイトのページからの送信（CSRF）は
 *    このヘッダーを付けると事前確認（CORS preflight）が必要になり、こちらは許可を返さないので届かない
 *  - Host ヘッダーも確かめる（DNS リバインディングで「localhost 扱い」を騙られないように）
 */

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { send, readJson, query, bearer, HttpError } = require('./http');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};

const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function hostName(req) {
  const h = String(req.headers.host || '').toLowerCase();
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  return h.split(':')[0];
}

/** この PC のブラウザからのアクセスか */
function isLocal(req) {
  const addr = req.socket && req.socket.remoteAddress;
  return LOOPBACK_ADDRS.has(addr) && LOOPBACK_HOSTS.has(hostName(req));
}

function tokenMatches(given, expected) {
  if (!given || !expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** LAN 内の他の端末から開くための URL */
function lanUrls(port) {
  const urls = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (ni.family === 'IPv4' && !ni.internal) urls.push(`http://${ni.address}:${port}`);
    }
  }
  return urls;
}

function serveStatic(res, publicDir, urlPath) {
  let rel;
  try {
    rel = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath).replace(/^\/+/, '');
  } catch (_) {
    res.writeHead(400); return res.end('Bad Request');
  }
  const filePath = path.normalize(path.join(publicDir, rel));
  if (!filePath.startsWith(publicDir + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Not Found'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "frame-ancestors 'none'",
    });
    res.end(data);
  });
}

/**
 * @param {import('./watcher').Watcher} watcher
 * @param {{ publicDir: string, port: number, lan: boolean }} opts
 */
function createServer(watcher, { publicDir, port, lan }) {
  const routes = {
    'GET /api/state': () => watcher.publicState(),
    'GET /api/session': (req) => ({ ok: true, local: isLocal(req) }),
    'POST /api/watch': async (req) => ({ watched: watcher.addWatch(await readJson(req)) }),
    'DELETE /api/watch': (req) => ({ watched: watcher.removeWatch(query(req).get('key') || '') }),
    'PUT /api/settings': async (req) => ({ settings: await watcher.updateSettings(await readJson(req)) }),
    'POST /api/refresh': async () => { await watcher.riotTick({ force: true }); return watcher.publicState(); },
    'POST /api/test-notify': async () => ({ ok: true, ...(await watcher.testNotify()) }),
    // アクセストークンはこの PC からだけ見られる（スマホに渡すため）
    'GET /api/access': (req) => {
      if (!isLocal(req)) throw new HttpError(403, 'この PC のブラウザからのみ確認できます');
      return { lan, token: watcher.data.accessToken, urls: lan ? lanUrls(port) : [] };
    },
    'POST /api/access/rotate': (req) => {
      if (!isLocal(req)) throw new HttpError(403, 'この PC のブラウザからのみ再発行できます');
      return { token: watcher.rotateAccessToken() };
    },
  };

  return http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (!pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
      return serveStatic(res, publicDir, pathname);
    }

    try {
      if (req.headers['x-lfw'] !== '1') throw new HttpError(403, '不正なリクエストです');
      if (!isLocal(req) && !tokenMatches(bearer(req), watcher.data.accessToken)) {
        throw new HttpError(401, 'アクセストークンが必要です');
      }
      const route = routes[`${req.method} ${pathname}`];
      if (!route) throw new HttpError(404, 'not found');
      send(res, 200, await route(req));
    } catch (e) {
      const status = e.status || 500;
      if (status >= 500) console.error('[server]', e);
      if (!res.writableEnded) send(res, status, { error: e.message || 'internal error' });
    }
  });
}

module.exports = { createServer, isLocal, lanUrls };
