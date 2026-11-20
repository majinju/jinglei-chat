'use strict';
/* P8 修复视觉验证：聊天工具栏布局 / 移动端设置二级菜单 / 通讯录搜索位置 / 联系人资料页按钮 */
const fs = require('fs');
const { chromium } = require('playwright-core');

const BASE = 'http://127.0.0.1:3000';
const OUT = 'test-artifacts/p8-fix';
fs.mkdirSync(OUT, { recursive: true });

(async () => {
  const exe = ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'].find((p) => fs.existsSync(p));
  const browser = await chromium.launch({ executablePath: exe });
  const { createDb } = require('../lib/db');
  const { createAuthService } = require('../lib/services/auth');
  const db = createDb({ dataDir: './data' });
  const auth = createAuthService({ db });
  const user = db.prepare('SELECT * FROM users WHERE email=?').get('admin@example.com');
  const cookie = { name: 'session', value: auth.issueSession(user.id), url: BASE };
  let pass = 0, fail = 0;
  const check = (name, cond, extra = '') => {
    console.log(` ${cond ? 'ok' : 'FAIL'} ${name}${extra ? ` ${extra}` : ''}`);
    cond ? pass++ : fail++;
  };

  // ---- 桌面：聊天窗口布局 ----
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ['microphone', 'camera'] });
  await ctx.addCookies([cookie]);
  const p = await ctx.newPage();
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  await p.goto(BASE, { waitUntil: 'networkidle' });
  await p.waitForTimeout(1200);
  // 打开一个会话（系统账号）
  await p.locator('.conv-row').first().click().catch(() => {});
  await p.waitForTimeout(800);
  const ta = p.locator('#chatInput');
  if (await ta.count()) {
    await ta.click();
    await ta.type('测试消息布局');
    await p.screenshot({ path: `${OUT}/01-chat-toolbar.png` });
    // 工具栏在输入框上方
    const tb = await p.locator('#chatForm .chat-toolbar').boundingBox();
    const ir = await p.locator('#chatForm .chat-input-row').boundingBox();
    check('工具栏独立一行（在输入框上方）', tb && ir && tb.y + tb.height <= ir.y + 2, tb && ir ? `toolbarBottom=${Math.round(tb.y + tb.height)} inputTop=${Math.round(ir.y)}` : '');
    const send = await p.locator('#chatSend').boundingBox();
    check('发送按钮叠在输入框右下角', send && ir && send.y + send.height <= ir.y + ir.height && send.x + send.width <= ir.x + ir.width + 2, send ? JSON.stringify(send) : '');
    await p.fill('#chatInput', '');
    await p.press('#chatInput', 'Enter'); // 清空发送无副作用（空值不发）
  }
  // 通讯录搜索框在标题行
  await p.click('#navContacts');
  await p.waitForTimeout(500);
  const head = await p.locator('#viewContacts .list-head').boundingBox();
  const filter = await p.locator('#contactFilter').boundingBox();
  check('通讯录搜索框与标题同行', head && filter && filter.y < head.y + head.height + 2, JSON.stringify(filter));
  await p.screenshot({ path: `${OUT}/02-contacts-head.png` });
  await p.click('#navChat');
  await ctx.close();

  // ---- 移动端：头像 → 设置二级菜单 ----
  const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, permissions: ['microphone', 'camera'] });
  await mctx.addCookies([cookie]);
  const m = await mctx.newPage();
  m.on('pageerror', (e) => errors.push(e.message));
  await m.goto(BASE, { waitUntil: 'networkidle' });
  await m.waitForTimeout(1200);
  await m.locator('#authUserInfo').click();
  await m.waitForTimeout(600);
  check('移动端头像进入二级菜单页', await m.locator('#settingsMenu').isVisible());
  await m.screenshot({ path: `${OUT}/03-mobile-settings-menu.png` });
  await m.locator('[data-menu="profile"]').click();
  await m.waitForTimeout(500);
  check('菜单选中项进入个人资料', await m.locator('[data-settings-pane="profile"]').isVisible());
  await m.screenshot({ path: `${OUT}/04-mobile-settings-profile.png` });
  await m.click('#settingsBack');
  await m.waitForTimeout(400);
  check('分区返回到二级菜单', await m.locator('#settingsMenu').isVisible());
  await m.click('#settingsMenuBack');
  await m.waitForTimeout(400);
  check('菜单返回退出设置页', await m.locator('#settingsPage').isHidden());

  // 联系人资料页按钮不溢出
  await m.click('#navContacts');
  await m.waitForTimeout(600);
  await m.locator('.contact-row').first().click().catch(() => m.locator('#contactList [data-friend]').first().click());
  await m.waitForTimeout(600);
  const actions = await m.locator('.contact-profile-actions').boundingBox();
  const vw = 390;
  check('资料页按钮不超出屏幕', actions && actions.x >= 0 && actions.x + actions.width <= vw + 1, actions ? JSON.stringify(actions) : '');
  await m.screenshot({ path: `${OUT}/05-mobile-contact-profile.png` });
  await mctx.close();

  check('无页面 JS 错误', errors.length === 0, errors.join(' | ').slice(0, 200));
  await browser.close();
  console.log(fail ? `\n== ${fail} FAILED ==` : `\n== visual checks: ${pass} passed ==`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
