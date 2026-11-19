'use strict';

/**
 * P6b 部署环境真机验证（验收依据，遵循 AGENTS.md 准则 8.0）
 *
 * 目标：https://example.com:2006（生产容器 webth）
 * 做法：真实 Chrome（无头）→ 真实点击 → 截图 + DOM 断言。
 * 登录态：在服务器容器内签发 session（避免依赖密码），注入 cookie 后访问。
 *
 * 运行：node test/p6b-deployed-verify.js
 */
const fs = require('node:fs');
const { execSync } = require('node:child_process');
const { chromium } = require('playwright-core');

const BASE = process.env.DEPLOY_URL || 'https://example.com:2006';
const OUT = 'test-artifacts/p6b-deployed';
fs.mkdirSync(OUT, { recursive: true });

function findChrome() {
  return [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ].find((p) => fs.existsSync(p));
}

/** 在服务器容器内签发管理员 session，并确保存在一个用于搜索的测试用户 */
function prepareServer() {
  const script = [
    "const {createDb,findUserByAccount,createUser}=require('/app/lib/db');",
    "const {createAuthService}=require('/app/lib/services/auth');",
    "const db=createDb({dataDir:'/data'});",
    "const a=createAuthService({db});",
    "const u=findUserByAccount(db,'admin@example.com');",
    "if(!findUserByAccount(db,'p6peer@example.cn')){createUser(db,{phone:'13900007777',email:'p6peer@example.cn',name:'测试乙',passwordHash:'h'});}",
    "console.log('TOKEN='+a.issueSession(u.id));",
  ].join('');
  const out = execSync(
    `ssh -o ConnectTimeout=10 root@192.0.2.10 "docker exec webth node -e \\"${script}\\""`,
    { encoding: 'utf8' },
  );
  const token = (out.match(/TOKEN=([a-f0-9]{32,})/) || [])[1];
  if (!token) throw new Error('无法在服务器签发会话：' + out.slice(0, 200));
  return token;
}

(async () => {
  const token = process.env.DEPLOY_TOKEN || prepareServer();
  console.log('目标：', BASE);

  const browser = await chromium.launch({ executablePath: findChrome(), headless: true });
  const results = [];
  const check = (name, ok, extra = '') => {
    results.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
  };

  // ---------- 1. 匿名访问必须登录 ----------
  const anonCtx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 900 } });
  const anon = await anonCtx.newPage();
  await anon.goto(BASE, { waitUntil: 'domcontentloaded' });
  await anon.waitForTimeout(1500);
  check('匿名访问显示登录页', await anon.locator('#authPage:not(.hidden)').isVisible().catch(() => false));
  check('匿名访问不渲染主界面', !(await anon.locator('#appShell').isVisible().catch(() => false)));
  await anon.screenshot({ path: `${OUT}/01-login.png` });
  await anonCtx.close();

  // ---------- 2. 登录态主界面 ----------
  const ctx = await browser.newContext({
    ignoreHTTPSErrors: true,
    permissions: ['microphone', 'camera'],
    viewport: { width: 1440, height: 900 },
  });
  await ctx.addCookies([{ name: 'session', value: token, url: BASE }]);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.__voiceClient, null, { timeout: 20000 });
  await page.waitForTimeout(1200);
  check('登录后主界面可见', await page.locator('#appShell').isVisible());
  check('默认主题为商务蓝', await page.evaluate(() => {
    const t = document.documentElement.dataset.theme;
    return t !== 'graphite' && t !== 'light';
  }));
  check('三主菜单齐全', (await page.locator('#navChat, #navContacts, #navMeet').count()) === 3);
  check('主界面无页面滚动条', await page.evaluate(() => !(document.documentElement.scrollHeight > window.innerHeight + 1)));
  await page.screenshot({ path: `${OUT}/02-main.png` });

  // ---------- 3. 设置面板 ----------
  await page.locator('#authUserInfo').click();
  await page.waitForSelector('#settingsModal:not(.hidden)', { timeout: 5000 });
  check('设置面板打开', true);
  check('个人信息（姓名/手机/邮箱）', (await page.locator('#settingsNameText').textContent()).trim().length > 0
    && (await page.locator('#settingsEmail').textContent()).includes('@'));
  // P6c：资料默认只读展示，点「修改」才进入编辑
  check('资料默认只读（不自动聚焦）', !(await page.locator('#settingsNameEditor').isVisible())
    && (await page.evaluate(() => document.activeElement?.id || '')) !== 'settingsName');
  check('主题 3 套可选', (await page.locator('.theme-option').count()) === 3);
  check('消息通知开关', await page.locator('#notifyToggle').isVisible());
  check('聊天记录导出按钮', await page.locator('#exportChatBtn').isVisible());
  check('账号退出按钮', await page.locator('#settingsLogout').isVisible());
  check('关于-版本号', /\d/.test(await page.locator('#aboutVersion').textContent()));
  await page.screenshot({ path: `${OUT}/03-settings.png` });

  // ---------- 4. 主题切换 ----------
  await page.locator('[data-theme-id="graphite"]').click();
  await page.waitForTimeout(300);
  check('切到石墨主题', (await page.evaluate(() => document.documentElement.dataset.theme)) === 'graphite');
  await page.screenshot({ path: `${OUT}/04-theme-graphite.png` });
  await page.locator('[data-theme-id="light"]').click();
  await page.waitForTimeout(300);
  check('切到浅色主题', (await page.evaluate(() => document.documentElement.dataset.theme)) === 'light');
  await page.screenshot({ path: `${OUT}/05-theme-light.png` });
  await page.locator('[data-theme-id="blue"]').click();
  await page.waitForTimeout(200);
  await page.locator('#settingsClose').click();

  // ---------- 5. 好友搜索（朋友搜索消息不再报未知类型） ----------
  const errorsBefore = errors.length;
  await page.locator('#navContacts').click();
  await page.locator('#contactsBtn').click();
  await page.waitForSelector('#contactsPanel:not(.hidden)');
  await page.locator('#contactSearchInput').fill('测试乙');
  await page.locator('#contactSearchBtn').click();
  await page.waitForTimeout(1800);
  check('好友搜索返回结果', (await page.locator('#contactSearchResult').textContent()).includes('测试乙'));
  const toast = await page.locator('#toast').textContent().catch(() => '');
  check('无「未知消息类型」错误', !/未知消息类型/.test(toast), toast.slice(0, 40));
  await page.screenshot({ path: `${OUT}/06-search.png` });

  // ---------- 6. 切换菜单后布局不变形 ----------
  await page.locator('#navChat').click();
  await page.waitForTimeout(500);
  check('切换菜单后添加好友页关闭', await page.locator('#contactsPanel').evaluate((el) => el.classList.contains('hidden')));
  check('列表栏仅一个视图可见', await page.evaluate(() => {
    const pages = [...document.querySelectorAll('#listPanel .listpage, #listPanel .addfriend-page')];
    return pages.filter((el) => !el.classList.contains('hidden')).length === 1;
  }));
  check('切换后仍无页面滚动条', await page.evaluate(() => !(document.documentElement.scrollHeight > window.innerHeight + 1)));
  await page.screenshot({ path: `${OUT}/07-after-switch.png` });

  // ---------- 7. 导出聊天记录 ----------
  await page.locator('#authUserInfo').click();
  const dlPromise = page.waitForEvent('download', { timeout: 15000 });
  await page.locator('#exportChatBtn').click();
  try {
    const download = await dlPromise;
    const file = await download.path();
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    check('聊天记录导出成功', Array.isArray(json.conversations), download.suggestedFilename());
  } catch (e) {
    check('聊天记录导出成功', false, e.message);
  }
  await page.locator('#settingsClose').click();

  // ---------- 8. 运行期错误 ----------
  check('运行期无 JS 错误', errors.length === errorsBefore, errors.slice(0, 2).join(' | '));
  await ctx.close();

  // ---------- 9. 移动端 ----------
  const mctx = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 375, height: 812 },
    isMobile: true,
    hasTouch: true,
  });
  await mctx.addCookies([{ name: 'session', value: token, url: BASE }]);
  const mp = await mctx.newPage();
  await mp.goto(BASE, { waitUntil: 'domcontentloaded' });
  await mp.waitForFunction(() => !!window.__voiceClient, null, { timeout: 20000 });
  await mp.waitForTimeout(1200);
  const navVisible = await mp.locator('#navChat, #navContacts, #navMeet').first().isVisible();
  check('移动端底部导航可见', navVisible);
  await mp.screenshot({ path: `${OUT}/08-mobile-chat.png` });
  await mp.locator('#authUserInfo').click();
  await mp.waitForTimeout(400);
  check('移动端设置面板可用', await mp.locator('#settingsModal:not(.hidden)').isVisible());
  await mp.screenshot({ path: `${OUT}/09-mobile-settings.png` });
  await mctx.close();

  await browser.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n===== 部署真机：${results.length - failed.length}/${results.length} 通过 =====`);
  if (failed.length) {
    console.log('失败项：' + failed.map((f) => f.name).join('；'));
    process.exitCode = 1;
  }
})().catch((e) => { console.error(e); process.exit(1); });
