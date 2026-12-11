'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHttpMcpServer } = require('../../integrations/mcp/http-server');

function freshEnv() {
  const file = path.join(os.tmpdir(), `jinglei-mcp-test-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
  return { ...process.env, JINGLEI_SESSION_FILE: file };
}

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
  const env = freshEnv();
  t.after(() => fs.rmSync(env.JINGLEI_SESSION_FILE, { force: true }));
  const instance = createHttpMcpServer({ port: 0, host: '127.0.0.1', fetchImpl: fakeFetch, env });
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
  assert.equal(textOf(again.body.result).authenticated, true, '重复轮询同一 state 必须仍返回已认证');
  assert.equal(addr.url.startsWith('http://127.0.0.1:'), true);
});

test('HTTP MCP：认证回调即时注入已存在的会话，无需每个操作重新登录', async (t) => {
  const env = freshEnv();
  t.after(() => fs.rmSync(env.JINGLEI_SESSION_FILE, { force: true }));
  const instance = createHttpMcpServer({ port: 0, host: '127.0.0.1', fetchImpl: fakeFetch, env });
  const addr = await instance.start();
  t.after(() => instance.close());
  const base = `http://127.0.0.1:${instance.server.address().port}`;

  const init = await rpc(base, {}, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  const header = { 'Mcp-Session-Id': init.response.headers.get('mcp-session-id') };

  const started = await rpc(base, header, {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'jinglei_auth_start', arguments: {} },
  });
  const challenge = textOf(started.body.result);
  await fetch(`${base}/auth/callback`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ state: challenge.state, account: '13900000001', password: '123456' }),
  });

  const status = await rpc(base, header, {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'jinglei_auth_status', arguments: {} },
  });
  assert.equal(textOf(status.body.result).authenticated, true, '回调后旧会话应立即生效');
  assert.equal(textOf(status.body.result).user.id, 206);
});

test('HTTP MCP：反代子路径下认证页回调地址自动带前缀', async (t) => {
  const instance = createHttpMcpServer({
    port: 0, host: '127.0.0.1', fetchImpl: fakeFetch, env: freshEnv(),
    publicBaseUrl: 'https://trimdata.cn:2006/jinglei-mcp',
  });
  const addr = await instance.start();
  t.after(async () => { await instance.close(); });
  const res = await fetch(`${addr.url}/auth?state=abc`);
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.match(html, /fetch\("\/jinglei-mcp\/auth\/callback"/);
});
