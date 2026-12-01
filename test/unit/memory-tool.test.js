'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMemoryTool, MEMORY_TOOL_NAME } = require('../../lib/agent/memory-tool');

function fakeStore() {
  const rows = [];
  let seq = 1;
  return {
    rows,
    async list({ userId, agentUserId, limit = 50 } = {}) {
      return rows.filter((r) => r.userId === userId && r.agentUserId === agentUserId)
        .slice(0, limit);
    },
    async create({ userId, agentUserId, content, maxCount = 0 }) {
      const row = {
        id: seq++, userId, agentUserId, content,
        createdAt: Date.now(), updatedAt: Date.now(),
      };
      rows.push(row);
      if (maxCount && rows.length > maxCount) rows.splice(0, rows.length - maxCount);
      return { ...row, total: rows.length };
    },
    async update(id, { content, userId, agentUserId } = {}) {
      const row = rows.find((r) => r.id === id);
      if (!row) throw new Error('记忆不存在');
      if (row.userId !== userId || row.agentUserId !== agentUserId) throw new Error('无权修改该记忆');
      row.content = content;
      return row;
    },
    async remove(id, { userId, agentUserId } = {}) {
      const row = rows.find((r) => r.id === id);
      if (row && row.userId === userId && row.agentUserId === agentUserId) {
        rows.splice(rows.indexOf(row), 1);
      }
      return { ok: true };
    },
  };
}

const ctx = { userId: 1, agent: { userId: 202, memoryRules: { maxCount: 2 } } };

test('memory tool: 未勾选白名单时不提供定义', async () => {
  const tool = createMemoryTool({ memoryStore: fakeStore(), allowed: [] });
  assert.deepEqual(tool.definitions(), []);
  await assert.rejects(() => tool.invoke(MEMORY_TOOL_NAME, { action: 'list' }, ctx), /not allowed/);
});

test('memory tool: 勾选后提供定义且描述包含主动维护', async () => {
  const tool = createMemoryTool({ memoryStore: fakeStore(), allowed: [MEMORY_TOOL_NAME] });
  const defs = tool.definitions();
  assert.equal(defs.length, 1);
  assert.equal(defs[0].function.name, MEMORY_TOOL_NAME);
  assert.match(defs[0].function.description, /长期记忆/);
});

test('memory tool: add 写入当前用户/智能体并按规则淘汰最旧', async () => {
  const store = fakeStore();
  const tool = createMemoryTool({ memoryStore: store, allowed: [MEMORY_TOOL_NAME] });
  const r1 = await tool.invoke(MEMORY_TOOL_NAME, { action: 'add', content: '喜欢折耳根' }, ctx);
  assert.equal(r1.ok, true);
  assert.match(r1.summary, /已记住/);
  await tool.invoke(MEMORY_TOOL_NAME, { action: 'add', content: '喜欢火锅' }, ctx);
  const r3 = await tool.invoke(MEMORY_TOOL_NAME, {
    action: 'add', content: '爱喝咖啡', userId: 999, agentUserId: 999,
  }, ctx);
  assert.equal(r3.ok, true);
  // 上限 2，旧的「喜欢折耳根」被淘汰；伪造归属被忽略。
  assert.deepEqual(store.rows.map((r) => r.content), ['喜欢火锅', '爱喝咖啡']);
  assert.ok(store.rows.every((r) => r.userId === 1 && r.agentUserId === 202));
});

test('memory tool: list 可查看记忆，update/delete 校验归属', async () => {
  const store = fakeStore();
  const tool = createMemoryTool({ memoryStore: store, allowed: [MEMORY_TOOL_NAME] });
  const added = await tool.invoke(MEMORY_TOOL_NAME, { action: 'add', content: '住在成都' }, ctx);
  const id = added.memory.id;
  const listed = await tool.invoke(MEMORY_TOOL_NAME, { action: 'list' }, ctx);
  assert.match(listed.summary, /住在成都/);
  const updated = await tool.invoke(MEMORY_TOOL_NAME, { action: 'update', id, content: '住在重庆' }, ctx);
  assert.equal(updated.ok, true);
  assert.equal(store.rows[0].content, '住在重庆');
  const denied = await tool.invoke(MEMORY_TOOL_NAME, { action: 'update', id, content: '篡改' }, {
    userId: 2, agent: { userId: 202 },
  });
  assert.equal(denied.ok, false);
  const deleted = await tool.invoke(MEMORY_TOOL_NAME, { action: 'delete', id }, ctx);
  assert.equal(deleted.ok, true);
  assert.equal(store.rows.length, 0);
});

test('memory tool: 缺上下文或空内容返回可读错误，不抛异常', async () => {
  const tool = createMemoryTool({ memoryStore: fakeStore(), allowed: [MEMORY_TOOL_NAME] });
  const noCtx = await tool.invoke(MEMORY_TOOL_NAME, { action: 'add', content: 'x' }, {});
  assert.equal(noCtx.ok, false);
  assert.match(noCtx.summary, /缺少用户或智能体/);
  const empty = await tool.invoke(MEMORY_TOOL_NAME, { action: 'add', content: '  ' }, ctx);
  assert.equal(empty.ok, false);
  assert.match(empty.summary, /不能为空/);
});
