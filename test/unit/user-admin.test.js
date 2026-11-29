'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createDb, migrate, closeDb, seedAdmin, seedSystemAccount,
  createUser, listUsersPaged, adminUpdateUser, adminDeleteUser,
} = require('../../lib/db');

async function setup(t) {
  const db = createDb({ dataDir: ':memory:' });
  t.after(() => closeDb(db));
  migrate(db);
  await seedAdmin(db, { phone: '13800000000', email: 'admin@example.com', name: '管理员', password: 'Aa12345678#' });
  await seedSystemAccount(db, {});
  return { db };
}

test('用户管理：分页列表含管理员/系统/普通标记', async (t) => {
  const { db } = await setup(t);
  await createUser(db, { phone: '19900000001', email: 'u1@example.com', name: '张三', passwordHash: 'x' });
  const seed = { phone: '13800000000' };
  const all = await listUsersPaged(db, {}, seed);
  assert.ok(all.total >= 3);
  const admin = all.users.find((u) => u.id === 1);
  assert.equal(admin.isAdmin, true);
  const zhang = all.users.find((u) => u.phone === '19900000001');
  assert.equal(zhang.isAdmin, false);
  const sys = all.users.find((u) => u.accountType === 2);
  assert.ok(sys, '系统账号被标记');
});

test('用户管理：搜索过滤', async (t) => {
  const { db } = await setup(t);
  await createUser(db, { phone: '19900000002', email: 'searchme@example.com', name: '李四', passwordHash: 'x' });
  const res = await listUsersPaged(db, { q: 'searchme' });
  assert.equal(res.users.length, 1);
  assert.equal(res.users[0].name, '李四');
});

test('用户管理：编辑资料与删除', async (t) => {
  const { db } = await setup(t);
  const u = await createUser(db, { phone: '19900000003', email: 'old@example.com', name: '王五', passwordHash: 'x' });
  await adminUpdateUser(db, u.id, { name: '王五改', email: 'new@example.com', phone: u.phone });
  const after = await db.prepare('SELECT name,email FROM users WHERE id=?').get(u.id);
  assert.equal(after.name, '王五改');
  assert.equal(after.email, 'new@example.com');
  await adminDeleteUser(db, u.id);
  assert.equal((await db.prepare('SELECT 1 FROM users WHERE id=?').get(u.id)), undefined);
});
