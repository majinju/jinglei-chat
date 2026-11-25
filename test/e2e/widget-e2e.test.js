'use strict';

/**
 * 轻量通话组件页（/widget.html）端到端
 * ------------------------------------------------------------------
 * 覆盖集成方完整链路：网关后台签票 → 父页面嵌 iframe → 票据兑换 →
 * 来源绑定下发 → WS 连接 → cs-call-state 回报父窗口。
 * 浏览器不可用时（无 Chrome）自动跳过，不影响其他 e2e。
 */

const fs = require('node:fs');
const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { loadConfig } = require('../../lib/config');
const { createApp } = require('../../server');
const { createDb, migrate, closeDb, seedAdmin, seedSystemAccount } = require('../../lib/db');

function findChrome() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  return [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium',
  ].find((p) => fs.existsSync(p));
}

const chromePath = findChrome();
let browser;

before(async () => {
  if (!chromePath) return;
  browser = await chromium.launch({
    executablePath: chromePath, headless: true,
    args: [
      '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required', '--no-sandbox',
    ],
  });
});

after(async () => { if (browser) await browser.close(); });

test('签票 → iframe 兑换 → WS 连接 → 状态回报父窗口', async (t) => {
  if (!chromePath) return t.skip('未找到 Chrome，跳过浏览器端到端');

  const config = loadConfig({
    NODE_ENV: 'development', AUTH_ENABLED: '1', DEMO_SHOW_CODE: 'false',
    SEED_PHONE: '13800000000', SEED_PASSWORD: 'Aa12345678#',
    DUTY_PROVISION_SECRET: 'e2e-secret-0123456789abcdef',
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

  const ticketRes = await fetch(`${base}/api/duty/gateway/ticket`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-duty-token': 'e2e-secret-0123456789abcdef' },
    body: JSON.stringify({ account: 'GW-E2E-001', flag: 'default', parentOrigin: base, standby: true }),
  });
  assert.equal(ticketRes.status, 200);
  const { ticket } = await ticketRes.json();

  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => {
    const f = document.createElement('iframe');
    f.id = 'testFrame';
    document.body.appendChild(f);
  });
  await page.evaluate((url) => { document.getElementById('testFrame').src = url; },
    `${base}/widget.html?ticket=${ticket}&widget=1&stay=1`);
  await page.waitForTimeout(4000);

  const frame = page.frames().find((f) => f.url().includes('/widget.html'));
  assert.ok(frame, 'iframe 未加载专用页');
  const state = await frame.evaluate(() => ({
    widgetFlag: document.documentElement.dataset.widget,
    hasClient: Boolean(window.__voiceClient),
    wsReady: window.__voiceClient?.ws?.readyState === 1,
    callState: window.__voiceClient?.state,
    parentOrigins: window.__widgetParentOrigins,
  }));
  assert.equal(state.widgetFlag, 'call');
  assert.equal(state.hasClient, true);
  assert.equal(state.wsReady, true);
  assert.equal(state.callState, 'idle');
  assert.ok(state.parentOrigins?.includes(base), '父窗口 origin 应随票据下发');

  await page.evaluate(() => {
    window.__states = [];
    window.addEventListener('message', (e) => {
      if (e.data?.type === 'cs-call-state') window.__states.push(e.data.state);
    });
  });
  await frame.evaluate(() => window.__voiceClient._reportWidgetState('connected', { durationSec: 3 }));
  await page.waitForTimeout(500);
  const states = await page.evaluate(() => window.__states);
  assert.ok(states.includes('connected'), '父窗口应收到 connected 状态回报');
  assert.deepEqual(errors, [], '页面不应有 JS 错误');

  await context.close();
});
