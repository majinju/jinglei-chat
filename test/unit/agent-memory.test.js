'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createMemoryStore } = require('../../lib/agent/memory-store');
const { createAgentEngine } = require('../../lib/agent/engine');

function fresh() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE agent_memories(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL, agent_user_id INTEGER NOT NULL,
      content TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
  `);
  return createMemoryStore(db);
}

test('记忆按用户与智能体隔离', async () => {
  const store = fresh();
  await store.create({ userId: 1, agentUserId: 7, content: '用户1喜欢咖啡' });
  await store.create({ userId: 2, agentUserId: 7, content: '用户2喜欢茶' });
  await store.create({ userId: 1, agentUserId: 8, content: '用户1的另一个智能体记忆' });

  const a = await store.list({ userId: 1, agentUserId: 7 });
  assert.equal(a.length, 1);
  assert.equal(a[0].content, '用户1喜欢咖啡');

  const b = await store.list({ userId: 2, agentUserId: 7 });
  assert.equal(b.length, 1);
  assert.equal(b[0].content, '用户2喜欢茶');

  const allOfUser1 = await store.list({ userId: 1 });
  assert.equal(allOfUser1.length, 2, '同一用户不同智能体的记忆都能查到');
});

test('记忆增删改查与归属校验', async () => {
  const store = fresh();
  const m = await store.create({ userId: 1, agentUserId: 7, content: '原始内容' });
  assert.equal(m.userId, 1);
  assert.equal(m.agentUserId, 7);

  const updated = await store.update(m.id, { content: '更新内容', userId: 1, agentUserId: 7 });
  assert.equal(updated.content, '更新内容');
  await assert.rejects(() => store.update(m.id, { content: '越权', userId: 2 }), /无权修改/);
  await assert.rejects(() => store.remove(m.id, { userId: 2 }), /无权删除/);

  await store.remove(m.id, { userId: 1, agentUserId: 7 });
  assert.equal((await store.list({ userId: 1, agentUserId: 7 })).length, 0);
});

test('promptFor 只注入当前用户+当前智能体的记忆', async () => {
  const store = fresh();
  await store.create({ userId: 1, agentUserId: 7, content: '用户1喜欢咖啡' });
  await store.create({ userId: 2, agentUserId: 7, content: '用户2喜欢茶' });
  const prompt = await store.promptFor({ userId: 1, agentUserId: 7 });
  assert.match(prompt, /用户1喜欢咖啡/);
  assert.ok(!prompt.includes('用户2喜欢茶'), '不得串入其他用户的记忆');
});

test('引擎回复时把该用户记忆拼入 system prompt', async () => {
  const store = fresh();
  await store.create({ userId: 3, agentUserId: 7, content: '用户叫小王，偏好简洁' });
  const llm = {
    calls: [],
    async chat(req) { this.calls.push(req); return { content: '好的', toolCalls: [] }; },
  };
  const engine = createAgentEngine({
    db: { listMessages: async () => [] },
    llm,
    memoryStore: store,
    tools: { definitions: () => [], invoke: async () => ({}) },
  });
  await engine.reply({ agent: { userId: 7, systemPrompt: '你是助手' }, convId: 'dm:3:7', userId: 3 });
  const system = llm.calls[0].messages[0];
  assert.equal(system.role, 'system');
  assert.match(system.content, /^你是助手/);
  assert.match(system.content, /用户叫小王，偏好简洁/);
});

test('无记忆时 system prompt 保持原样', async () => {
  const store = fresh();
  const llm = {
    calls: [],
    async chat(req) { this.calls.push(req); return { content: '好的', toolCalls: [] }; },
  };
  const engine = createAgentEngine({
    db: { listMessages: async () => [] }, llm, memoryStore: store,
    tools: { definitions: () => [], invoke: async () => ({}) },
  });
  await engine.reply({ agent: { userId: 7, systemPrompt: '你是助手' }, convId: 'dm:3:7', userId: 3 });
  assert.equal(llm.calls[0].messages[0].content, '你是助手');
});

test('记忆读取失败时回复降级为无记忆，不抛错', async () => {
  const brokenStore = {
    promptFor: async () => { throw new Error('db down'); },
  };
  const llm = {
    calls: [],
    async chat(req) { this.calls.push(req); return { content: '好的', toolCalls: [] }; },
  };
  const engine = createAgentEngine({
    db: { listMessages: async () => [] }, llm, memoryStore: brokenStore,
    tools: { definitions: () => [], invoke: async () => ({}) },
  });
  const out = await engine.reply({ agent: { userId: 7, systemPrompt: '你是助手' }, convId: 'dm:3:7', userId: 3 });
  assert.equal(out.content, '好的');
  assert.equal(llm.calls[0].messages[0].content, '你是助手');
});
