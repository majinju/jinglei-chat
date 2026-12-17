'use strict';

/**
 * #12：移动端原生 history.back() 连续多轮返回失效回归
 * ------------------------------------------------------------------
 * 现场：手机视口进入「应用中心 → 客服中心」，浏览器/系统返回键第 1 轮可用，
 * 第 2 轮 history.back() 完全无效（顶层不触发 popstate，UI 卡在子应用）。
 * 根因：子应用 iframe 用 src= 导航，会在浏览器联合会话历史里插入独立条目，
 * 下一次 back() 被 iframe 消费。修复：统一走 frameNav()（location.replace）。
 */
const fs = require('node:fs');
const path = require('node:path');
const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { loadConfig } = require('../../lib/config');
const { createApp } = require('../../server');
const { createDb, migrate, closeDb, createUser } = require('../../lib/db');

function findChrome() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  return [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].find((p) => fs.existsSync(p));
}

const chromePath = findChrome();
const ARTIFACTS = path.join(__dirname, '..', 'artifacts', 'issue12-native-back');
let browser;
let app;
let db;
let auth;
let baseUrl;

before(async () => {
  if (!chromePath) return;
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  browser = await chromium.launch({ executablePath: chromePath, headless: true, args: ['--no-sandbox'] });
  const config = loadConfig({ NODE_ENV: 'development', AUTH_ENABLED: '1', DEMO_SHOW_CODE: 'true' });
  db = createDb({ dataDir: ':memory:' });
  migrate(db);
  config.__db = db;
  config.__mailer = { sendCode: async () => ({ skipped: true }) };
  app = createApp({ config, onLog: () => {} });
  auth = app.auth;
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${app.server.address().port}`;
});

after(async () => {
  if (browser) await browser.close();
  if (app) await app.close();
  if (db) await closeDb(db);
});

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function newPage() {
  const user = await createUser(db, {
    phone: `13912${String(Date.now()).slice(-6)}`,
    email: `issue12-${Date.now()}@example.com`,
    name: '返回回归', passwordHash: 'H',
  });
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2,
  });
  const page = await ctx.newPage();
  await page.goto(baseUrl);
  await page.context().addCookies([{ name: 'session', value: await auth.issueSession(user.id), url: baseUrl }]);
  await page.reload();
  await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });
  await page.evaluate(() => {
    window.__pops = [];
    window.addEventListener('popstate', (e) => window.__pops.push(e.state));
  });
  await page.locator('#navApps').click();
  await pause(700);
  const toggle = page.locator('#appsGroupBusinessToggle');
  if (await toggle.count() && await toggle.isVisible() && await toggle.getAttribute('data-expanded') !== 'true') {
    await toggle.click();
    await pause(600);
  }
  return page;
}

async function enterDuty(page) {
  const cands = ['.apps-switch-item[data-app="duty"]', '#appDuty'];
  for (const sel of cands) {
    const loc = page.locator(sel);
    if (await loc.count() && await loc.first().isVisible()) {
      await loc.first().click();
      await page.waitForFunction(() => {
        const v = document.getElementById('appsView');
        return v && !v.classList.contains('hidden') && !v.classList.contains('apps-home');
      }, null, { timeout: 6000 });
      await pause(250);
      return;
    }
  }
  throw new Error('找不到客服中心入口');
}

const snapshot = (page) => page.evaluate(() => ({
  len: history.length,
  state: history.state,
  pops: (window.__pops || []).length,
  stack: (window.JingleiNavigation?.stack || []).map((e) => e.key),
  subOpen: Boolean(document.getElementById('appShell')?.classList.contains('apps-sub-open')),
  viewHidden: Boolean(document.getElementById('appsView')?.classList.contains('hidden')),
  frameUrl: (() => { try { return document.getElementById('appsFrame')?.contentWindow?.location?.href || ''; } catch { return 'ERR'; } })(),
}));

test('#12 native back - 连续 3 轮原生返回每轮都触发 popstate 并回到应用中心', { skip: !chromePath }, async () => {
  const page = await newPage();
  try {
    for (let round = 1; round <= 3; round += 1) {
      await enterDuty(page);
      const inDuty = await snapshot(page);
      assert.equal(inDuty.state?.__jingleiNav > 0, true, `R${round} 进入子页应 push 导航历史`);
      assert.equal(inDuty.subOpen, true, `R${round} 应停留在子应用`);
      assert.match(inDuty.frameUrl, /\/duty\.html\?embed=1/, `R${round} iframe 应加载客服中心`);
      if (round === 1) await page.screenshot({ path: path.join(ARTIFACTS, 'r1-before-back.png') });

      await page.evaluate(() => history.back());
      await page.waitForFunction((before) => window.__pops.length > before, inDuty.pops, { timeout: 5000 })
        .catch(() => { throw new Error(`R${round} history.back() 未触发 popstate（#12 复现）`); });

      const out = await snapshot(page);
      assert.equal(out.pops, inDuty.pops + 1, `R${round} 每轮只应消费一次 popstate`);
      assert.equal(out.state, null, `R${round} 返回后顶层 history.state 应回到初始态`);
      assert.deepEqual(out.stack, [], `R${round} 导航栈应清空`);
      assert.equal(out.subOpen, false, `R${round} 应收起子应用`);
      assert.equal(out.frameUrl, 'about:blank', `R${round} iframe 应被卸载`);
      if (round === 1) await page.screenshot({ path: path.join(ARTIFACTS, 'r1-after-back.png') });
      // 联合会话历史未被 iframe 污染：返回不应让 history.length 增长
      assert.ok(out.len <= inDuty.len, `R${round} 返回后历史长度异常增长 ${inDuty.len} -> ${out.len}`);
      await pause(750); // 跨过 popstate 的 lastBackAt 去重窗口，模拟人工逐轮点击
    }
  } finally {
    await page.context().close();
  }
});

test('#12 frameNav - iframe 导航不改写 src 属性且不产生联合历史条目', { skip: !chromePath }, async () => {
  const page = await newPage();
  try {
    const result = await page.evaluate(async () => {
      const frame = document.getElementById('appsFrame');
      const beforeLen = history.length;
      const beforeSrc = frame.getAttribute('src');
      window.JingleiNavigation.frameNav(frame, '/duty.html?embed=1&tab=mine');
      await new Promise((r) => setTimeout(r, 300));
      const afterNav = {
        len: history.length,
        src: frame.getAttribute('src'),
        marker: frame.dataset.jingleiFrameUrl,
        frameHref: frame.contentWindow.location.href,
      };
      window.JingleiNavigation.frameNav(frame, 'about:blank');
      await new Promise((r) => setTimeout(r, 200));
      return { beforeLen, beforeSrc, afterNav, afterReset: frame.contentWindow.location.href, finalLen: history.length };
    });
    assert.equal(result.afterNav.len, result.beforeLen, 'frameNav 不应增加 history.length');
    assert.equal(result.afterNav.src, result.beforeSrc, 'frameNav 不应改写 iframe src 属性');
    assert.equal(result.afterNav.marker, '/duty.html?embed=1&tab=mine', '应记录目标 URL 供读取点使用');
    assert.match(result.afterNav.frameHref, /\/duty\.html\?embed=1/, 'iframe 实际应已加载目标页');
    assert.equal(result.afterReset, 'about:blank', 'frameNav 应能复位 iframe');
    assert.equal(result.finalLen, result.beforeLen, '复位同样不应污染历史');
  } finally {
    await page.context().close();
  }
});
