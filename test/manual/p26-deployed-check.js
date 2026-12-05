'use strict';
/**
 * P26 真机验收：应用/设置 UI 高端化 + 长内容显示 + AI 通话记录。
 * PC 1440×900 与手机 390×844 双端，全部走部署环境真实浏览器点击。
 * 用法：ADMIN_TOKEN=<临时管理员会话> node test/manual/p26-deployed-check.js
 */
const { chromium } = require('playwright-core');
const path = require('node:path');
const fs = require('node:fs');

const BASE = process.env.AGENT_TEST_URL || 'https://trimdata.cn:2006';
const OUT = path.resolve(__dirname, '../../test-artifacts/p26');
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;
if (!ADMIN_TOKEN) { console.error('请设置 ADMIN_TOKEN'); process.exit(1); }

const checks = [];
function check(name, ok, extra) {
  checks.push({ name, ok: Boolean(ok), extra });
  console.log(`${ok ? 'PASS ' : 'FAIL '}${name}${extra ? ' :: ' + extra : ''}`);
}
async function loginCookie(account, password) {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account, password }),
  });
  return (res.headers.get('set-cookie') || '').match(/session=([^;]+)/)?.[1];
}
async function newCtx(browser, viewport, token) {
  const ctx = await browser.newContext({ viewport, ignoreHTTPSErrors: true });
  await ctx.addCookies([{ name: 'session', value: token, domain: new URL(BASE).hostname, path: '/', secure: true }]);
  return ctx;
}
async function openAppCenter(page, label) {
  // 桌面：rail 应用中心；手机：可能需先展开。两者都点 #navApps。
  await page.locator('#navApps').click();
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(OUT, `${label}-apps.png`) });
}
async function verifyApps(page, label) {
  const groups = await page.locator('#viewApps .apps-group').count();
  check(`${label} 应用中心分 3 组`, groups === 3, String(groups));
  const hasKnowledge = await page.locator('#appKnowledge').count();
  check(`${label} 知识库入口已补齐`, hasKnowledge === 1);
  const svgs = await page.locator('#viewApps .apps-nav-ico svg').count();
  check(`${label} 应用图标为线性 SVG`, svgs >= 6, String(svgs));
  const selectedInsight = await page.evaluate(() => {
    const active = document.querySelector('#viewApps .apps-nav-item.active')
      || document.querySelector('.rail-btn.active');
    if (!active) return 'no-active';
    const cs = getComputedStyle(active);
    return cs.boxShadow.includes('inset') ? 'inset' : cs.boxShadow;
  });
  check(`${label} 选中态为左侧指示条`, selectedInsight === 'inset', selectedInsight);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
  check(`${label} 应用中心无横向溢出`, !overflow);
}
async function verifySettings(page, label) {
  await page.locator('#authUserInfo').click();
  await page.waitForTimeout(400);
  // 手机端可能先进二级菜单，点第一个分区
  if (await page.locator('#settingsMenu').isVisible().catch(() => false)) {
    await page.locator('#settingsMenu [data-settings-pane]').first().click().catch(() => {});
    await page.waitForTimeout(300);
  }
  await page.screenshot({ path: path.join(OUT, `${label}-settings.png`) });
  const tabs = await page.locator('.settings-nav [role="tab"], .settings-menu-list [role="tab"]').count();
  check(`${label} 设置导航有 tab 语义`, tabs >= 5, String(tabs));
  const emoji = await page.evaluate(() => {
    const nav = document.querySelector('.settings-nav') || document.querySelector('.settings-menu-list');
    return nav ? /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(nav.textContent) : false;
  });
  check(`${label} 设置图标无 emoji`, !emoji);
  const switches = await page.locator('[role="switch"]').count();
  check(`${label} 开关为轨道 switch`, switches >= 2, String(switches));
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
  check(`${label} 设置页无横向溢出`, !overflow);
}
async function verifyCallRecord(page, label, userToken) {
  // 打开智能体会话 → 语音通话 → 挂断 → 应出现 kind='call' 的通话卡片
  await page.locator('#navChat').click();
  for (let i = 0; i < 6; i++) {
    await page.locator('#navContacts').click().catch(() => {});
    if (await page.evaluate(() => !document.getElementById('viewContacts')?.classList.contains('hidden'))) break;
    await page.waitForTimeout(500);
  }
  await page.waitForSelector('.contact-row [data-dm]', { state: 'attached', timeout: 20000 });
  await page.locator('.contact-row', { hasText: '风扇管家' }).first().locator('[data-dm]').click({ force: true });
  await page.waitForSelector('#chatInput:visible', { timeout: 15000 });
  await page.locator('#dmCallVoice').click();
  await page.waitForSelector('#aiCallOverlay:not(.hidden)', { timeout: 15000 });
  await page.waitForTimeout(1200);
  await page.locator('#aiCallHangup').click();
  await page.waitForFunction(() => document.getElementById('aiCallOverlay')?.classList.contains('hidden'), null, { timeout: 5000 });
  await page.waitForTimeout(1500);
  const cards = await page.locator('.chat-call-msg[data-call-record]').count();
  check(`${label} AI 通话挂断后生成通话记录卡片`, cards >= 1, String(cards));
  await page.screenshot({ path: path.join(OUT, `${label}-call-record.png`) });
}
(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({
    executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    headless: true,
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  });
  const userToken = await loginCookie(
    process.env.AGENT_TEST_ACCOUNT || '13900000001',
    process.env.AGENT_TEST_PASSWORD || '123456',
  );
  if (!userToken) throw new Error('测试账号登录失败');

  for (const [label, viewport] of [['pc', { width: 1440, height: 900 }], ['mobile', { width: 390, height: 844 }]]) {
    const ctx = await newCtx(browser, viewport, ADMIN_TOKEN);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await openAppCenter(page, label);
    await verifyApps(page, label);
    await verifySettings(page, label);
    check(`${label} 无 JS 报错`, errors.length === 0, errors.join(' | '));
    await ctx.close();
  }
  for (const [label, viewport] of [['pc', { width: 1440, height: 900 }], ['mobile', { width: 390, height: 844 }]]) {
    const ctx = await newCtx(browser, viewport, userToken);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await verifyCallRecord(page, label, userToken);
    check(`${label} 通话记录流程无 JS 报错`, errors.length === 0, errors.join(' | '));
    await ctx.close();
  }
  await browser.close();
  const passed = checks.filter((c) => c.ok).length;
  console.log(`RESULT ${passed}/${checks.length}`);
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(checks, null, 2));
  process.exitCode = passed === checks.length ? 0 : 1;
})().catch((e) => { console.error(e); process.exitCode = 1; });
