'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDb, migrate, seedAdmin, closeDb, generateStrongPassword } = require('../../lib/db');

function freshDb(t) {
  const db = createDb({ dataDir: ':memory:' });
  t.after(async () => closeDb(db));
  migrate(db);
  return db;
}

test('db: 迁移幂等，7 张表与关键索引齐全', async (t) => {
  const db = freshDb(t);
  // 再跑一次不报错
  assert.doesNotThrow(() => migrate(db));
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => r.name);
  for (const name of ['users', 'email_codes', 'sessions', 'conversations', 'messages', 'friendships', 'contact_groups']) {
    assert.ok(tables.includes(name), `缺少表 ${name}`);
  }
  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name);
  for (const name of ['idx_messages_conv_seq', 'idx_messages_conv_mid', 'idx_email_codes_expires', 'idx_conversations_pair']) {
    assert.ok(indexes.includes(name), `缺少索引 ${name}`);
  }
});

test('db: users 表字段与唯一约束正确', async (t) => {
  const db = freshDb(t);
  const cols = db.prepare('PRAGMA table_info(users)').all().map((r) => r.name);
  for (const c of ['id', 'phone', 'email', 'name', 'password_hash', 'verified', 'created_at']) {
    assert.ok(cols.includes(c), `users 缺少字段 ${c}`);
  }
  db.prepare('INSERT INTO users(phone,email,name,password_hash,created_at) VALUES(?,?,?,?,?)')
    .run('111', 'a@a', 'A', 'h', new Date().toISOString());
  assert.throws(() => db.prepare('INSERT INTO users(phone,email,name,password_hash,created_at) VALUES(?,?,?,?,?)')
    .run('111', 'b@b', 'B', 'h', new Date().toISOString()), /UNIQUE/);
});

test('db: 种子管理员可建，bcrypt 可校验，幂等不重复', async (t) => {
  const db = freshDb(t);
  const result = await seedAdmin(db, { phone: '13900001111', email: 'user@example.com', name: '管理员', password: 'MyP@ssw0rd123' });
  assert.equal(result.created, true);
  assert.equal(result.plainPassword, undefined, '提供密码时不应返回明文');
  const row = db.prepare('SELECT * FROM users WHERE phone=?').get('13900001111');
  assert.ok(row);
  assert.equal(row.name, '管理员');
  assert.equal(row.email, 'user@example.com');
  assert.notEqual(row.password_hash, 'MyP@ssw0rd123');
  const bcrypt = require('bcryptjs');
  assert.equal(bcrypt.compareSync('MyP@ssw0rd123', row.password_hash), true);
  // 再次调用幂等
  const again = await seedAdmin(db, { phone: '13900001111', email: 'user@example.com', name: '管理员', password: 'other' });
  assert.equal(again.created, false);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 1);
});

test('db: 未提供密码时生成强密码，仅返回一次明文', async (t) => {
  const db = freshDb(t);
  const result = await seedAdmin(db, { phone: '13900001111', email: 'user@example.com', name: '管理员', password: '' });
  assert.equal(result.created, true);
  assert.ok(result.plainPassword, '应返回生成的强密码明文一次');
  assert.ok(result.plainPassword.length >= 16, '强密码至少 16 位');
  const bcrypt = require('bcryptjs');
  const row = db.prepare('SELECT * FROM users WHERE phone=?').get('13900001111');
  assert.equal(bcrypt.compareSync(result.plainPassword, row.password_hash), true);
  // 强密码包含大小写/数字/符号中的多类
  assert.match(result.plainPassword, /[a-z]/);
  assert.match(result.plainPassword, /[A-Z]/);
  assert.match(result.plainPassword, /[0-9]/);
  assert.match(result.plainPassword, /[^A-Za-z0-9]/);
});

test('db: generateStrongPassword 每次不同且满足复杂度', async () => {
  const a = generateStrongPassword();
  const b = generateStrongPassword();
  assert.notEqual(a, b);
  assert.ok(a.length >= 16);
  assert.match(a, /[a-z]/);
  assert.match(a, /[A-Z]/);
  assert.match(a, /[0-9]/);
  assert.match(a, /[^A-Za-z0-9]/);
});

test('db: createDb 支持 DATA_DIR 落盘与外键/ WAL 开启', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jinglei-chat-dbtest-'));
  const db = createDb({ dataDir: dir });
  // 先关库再删目录（Windows 下未关闭的 db 文件会被锁，导致 EBUSY）
  t.after(async () => { await closeDb(db); fs.rmSync(dir, { recursive: true, force: true }); });
  migrate(db);
  assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');
  assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
  assert.ok(fs.existsSync(path.join(dir, 'jinglei-chat.db')));
});
