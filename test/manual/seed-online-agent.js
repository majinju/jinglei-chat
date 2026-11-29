'use strict';

/** 线上验收数据初始化：在容器内运行，创建临时测试账号与智能体。用完请用 cleanup-online-agent.js 清理。 */

const bcrypt = require('bcryptjs');
const { createDb, initDatabase, closeDb, createUser } = require('../../lib/db');
const { loadConfig } = require('../../lib/config');
const { createAgentStore } = require('../../lib/agent/store');
const { createAgentAccount, linkAllAgentsToUser } = require('../../lib/agent/service');

const TEST_PHONE = process.env.AGENT_TEST_PHONE || '13900000001';
const TEST_PASSWORD = process.env.AGENT_TEST_PASSWORD || '123456';

const SYSTEM_PROMPT = [
  '你是风扇管家，唯一职责是通过 fan.set 工具控制风扇。',
  '用户要求开风扇时，必须调用 fan.set 工具（参数 action=on），拿到工具执行结果后再用一句中文确认。',
  '禁止只描述、复述或假装已经执行；没有工具回执就绝不能说已打开。',
].join('');

(async () => {
  const cfg = loadConfig();
  // 必须整体传入 cfg：否则 MySQL 配置丢失，会退回容器内 SQLite。
  const db = await createDb(cfg);
  await initDatabase(db, cfg);
  let user = await db.prepare('SELECT * FROM users WHERE phone=?').get(TEST_PHONE);
  if (!user) {
    user = await createUser(db, {
      phone: TEST_PHONE, email: `agent-check-${Date.now()}@example.com`,
      name: '验收测试', passwordHash: bcrypt.hashSync(TEST_PASSWORD, 10),
    });
  }
  const store = createAgentStore(db);
  let agent = (await store.listAgents())[0];
  if (!agent) {
    agent = await createAgentAccount(db, store, {
      name: '风扇管家', description: '负责控制风扇的 AI 助手',
      systemPrompt: SYSTEM_PROMPT, tools: ['fan.set'], model: 'glm-5.3-flash',
      welcomeMessage: '你好，我是风扇管家',
    });
  }
  await linkAllAgentsToUser(db, user.id);
  console.log(JSON.stringify({ ok: true, userId: user.id, agentUserId: agent.userId, name: agent.name }));
  await closeDb(db);
})().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
