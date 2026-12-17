'use strict';

/**
 * P29 值守/客服呼叫链路（WebSocket 端到端，本地真实 HTTP + WS）
 * ------------------------------------------------------------------
 * 覆盖：网关账号凭票据建立会话 → 发 duty-call → 服务端按标志/在岗状态路由 →
 * 坐席终端收到 incoming、呼叫方收到 calling。这条链路此前只有浏览器手工验证，
 * 一旦合并后回归就很难发现，因此固化成自动化用例。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const KEY = 'duty-flow-key-0123456789abcdef';

function waitMsg(ws, type, timeout = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`等待 ${type} 超时`)), timeout);
    const onMsg = (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg.type === type) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(msg);
      }
    };
    ws.on('message', onMsg);
  });
}

test('值守呼叫链路：网关账号 duty-call → 坐席 incoming', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jinglei-chat-dutyflow-'));
  process.env.DATA_DIR = dataDir;
  process.env.DUTY_PROVISION_SECRET = KEY;
  t.after(() => {
    delete process.env.DATA_DIR;
    delete process.env.DUTY_PROVISION_SECRET;
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  // 先在同一数据目录种管理员，再启动应用（createApp 不负责播种）
  const {
    createDb, migrate, seedAdmin, seedSystemAccount, closeDb,
  } = require('../../lib/db');
  const seedDb = createDb({ dataDir });
  migrate(seedDb);
  await seedAdmin(seedDb, {
    phone: '13800000000', email: 'admin@example.com', name: '管理员', password: 'Aa12345678#',
  });
  await seedSystemAccount(seedDb, {});
  await closeDb(seedDb);

  const { createApp } = require('../../server');
  const app = createApp({});
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => app.close());
  const { port } = app.server.address();
  const base = `http://127.0.0.1:${port}`;

  // 管理员登录（seedAdmin 默认账号）
  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account: '13800000000', password: 'Aa12345678#' }),
  });
  assert.equal(login.status, 200, '管理员登录应成功');
  const loginBody = await login.json();
  const adminId = loginBody.user?.id || 1;
  const adminCookie = (login.headers.getSetCookie?.() || []).join('; ').split(';')[0];
  assert.ok(adminCookie.startsWith('session='), '应拿到管理员会话');

  // 三层：取第一个服务单位 → 它的默认坐席
  const units = await (await fetch(`${base}/api/duty/units`, { headers: { Cookie: adminCookie } })).json();
  assert.ok(units.units?.length, '应有种子服务单位');
  const flag = units.units[0].flag;
  const unit = await (await fetch(`${base}/api/duty/unit?unit=${encodeURIComponent(flag)}`, {
    headers: { Cookie: adminCookie },
  })).json();
  const seat = unit.defaultSeat || 'default';

  // 客服人员加入坐席并上岗
  const member = await fetch(`${base}/api/duty/agent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({ unit: flag, seat, userId: adminId }),
  });
  assert.equal(member.status, 200, '加入坐席应成功');
  const dutyOn = await fetch(`${base}/api/duty/duty-status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({ unit: flag, onDuty: true }),
  });
  assert.equal(dutyOn.status, 200, '上岗应成功');

  // 坐席终端先上线——换票前的路由预检要求「现在真的有人能接」
  const agentWs = new WebSocket(`ws://127.0.0.1:${port}/ws?k=agent-p30`, { headers: { Cookie: adminCookie } });
  await waitMsg(agentWs, 'welcome');
  t.after(() => agentWs.close());

  // 网关账号：登记 → 票据（此时应通过预检）→ 会话令牌
  const account = `FLOW-GW-${Date.now()}`;
  const reg = await fetch(`${base}/api/open/v1/account`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': KEY },
    body: JSON.stringify({ account, name: '链路测试网关', gateway: true }),
  });
  assert.equal(reg.status, 200);
  const tkRes = await fetch(`${base}/api/open/v1/ticket`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': KEY },
    body: JSON.stringify({ account, flag }),
  });
  assert.equal(tkRes.status, 200, '有人在线时应取到票据');
  const tk = await tkRes.json();
  assert.ok(tk.ticket, '应取到票据');
  const ex = await (await fetch(`${base}/api/duty/gateway/exchange`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ticket: tk.ticket }),
  })).json();
  assert.ok(ex.session, '兑换应返回会话令牌');

  // 网关终端用令牌上线（跨站 iframe 场景）
  const callerWs = new WebSocket(`ws://127.0.0.1:${port}/ws?k=gw-p30&st=${encodeURIComponent(ex.session)}`);
  await waitMsg(callerWs, 'welcome');
  t.after(() => callerWs.close());

  const agentIncoming = waitMsg(agentWs, 'incoming', 8000);
  const callerCalling = waitMsg(callerWs, 'calling', 8000);
  callerWs.send(JSON.stringify({ type: 'duty-call', flag }));

  const [incoming, calling] = await Promise.all([agentIncoming, callerCalling]);
  assert.ok(incoming.from, '坐席应收到来自网关终端的来电');
  assert.equal(incoming.dutyFlag, flag, '来电应带上服务标志');
  assert.ok(calling.callId && incoming.callId, '双方应共享同一个 callId');
});
