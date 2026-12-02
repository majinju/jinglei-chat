'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDb, migrate, closeDb } = require('../../lib/db');
const { createApprovalStore } = require('../../lib/agent/approval-store');
const { createDbCheckpointer } = require('../../lib/agent/db-checkpointer');
const { createLangGraphEngine } = require('../../lib/agent/langgraph-engine');

function freshDb(t) {
  const db = createDb({ dataDir: ':memory:' });
  migrate(db);
  t.after(async () => closeDb(db));
  return db;
}

test('审批记录跨实例恢复：重启后仍可列出并决策', async (t) => {
  const db = freshDb(t);
  const first = createApprovalStore({ db });
  await first.ready;
  const record = first.create({
    threadId: 'thread-1', convId: 'dm:2:7', agentUserId: 7, requesterUserId: 2,
    payload: { calls: [{ name: 'fan.set' }] },
  });
  first.enrich(record.id, { recipients: [{ userId: 2 }], messageId: 42 });
  await first.flush();

  const second = createApprovalStore({ db });
  await second.ready;
  const restored = second.get(record.id);
  assert.equal(restored?.status, 'pending');
  assert.equal(restored?.messageId, 42);
  assert.equal(second.list({ userId: 2, convId: 'dm:2:7' }).length, 1);
  assert.equal(second.resolve(record.id, 'approve', 2).status, 'approved');
  await second.flush();

  const third = createApprovalStore({ db });
  await third.ready;
  assert.equal(third.get(record.id).status, 'approved');
});

test('checkpointer 跨实例恢复 checkpoint 与 pendingWrites', async (t) => {
  const db = freshDb(t);
  const first = createDbCheckpointer(db);
  await first.ready;
  const config = { configurable: { thread_id: 'agent-thread-1', checkpoint_ns: '' } };
  const checkpoint = {
    v: 4,
    id: 'checkpoint-1',
    ts: new Date().toISOString(),
    channel_values: { content: '等待确认' },
    channel_versions: { content: 1 },
    versions_seen: {},
  };
  await first.put(config, checkpoint, { source: 'loop', step: 1 });
  await first.putWrites({ ...config, configurable: { ...config.configurable, checkpoint_id: checkpoint.id } },
    [['content', '待确认']], 'task-1', '');
  await first.flush();

  const second = createDbCheckpointer(db);
  await second.ready;
  const tuple = await second.getTuple(config);
  assert.equal(tuple?.checkpoint?.channel_values?.content, '等待确认');
  assert.equal(tuple?.pendingWrites?.[0]?.[2], '待确认');
  assert.equal(tuple?.metadata?.source, 'loop');
});

test('模拟服务重启：新引擎凭持久化的审批与图状态恢复执行', async (t) => {
  const db = freshDb(t);
  const listMessages = async () => [{ senderId: 2, content: '打开风扇', kind: 'text' }];
  const defs = [{ type: 'function', function: { name: 'fan.set', parameters: {} } }];
  const agent = { userId: 7, name: '风扇管家', systemPrompt: '你是助手', temperature: 0.7, maxTokens: 512 };

  const store1 = createApprovalStore({ db });
  const cp1 = createDbCheckpointer(db);
  await Promise.all([store1.ready, cp1.ready]);
  const invoked1 = [];
  const llm1 = {
    chat: async () => ({ content: null, toolCalls: [{ id: 'c1', name: 'fan.set', arguments: { action: 'on' } }] }),
  };
  const tools1 = {
    definitions: () => defs,
    invoke: async (name, args) => { invoked1.push([name, args]); return { ok: true, summary: '已执行' }; },
  };
  const engine1 = createLangGraphEngine({
    db, listMessages, llm: llm1, tools: tools1, approvalStore: store1, checkpointer: cp1,
  });
  const pending = await engine1.reply({ agent, convId: 'dm:2:7', userId: 2 });
  assert.ok(pending.pendingApproval?.id);
  assert.equal(invoked1.length, 0);
  const approvalId = pending.pendingApproval.id;
  store1.resolve(approvalId, 'approve', 2);
  await Promise.all([store1.flush(), cp1.flush()]);

  // 全新的进程状态：工具注册表、checkpointer、审批表都从数据库重建。
  const store2 = createApprovalStore({ db });
  const cp2 = createDbCheckpointer(db);
  await Promise.all([store2.ready, cp2.ready]);
  const invoked2 = [];
  const llm2 = { chat: async () => ({ content: '风扇已打开', toolCalls: [] }) };
  const tools2 = {
    definitions: () => defs,
    invoke: async (name, args) => { invoked2.push([name, args]); return { ok: true, summary: '已执行' }; },
  };
  const engine2 = createLangGraphEngine({
    db, listMessages, llm: llm2, tools: tools2, approvalStore: store2, checkpointer: cp2,
  });
  const resumed = await engine2.resume({
    approval: store2.get(approvalId), decision: 'approve', by: 2, tools: tools2,
  });
  assert.deepEqual(invoked2, [['fan.set', { action: 'on' }]]);
  assert.equal(resumed.content, '风扇已打开');
});

test('checkpoint 丢失时凭审批记录里的工具调用仍能恢复执行', async () => {
  const invoked = [];
  const tools = {
    definitions: () => [{ type: 'function', function: { name: 'fan.set', parameters: {} } }],
    invoke: async (name, args) => { invoked.push([name, args]); return { ok: true, summary: '已执行' }; },
  };
  const engine = createLangGraphEngine({
    db: { listMessages: async () => [] },
    llm: { chat: async () => ({ content: '风扇已打开', toolCalls: [] }) },
    tools,
    approvalStore: createApprovalStore(),
  });
  const result = await engine.resume({
    approval: {
      threadId: 'never-started-thread', convId: 'dm:2:7', agentUserId: 7,
      payload: { calls: [{ name: 'fan.set', arguments: { action: 'on' } }] },
    },
    decision: 'approve', by: 2, tools,
  });
  assert.deepEqual(invoked, [['fan.set', { action: 'on' }]]);
  assert.equal(result.content, '风扇已打开');
});
