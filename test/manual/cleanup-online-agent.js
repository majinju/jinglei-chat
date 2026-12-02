'use strict';

/** 清理线上验收残留：MySQL 临时测试账号 + 容器内误建的 SQLite 测试数据。智能体本体保留。 */

const { createDb, initDatabase, closeDb } = require('../../lib/db');
const { loadConfig } = require('../../lib/config');

const PHONE = '13900000001';

async function cleanUser(db, label) {
  const u = await db.prepare('SELECT id FROM users WHERE phone=?').get(PHONE);
  if (!u) { console.log(`${label}: 无测试账号`); return; }
  await db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id);
  await db.prepare('DELETE FROM friendships WHERE user_a=? OR user_b=?').run(u.id, u.id);
  await db.prepare('DELETE FROM messages WHERE conv_id LIKE ? OR conv_id LIKE ?')
    .run(`dm:${u.id}:%`, `dm:%:${u.id}`);
  // 长期记忆按 user_id 隔离，删用户时一并清理，否则管理页会出现「用户<id>」孤儿记录。
  await db.prepare('DELETE FROM agent_memories WHERE user_id=?').run(u.id);
  await db.prepare('DELETE FROM users WHERE id=?').run(u.id);
  console.log(`${label}: 已删除测试账号 id=${u.id}`);
}

async function cleanSqliteAgents(db) {
  const rows = await db.prepare("SELECT id,user_id FROM agents WHERE name='风扇管家'").all();
  for (const a of rows) {
    await db.prepare('DELETE FROM agents WHERE id=?').run(a.id);
    await db.prepare('DELETE FROM friendships WHERE user_a=? OR user_b=?').run(a.user_id, a.user_id);
    await db.prepare('DELETE FROM sessions WHERE user_id=?').run(a.user_id);
    await db.prepare('DELETE FROM messages WHERE conv_id LIKE ? OR conv_id LIKE ?')
      .run(`dm:${a.user_id}:%`, `dm:%:${a.user_id}`);
    await db.prepare('DELETE FROM users WHERE id=?').run(a.user_id);
    console.log(`sqlite: 已删除误建智能体 id=${a.id} userId=${a.user_id}`);
  }
}

(async () => {
  const cfg = loadConfig();
  const mysql = await createDb(cfg);
  await initDatabase(mysql, cfg);
  await cleanUser(mysql, 'mysql');
  await closeDb(mysql);

  // 容器内遗留的 SQLite 文件不是权威数据源，仅清理本次误写入的测试记录。
  const sqlite = await createDb({ dataDir: cfg.data.dir, filename: cfg.data.filename });
  await initDatabase(sqlite, cfg);
  await cleanUser(sqlite, 'sqlite');
  await cleanSqliteAgents(sqlite);
  await closeDb(sqlite);
})().catch((err) => { console.error(err.stack || err.message); process.exit(1); });
