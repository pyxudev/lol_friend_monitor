'use strict';
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.KV_REST_API_URL;

const test = require('node:test');
const assert = require('node:assert');
const { redis } = require('../lib/redis');
const { createAccount, authenticate, rotateAgentToken, deleteAccount } = require('../lib/users');

const req = (token) => ({ headers: { authorization: `Bearer ${token}` } });

test('認証はキャッシュされ、2 回目は Redis を読まない', async () => {
  const { uid, userToken } = await createAccount();
  assert.strictEqual((await authenticate(req(userToken), 'user')).uid, uid);

  const orig = redis.cmd;
  let gets = 0;
  redis.cmd = async (...args) => { if (args[0] === 'GET') gets++; return orig(...args); };
  try {
    assert.strictEqual((await authenticate(req(userToken), 'user')).uid, uid);
  } finally {
    redis.cmd = orig;
  }
  assert.strictEqual(gets, 0);
});

test('再発行した古いエージェントトークンは同じインスタンスでは即座に使えなくなる', async () => {
  const { agentToken, uid } = await createAccount();
  await authenticate(req(agentToken), 'agent');
  const fresh = await rotateAgentToken(uid);
  await assert.rejects(authenticate(req(agentToken), 'agent'), { status: 401 });
  assert.strictEqual((await authenticate(req(fresh), 'agent')).uid, uid);
});

test('アカウント削除後はユーザートークンが使えない', async () => {
  const { uid, userToken } = await createAccount();
  await authenticate(req(userToken), 'user');
  await deleteAccount(uid, userToken);
  await assert.rejects(authenticate(req(userToken), 'user'), { status: 401 });
});

test('トークンの種類が違えば 403', async () => {
  const { agentToken } = await createAccount();
  await assert.rejects(authenticate(req(agentToken), 'user'), { status: 403 });
});
