'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDb, migrate, closeDb } = require('../../lib/db');
const { createFlowStore } = require('../../lib/agent/flow-store');
const { createFlowEngine } = require('../../lib/agent/flow-engine');
const { createApprovalStore } = require('../../lib/agent/approval-store');

function freshDb(t) {
  const db = createDb({ dataDir: ':memory:' });
  migrate(db);
  t.after(async () => closeDb(db));
  return db;
}

function makeEngine({ db, definition, llm, tools, approvalStore }) {
  return createFlowEngine({
    db,
    flow: { id: 1, definition, updatedAt: Date.now() },
    listMessages: async () => [],
    llm: llm || { chat: async () => ({ content: '你好，我是流程助手。', toolCalls: [] }) },
    tools: tools || { definitions: () => [], invoke: async () => ({ ok: true }) },
    memoryStore: null,
    approvalStore: approvalStore || createApprovalStore(),
    sensitiveTools: ['fan.set'],
  });
}

const agent = { userId: 7, name: '流程助手', systemPrompt: '你是助手', temperature: 0.7, maxTokens: 512 };

test('流程存储：按 agent_user_id 绑定，管理员配置与终端用户无关', async (t) => {
  const db = freshDb(t);
  const store = createFlowStore(db);
  const flow = await store.create({
    name: '问候流程', agentUserId: 7,
    definition: { nodes: [{ id: 'start', type: 'start', params: {} }], edges: [] },
  });
  const bound = await store.getForAgent(7);
  assert.equal(bound.id, flow.id);
  assert.equal(bound.definition.nodes[0].type, 'start');
  const updated = await store.update(flow.id, { name: '新名字', enabled: false });
  assert.equal(updated.name, '新名字');
  assert.equal(await store.getForAgent(7), null, '停用的流程不再生效');
  await store.remove(flow.id);
  assert.equal(await store.get(flow.id), null);
});

test('可视化流程：开始 → 上下文 → 模型 → 结束 能返回模型回复', async () => {
  const db = createDb({ dataDir: ':memory:' });
  migrate(db);
  const engine = makeEngine({
    db,
    definition: {
      nodes: [
        { id: 'start', type: 'start', params: {} },
        { id: 'context', type: 'context', params: {} },
        { id: 'model', type: 'model', params: {} },
        { id: 'end', type: 'end', params: {} },
      ],
      edges: [
        { from: 'start', to: 'context' }, { from: 'context', to: 'model' },
        { from: 'model', to: 'end' },
      ],
    },
  });
  const result = await engine.reply({ agent, convId: 'dm:2:7', userId: 2 });
  assert.equal(result.content, '你好，我是流程助手。');
  assert.equal(result.backend, 'flow:1');
  closeDb(db);
});

test('可视化流程：条件分支按模型文本走 match/else', async () => {
  const db = createDb({ dataDir: ':memory:' });
  migrate(db);
  const engine = makeEngine({
    db,
    llm: { chat: async () => ({ content: '好的，我来打开风扇', toolCalls: [] }) },
    definition: {
      nodes: [
        { id: 'start', type: 'start', params: {} },
        { id: 'model', type: 'model', params: {} },
        {
          id: 'cond', type: 'condition',
          params: { field: 'lastText', op: 'contains', value: '风扇' },
        },
        { id: 'yes', type: 'reply', params: { text: '命中：要开风扇' } },
        { id: 'no', type: 'reply', params: { text: '未命中' } },
      ],
      edges: [
        { from: 'start', to: 'model' }, { from: 'model', to: 'cond' },
        { from: 'cond', to: 'yes', label: 'match' },
        { from: 'cond', to: 'no', label: 'else' },
      ],
    },
  });
  const result = await engine.reply({ agent, convId: 'dm:2:7', userId: 2 });
  assert.equal(result.content, '命中：要开风扇');
  closeDb(db);
});

test('可视化流程：敏感工具先人工确认，确认记录带 flowId', async () => {
  const db = createDb({ dataDir: ':memory:' });
  migrate(db);
  const invoked = [];
  const approvalStore = createApprovalStore();
  const tools = {
    definitions: () => [{ type: 'function', function: { name: 'fan.set', parameters: {} } }],
    invoke: async (name, args) => { invoked.push([name, args]); return { ok: true, summary: '已执行' }; },
  };
  const engine = makeEngine({
    db, approvalStore, tools,
    llm: { chat: async () => ({ content: null, toolCalls: [{ id: 'c1', name: 'fan.set', arguments: { action: 'on' } }] }) },
    definition: {
      nodes: [
        { id: 'start', type: 'start', params: {} },
        { id: 'context', type: 'context', params: {} },
        { id: 'model', type: 'model', params: {} },
        { id: 'end', type: 'end', params: {} },
      ],
      edges: [
        { from: 'start', to: 'context' }, { from: 'context', to: 'model' },
        { from: 'model', to: 'end' },
      ],
    },
  });
  const pending = await engine.reply({ agent, convId: 'dm:2:7', userId: 2 });
  assert.ok(pending.pendingApproval?.id);
  assert.equal(pending.pendingApproval.flowId, 1);
  assert.equal(invoked.length, 0, '未确认前不能调用设备工具');
  closeDb(db);
});
