'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { urgentSignature, shouldPush, heartbeatOnly, HEARTBEAT_MS, MIN_PUSH_MS, FULL_REFRESH_MS } = require('../agent/schedule');

const fr = (puuid, availability, gameStatus = 'outOfGame', statusMessage = '') =>
  ({ puuid, gameName: puuid, tagLine: 'JP1', availability, productId: 'league_of_legends', statusMessage, lol: { gameStatus } });
const payload = (friends) => ({ connected: true, friends });

test('監視していないフレンドの変化は通知用シグネチャを変えない', () => {
  const watched = new Set(['w']);
  const a = urgentSignature(payload([fr('w', 'offline'), fr('x', 'offline')]), watched);
  const b = urgentSignature(payload([fr('w', 'offline'), fr('x', 'chat')]), watched);
  assert.strictEqual(a, b);
});

test('監視中のフレンドの在席が変わると通知用シグネチャが変わる', () => {
  const watched = new Set(['w']);
  const a = urgentSignature(payload([fr('w', 'offline')]), watched);
  const b = urgentSignature(payload([fr('w', 'chat')]), watched);
  const c = urgentSignature(payload([fr('w', 'chat', 'inGame')]), watched);
  assert.notStrictEqual(a, b);
  assert.notStrictEqual(b, c);
});

test('監視中でもステータスメッセージだけの変化は即送しない', () => {
  const watched = new Set(['w']);
  assert.strictEqual(
    urgentSignature(payload([fr('w', 'chat', 'outOfGame', 'a')]), watched),
    urgentSignature(payload([fr('w', 'chat', 'outOfGame', 'b')]), watched),
  );
});

test('監視リストが分からないときは全員の変化を即送の対象にする', () => {
  const a = urgentSignature(payload([fr('x', 'offline')]), null);
  const b = urgentSignature(payload([fr('x', 'chat')]), null);
  assert.notStrictEqual(a, b);
});

test('接続状態の変化は即送の対象', () => {
  const on = urgentSignature(payload([]), new Set());
  const off = urgentSignature({ connected: false, error: 'x' }, new Set());
  assert.notStrictEqual(on, off);
});

test('送信の判定', () => {
  const last = { sig: 's', urgentSig: 'u', pushedAt: 1000 };
  // 変化なし: ハートビートまで送らない
  assert.strictEqual(shouldPush({ sig: 's', urgentSig: 'u', now: 1000 + HEARTBEAT_MS - 1 }, last), false);
  assert.strictEqual(shouldPush({ sig: 's', urgentSig: 'u', now: 1000 + HEARTBEAT_MS }, last), true);
  // 表示用の変化: MIN_PUSH_MS 経つまで待つ
  assert.strictEqual(shouldPush({ sig: 's2', urgentSig: 'u', now: 1000 + MIN_PUSH_MS - 1 }, last), false);
  assert.strictEqual(shouldPush({ sig: 's2', urgentSig: 'u', now: 1000 + MIN_PUSH_MS }, last), true);
  // 通知に関わる変化: すぐ送る
  assert.strictEqual(shouldPush({ sig: 's2', urgentSig: 'u2', now: 1001 }, last), true);
  // 初回
  assert.strictEqual(shouldPush({ sig: 's', urgentSig: 'u', now: 1 }, { sig: null, urgentSig: null, pushedAt: 0 }), true);
});

test('内容が同じなら heartbeat だけ送る（サーバーが対応しているときだけ）', () => {
  const last = { sig: 's', urgentSig: 'u', pushedAt: 1000 };
  const now = 1000 + HEARTBEAT_MS;
  const same = { sig: 's', urgentSig: 'u', now };
  assert.strictEqual(heartbeatOnly(same, last, { serverSupports: true, lastFullAt: 1000 }), true);
  assert.strictEqual(heartbeatOnly(same, last, { serverSupports: false, lastFullAt: 1000 }), false, '古いサーバーには全体を送る');
  assert.strictEqual(heartbeatOnly({ ...same, sig: 's2' }, last, { serverSupports: true, lastFullAt: 1000 }), false);
  assert.strictEqual(heartbeatOnly({ ...same, now: 1000 + FULL_REFRESH_MS }, last, { serverSupports: true, lastFullAt: 1000 }), false,
    '時々は全体を送って監視リストを受け取り直す');
});
