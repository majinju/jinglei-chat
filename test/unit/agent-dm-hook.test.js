'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDmHook } = require('../../lib/agent/dm-hook');

function setup({ agent = { userId: 7, enabled: true }, replyResult = { content: '你好', actions: [] }, toolsFor } = {}) {
  const calls = { appended: [], pushed: [], lists: 0 };
  const db = {};
  const engine = {
    replyCalls: [],
    async reply(payload) {
      this.replyCalls.push(payload);
      return replyResult;
    },
  };
  const hook = createDmHook({
    db,
    findAgent: async () => agent,
    engine,
    toolsFor,
    appendMessage: async (_db, payload) => {
      const saved = { ...payload, id: calls.appended.length + 1 };
      calls.appended.push(saved);
      return saved;
    },
    dmListFor: async () => {
      calls.lists += 1;
      return [{ peerId: 7 }];
    },
    replyToUser: (userId, type, payload) => calls.pushed.push({ userId, type, payload }),
  });
  return { hook, calls, engine };
}

test('普通用户不触发智能体引擎', async () => {
  const { hook, calls, engine } = setup({ agent: null });
  await hook.afterDmSend({ fromUserId: 2, toUserId: 3, convId: 'dm:2:3', message: { kind: 'text', content: 'hi' } });
  assert.equal(engine.replyCalls.length, 0);
  assert.equal(calls.appended.length, 0);
});

test('智能体回复落库并推送给发起用户', async () => {
  const { hook, calls, engine } = setup();
  await hook.afterDmSend({ fromUserId: 2, toUserId: 7, convId: 'dm:2:7', message: { kind: 'text', content: '你好' } });
  assert.equal(engine.replyCalls.length, 1);
  assert.equal(calls.appended[0].senderId, 7);
  assert.equal(calls.appended[0].content, '你好');
  const dm = calls.pushed.find((x) => x.type === 'dm-message');
  assert.equal(dm.userId, 2);
  assert.equal(dm.payload.peerId, 7);
  assert.equal(calls.lists, 1);
});

test('工具动作以独立消息回写会话', async () => {
  const { hook, calls } = setup({
    replyResult: { content: '已打开', actions: [{ ok: true, summary: '风扇已启动' }] },
  });
  await hook.afterDmSend({ fromUserId: 2, toUserId: 7, convId: 'dm:2:7', message: { kind: 'text', content: '开风扇' } });
  assert.equal(calls.appended.length, 2);
  assert.equal(calls.appended[1].kind, 'agent-action');
  assert.equal(calls.appended[1].meta.summary, '风扇已启动');
});

test('停用的智能体不生成回复', async () => {
  const { hook, engine } = setup({ agent: { userId: 7, enabled: false } });
  await hook.afterDmSend({ fromUserId: 2, toUserId: 7, convId: 'dm:2:7', message: { kind: 'text' } });
  assert.equal(engine.replyCalls.length, 0);
});

test('非文本消息不触发智能体', async () => {
  const { hook, engine } = setup();
  await hook.afterDmSend({ fromUserId: 2, toUserId: 7, convId: 'dm:2:7', message: { kind: 'image' } });
  assert.equal(engine.replyCalls.length, 0);
});

test('按智能体白名单构造的工具注册表必须注入引擎', async () => {
  const registry = { definitions: () => [], invoke: async () => ({}) };
  const seen = [];
  const { hook, engine } = setup({
    toolsFor: (a) => { seen.push(a.userId); return registry; },
  });
  await hook.afterDmSend({ fromUserId: 2, toUserId: 7, convId: 'dm:2:7', message: { kind: 'text', content: '开风扇' } });
  assert.deepEqual(seen, [7]);
  assert.equal(engine.replyCalls[0].tools, registry, '漏传工具会导致工具调用永不执行');
});
