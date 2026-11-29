'use strict';

/** 只读诊断：线上智能体配置、好友关系、消息执行痕迹 */
const { createDb, initDatabase, closeDb } = require('../../lib/db');
const { loadConfig } = require('../../lib/config');

(async () => {
  const cfg = loadConfig();
  const db = await createDb(cfg);
  await initDatabase(db, cfg);

  const out = {};
  out.agents = await db.prepare('SELECT id,user_id,name,enabled,tools_json,model FROM agents').all();
  out.agents.forEach((a) => {
    try { a.tools = JSON.parse(a.tools_json); } catch { a.tools = a.tools_json; }
    delete a.tools_json;
  });

  for (const a of out.agents) {
    out[`friends_${a.user_id}`] = await db.prepare(
      'SELECT user_a,user_b,status FROM friendships WHERE user_a=? OR user_b=? LIMIT 10'
    ).all(a.user_id, a.user_id);
    out[`messages_${a.user_id}`] = await db.prepare(
      "SELECT id,conv_id,sender_id,kind,substr(content,1,80) AS content,created_at FROM messages WHERE sender_id=? OR conv_id LIKE ? ORDER BY id DESC LIMIT 12"
    ).all(a.user_id, `%:${a.user_id}`);
  }

  out.recentAgentActions = await db.prepare(
    "SELECT id,conv_id,sender_id,kind,substr(meta,1,160) AS meta,created_at FROM messages WHERE kind='agent-action' ORDER BY id DESC LIMIT 10"
  ).all();

  out.userCount = await db.prepare('SELECT COUNT(*) AS n FROM users').get();
  console.log(JSON.stringify(out, null, 2));
  await closeDb(db);
})().catch((e) => { console.error('DIAG_ERR', e.message); process.exit(1); });
