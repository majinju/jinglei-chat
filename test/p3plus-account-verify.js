'use strict';
/**
 * P3+ 公网真机验证（本轮改动）：
 * ① 登录 → 账号卡显示「姓名（账号）」
 * ② 会议昵称默认账号姓名（入会后成员 tile 显示姓名）
 * ③ iceServers 含自建 TURN（example.com:40016）
 * ④ 忘记密码 UI 入口 + 未注册邮箱正确报错
 * 全部走真实 UI 点击（反假绿铁律）。
 */
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const DEPLOY_URL = process.env.DEPLOY_URL || 'https://example.com:2006';
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
// 凭据从环境变量读取（不硬编码）；账号需在目标环境预先存在
const ACCOUNT = {
  account: process.env.VTF_ACCOUNT || '13800009999',
  password: process.env.VTF_PASSWORD || '',
  name: process.env.VTF_NAME || '验证测试',
};
const outDir = path.join(__dirname, 'test-artifacts');
fs.mkdirSync(outDir, { recursive: true });

(async () => {
  const browser = await chromium.launch({
    executablePath: CHROME, headless: true,
    args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });
  const results = [];
  const check = (name, ok, detail) => { results.push({ name, ok, detail }); console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name} — ${detail}`); };

  // ---------- ① 登录 + 账号卡 ----------
  const page = await (await browser.newContext({ ignoreHTTPSErrors: true, permissions: ['microphone', 'camera'] })).newPage();
  await page.goto(DEPLOY_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#authPage:not(.hidden)', { timeout: 15000 });
  await page.locator('#authEmail').fill(ACCOUNT.account);
  await page.locator('#authPassword').fill(ACCOUNT.password);
  await page.locator('#authSubmit').click();
  await page.locator('#authPage').waitFor({ state: 'hidden', timeout: 15000 });
  await page.waitForFunction(() => !!window.__voiceClient, null, { timeout: 15000 });
  // 等 WS welcome（this.id 由 welcome 填充）后再读 iceServers / 入会
  await page.waitForFunction(() => !!window.__voiceClient?.id, null, { timeout: 15000 });
  await page.waitForFunction(() => document.getElementById('myAccount')?.textContent?.includes('验证测试'), null, { timeout: 10000 });
  const accountText = await page.locator('#myAccount').textContent();
  check('① 账号卡显示姓名（账号）', accountText.includes('验证测试') && accountText.includes('13800009999'), accountText);

  // ---------- ③ TURN 下发 ----------
  const ice = await page.evaluate(() => window.__voiceClient.iceServers || []);
  const turn = ice.find((s) => (s.urls || []).some?.((u) => /turn:example\.com:40016/.test(u)) || /turn:example\.com:40016/.test(s.urls || ''));
  check('③ iceServers 含自建 TURN 40016', !!turn, JSON.stringify(ice).slice(0, 160));

  // ---------- ② 会议昵称默认账号姓名 ----------
  const room = 'ACC' + Math.floor(Math.random() * 9000 + 1000);
  await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });
  await page.locator('#meetRoomInput').fill(room);
  await page.locator('#meetJoinBtn').click();
  await page.waitForFunction(() => window.__voiceClient?.meeting?.joined === true, null, { timeout: 20000 });
  await page.waitForFunction(() => (window.__voiceClient?.meeting?.peers?.size ?? 0) >= 0, null, { timeout: 5000 });
  // 第二个浏览器加入同一会议（无需登录？生产鉴权要求 WS 会话 → 也登录）
  const page2 = await (await browser.newContext({ ignoreHTTPSErrors: true, permissions: ['microphone', 'camera'] })).newPage();
  await page2.goto(DEPLOY_URL, { waitUntil: 'domcontentloaded' });
  await page2.waitForSelector('#authPage:not(.hidden)', { timeout: 15000 });
  await page2.locator('#authEmail').fill(ACCOUNT.account);
  await page2.locator('#authPassword').fill(ACCOUNT.password);
  await page2.locator('#authSubmit').click();
  await page2.locator('#authPage').waitFor({ state: 'hidden', timeout: 15000 });
  await page2.waitForFunction(() => !!window.__voiceClient?.id, null, { timeout: 15000 });
  await page2.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });
  await page2.locator('#meetRoomInput').fill(room);
  await page2.locator('#meetJoinBtn').click();
  await page2.waitForFunction(() => window.__voiceClient?.meeting?.joined === true, null, { timeout: 20000 });
  await page.waitForTimeout(1500);
  // A 应看到 B 的 tile 名称为「验证测试」（同一账号昵称默认账号姓名）
  const gridText = await page.locator('#meetGrid').textContent();
  check('② 成员 tile 显示账号姓名（非编号）', gridText.includes('验证测试'), `会议网格文本: ${gridText.slice(0, 80)}`);
  await page.screenshot({ path: path.join(outDir, 'acc-nickname.png') });

  // ---------- ④ 忘记密码 UI ----------
  await page2.locator('#logoutBtn').click();
  await page2.waitForSelector('#authPage:not(.hidden)', { timeout: 15000 });
  await page2.locator('#forgotBtn').click();
  await page2.waitForSelector('#authCode', { timeout: 8000 });
  await page2.locator('#authEmail').fill(`nobody${Date.now()}@example.com`);
  await page2.locator('#sendCodeBtn').click();
  await page2.waitForSelector('#authError:not(.hidden)', { timeout: 10000 });
  const errText = await page2.locator('#authError').textContent();
  check('④ 忘记密码入口 + 未注册邮箱报错', /未注册/.test(errText), errText.trim());
  await page2.screenshot({ path: path.join(outDir, 'acc-forgot.png') });

  const pass = results.filter((r) => r.ok).length;
  console.log(`\n===== 公网账号体系验证: ${pass}/${results.length} =====`);
  await browser.close();
  process.exit(pass === results.length ? 0 : 1);
})().catch((e) => { console.error('[FATAL]', e.message); process.exit(2); });
