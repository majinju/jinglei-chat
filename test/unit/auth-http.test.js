'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig } = require('../../lib/config');
const { createApp } = require('../../server');

function start(t, extraEnv = {}) {
  const config = loadConfig({ NODE_ENV: 'development', AUTH_ENABLED: '1', DEMO_SHOW_CODE: 'true', ...extraEnv });
  // 注入内存 db 与假 mailer，避免触碰真实 SMTP / 落盘
  const { createDb, migrate, closeDb } = require('../../lib/db');
  const db = createDb({ dataDir: ':memory:' });
  migrate(db);
  config.__db = db;
  config.__mailer = { sendCode: async () => ({ skipped: true }) };
  const app = createApp({ config, onLog: () => {} });
  t.after(async () => { await app.close(); closeDb(db); });
  return new Promise((resolve) => {
    app.server.listen(0, '127.0.0.1', () => resolve({ app, port: app.server.address().port, config }));
  });
}

async function api(port, path, body, cookie) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body ? 'POST' : 'GET',
    headers,
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json, cookie: res.headers.get('set-cookie') };
}

test('auth-http: /api/config 白名单不含敏感项，演示模式可见', async (t) => {
  const { port } = await start(t, { SMTP_PASS: 'TOP_SECRET', SESSION_SECRET: 'SECRET_X' });
  const r = await api(port, '/api/config');
  assert.equal(r.status, 200);
  assert.equal(r.json.demoShowCode, true);
  assert.equal(r.json.allowSignup, true);
  assert.equal(JSON.stringify(r.json).includes('TOP_SECRET'), false);
  assert.equal(JSON.stringify(r.json).includes('SECRET_X'), false);
});

test('auth-http: 注册→me→登出→me 全链路', async (t) => {
  const { port } = await start(t);
  const codeRes = await api(port, '/api/auth/send-code', { email: 'http@example.com' });
  assert.equal(codeRes.status, 200);
  const code = codeRes.json.devCode;
  assert.match(code, /^\d{6}$/);
  const reg = await api(port, '/api/auth/register', {
    phone: '13900000001', email: 'http@example.com', name: 'HTTP测试', password: 'pass1234', code,
  });
  assert.equal(reg.status, 200);
  assert.equal(reg.json.user.phone, '13900000001');
  assert.ok(reg.cookie && /session=/.test(reg.cookie));
  assert.match(reg.cookie, /HttpOnly/);
  const cookie = reg.cookie.split(';')[0];
  const me = await api(port, '/api/me', null, cookie);
  assert.equal(me.status, 200);
  assert.equal(me.json.user.name, 'HTTP测试');
  const logout = await api(port, '/api/auth/logout', {}, cookie);
  assert.equal(logout.status, 200);
  const me2 = await api(port, '/api/me', null, cookie);
  assert.equal(me2.status, 401);
});

test('auth-http: 手机号和邮箱都能登录，错密码 401', async (t) => {
  const { port } = await start(t);
  const codeRes = await api(port, '/api/auth/send-code', { email: 'login@example.com' });
  const reg = await api(port, '/api/auth/register', {
    phone: '13900000002', email: 'login@example.com', name: '登录测试', password: 'pass1234', code: codeRes.json.devCode,
  });
  assert.equal(reg.status, 200);
  const byPhone = await api(port, '/api/auth/login', { account: '13900000002', password: 'pass1234' });
  const byEmail = await api(port, '/api/auth/login', { account: 'login@example.com', password: 'pass1234' });
  assert.equal(byPhone.status, 200);
  assert.equal(byEmail.status, 200);
  assert.equal(byPhone.json.user.id, byEmail.json.user.id);
  const bad = await api(port, '/api/auth/login', { account: 'login@example.com', password: 'wrong' });
  assert.equal(bad.status, 401);
});

test('auth-http: 未登录 /api/me 返回 401', async (t) => {
  const { port } = await start(t);
  assert.equal((await api(port, '/api/me')).status, 401);
});

test('auth-http: AUTH_ENABLED=0 时门禁关闭（开发/测试兼容）', async (t) => {
  const { port } = await start(t, { AUTH_ENABLED: '0' });
  const me = await api(port, '/api/me');
  assert.equal(me.status, 200);
  assert.equal(me.json.authEnabled, false);
});
