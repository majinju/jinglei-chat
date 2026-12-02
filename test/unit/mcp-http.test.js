'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHttpMcpServer } = require('../../mcp/http-server');

function fakeFetch(url, options = {}) {
  const target = String(url);
  if (target.includes('/api/auth/login')) {
    const body = JSON.parse(options.body || '{}');
    if (body.password !== '123456') {
      return Promise.resolve(new Response(JSON.stringify({ error: '密码错误' }), {
        status: 401, headers: { 'Content-Type': 'application/json' },
      }));
    }
    return Promise.resolve(new Response(JSON.stringify({
      sessionToken: 'test-session-token', user: { id: 206, name: '验收测试' },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  if (target.includes('/api/me')) {
    return Promise.resolve(new Response(JSON.stringify({
      sessionToken: 'test-session-token', user: { id: 206, name: '验收测试' },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  return Promise.resolve(new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } }));
}

async function rpc(base, headers, msg) {
  const response = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', ...headers },
    body: JSON.stringify(msg),
  });
  return { response, body: await response.json() };
}

function textOf(result) {
  return JSON.parse(result.content[0].text);
}

test('HTTP MCP：初始化 → 浏览器认证 → 以该用户身份查询状态', async (t) => {
  const instance = createHttpMcpServer({ port: 0, host: '127.0.0.1', fetchImpl: fakeFetch });
  const addr = await instance.start();
  t.after(() => instance.close());
  const base = `http://127.0.0.1:${instance.server.address().port}`;

  const init = await rpc(base, {}, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(init.response.status, 200);
  assert.equal(init.body.result.serverInfo.name, 'jinglei-chat-mcp');
  const sessionHeader = { 'Mcp-Session-Id': init.response.headers.get('mcp-session-id') };
  assert.ok(sessionHeader['Mcp-Session-Id']);

  const listed = await rpc(base, sessionHeader, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const names = listed.body.result.tools.map((tool) => tool.name);
  assert.ok(names.includes('jinglei_auth_start'));
  assert.ok(names.includes('jinglei_send_image'));

  const started = await rpc(base, sessionHeader, {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'jinglei_auth_start', arguments: {} },
  });
  const challenge = textOf(started.body.result);
  assert.match(challenge.authUrl, /\/auth\?state=/);

  const callback = await fetch(`${base}/auth/callback`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ state: challenge.state, account: '13900000001', password: 'wrong' }),
  });
  assert.equal(callback.status, 400, '错误密码必须被拒绝');

  const ok = await fetch(`${base}/auth/callback`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ state: challenge.state, account: '13900000001', password: '123456' }),
  });
  assert.equal(ok.status, 200);

  const waited = await rpc(base, sessionHeader, {
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'jinglei_auth_wait', arguments: { state: challenge.state } },
  });
  assert.equal(textOf(waited.body.result).authenticated, true);

  const status = await rpc(base, sessionHeader, {
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'jinglei_auth_status', arguments: {} },
  });
  assert.equal(textOf(status.body.result).user.id, 206);

  const again = await rpc(base, sessionHeader, {
    jsonrpc: '2.0', id: 6, method: 'tools/call',
    params: { name: 'jinglei_auth_wait', arguments: { state: challenge.state } },
  });
  assert.equal(textOf(again.body.result).status, 'unknown', '认证 state 必须一次性消费');
  assert.equal(addr.url.startsWith('http://127.0.0.1:'), true);
});
