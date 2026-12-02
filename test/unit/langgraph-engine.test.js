'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createLangGraphEngine } = require('../../lib/agent/langgraph-engine');
const { createApprovalStore } = require('../../lib/agent/approval-store');

const agent = {
  userId: 7, name: '风扇管家', systemPrompt: '你是助手', temperature: 0.7,
  maxTokens: 512, tools: ['fan.set'],
};
const defs = [{ type: 'function', function: { name: 'fan.set', description: '控制风扇', parameters: {} } }];

function setup(responses) {
  let i = 0;
  const llmCalls = [];
  const llm = {
    chat: async (payload) => {
      llmCalls.push(payload);
      const next = responses[i++];
      if (next instanceof Error) throw next;
      return next;
    },
  };
  const invoked = [];
  const tools = {
    definitions: () => defs,
    invoke: async (name, args) => {
      invoked.push([name, args]);
      return { ok: true, summary: '已通过模板「启动风扇」发送启动指令' };
    },
  };
  const approvalStore = createApprovalStore();
  const db = {
    listMessages: async () => [{ senderId: 2, content: '打开风扇', kind: 'text' }],
  };
  const engine = createLangGraphEngine({ db, llm, tools, approvalStore });
  return { engine, llmCalls, invoked, approvalStore };
}

test('LangGraph：普通工具直接执行，不需要人工确认', async () => {
  const { engine, invoked } = setup([
    { content: null, toolCalls: [{ id: 'c1', name: 'knowledge.search', arguments: { q: '年假' } }] },
    { content: '年假 5 天', toolCalls: [] },
  ]);
  const out = await engine.reply({ agent, convId: 'dm:2:7', userId: 2 });
  assert.equal(out.content, '年假 5 天');
  assert.equal(out.pendingApproval, undefined);
  assert.equal(invoked.length, 1);
});

test('LangGraph：敏感工具在调用前中断，确认后才执行', async () => {
  const { engine, invoked, approvalStore } = setup([
    { content: null, toolCalls: [{ id: 'c1', name: 'fan.set', arguments: { action: 'on' } }] },
    { content: '风扇已打开', toolCalls: [] },
  ]);
  const pending = await engine.reply({ agent, convId: 'dm:2:7', userId: 2 });
  assert.ok(pending.pendingApproval?.id);
  assert.equal(invoked.length, 0, '未确认前绝不执行设备控制');
  assert.equal(pending.actions[0].approvalStatus, 'pending');
  assert.match(pending.content, /需要你确认/);

  const approval = approvalStore.get(pending.pendingApproval.id);
  approvalStore.resolve(approval.id, 'approve', 2);
  const resumed = await engine.resume({ approval, decision: 'approve', by: 2 });
  assert.equal(resumed.content, '风扇已打开');
  assert.deepEqual(invoked, [['fan.set', { action: 'on' }]]);
  assert.equal(resumed.actions[0].ok, true);
});

test('LangGraph：拒绝后不执行工具，并生成取消回执', async () => {
  const { engine, invoked, approvalStore } = setup([
    { content: null, toolCalls: [{ id: 'c1', name: 'fan.set', arguments: { action: 'on' } }] },
    { content: '好的，已取消操作', toolCalls: [] },
  ]);
  const pending = await engine.reply({ agent, convId: 'dm:2:7', userId: 2 });
  const approval = approvalStore.get(pending.pendingApproval.id);
  approvalStore.resolve(approval.id, 'reject', 2);
  const resumed = await engine.resume({ approval, decision: 'reject', by: 2 });
  assert.equal(invoked.length, 0);
  assert.equal(resumed.actions[0].cancelled, true);
  assert.match(resumed.actions[0].summary, /已取消/);
});

test('LangGraph：模型文本里的 <tool_call> 同样触发人工确认', async () => {
  const { engine, invoked } = setup([
    { content: '<tool_call>{"name":"fan.set","arguments":{"power":"on"}}</tool_call>', toolCalls: [] },
    { content: '好的', toolCalls: [] },
  ]);
  const pending = await engine.reply({ agent, convId: 'dm:2:7', userId: 2 });
  assert.ok(pending.pendingApproval?.id);
  assert.equal(invoked.length, 0);
});

test('LangGraph：待确认提示不进入模型上下文，避免模型照抄而不调工具', async () => {
  const rows = [
    { senderId: 2, content: '打开风扇', kind: 'text' },
    { senderId: 7, content: '⚠️ 需要人工确认', kind: 'text', meta: { systemNotice: true } },
    { senderId: 7, kind: 'agent-action', meta: { approvalStatus: 'pending', summary: '待人工确认' } },
  ];
  const { engine, llmCalls } = setup([{ content: '好的', toolCalls: [] }]);
  const db = { listMessages: async () => rows };
  const local = createLangGraphEngine({
    db,
    llm: { chat: async (payload) => { llmCalls.push(payload); return { content: '好的', toolCalls: [] }; } },
    tools: { definitions: () => [], invoke: async () => ({}) },
    approvalStore: createApprovalStore(),
  });
  await local.reply({ agent, convId: 'dm:2:7', userId: 2 });
  const contents = llmCalls[0].messages.map((m) => m.content || '');
  assert.ok(!contents.some((c) => c.includes('需要人工确认')));
  assert.ok(!contents.some((c) => c.includes('待人工确认')));
});

test('LangGraph：已确认/取消的审批回执与照抄的伪工具文本不进上下文', async () => {
  const rows = [
    { senderId: 2, content: '打开风扇', kind: 'text' },
    { senderId: 7, kind: 'agent-action', meta: { approvalId: 'a1', approvalStatus: 'approved', summary: '待人工确认：fan.set({"action":"on"})' } },
    { senderId: 7, content: '工具：待人工确认：fan.set({"action":"on"})', kind: 'text', meta: { think: '照抄历史' } },
    { senderId: 7, content: '工具已执行：已通过模板启动风扇', kind: 'agent-action', meta: { summary: '已通过模板启动风扇' } },
  ];
  const llmCalls = [];
  const local = createLangGraphEngine({
    db: { listMessages: async () => rows },
    llm: { chat: async (payload) => { llmCalls.push(payload); return { content: '好的', toolCalls: [] }; } },
    tools: {
      definitions: () => [{ type: 'function', function: { name: 'fan.set', parameters: {} } }],
      invoke: async () => ({ ok: true }),
    },
    approvalStore: createApprovalStore(),
  });
  await local.reply({ agent, convId: 'dm:2:7', userId: 2 });
  const contents = llmCalls[0].messages.map((m) => m.content || '');
  assert.ok(!contents.some((c) => c.includes('待人工确认')));
  assert.ok(!contents.some((c) => c.includes('fan.set({"action":"on"})')));
  assert.ok(contents.some((c) => c.includes('工具已执行完成：已通过模板启动风扇')));
  assert.match(llmCalls[0].messages[0].content, /必须真正发起工具调用/);
});

test('LangGraph：LLM 异常返回友好提示而不是抛错', async () => {
  const { engine } = setup([new Error('upstream 401')]);
  const out = await engine.reply({ agent, convId: 'dm:2:7', userId: 2 });
  assert.match(out.content, /暂时无法回复/);
});
