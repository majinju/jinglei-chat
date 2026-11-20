'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { syncAutoIncrement } = require('../lib/mysql-store');

/**
 * 回归：MySQL 内存镜像的自增序列必须与已载入数据的 MAX(id) 对齐。
 * 真实事故：镜像用 INSERT OR REPLACE 显式 id 载入后 sqlite_sequence 仍停在旧值，
 * 新用户拿到 id=7 而 MySQL 侧是 149，两边错位导致头像/录音按 id 更新 0 行。
 */
test('syncAutoIncrement: 显式 id 载入后，新插入从 MAX(id)+1 开始', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT)');
  const insert = db.prepare('INSERT OR REPLACE INTO users(id,phone) VALUES(?,?)');
  [1, 3, 149, 150].forEach((id) => insert.run(id, `p${id}`));

  syncAutoIncrement(db);

  const info = db.prepare('INSERT INTO users(phone) VALUES(?)').run('new');
  assert.equal(Number(info.lastInsertRowid), 151);
  db.close();
});

test('syncAutoIncrement: 空表时从 1 开始，不报错', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT)');
  syncAutoIncrement(db);
  const info = db.prepare('INSERT INTO users(phone) VALUES(?)').run('first');
  assert.equal(Number(info.lastInsertRowid), 1);
  db.close();
});

test('syncAutoIncrement: 以 MySQL 的真实 AUTO_INCREMENT 为准（尾部记录删过）', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT)');
  const insert = db.prepare('INSERT OR REPLACE INTO users(id,phone) VALUES(?,?)');
  // 库里只剩 1、3、6，但 MySQL 的 AUTO_INCREMENT 已经是 163（之前删过 149~162）
  [1, 3, 6].forEach((id) => insert.run(id, `p${id}`));

  syncAutoIncrement(db, { users: 163 });

  const info = db.prepare('INSERT INTO users(phone) VALUES(?)').run('new');
  assert.equal(Number(info.lastInsertRowid), 163);
  db.close();
});

test('syncAutoIncrement: MySQL 未提供该表时回退到 MAX(id)+1', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT)');
  const insert = db.prepare('INSERT OR REPLACE INTO users(id,phone) VALUES(?,?)');
  [1, 42].forEach((id) => insert.run(id, `p${id}`));

  syncAutoIncrement(db, { meetings: 900 });

  const info = db.prepare('INSERT INTO users(phone) VALUES(?)').run('new');
  assert.equal(Number(info.lastInsertRowid), 43);
  db.close();
});
