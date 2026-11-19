'use strict';

/**
 * P6c 视觉自检：真实浏览器截图（独立内存库，不污染开发数据）
 *
 * 覆盖用户本轮反馈：
 *   1) 好友申请方向（发起方=等待对方同意 / 接收方=请求加你为好友 + 同意）
 *   2) 提示条在蓝色/浅色主题的可见性
 *   3) 移动端入会后的会议界面
 *   4) 设置面板默认只读
 *
 * 用法：node test/p6c-visual.js  → 截图输出 test-artifacts/p6c/
 */
const fs = require('node:fs');
const { chromium } = require('playwright-core');
const { loadConfig } = require('../lib/config');
const { createApp } = require('../server');
const { createDb, migrate, closeDb, createUser, sendFriendRequest } = require('../lib/db');

function findChrome() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  return [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].find((p) => fs.existsSync(p));
}

const OUT = 'test-artifacts/p6c';

(async () => {
  const chromePath = findChrome();
  if (!chromePath) {
    console.error('未找到 Chrome');
    process.exit(1);
  }
  fs.mkdirSync(OUT, { recursive: true });

  const config = loadConfig({ NODE_ENV: 'development', AUTH_ENABLED: '1', DEMO_SHOW_CODE: 'true' });
  const db = createDb({ dataDir: ':memory:' });
  migrate(db);
  config.__db = db;
  config.__mailer = { sendCode: async () => ({ skipped: true }) };
  const app = createApp({ config, onLog: () => {} });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;

  const A = createUser(db, { phone: '13911110001', email: 'a@demo.cn', name: '静雷', passwordHash: 'H' });
  const B = createUser(db, { phone: '13911110002', email: 'b@demo.cn', name: '管理员', passwordHash: 'H' });
  sendFriendRequest(db, A.id, B.id); // 静雷 申请 管理员

  const browser = await chromium.launch({ executablePath: chromePath, args: ['--no-sandbox'] });

  async function open(user, opts = {}) {
    const ctx = await browser.newContext({
      viewport: opts.viewport || { width: 1440, height: 900 },
      permissions: ['microphone', 'camera'],
    });
    await ctx.addCookies([{ name: 'session', value: app.auth.issueSession(user.id), url: base }]);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
    await page.goto(base);
    await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 15000 });
    return { ctx, page, errors };
  }

  const results = [];
  const check = (name, ok, extra = '') => {
    results.push({ name, ok, extra });
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
  };

  try {
    // ---------- 发起方视角（静雷） ----------
    const a = await open(A);
    await a.page.locator('#navContacts').click();
    await a.page.waitForTimeout(600);
    await a.page.screenshot({ path: `${OUT}/01-sender-contacts.png` });
    const senderPending = await a.page.locator('#pendingList').textContent().catch(() => '');
    check('发起方显示「等待对方同意」', /等待对方同意/.test(senderPending), senderPending.trim().slice(0, 40));
    check('发起方无同意按钮', (await a.page.locator('#pendingList [data-accept-friend]').count()) === 0);
    check('发起方徽标不计数', await a.page.locator('#navContactsBadge').evaluate((n) => n.classList.contains('hidden')));

    // ---------- 接收方视角（管理员） ----------
    const b = await open(B);
    await b.page.locator('#navContacts').click();
    await b.page.waitForFunction(() => document.querySelectorAll('#pendingList [data-accept-friend]').length === 1, null, { timeout: 10000 });
    await b.page.screenshot({ path: `${OUT}/02-receiver-contacts.png` });
    const recvPending = await b.page.locator('#pendingList').textContent();
    check('接收方显示「请求加你为好友」', /请求加你为好友/.test(recvPending));
    check('接收方徽标 = 1', (await b.page.locator('#navContactsBadge').textContent()).trim() === '1');

    // 点同意 → 立即有反馈
    await b.page.locator('#pendingList [data-accept-friend]').click();
    await b.page.waitForFunction(() => document.querySelectorAll('#pendingList [data-accept-friend]').length === 0, null, { timeout: 10000 });
    await b.page.waitForTimeout(500);
    await b.page.screenshot({ path: `${OUT}/03-after-accept.png` });
    check('同意后待处理区收起', await b.page.locator('#pendingBox').evaluate((n) => n.classList.contains('hidden')));
    check('同意后好友出现在列表', (await b.page.locator(`[data-dm="${A.id}"]`).count()) === 1);
    await a.page.waitForFunction((id) => Boolean(document.querySelector(`[data-dm="${id}"]`)), B.id, { timeout: 10000 });
    check('发起方收到通过并出现好友', true);

    // ---------- 提示条（三主题对比度） ----------
    for (const [theme, file] of [['', '04-toast-blue.png'], ['light', '05-toast-light.png'], ['graphite', '06-toast-graphite.png']]) {
      await b.page.evaluate((t) => window.Theme.apply(t), theme);
      await b.page.evaluate(() => {
        const el = document.getElementById('toast');
        el.textContent = '管理员 已同意你的好友申请';
        el.classList.remove('hidden');
      });
      await b.page.waitForTimeout(200);
      await b.page.screenshot({ path: `${OUT}/${file}`, clip: { x: 380, y: 760, width: 680, height: 130 } });
      const ratio = await b.page.evaluate(() => {
        const cs = getComputedStyle(document.getElementById('toast'));
        const parse = (c) => (c.match(/\d+(\.\d+)?/g) || []).slice(0, 3).map(Number);
        const lum = ([r, g, bl]) => {
          const f = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
          return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(bl);
        };
        const l1 = lum(parse(cs.color)); const l2 = lum(parse(cs.backgroundColor));
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      });
      check(`提示条对比度 ${theme || 'blue'}`, ratio >= 4.5, ratio.toFixed(2));
      await b.page.evaluate(() => document.getElementById('toast').classList.add('hidden'));
    }
    await b.page.evaluate(() => window.Theme.apply(''));

    // ---------- 设置面板只读 ----------
    await b.page.locator('#authUserInfo').click();
    await b.page.waitForSelector('#settingsModal:not(.hidden)', { timeout: 5000 });
    await b.page.waitForTimeout(300);
    await b.page.screenshot({ path: `${OUT}/07-settings-readonly.png` });
    check('设置默认只读（无输入框）', !(await b.page.locator('#settingsNameEditor').isVisible()));
    check('设置未抢焦点', (await b.page.evaluate(() => document.activeElement?.id || '')) !== 'settingsName');
    await b.page.locator('#settingsEditName').click();
    await b.page.waitForTimeout(250);
    await b.page.screenshot({ path: `${OUT}/08-settings-edit.png` });
    check('点修改后聚焦输入框', (await b.page.evaluate(() => document.activeElement?.id)) === 'settingsName');
    await b.page.screenshot({ path: `${OUT}/09-settings-edit-focus.png` });
    await b.page.locator('#settingsModal').evaluate((n) => n.classList.add('hidden'));

    // ---------- 移动端会议 ----------
    const m1 = await open(A, { viewport: { width: 375, height: 667 } });
    const m2 = await open(B, { viewport: { width: 375, height: 667 } });
    for (const [m, name] of [[m1, '静雷'], [m2, '管理员']]) {
      await m.page.locator('#navMeet').click();
      await m.page.locator('#meetRoomInput').fill('MOBILE66');
      await m.page.locator('#meetName').fill(name);
      await m.page.locator('#meetJoinBtn').click();
      await m.page.waitForFunction(() => window.__voiceClient?.meeting?.joined === true, null, { timeout: 20000 });
    }
    await m1.page.waitForFunction(() => document.querySelectorAll('#meetGrid .meet-tile').length >= 2, null, { timeout: 20000 });
    await m1.page.waitForTimeout(800);
    await m1.page.screenshot({ path: `${OUT}/10-mobile-meeting.png` });
    check('移动端入会后覆盖列表栏', await m1.page.locator('#appShell').evaluate((n) => n.classList.contains('mobile-main')));
    check('移动端会议舞台可见', await m1.page.locator('#meetStage').isVisible());
    check('移动端会议显示人数', /MOBILE66/i.test(await m1.page.locator('#meetRoomLabel').textContent()));

    await m1.ctx.close();
    await m2.ctx.close();

    // ---------- 收尾：页面无 JS 错误 ----------
    const allErrors = [...a.errors, ...b.errors];
    check('无前端 JS 错误', allErrors.length === 0, allErrors.slice(0, 2).join(' | '));
    await a.ctx.close();
    await b.ctx.close();
  } finally {
    await browser.close();
    await app.close();
    closeDb(db);
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过，截图：${OUT}/`);
  process.exit(failed.length ? 1 : 0);
})();
