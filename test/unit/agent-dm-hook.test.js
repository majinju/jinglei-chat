'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDmHook } = require('../../lib/agent/dm-hook');

function setup({
  agent = { userId: 7, enabled: true }, replyResult = { content: '你好', actions: [] }, toolsFor,
  groupMembers = [2, 7], ensureGroupAgent = null,
} = {}) {
  const calls = { appended: [], pushed: [], lists: 0, ensured: [] };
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
    chatGroupMemberIds: async () => groupMembers.slice(),
    groupListFor: async () => [],
    ensureGroupAgent: ensureGroupAgent
      ? async (gid, uid) => {
        calls.ensured.push([gid, uid]);
        await ensureGroupAgent(gid, uid);
        groupMembers.push(uid); // 模拟自动入群后成员表更新
      }
      : undefined,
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
  const dms = calls.pushed.filter((x) => x.type === 'dm-message');
  assert.equal(dms.length, 2);
  assert.deepEqual(dms.map((x) => [x.userId, x.payload.peerId]), [[2, 7], [7, 2]]);
  assert.equal(calls.lists, 2);
});

test('群聊 @智能体：回复落在群会话并推送给所有群成员', async () => {
  const { hook, calls, engine } = setup();
  await hook.afterGroupSend({
    groupId: 5, fromUserId: 2, convId: 'grp:5', mentionId: 7,
    message: { kind: 'text', content: '@风扇管家 开风扇' },
  });
  assert.equal(engine.replyCalls.length, 1);
  assert.equal(engine.replyCalls[0].convId, 'grp:5');
  assert.equal(calls.appended[0].convId, 'grp:5');
  const pushes = calls.pushed.filter((x) => x.type === 'group-message');
  assert.deepEqual(pushes.map((x) => [x.userId, x.payload.scope]), [[2, 'grp'], [7, 'grp']]);
});

test('群聊 @未入群机器人不触发（无自动入群能力时）', async () => {
  const { hook, engine } = setup({ groupMembers: [2, 3] });
  await hook.afterGroupSend({
    groupId: 5, fromUserId: 2, convId: 'grp:5', mentionId: 7,
    message: { kind: 'text', content: '@风扇管家 你好' },
  });
  assert.equal(engine.replyCalls.length, 0);
});

test('群聊 @未入群机器人时自动入群并回复', async () => {
  const { hook, engine, calls } = setup({ groupMembers: [2, 3], ensureGroupAgent: async () => {} });
  await hook.afterGroupSend({
    groupId: 5, fromUserId: 2, convId: 'grp:5', mentionId: 7,
    message: { kind: 'text', content: '@风扇管家 你好' },
  });
  assert.deepEqual(calls.ensured, [[5, 7]]);
  assert.equal(engine.replyCalls.length, 1);
});

test('普通会话中 @智能体：原地回复并推送给会话双方', async () => {
  const { hook, calls, engine } = setup();
  await hook.afterDmSend({
    fromUserId: 2, toUserId: 3, convId: 'dm:2:3', mentionId: 7,
    message: { kind: 'text', content: '@风扇管家 现在几点', meta: { mention: 7 } },
  });
  assert.equal(engine.replyCalls.length, 1);
  assert.equal(engine.replyCalls[0].convId, 'dm:2:3');
  assert.equal(calls.appended[0].convId, 'dm:2:3');
  assert.equal(calls.appended[0].senderId, 7);
  const dms = calls.pushed.filter((x) => x.type === 'dm-message');
  assert.deepEqual(dms.map((x) => [x.userId, x.payload.peerId]), [[2, 3], [3, 2]]);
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

test('思考过程写入 meta.think，不污染可见正文', async () => {
  const { hook, calls } = setup({
    replyResult: {
      content: '已打开', think: '先看看工具列表',
      actions: [{ ok: true, summary: '风扇已启动', think: '调用 mqtt_send' }],
    },
  });
  await hook.afterDmSend({ fromUserId: 2, toUserId: 7, convId: 'dm:2:7', message: { kind: 'text', content: '开风扇' } });
  assert.equal(calls.appended[0].content, '已打开');
  assert.equal(calls.appended[0].meta.think, '先看看工具列表');
  assert.equal(calls.appended[1].meta.think, '调用 mqtt_send');
  assert.ok(!calls.appended[0].content.includes('先看看'));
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
