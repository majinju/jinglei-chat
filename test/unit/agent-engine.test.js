'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAgentEngine } = require('../../lib/agent/engine');

function fakeDb(messages) {
  return {
    listMessages: async (_db, _convId, opts = {}) => {
      const limit = opts.limit || messages.length;
      return messages.slice(-limit);
    },
  };
}

function fakeLlm(responses) {
  let i = 0;
  const calls = [];
  return {
    calls,
    chat: async (payload) => {
      calls.push(payload);
      const next = responses[i++];
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

function fakeTools(definitions = [], results = {}) {
  const invoked = [];
  return {
    invoked,
    definitions: () => definitions,
    invoke: async (name, args) => {
      invoked.push([name, args]);
      return results[name] || { ok: true, summary: '已执行' };
    },
  };
}

const agent = {
  userId: 7,
  name: '风扇助手',
  systemPrompt: '你是助手',
  temperature: 0.7,
  maxTokens: 512,
  tools: ['fan.set'],
};

test('reply 用系统提示词与会话历史构造上下文', async () => {
  const db = fakeDb([
    { senderId: 2, content: '你好', kind: 'text' },
    { senderId: 7, content: '我在', kind: 'text' },
  ]);
  const llm = fakeLlm([{ content: '你好呀', toolCalls: [] }]);
  const engine = createAgentEngine({ db, llm, tools: fakeTools(), maxHistory: 20 });

  const out = await engine.reply({ agent, convId: 'dm:2:7', userId: 2 });

  assert.equal(out.content, '你好呀');
  assert.equal(llm.calls.length, 1);
  assert.equal(llm.calls[0].messages[0].role, 'system');
  assert.equal(llm.calls[0].messages[0].content, '你是助手');
  assert.deepEqual(llm.calls[0].messages.slice(1).map((m) => m.role), ['user', 'assistant']);
  assert.equal(llm.calls[0].temperature, 0.7);
  assert.equal(llm.calls[0].maxTokens, 512);
});

test('reply 执行工具调用后再生成最终回复', async () => {
  const db = fakeDb([{ senderId: 2, content: '打开风扇', kind: 'text' }]);
  const llm = fakeLlm([
    { content: null, think: '先调用风扇工具', toolCalls: [{ id: 'c1', name: 'fan.set', arguments: { action: 'on' } }] },
    { content: '风扇已打开', think: '工具已执行，回复用户', toolCalls: [] },
  ]);
  const defs = [{ type: 'function', function: { name: 'fan.set' } }];
  const tools = fakeTools(defs, { 'fan.set': { ok: true, summary: '风扇已启动' } });
  const engine = createAgentEngine({ db, llm, tools, maxHistory: 20 });

  const out = await engine.reply({ agent, convId: 'dm:2:7', userId: 2 });

  assert.equal(out.content, '风扇已打开');
  assert.deepEqual(out.actions, [{ ok: true, summary: '风扇已启动' }]);
  assert.equal(out.think, '先调用风扇工具\n\n工具已执行，回复用户');
  assert.equal(llm.calls[0].tools.length, 1);
  assert.equal(tools.invoked.length, 1);
  assert.deepEqual(tools.invoked[0], ['fan.set', { action: 'on' }]);
  assert.equal(llm.calls[1].messages.at(-1).role, 'tool');
  assert.equal(llm.calls[1].messages.at(-1).tool_call_id, 'c1');
});

test('LLM 失败时返回友好回执而不是抛错', async () => {
  const db = fakeDb([{ senderId: 2, content: '在吗', kind: 'text' }]);
  const llm = fakeLlm([new Error('upstream 401')]);
  const engine = createAgentEngine({ db, llm, tools: fakeTools(), maxHistory: 20 });

  const out = await engine.reply({ agent, convId: 'dm:2:7', userId: 2 });

  assert.match(out.content, /暂时无法回复/);
  assert.equal(out.actions.length, 0);
});

test('maxHistory 限制送入模型的上下文长度', async () => {
  const messages = Array.from({ length: 5 }, (_, i) => ({ senderId: i % 2 ? 7 : 2, content: `m${i}`, kind: 'text' }));
  const llm = fakeLlm([{ content: 'ok', toolCalls: [] }]);
  const engine = createAgentEngine({ db: fakeDb(messages), llm, tools: fakeTools(), maxHistory: 2 });

  await engine.reply({ agent, convId: 'dm:2:7', userId: 2 });

  assert.equal(llm.calls[0].messages.length, 3);
  assert.equal(llm.calls[0].messages[1].content, 'm3');
  assert.equal(llm.calls[0].messages[2].content, 'm4');
});

test('工具动作消息以可读摘要进入上下文', async () => {
  const db = fakeDb([{ senderId: 7, kind: 'agent-action', content: null, meta: { summary: '已启动风扇' } }]);
  const llm = fakeLlm([{ content: '好的', toolCalls: [] }]);
  const engine = createAgentEngine({ db, llm, tools: fakeTools(), maxHistory: 20 });

  await engine.reply({ agent, convId: 'dm:2:7', userId: 2 });

  assert.equal(llm.calls[0].messages[1].role, 'assistant');
  assert.match(llm.calls[0].messages[1].content, /已启动风扇/);
});

test('模型把工具调用写成纯文本标签时仍执行工具，并清洗回复', async () => {
  const db = fakeDb([{ senderId: 2, content: '打开风扇', kind: 'text' }]);
  const raw = '<tool_call> {"name":"fan.set","arguments":{"power":"on"}} </tool_call> 已为您打开风扇。';
  const llm = fakeLlm([
    { content: raw, toolCalls: [] },
    { content: '好的，风扇已打开。', toolCalls: [] },
  ]);
  const defs = [{ type: 'function', function: { name: 'fan.set' } }];
  const tools = fakeTools(defs, { 'fan.set': { ok: true, summary: '已启动风扇' } });
  const engine = createAgentEngine({ db, llm, tools, maxHistory: 20 });

  const out = await engine.reply({ agent, convId: 'dm:2:7', userId: 2 });

  assert.equal(out.actions.length, 1, '纯文本工具调用也应真正执行工具');
  assert.deepEqual(tools.invoked[0], ['fan.set', { power: 'on' }]);
  assert.equal(llm.calls.length, 2, '执行工具后应再向模型要一次最终回复');
  assert.equal(llm.calls[1].messages.at(-1).role, 'tool');
  assert.ok(!out.content.includes('<tool_call>'), '回复不得暴露内部工具协议');
  assert.match(out.content, /好的，风扇已打开/);
});

test('纯文本里编造的非白名单工具不得执行', async () => {
  const db = fakeDb([{ senderId: 2, content: '删库', kind: 'text' }]);
  const raw = '<tool_call> {"name":"system.drop","arguments":{}} </tool_call> 完事了';
  const llm = fakeLlm([{ content: raw, toolCalls: [] }]);
  const tools = fakeTools([{ type: 'function', function: { name: 'fan.set' } }]);
  const engine = createAgentEngine({ db, llm, tools, maxHistory: 20 });

  const out = await engine.reply({ agent, convId: 'dm:2:7', userId: 2 });

  assert.equal(tools.invoked.length, 0);
  assert.equal(out.actions.length, 0);
  assert.ok(!out.content.includes('<tool_call>'));
});
