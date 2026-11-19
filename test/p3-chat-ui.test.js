'use strict';

/**
 * P3 聊天真实 UI 测试（本地 server，两浏览器上下文）
 * 覆盖：两用户登录 → 同会议群聊实时到达 → 加好友 → 私聊。
 * 所有动作走真实 locator 点击；不直调内部业务方法。
 */
const fs = require('node:fs');
const path = require('node:path');
const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { loadConfig } = require('../lib/config');
const { createApp } = require('../server');
const { createDb, migrate, closeDb } = require('../lib/db');

function findChrome() {
  const c = [
    'C:\\Users\\Hi\\AppData\\Local\\ms-playwright\\chromium-1248\\chrome-win64\\chrome.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium',
  ];
  return (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) ? process.env.CHROME_PATH : c.find((p) => fs.existsSync(p));
}
const chromePath = findChrome();
const browserTest = chromePath ? test : test.skip;
let browser, app, baseUrl, db, auth;

before(async () => {
  if (!chromePath) return;
  browser = await chromium.launch({
    executablePath: chromePath, headless: true,
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--no-sandbox'],
  });
  const config = loadConfig({ NODE_ENV: 'development', AUTH_ENABLED: '1', DEMO_SHOW_CODE: 'true' });
  db = createDb({ dataDir: ':memory:' });
  migrate(db);
  config.__db = db;
  config.__mailer = { sendCode: async () => ({ skipped: true }) };
  app = createApp({ config, onLog: () => {} });
  auth = app.auth;
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${app.server.address().port}`;
});

after(async () => {
  if (browser) await browser.close();
  if (app) await app.close();
  if (db) closeDb(db);
});

async function registerUser(phone, email, name) {
  const r = await auth.sendCode(email);
  await auth.register({ phone, email, name, password: 'pass1234', code: r.devCode });
  return auth.login({ account: email, password: 'pass1234' });
}

async function makeLoggedInPage(user) {
  const ctx = await browser.newContext();
  // 直接签发会话 cookie（模拟已登录态；业务动作仍走 UI）
  const token = auth.issueSession(user.id);
  await ctx.addCookies([{ name: 'session', value: token, url: baseUrl }]);
  const page = await ctx.newPage();
  await page.goto(baseUrl);
  await page.waitForFunction(() => !!window.__voiceClient, { timeout: 15000 });
  return { ctx, page };
}

async function joinMeeting(page, room, name) {
  await page.locator('#meetRoomInput').fill(room);
  await page.locator('#meetName').fill(name);
  await page.locator('#meetJoinBtn').click();
  await page.waitForSelector('#meetStage:not(.hidden)', { timeout: 15000 });
}

browserTest('p3-chat: 群聊实时到达 + 好友申请同意 + 私聊', async () => {
  const stamp = Date.now();
  const userA = await registerUser(`137${String(stamp).slice(-8)}`, `cha${stamp}@x.cn`, '甲');
  const userB = await registerUser(`138${String(stamp).slice(-8)}`, `chb${stamp}@x.cn`, '乙');
  const { ctx: ctxA, page: pageA } = await makeLoggedInPage(userA);
  const { ctx: ctxB, page: pageB } = await makeLoggedInPage(userB);

  try {
    // 1. 两人加入同一会议
    await joinMeeting(pageA, 'CHATROOM', '甲');
    await joinMeeting(pageB, 'CHATROOM', '乙');

    // 2. A 打开聊天面板，B 打开聊天面板
    await pageA.locator('#chatBtn').click();
    await pageA.waitForSelector('#chatPanel:not(.hidden)');
    await pageB.locator('#chatBtn').click();
    await pageB.waitForSelector('#chatPanel:not(.hidden)');

    // 3. A 发文字 → B 收到
    await pageA.locator('#chatInput').fill('你好，乙');
    await pageA.locator('#chatSend').click();
    await pageB.waitForFunction(() => document.querySelectorAll('#chatLog .chat-bubble').length >= 1, { timeout: 10000 });
    const bText = await pageB.locator('#chatLog').textContent();
    assert.match(bText, /你好，乙/);

    // 4. A 加好友：B 通讯录搜索 A 的账号并发申请
    await pageB.locator('#contactsBtn').click();
    await pageB.waitForSelector('#contactsPanel:not(.hidden)');
    await pageB.locator('#contactSearchInput').fill(`cha${stamp}@x.cn`);
    await pageB.locator('#contactSearchBtn').click();
    await pageB.waitForSelector('[data-add-friend]', { timeout: 8000 });
    await pageB.locator('[data-add-friend]').click();

    // 5. A 收到申请并同意
    await pageA.locator('#contactsBtn').click();
    await pageA.waitForSelector('[data-accept-friend]', { timeout: 8000 });
    await pageA.locator('[data-accept-friend]').first().click();

    // 6. B 好友列表出现甲，点私聊
    await pageB.waitForSelector(`[data-dm="${userA.id}"]`, { timeout: 8000 });
    await pageB.locator(`[data-dm="${userA.id}"]`).click();
    await pageB.waitForSelector('#chatPanel:not(.hidden)');
    // 7. B 发私聊 → A 打开与 B 的私聊窗口后能看到
    await pageB.locator('#chatInput').fill('私聊你好');
    await pageB.locator('#chatSend').click();
    await pageA.waitForTimeout(1000); // 等消息落库/推送
    // A 从通讯录打开与 B 的私聊（好友关系已建立，B 在 A 的好友列表）
    await pageA.locator('#contactsBtn').click();
    await pageA.waitForSelector(`[data-dm="${userB.id}"]`, { timeout: 8000 });
    await pageA.locator(`[data-dm="${userB.id}"]`).click();
    await pageA.waitForFunction(() => document.getElementById('chatLog')?.textContent.includes('私聊你好'), { timeout: 10000 });
    const aText = await pageA.locator('#chatLog').textContent();
    assert.match(aText, /私聊你好/);

  } finally {
    await ctxA.close();
    await ctxB.close();
  }
});
