'use strict';

/** P40：应用中心入口 + 移动端一级滑动 / 下级返回（真实浏览器点击 + CDP 触控） */
const fs = require('node:fs');
const path = require('node:path');
const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { loadConfig } = require('../../lib/config');
const { createApp } = require('../../server');
const { createDb, migrate, closeDb, createUser, sendFriendRequest, acceptFriendRequest, upsertConversation, appendMessage } = require('../../lib/db');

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
const ARTIFACTS = path.join(__dirname, '..', 'artifacts', 'p40-navigation');
let browser;
let app;
let db;
let auth;
let baseUrl;
let seq = 0;

before(async () => {
  if (!chromePath) return;
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  browser = await chromium.launch({
    executablePath: chromePath,
    headless: true,
    args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  });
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

async function newUser(name) {
  seq += 1;
  return createUser(db, {
    phone: `13940${String(Date.now()).slice(-6)}${String(seq).padStart(2, '0')}`,
    email: `p40-${Date.now()}-${seq}@example.com`,
    name,
    passwordHash: 'H',
  });
}

async function login(page, user) {
  await page.goto(baseUrl);
  await page.context().addCookies([{ name: 'session', value: await auth.issueSession(user.id), url: baseUrl }]);
  await page.reload();
  await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function swipe(page, x1, y1, x2, y2) {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x1, y: y1 }] });
    await pause(30);
    for (let i = 1; i <= 8; i += 1) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: x1 + (x2 - x1) * i / 8, y: y1 + (y2 - y1) * i / 8 }],
      });
      await pause(16);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await pause(80);
  } finally {
    await cdp.detach();
  }
}

const navName = (page) => page.evaluate(() => window.__voiceClient?.activeNav);
async function swipeTo(page, x1, y1, x2, y2, expectedNav) {
  await swipeUntil(page, x1, y1, x2, y2, (nav) => window.__voiceClient?.activeNav === nav, expectedNav);
}

async function swipeUntil(page, x1, y1, x2, y2, predicate, arg) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await swipe(page, x1, y1, x2, y2);
    try {
      await page.waitForFunction(predicate, arg, { timeout: 6000 });
      return;
    } catch (e) {
      if (attempt === 3) throw e;
      await page.waitForTimeout(500);
    }
  }
}

test('PC：一级菜单只剩聊天/通讯录/应用中心，会议与聊聊位于应用中心前两项', { skip: !chromePath }, async () => {
  const user = await newUser('P40桌面');
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await login(page, user);
    assert.equal(await page.locator('#navMeet').isVisible(), false);
    assert.equal(await page.locator('#navMoments').isVisible(), false);
    assert.equal(await page.locator('#navApps').isVisible(), true);

    await page.locator('#navApps').click();
    assert.equal(await page.locator('#viewApps').isVisible(), true);
    assert.equal(await page.locator('.apps-nav-item.active').count(), 0, '应用中心首页不应默认高亮客服');
    assert.equal(await page.locator('.apps-switch-item.active').count(), 0, '应用切换条不应默认高亮客服');
    const order = await page.locator('#appsNav .apps-nav-item').evaluateAll((nodes) => nodes.map((n) => n.id));
    assert.deepEqual(order.slice(0, 2), ['appMeet', 'appMoments']);

    await page.locator('#appMeet').click();
    await page.waitForFunction(() => window.__voiceClient?.activeApp === 'meet');
    assert.equal(await page.locator('#viewMeet').isVisible(), true);
    assert.equal(await page.locator('#viewApps').isVisible(), true, 'PC 会议入口应保留左侧二级菜单');
    assert.equal(await page.evaluate(() => window.__voiceClient.activeNav), 'apps');
    await page.screenshot({ path: path.join(ARTIFACTS, 'pc-meet.png') });

    await page.locator('#appMoments').click();
    await page.waitForFunction(() => window.__voiceClient?.activeApp === 'moments');
    assert.equal(await page.locator('#momentsView').isVisible(), true);
    assert.equal(await page.locator('#viewApps').isVisible(), true, 'PC 聊聊不应跳走二级菜单');
    assert.equal(await page.evaluate(() => window.__voiceClient.activeNav), 'apps');
    await page.screenshot({ path: path.join(ARTIFACTS, 'pc-moments.png') });
  } finally {
    await context.close();
  }
});

test('手机：左右滑动切换一级菜单，左边缘右滑从会话/设置/聊聊返回上级', { skip: !chromePath }, async () => {
  const me = await newUser('P40手机甲');
  const friend = await newUser('P40手机乙');
  await sendFriendRequest(db, me.id, friend.id);
  await acceptFriendRequest(db, friend.id, me.id);

  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  try {
    await login(page, me);
    const railCount = await page.locator('.rail-btn:visible').count();
    assert.equal(railCount, 3, '一级菜单应为聊天/通讯录/应用中心三项');

    // 左右滑动：chat -> contacts -> chat -> contacts -> apps
    await swipeTo(page, 300, 360, 90, 360, 'contacts');
    // 右滑起点避开浏览器自身的边缘返回手势区
    await swipeTo(page, 200, 360, 360, 360, 'chat');
    await swipeTo(page, 300, 360, 90, 360, 'contacts');
    await swipeTo(page, 300, 360, 90, 360, 'apps');
    assert.equal(await navName(page), 'apps');

    // 联系人资料 -> 左边缘右滑返回通讯录
    await page.locator('#navContacts').click();
    await page.locator('.contact-row').first().click();
    await page.waitForFunction(() => !document.getElementById('contactProfile').classList.contains('hidden'));
    await swipe(page, 8, 400, 220, 400);
    await page.waitForFunction(() => document.getElementById('contactProfile').classList.contains('hidden'), null, { timeout: 4000 });
    assert.equal(await page.locator('#contactProfile').isVisible(), false);

    // 通过资料页「发起聊天」进入会话 -> 左边缘右滑回到列表
    await page.locator('.contact-row').first().click();
    await page.locator('#cpChat').click();
    await page.waitForFunction(() => !document.getElementById('chatWindow').classList.contains('hidden'));
    await page.screenshot({ path: path.join(ARTIFACTS, 'mobile-dm.png') });
    await swipe(page, 8, 400, 220, 400);
    await page.waitForFunction(() => document.getElementById('chatWindow').classList.contains('hidden'), null, { timeout: 4000 });
    assert.equal(await page.locator('#chatWindow').isVisible(), false);
    assert.equal(await navName(page), 'chat');

    // 设置：头像 → 二级菜单 → 分区，逐级返回
    await page.locator('#authUserInfo').click();
    assert.equal(await page.locator('#settingsMenu').isVisible(), true);
    await page.locator('[data-menu="system"]').click();
    assert.equal(await page.locator('#settingsPage').isVisible(), true);
    await page.evaluate(() => document.querySelector('[data-settings="profile"]')?.click());
    await page.waitForFunction(() => !document.querySelector('[data-settings-pane="profile"]').classList.contains('hidden'));
    await page.evaluate(() => window.WebthNavigation?.back?.());
    await page.waitForFunction(() => !document.getElementById('settingsMenu').classList.contains('hidden'));
    assert.equal(await page.locator('#settingsMenu').isVisible(), true);
    await page.evaluate(() => window.WebthNavigation?.back?.());
    await page.waitForFunction(() => document.getElementById('settingsPage').classList.contains('hidden'));
    assert.equal(await page.locator('#settingsPage').isVisible(), false);

    // 应用中心只显示二级菜单；点击会议/聊聊分别进入下级页并可返回
    await page.locator('#navApps').click();
    assert.equal(await page.locator('#viewApps').isVisible(), true);
    assert.equal(await page.locator('#mainArea').isVisible(), false);
    await page.locator('#appMeet').click();
    await page.waitForFunction(() => window.__voiceClient?.activeApp === 'meet');
    assert.equal(await page.locator('#viewMeet').isVisible(), true);
    await page.screenshot({ path: path.join(ARTIFACTS, 'mobile-meet-entry.png') });
    await swipe(page, 8, 400, 220, 400);
    await page.waitForFunction(() => !window.__voiceClient?._appsSubOpen, null, { timeout: 4000 });
    assert.equal(await page.locator('#viewApps').isVisible(), true);

    await page.locator('#appMoments').click();
    await page.waitForFunction(() => window.__voiceClient?.activeApp === 'moments');
    assert.equal(await page.locator('#momentsView').isVisible(), true);
    await page.screenshot({ path: path.join(ARTIFACTS, 'mobile-moments.png') });
    await swipe(page, 8, 400, 220, 400);
    await page.waitForFunction(() => !window.__voiceClient?._appsSubOpen, null, { timeout: 4000 });
    assert.equal(await page.locator('#viewApps').isVisible(), true);

    // 内嵌应用（客服）同样从二级菜单进入并返回
    await page.locator('#appDuty').click();
    await page.waitForFunction(() => window.__voiceClient?.activeApp === 'duty');
    await page.waitForFunction(() => document.getElementById('appsFrame').src.includes('duty.html'), null, { timeout: 8000 });
    // iframe 内的触摸不会冒泡到父页面，手势起点放在应用头部
    await swipe(page, 8, 30, 220, 30);
    await page.waitForFunction(() => !window.__voiceClient?._appsSubOpen, null, { timeout: 4000 });
    assert.equal(await page.locator('#viewApps').isVisible(), true);
  } finally {
    await context.close();
  }
});

test('手机：四个一级菜单循环滑动，设置子页右滑回应用中心', { skip: !chromePath }, async () => {
  const user = await newUser('P45右滑设置');
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const page = await context.newPage();
  try {
    await login(page, user);
    await page.locator('#navApps').click();
    assert.equal(await navName(page), 'apps');
    assert.equal(await page.locator('.apps-nav-item.active').count(), 0, '进入应用中心不应有默认高亮');
    // 右滑回到通讯录；左滑依次到应用、设置
    await swipeUntil(page, 200, 360, 380, 360, () => window.__voiceClient?.activeNav === 'contacts');
    assert.equal(await navName(page), 'contacts');
    await swipeUntil(page, 300, 360, 120, 360, () => window.__voiceClient?.activeNav === 'apps');
    await swipeUntil(page, 300, 360, 120, 360, () => {
      const p = document.getElementById('settingsPage');
      return Boolean(p && !p.classList.contains('hidden'));
    });
    assert.equal(await page.locator('#settingsMenu').isVisible(), true, '左滑应进入设置二级菜单');
    assert.equal(await page.locator('#authUserInfo.active').count(), 1);
    // 设置子页不参与内部滑动：进入系统设置后右滑直接回应用中心
    await page.evaluate(() => document.querySelector('[data-menu="system"]')?.click());
    await page.waitForFunction(() => !document.querySelector('[data-settings-pane="system"]').classList.contains('hidden'));
    await swipeUntil(page, 200, 300, 380, 300, () => {
      const p = document.getElementById('settingsPage');
      return Boolean(p && p.classList.contains('hidden'));
    });
    assert.equal(await navName(page), 'apps', '退出设置后仍停留在应用中心');
  } finally {
    await context.close();
  }
});

test('手机：浏览器返回键从会话回到会话列表', { skip: !chromePath }, async () => {
  const me = await newUser('P40浏览器甲');
  const friend = await newUser('P40浏览器乙');
  await sendFriendRequest(db, me.id, friend.id);
  await acceptFriendRequest(db, friend.id, me.id);
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  try {
    await login(page, me);
    await page.locator('#navContacts').click();
    await page.locator('.contact-row').first().click();
    await page.locator('#cpChat').click();
    await page.waitForFunction(() => !document.getElementById('chatWindow').classList.contains('hidden'));
    await page.goBack({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.getElementById('chatWindow').classList.contains('hidden'), null, { timeout: 5000 });
    assert.equal(await page.locator('#chatWindow').isVisible(), false);
  } finally {
    await context.close();
  }
});

test('手机：设置分区点击切换且浏览器安装入口可见', { skip: !chromePath }, async () => {
  const user = await newUser('P42设置');
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const page = await context.newPage();
  try {
    await login(page, user);
    await page.locator('#authUserInfo').click();
    await page.waitForFunction(() => !document.getElementById('settingsMenu').classList.contains('hidden'), null, { timeout: 4000 });
    assert.equal(await page.locator('[data-menu="profile"]').isVisible(), true, '手机二级菜单应有个人设置');
    assert.equal(await page.locator('#authUserInfo.active').count(), 1, '设置打开时头像应高亮');
    assert.equal(await page.locator('.rail-btn.active').count(), 0, '设置打开时一级菜单不应保留高亮');
    assert.equal(await page.locator('[data-menu="profile"].active').count(), 1, '个人设置应默认选中');
    await page.evaluate(() => document.querySelector('[data-menu="system"]')?.click());
    assert.equal(await page.locator('.settings-nav-item[data-settings="profile"]').count(), 1, '个人设置应在侧边分栏');
    assert.equal(await page.locator('#browserInstallBtn').count(), 1);
    await page.waitForFunction(() => {
      const native = document.getElementById('nativeSettingsGroup');
      const browser = document.getElementById('browserInstallGroup');
      return native && browser && native.classList.contains('hidden') && !browser.classList.contains('hidden');
    }, null, { timeout: 4000 });
    assert.equal(await page.locator('#nativeSettingsGroup').isVisible(), false, '浏览器不应显示原生能力与后台保活');
    assert.equal(await page.locator('#browserInstallGroup').isVisible(), true);
    await page.evaluate(() => document.querySelector('[data-settings="records"]')?.click());
    assert.equal(await page.locator('[data-settings-pane="records"]').isVisible(), true, '分区只通过点击切换');
    assert.equal(await page.locator('#nativePermBtn').isVisible(), false, '浏览器不应显示原生授权按钮');
    assert.equal(await page.locator('#settingsMenuBack').count(), 0, '设置二级菜单不应有返回按钮');
  } finally {
    await context.close();
  }
});

test('手机：多附件合并为一条消息并可展开/下载全部', { skip: !chromePath }, async () => {
  const me = await newUser('P45附件甲');
  const friend = await newUser('P45附件乙');
  await sendFriendRequest(db, me.id, friend.id);
  await acceptFriendRequest(db, friend.id, me.id);
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  try {
    await login(page, me);
    await page.locator('#navContacts').click();
    await page.locator('.contact-row').first().click();
    await page.locator('#cpChat').click();
    await page.waitForFunction(() => !document.getElementById('chatWindow').classList.contains('hidden'));
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');
    // 监听 DOM，验证选文件后先出现「上传中」气泡，再被正式消息替换
    await page.evaluate(() => {
      window.__sawUploading = false;
      const observer = new MutationObserver(() => {
        if (document.querySelector('#chatLog .chat-upload')) window.__sawUploading = true;
      });
      observer.observe(document.getElementById('chatLog'), { childList: true, subtree: true });
    });
    await page.locator('#chatFileInput').setInputFiles([
      { name: '说明.txt', mimeType: 'text/plain', buffer: Buffer.from('hello attachment') },
      { name: '截图.png', mimeType: 'image/png', buffer: png },
    ]);
    const merge = page.locator('.chat-merge').last();
    await merge.waitFor({ timeout: 10000 });
    assert.equal(await page.evaluate(() => window.__sawUploading), true, '应先显示上传中消息');
    assert.equal(await page.locator('.chat-upload').count(), 0, '上传完成后临时气泡应被替换');
    assert.match(await merge.locator('.chat-merge-head').innerText(), /2 个附件/);
    assert.equal(await merge.locator('.chat-merge-thumb').count(), 1, '图片附件应展示缩略图');
    await merge.locator('.chat-merge-toggle').click();
    assert.equal(await merge.locator('.chat-merge-file:visible').count(), 2, '展开后应列出全部附件');
    const firstUrl = await merge.locator('.chat-merge-file').first().getAttribute('href');
    const downloaded = await page.evaluate(async (href) => {
      const res = await fetch(href);
      return { ok: res.ok, text: await res.text(), disposition: res.headers.get('content-disposition') };
    }, firstUrl);
    assert.equal(downloaded.ok, true);
    assert.equal(downloaded.text, 'hello attachment');
    assert.match(downloaded.disposition || '', /filename\*=UTF-8''%E8%AF%B4%E6%98%8E\.txt/, '下载响应应保留原始文件名');
    // APP 内点击附件应走原生桥接下载（浏览器中仍走 <a download>）
    await page.evaluate(() => {
      window.JingleiNativeBridge = {
        isNative: true,
        downloadFile: (url, name) => { window.__nativeDownload = { url, name }; return Promise.resolve(); },
      };
    });
    await merge.locator('.chat-merge-file').first().click();
    const nativeDownload = await page.evaluate(() => window.__nativeDownload);
    assert.equal(nativeDownload?.name, '说明.txt', '原生下载应传入原始文件名');
    assert.match(nativeDownload?.url || '', /name=%E8%AF%B4%E6%98%8E\.txt/);
    await merge.click({ button: 'right' });
    assert.equal(await page.locator('.chat-attach-menu').isVisible(), true, '右键应出现下载全部菜单');
    await page.screenshot({ path: path.join(ARTIFACTS, 'mobile-merged-files.png') });
  } finally {
    await context.close();
  }
});

test('手机：点击语音/视频通话记录可发起对应呼叫', { skip: !chromePath }, async () => {
  const me = await newUser('P42通话甲');
  const friend = await newUser('P42通话乙');
  await sendFriendRequest(db, me.id, friend.id);
  await acceptFriendRequest(db, friend.id, me.id);
  await upsertConversation(db, { type: 'dm', userA: me.id, userB: friend.id });
  const convId = `dm:${Math.min(me.id, friend.id)}:${Math.max(me.id, friend.id)}`;
  await appendMessage(db, { convId, senderId: friend.id, kind: 'call', content: '', meta: { callKind: 'video', answered: true, durationSec: 12 } });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const page = await context.newPage();
  try {
    await login(page, me);
    await page.locator('#navContacts').click();
    await page.locator('.contact-row').first().click();
    await page.locator('#cpChat').click();
    await page.locator('.chat-call-msg').first().waitFor({ timeout: 6000 });
    assert.equal(await page.locator('.chat-call-msg').first().getAttribute('data-call-kind'), 'video');
    await page.locator('.chat-call-msg').first().click();
    // 好友未登录时会提示离线；两种结果都证明点击已真正发起呼叫请求
    await page.waitForFunction(() =>
      ['calling', 'connecting'].includes(window.__voiceClient?.state) ||
      /对方不在线|呼叫|通话/.test(document.querySelector('.toast')?.textContent || ''),
    null, { timeout: 6000 });
  } finally {
    await context.close();
  }
});
