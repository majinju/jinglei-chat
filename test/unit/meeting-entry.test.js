'use strict';

/**
 * 网关「会议」入口票据链路（本地真实 HTTP）
 * ------------------------------------------------------------------
 * 大屏点「会议」时，网关调 /api/open/v1/ticket 带 standby:true 签票——
 * 语义是「只登录、不预检坐席在线」，因为会议是培训/开会的非核心功能，
 * 不该被「当前没有值守人员在线」挡住。这里用真实服务验证：
 * 在没有任何坐席上线/上岗的情况下，会议票仍能签发并兑换成有效会话。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const KEY = 'meeting-entry-key-0123456789abcdef';

test('会议入口：standby 票不预检坐席在线，签票兑换成可用会话', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jinglei-chat-meeting-'));
  process.env.DATA_DIR = dataDir;
  process.env.DUTY_PROVISION_SECRET = KEY;
  t.after(() => {
    delete process.env.DATA_DIR;
    delete process.env.DUTY_PROVISION_SECRET;
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  // 种管理员 + 系统账号（不启用任何坐席、不上岗、不上线）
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
  const base = `http://127.0.0.1:${app.server.address().port}`;

  // 登记网关账号
  const account = `MEET-GW-${Date.now()}`;
  const reg = await fetch(`${base}/api/open/v1/account`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': KEY },
    body: JSON.stringify({ account, name: '会议测试网关', gateway: true }),
  });
  assert.equal(reg.status, 200, '网关账号登记应成功');

  // 对照：不带 standby 的普通票会因「没人在线」被预检拒绝
  const precheck = await fetch(`${base}/api/open/v1/ticket`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': KEY },
    body: JSON.stringify({ account, flag: 'default' }),
  });
  assert.equal(precheck.status, 409, '无人在线时普通值守票应被预检拒绝');
  const preBody = await precheck.json();
  assert.equal(preBody.error, 'NO_ONLINE_AGENT');

  // 会议票：standby:true 跳过预检，无人在线也能签发
  const meet = await fetch(`${base}/api/open/v1/ticket`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': KEY },
    body: JSON.stringify({ account, flag: 'default', standby: true }),
  });
  assert.equal(meet.status, 200, '会议票必须不受「坐席是否在线」限制');
  const ticket = await meet.json();
  assert.ok(ticket.ticket, '应签发登录票据');

  // 票据可兑换成会话令牌（浏览器据此自动登录）
  const ex = await fetch(`${base}/api/duty/gateway/exchange`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ticket: ticket.ticket }),
  });
  assert.equal(ex.status, 200, '票据兑换应成功');
  const exBody = await ex.json();
  assert.ok(exBody.session, '兑换应返回会话令牌，供完整首页自动登录');

  // 兑换出的会话确实能访问需要登录的接口
  const me = await fetch(`${base}/api/me`, {
    headers: { Cookie: `session=${exBody.session}` },
  });
  assert.equal(me.status, 200, '兑换出的会话必须可用于完整首页');
  const meBody = await me.json();
  assert.ok(meBody.user, '应返回登录用户');
  assert.equal(meBody.user.accountType, 4, '登录身份应是网关账号');
  assert.equal(meBody.user.phone, account, '登录账号应与票据账号一致');
});
