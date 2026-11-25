'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createDb, migrate, closeDb,
  createUser, findUserByAccount, findUserById,
  saveEmailCode, verifyEmailCode, lastCodeSentAt,
  createSession, findSession, deleteSession,
} = require('../../lib/db');

function fresh(t) {
  const db = createDb({ dataDir: ':memory:' });
  t.after(async () => closeDb(db));
  migrate(db);
  return db;
}

test('db-auth: createUser + 双账号查询 + 唯一约束', async (t) => {
  const db = fresh(t);
  const u = await createUser(db, { phone: '13800000001', email: 'a@example.com', name: '张三', passwordHash: 'HASH' });
  assert.ok(u.id > 0);
  assert.deepEqual(await findUserByAccount(db, '13800000001'), u);
  assert.deepEqual(await findUserByAccount(db, 'a@example.com'), u);
  assert.equal(await findUserByAccount(db, 'nobody'), undefined);
  assert.deepEqual(await findUserById(db, u.id), u);
  await assert.rejects(async () => createUser(db, { phone: '13800000001', email: 'b@example.com', name: 'B', passwordHash: 'H' }), (e) => e.code === 'DUP');
  await assert.rejects(async () => createUser(db, { phone: '13800000009', email: 'a@example.com', name: 'B', passwordHash: 'H' }), (e) => e.code === 'DUP');
});

test('db-auth: 返回的 user 不含 password_hash', async (t) => {
  const db = fresh(t);
  const u = await createUser(db, { phone: '13800000002', email: 'c@example.com', name: '李四', passwordHash: 'SECRET_HASH' });
  assert.equal(u.password_hash, undefined);
  assert.equal(u.passwordHash, undefined);
});

test('db-auth: 验证码正确/错误/过期/超限/发送间隔', async (t) => {
  const db = fresh(t);
  const now = Date.now();
  await saveEmailCode(db, 'x@example.com', '123456', now + 5 * 60_000, now);
  assert.equal(await verifyEmailCode(db, 'x@example.com', '123456', now + 1000), 'OK');
  // 用掉后删除，再发需要等待间隔
  assert.equal(await lastCodeSentAt(db, 'x@example.com'), now);
  await assert.rejects(async () => saveEmailCode(db, 'x@example.com', '654321', now + 5 * 60_000, now + 1000), (e) => e.code === 'TOO_SOON');

  // 错误码累计 5 次后超限
  await saveEmailCode(db, 'y@example.com', '111111', now + 5 * 60_000, now - 120_000);
  assert.equal(await verifyEmailCode(db, 'y@example.com', '000000', now + 1000), 'BAD_CODE');
  assert.equal(await verifyEmailCode(db, 'y@example.com', '000000', now + 2000), 'BAD_CODE');
  assert.equal(await verifyEmailCode(db, 'y@example.com', '000000', now + 3000), 'BAD_CODE');
  assert.equal(await verifyEmailCode(db, 'y@example.com', '000000', now + 4000), 'BAD_CODE');
  assert.equal(await verifyEmailCode(db, 'y@example.com', '000000', now + 5000), 'TOO_MANY');

  // 过期
  await saveEmailCode(db, 'z@example.com', '222222', now + 1000, now - 120_000);
  assert.equal(await verifyEmailCode(db, 'z@example.com', '222222', now + 2000), 'EXPIRED');
});

test('db-auth: 会话 CRUD', async (t) => {
  const db = fresh(t);
  await createSession(db, 7, 'tok123', 9999999999999);
  assert.equal(await findSession(db, 'tok123'), 7);
  assert.equal(await findSession(db, 'missing'), undefined);
  // 过期返回 undefined
  await createSession(db, 8, 'expired', 1000);
  assert.equal(await findSession(db, 'expired', 2000), undefined);
  await deleteSession(db, 'tok123');
  assert.equal(await findSession(db, 'tok123'), undefined);
});
