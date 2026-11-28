'use strict';

/**
 * 网关「会议」入口浏览器端到端
 * ------------------------------------------------------------------
 * 模拟大屏点「会议」后的落地页：/?ticket=<票据>&from=gateway&app=meet
 *   &mtab=join&back=<大屏地址>
 * 验证：票据自动登录 → 进入会议应用「加入会议」标签 →
 * 左侧一级菜单出现「返回大屏」→ 点击跳回大屏地址。
 */

const fs = require('node:fs');
const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { loadConfig } = require('../../lib/config');
const { createApp } = require('../../server');
const { createDb, migrate, closeDb, seedAdmin, seedSystemAccount } = require('../../lib/db');

const KEY = 'gateway-entry-e2e-secret-012345';

function findChrome() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  return [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium',
  ].find((p) => fs.existsSync(p));
}
const chromePath = findChrome();
let browser;

before(async () => {
  if (!chromePath) return;
  browser = await chromium.launch({
    executablePath: chromePath, headless: true,
    args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  });
});
after(async () => { if (browser) await browser.close(); });

test('会议入口：自动登录 → 加入会议标签 → 返回大屏按钮', async (t) => {
  if (!chromePath) return t.skip('未找到 Chrome，跳过浏览器端到端');

  const config = loadConfig({
    NODE_ENV: 'development', AUTH_ENABLED: '1', DEMO_SHOW_CODE: 'false',
    SEED_PHONE: '13800000000', SEED_PASSWORD: 'Aa12345678#',
    DUTY_PROVISION_SECRET: KEY,
  });
  const db = createDb({ dataDir: ':memory:' });
  migrate(db);
  await seedAdmin(db, { phone: '13800000000', email: 'admin@example.com', name: '管理员', password: 'Aa12345678#' });
  await seedSystemAccount(db, {});
  config.__db = db;
  config.__mailer = { sendCode: async () => ({ ok: true }) };
  const app = createApp({ config, onLog: () => {} });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  t.after(async () => { await app.close(); closeDb(db); });
  const base = `http://127.0.0.1:${app.server.address().port}`;

  // 登记网关账号 → 签 standby 票（不做在线预检）
  const account = `E2E-MEET-GW-${Date.now()}`;
  await fetch(`${base}/api/open/v1/account`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': KEY },
    body: JSON.stringify({ account, name: '会议入口测试网关', gateway: true }),
  });
  const tk = await (await fetch(`${base}/api/open/v1/ticket`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': KEY },
    body: JSON.stringify({ account, flag: 'default', standby: true }),
  })).json();
  assert.ok(tk.ticket, '应签到会议票');

  const ctx = await browser.newContext();
  t.after(() => ctx.close());
  const page = await ctx.newPage();
  const back = `${base}/alarm.html?kiosk=1`;
  const entry = `${base}/?ticket=${tk.ticket}&from=gateway&app=meet&mtab=join&back=${encodeURIComponent(back)}`;
  await page.goto(entry, { waitUntil: 'domcontentloaded' });

  // 自动登录：不应停在登录页
  await page.waitForFunction(() => !document.getElementById('authPage') ||
    document.getElementById('authPage').classList.contains('hidden'), { timeout: 8000 });
  const authHidden = await page.$eval('#authPage', (el) => el.classList.contains('hidden'));
  assert.ok(authHidden, '票据应自动登录，不显示登录页');

  // 会议应用 + 加入会议标签
  await page.waitForFunction(() => document.querySelector('.meet-tab.active')?.dataset.mtab === 'join', { timeout: 8000 });
  const activeTab = await page.$eval('.meet-tab.active', (el) => el.dataset.mtab);
  assert.equal(activeTab, 'join', '默认落在「加入会议」标签');
  const joinVisible = await page.$eval('#meetTabJoin', (el) => !el.classList.contains('hidden'));
  assert.ok(joinVisible, '加入会议面板应可见');
  const meetVisible = await page.$eval('#viewMeet', (el) => !el.classList.contains('hidden'));
  assert.ok(meetVisible, '会议应用视图应打开');

  // 返回大屏按钮：仅网关入口显示
  const backVisible = await page.$eval('#navBackToScreen', (el) => !el.classList.contains('hidden'));
  assert.ok(backVisible, '网关入口应显示「返回大屏」按钮');

  // 点击返回 → 跳回大屏地址（这里用一个本地可达的占位页验证导航）
  await Promise.all([
    page.waitForURL((u) => u.pathname === '/alarm.html', { timeout: 8000 }).catch(() => {}),
    page.click('#navBackToScreen'),
  ]);
  const finalUrl = page.url();
  assert.match(finalUrl, /alarm\.html/, '点击「返回大屏」应跳回大屏地址');
});
