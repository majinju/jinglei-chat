'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createMcpServer, TOOLS, wsUrlOf } = require('../../integrations/mcp/server');

const REPLIES = {
  'dm-list': { type: 'dm-list-result', conversations: [{ peerId: 3, unread: 2 }] },
  'friend-list': { type: 'friend-list-result', friends: [{ id: 3, name: '张三' }] },
  'friend-search': { type: 'friend-search-result', users: [{ id: 3, name: '张三' }] },
  'dm-send': { type: 'dm-message', ack: true, message: { id: 9 } },
  'group-list': { type: 'group-list-result', groups: [{ id: 5, name: '项目群' }] },
};

function fakeWebSocketFactory(instances) {
  class FakeWebSocket extends EventEmitter {
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 1;
      this.sent = [];
      instances.push(this);
      setImmediate(() => this.emit('open'));
    }
    send(raw) {
      const msg = JSON.parse(raw);
      this.sent.push(msg);
      const reply = REPLIES[msg.type];
      if (reply) setImmediate(() => this.emit('message', Buffer.from(JSON.stringify(reply))));
    }
    close() {
      this.readyState = 3;
      this.emit('close');
    }
  }
  FakeWebSocket.OPEN = 1;
  return FakeWebSocket;
}

function fakeFetch(calls) {
  return async (url, options = {}) => {
    calls.push({ url, options });
    const json = (payload) => ({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => payload,
      text: async () => JSON.stringify(payload),
    });
    if (url.includes('/api/auth/login')) {
      return json({ user: { id: 1, name: '测试用户' }, sessionToken: 'test-session-token' });
    }
    if (url.includes('/api/me')) return json({ user: { id: 1, name: '测试用户' } });
    if (url.includes('/api/agents/approvals')) return json({ approvals: [{ id: 'a1' }] });
    return json({ ok: true });
  };
}

function setup() {
  const calls = [];
  const sockets = [];
  const server = createMcpServer({
    baseUrl: 'https://example.test:2006',
    env: { JINGLEI_SESSION_FILE: `${require('node:os').tmpdir()}/jinglei-mcp-unit-${process.pid}-${Math.random().toString(36).slice(2)}.json` },
    fetchImpl: fakeFetch(calls),
    WebSocketCtor: fakeWebSocketFactory(sockets),
  });
  return { server, calls, sockets };
}

async function request(server, method, params) {
  return server.handleMessage({ jsonrpc: '2.0', id: 1, method, params });
}

test('MCP initialize / tools/list / ping 协议正确', async () => {
  const { server } = setup();
  const init = await request(server, 'initialize', { protocolVersion: '2025-06-18' });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(init.result.capabilities.tools.listChanged, false);
  const listed = await request(server, 'tools/list');
  assert.ok(listed.result.tools.length >= 12);
  assert.ok(listed.result.tools.some((t) => t.name === 'jinglei_send_message'));
  assert.ok(listed.result.tools.some((t) => t.name === 'jinglei_approve_action'));
  assert.deepEqual((await request(server, 'ping')).result, {});
  assert.equal((await request(server, 'not/a/method', {})).error.code, -32601);
});

test('在线登录后再通过 WS 收发消息', async () => {
  const { server, calls, sockets } = setup();
  const login = await request(server, 'tools/call', {
    name: 'jinglei_login', arguments: { account: '13900000001', password: 'secret' },
  });
  assert.equal(login.result.isError, undefined);
  assert.equal(server.state.token, 'test-session-token');
  const loginCall = calls.find((c) => c.url.includes('/api/auth/login'));
  assert.deepEqual(JSON.parse(loginCall.options.body), { account: '13900000001', password: 'secret' });
  assert.ok(!JSON.stringify(login.result).includes('secret'), '密码不得出现在回执里');

  const sent = await request(server, 'tools/call', {
    name: 'jinglei_send_message', arguments: { toUserId: 3, text: '你好' },
  });
  assert.equal(sent.result.isError, undefined);
  const payload = JSON.parse(sent.result.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(sockets[0].sent[0].type, 'dm-send');
  assert.equal(sockets[0].sent[0].toUserId, 3);
  assert.equal(sockets[0].sent[0].content, '你好');
  assert.match(sockets[0].url, /st=test-session-token/);
});

test('未登录时工具调用返回结构化错误而不是崩溃', async () => {
  const { server } = setup();
  const result = await request(server, 'tools/call', {
    name: 'jinglei_list_conversations', arguments: {},
  });
  assert.equal(result.result.isError, true);
  assert.match(result.result.content[0].text, /尚未认证/);
});

test('通讯录与审批工具走正确接口', async () => {
  const { server, calls } = setup();
  server.state.token = 'existing-token';
  const contacts = await request(server, 'tools/call', { name: 'jinglei_list_contacts', arguments: {} });
  assert.match(contacts.result.content[0].text, /张三/);
  await request(server, 'tools/call', {
    name: 'jinglei_approve_action', arguments: { approvalId: 'a1', decision: 'approve' },
  });
  const approval = calls.find((c) => c.url.includes('/api/agents/approvals/a1/decide'));
  assert.equal(approval.options.method, 'POST');
  assert.deepEqual(JSON.parse(approval.options.body), { decision: 'approve' });
});

test('WS 地址由 HTTP 地址推导并带上会话令牌', () => {
  assert.equal(
    wsUrlOf('https://trimdata.cn:2006/', 'tok', 'fixed-key'),
    'wss://trimdata.cn:2006/ws?k=fixed-key&st=tok',
  );
  assert.ok(TOOLS.some((t) => t.name === 'jinglei_send_file'));
});
