'use strict';

/**
 * P2 认证真实 UI 测试
 * ------------------------------------------------------------------
 * 用本地 server（内存 db + 演示模式）驱动真实浏览器 locator 点击：
 * 未登录拦截 → 注册（页面显示验证码）→ 主界面 → 刷新保持 → 登出 → 登录。
 * 所有业务动作走真实点击，不直调内部方法（遵循反假绿铁律）。
 */
const fs = require('node:fs');
const path = require('node:path');
const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { loadConfig } = require('../../lib/config');
const { createApp } = require('../../server');
const { createDb, migrate, closeDb } = require('../../lib/db');

function findChrome() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const candidates = [
    'C:\\Users\\Hi\\AppData\\Local\\ms-playwright\\chromium-1248\\chrome-win64\\chrome.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium',
  ];
  return candidates.find((p) => fs.existsSync(p));
}

const chromePath = findChrome();
const browserTest = chromePath ? test : test.skip;
let browser, app, baseUrl, db;

before(async () => {
  if (!chromePath) return;
  browser = await chromium.launch({
    executablePath: chromePath, headless: true,
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required', '--no-sandbox'],
  });
  const config = loadConfig({ NODE_ENV: 'development', AUTH_ENABLED: '1', DEMO_SHOW_CODE: 'true' });
  // 测试用 1.5s 限频窗口：注册与忘记密码流程需要短时间内对同一邮箱连续发码
  db = createDb({ dataDir: ':memory:', codeIntervalMs: 500 });
  migrate(db);
  config.__db = db;
  config.__mailer = { sendCode: async () => ({ skipped: true }) };
  app = createApp({ config, onLog: () => {} });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${app.server.address().port}`;
});

after(async () => {
  if (browser) await browser.close();
  if (app) await app.close();
  if (db) await closeDb(db);
});

browserTest('auth-ui: 未登录拦截 → 注册 → 主界面 → 刷新 → 登出 → 登录', async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(baseUrl);

  // 1. 未登录：认证页可见，主界面隐藏
  await page.waitForSelector('#authPage:not(.hidden)', { timeout: 10000 });
  assert.equal(await page.locator('#appShell').isVisible(), false);

  // 2. 切到注册页
  await page.locator('[data-auth-tab="register"]').click();
  await page.waitForSelector('#authPhone');
  const stamp = Date.now();
  await page.locator('#authPhone').fill(`139${String(stamp).slice(-8)}`);
  await page.locator('#authEmail').fill(`ui${stamp}@example.com`);
  await page.locator('#authPassword').fill('pass1234');
  await page.locator('#authName').fill('UI测试用户');

  // 3. 发送验证码 → 演示模式页面显示 devCode
  await page.locator('#sendCodeBtn').click();
  await page.waitForSelector('#devCodeHint:not(.hidden)', { timeout: 10000 });
  const hint = await page.locator('#devCodeHint').textContent();
  const code = (hint.match(/\d{6}/) || [])[0];
  assert.ok(code, '应显示 6 位演示验证码');
  await page.locator('#authCode').fill(code);

  // 4. 提交注册 → 自动登录 → 页面 reload 后进入主界面
  await page.locator('#authSubmit').click();
  await page.locator('#authPage').waitFor({ state: 'hidden', timeout: 10000 });
  await page.waitForFunction(() => !!window.__voiceClient, { timeout: 10000 });
  const clientReady = await page.evaluate(() => !!window.__voiceClient);
  assert.equal(clientReady, true, '登录后应初始化主程序门面');
  assert.equal(await page.locator('#authUserInfo').isVisible(), true);

  // 5. 刷新后仍保持登录
  await page.reload();
  await page.locator('#authPage').waitFor({ state: 'hidden', timeout: 10000 });
  await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });
  assert.equal(await page.evaluate(() => !!window.__voiceClient), true);

  // 6. 登出 → 回到登录页
  await page.locator('#logoutBtn').click();
  await page.waitForSelector('#authPage:not(.hidden)', { timeout: 10000 });

  // 7. 用注册的账号（邮箱）登录
  await page.locator('#authEmail').fill(`ui${stamp}@example.com`);
  await page.locator('#authPassword').fill('pass1234');
  await page.locator('#authSubmit').click();
  await page.locator('#authPage').waitFor({ state: 'hidden', timeout: 10000 });
  await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });
  assert.equal(await page.evaluate(() => !!window.__voiceClient), true);

  await context.close();
});

browserTest('auth-ui: 忘记密码 → 邮箱验证码重置 → 新密码登录', async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(baseUrl);

  // 先注册一个专用账号（验证码走演示模式 devCode）
  await page.waitForSelector('#authPage:not(.hidden)', { timeout: 10000 });
  await page.locator('[data-auth-tab="register"]').click();
  await page.waitForSelector('#authPhone');
  const stamp = Date.now();
  const email = `forgot${stamp}@example.com`;
  await page.locator('#authPhone').fill(`137${String(stamp).slice(-8)}`);
  await page.locator('#authEmail').fill(email);
  await page.locator('#authPassword').fill('oldpass123');
  await page.locator('#authName').fill('重置测试');
  await page.locator('#sendCodeBtn').click();
  await page.waitForSelector('#devCodeHint:not(.hidden)', { timeout: 10000 });
  await page.locator('#authCode').fill((await page.locator('#devCodeHint').textContent()).match(/\d{6}/)[0]);
  await page.locator('#authSubmit').click();
  await page.locator('#authPage').waitFor({ state: 'hidden', timeout: 10000 });

  // 登出 → 登录页出现「忘记密码？」
  await page.locator('#logoutBtn').click();
  await page.waitForSelector('#authPage:not(.hidden)', { timeout: 10000 });
  await page.locator('#forgotBtn').click();
  await page.waitForSelector('#authCode', { timeout: 5000 });
  assert.match(await page.locator('#authCard h2').textContent(), /重置密码/);

  // 未注册邮箱：发送按钮应报错提示（真实 fetch 走服务端校验）
  await page.locator('#authEmail').fill(`nobody${stamp}@example.com`);
  await page.locator('#sendCodeBtn').click();
  await page.waitForSelector('#authError:not(.hidden)', { timeout: 10000 });
  assert.match(await page.locator('#authError').textContent(), /未注册/);

  // 已注册邮箱：发送重置码（devCode 显示）→ 填码 + 新密码 → 重置成功回到登录页
  // 显式等待超过限频窗口（500ms），保证与注册发送之间隔开
  await page.waitForTimeout(900);
  await page.locator('#authEmail').fill(email);
  await page.locator('#sendCodeBtn').click();
  await page.waitForSelector('#devCodeHint:not(.hidden)', { timeout: 10000 });
  await page.locator('#authCode').fill((await page.locator('#devCodeHint').textContent()).match(/\d{6}/)[0]);
  await page.locator('#authPassword').fill('newpass456');
  await page.locator('#authSubmit').click();
  await page.waitForSelector('#authError.auth-ok', { timeout: 10000 });
  assert.match(await page.locator('#authError').textContent(), /密码已重置/);

  // 新密码可登录，旧密码被拒
  await page.locator('#authEmail').fill(email);
  await page.locator('#authPassword').fill('oldpass123');
  await page.locator('#authSubmit').click();
  await page.waitForSelector('#authError:not(.hidden)', { timeout: 10000 });
  assert.match(await page.locator('#authError').textContent(), /账号或密码错误/);
  await page.locator('#authPassword').fill('newpass456');
  await page.locator('#authSubmit').click();
  await page.locator('#authPage').waitFor({ state: 'hidden', timeout: 10000 });
  // 登录页隐藏后客户端还要初始化 WS/会议状态，显式等待就绪，避免时序抖动
  await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });
  assert.equal(await page.evaluate(() => !!window.__voiceClient), true);

  await context.close();
});
