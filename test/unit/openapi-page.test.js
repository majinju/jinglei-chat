'use strict';

/**
 * 对接规范页（/openapi.html）的可见性
 * ------------------------------------------------------------------
 * 这份文档是对第三方的承诺：给普通客服看只会更困惑，也不能让它变成
 * 「谁都能直接敲地址就看」的公开页。入口隐藏在前端，门禁必须在服务端。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig } = require('../../lib/config');
const { createApp } = require('../../server');

function start(t, extraEnv = {}) {
  const config = loadConfig({
    NODE_ENV: 'development',
    AUTH_ENABLED: '1',
    DEMO_SHOW_CODE: 'true',
    SEED_PHONE: '13800000000',
    SEED_PASSWORD: 'Aa12345678#',
    ...extraEnv,
  });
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

async function call(port, path, body, cookie) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body ? 'POST' : 'GET',
    headers,
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  const text = await res.text();
  return { status: res.status, text, cookie: res.headers.get('set-cookie'), location: res.headers.get('location') };
}

test('对接规范页：未登录跳登录、普通客服 403、管理员 200', async (t) => {
  const { port } = await start(t);

  // 未登录：不能直接把页面内容给出去
  const anon = await call(port, '/openapi.html');
  assert.equal(anon.status, 302, '未登录应跳转，而不是返回文档');
  assert.equal(anon.location, '/');
  assert.doesNotMatch(anon.text, /客服对接规范/, '未登录不得看到正文');

  // 普通客服（注册即普通用户）
  const code = (await call(port, '/api/auth/send-code', { email: 'staff@example.com' })).text;
  const devCode = JSON.parse(code).devCode;
  const reg = await call(port, '/api/auth/register', {
    phone: '13900000009', email: 'staff@example.com', name: '普通客服', password: 'pass1234', code: devCode,
  });
  assert.equal(reg.status, 200);
  const staffCookie = reg.cookie.split(';')[0];
  const staff = await call(port, '/openapi.html', null, staffCookie);
  assert.equal(staff.status, 403, '普通客服不能看对接规范');
  assert.match(staff.text, /仅管理员/, '要说明为什么看不到');

  // 管理员
  const adminLogin = await call(port, '/api/auth/login', { account: '13800000000', password: 'Aa12345678#' });
  assert.equal(adminLogin.status, 200, '种子管理员应能登录');
  const adminCookie = adminLogin.cookie.split(';')[0];
  const admin = await call(port, '/openapi.html', null, adminCookie);
  assert.equal(admin.status, 200);
  assert.match(admin.text, /客服对接规范/);
});

test('对接规范页：关掉鉴权（开发模式）时不拦，方便本地看文档', async (t) => {
  const { port } = await start(t, { AUTH_ENABLED: '0' });
  const res = await call(port, '/openapi.html');
  assert.equal(res.status, 200);
  assert.match(res.text, /客服对接规范/);
});

test('服务单位清单是管理视图：普通客服不能全量拉取', async (t) => {
  const { port } = await start(t);
  const devCode = JSON.parse((await call(port, '/api/auth/send-code', { email: 'staff2@example.com' })).text).devCode;
  const reg = await call(port, '/api/auth/register', {
    phone: '13900000010', email: 'staff2@example.com', name: '客服', password: 'pass1234', code: devCode,
  });
  const staffCookie = reg.cookie.split(';')[0];
  const denied = await call(port, '/api/duty/units', null, staffCookie);
  assert.equal(denied.status, 403, '普通客服不该看到全部服务单位');

  const admin = await call(port, '/api/auth/login', { account: '13800000000', password: 'Aa12345678#' });
  const ok = await call(port, '/api/duty/units', null, admin.cookie.split(';')[0]);
  assert.equal(ok.status, 200);
  assert.ok(JSON.parse(ok.text).total >= 1, '新库应有默认服务单位（flag=default）');
});

test('默认服务单位：空库播种 flag=default，与网关默认 DUTY_FLAG 对齐', async (t) => {
  const { port } = await start(t);
  const admin = await call(port, '/api/auth/login', { account: '13800000000', password: 'Aa12345678#' });
  const res = await call(port, '/api/duty/units', null, admin.cookie.split(';')[0]);
  const body = JSON.parse(res.text);
  const flags = body.units.map((u) => u.flag);
  assert.deepEqual(flags, ['default'], '新库只应有一个默认单位，且名为 default');
});
