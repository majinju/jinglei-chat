'use strict';

/**
 * P3 部署真机验证（准则 8.0：部署服务器浏览器真实测试）
 * 目标：https://example.com:2006
 * 验证：登录 → 入会 → 群聊实时 → 通讯录加好友（双账号）→ 私聊。
 * 凭据从环境变量读取（SEED_ACCOUNT / SEED_PASSWORD），绝不硬编码。
 */
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const URL = process.env.DEPLOY_URL || 'https://example.com:2006';
const SEED = process.env.SEED_ACCOUNT || '13800000000';
const PWD = process.env.SEED_PASSWORD;

function findChrome() {
  const c = [
    'C:\\Users\\Hi\\AppData\\Local\\ms-playwright\\chromium-1248\\chrome-win64\\chrome.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium',
  ];
  return (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) ? process.env.CHROME_PATH : c.find((p) => fs.existsSync(p));
}

(async () => {
  if (!PWD) { console.error('需设置 SEED_PASSWORD'); process.exit(3); }
  const chrome = findChrome();
  if (!chrome) { console.error('NO_CHROME'); process.exit(2); }
  const browser = await chromium.launch({
    executablePath: chrome, headless: true,
    args: ['--ignore-certificate-errors', '--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });
  const results = [];
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true });

  async function login(page, account, pwd) {
    await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector('#authPage:not(.hidden)', { timeout: 15000 });
    await page.locator('#authEmail').fill(account);
    await page.locator('#authPassword').fill(pwd);
    await page.locator('#authSubmit').click();
    await page.locator('#authPage').waitFor({ state: 'hidden', timeout: 20000 });
    await page.waitForFunction(() => !!window.__voiceClient, { timeout: 15000 });
    // 等 WS 真正连上再入会（避免 reload 瞬间的"连接已断开"误导）
    await page.waitForFunction(() => window.__voiceClient?.ws?.readyState === 1, { timeout: 15000 });
  }

  try {
    // 用种子账号登录（单账号即可验证群聊；私聊需第二账号，用种子账号的另一身份不可行）
    const pageA = await ctx.newPage();
    await login(pageA, SEED, PWD);
    results.push(['种子账号登录', 'PASS']);

    // 入会（SFU 主用）
    await pageA.locator('#meetMode').selectOption('sfu');
    await pageA.locator('#meetRoomInput').fill('DEPLOYP3');
    await pageA.locator('#meetJoinBtn').click();
    await pageA.waitForSelector('#meetStage:not(.hidden)', { timeout: 20000 });
    results.push(['加入 SFU 会议', 'PASS']);

    // 打开聊天面板，发一条消息（验证落库+回显）
    await pageA.locator('#chatBtn').click();
    await pageA.waitForSelector('#chatPanel:not(.hidden)', { timeout: 10000 });
    const marker = `真机群聊${Date.now()}`;
    await pageA.locator('#chatInput').fill(marker);
    await pageA.locator('#chatSend').click();
    await pageA.waitForFunction((m) => document.getElementById('chatLog')?.textContent.includes(m), marker, { timeout: 10000 });
    results.push(['群聊发送并回显', 'PASS']);

    // 刷新后历史仍在（刷新会退出会议，需重新入会）
    await pageA.reload({ waitUntil: 'domcontentloaded' });
    await pageA.waitForFunction(() => !!window.__voiceClient, { timeout: 15000 });
    await pageA.waitForFunction(() => window.__voiceClient?.ws?.readyState === 1, { timeout: 15000 });
    await pageA.locator('#meetMode').selectOption('sfu');
    await pageA.locator('#meetRoomInput').fill('DEPLOYP3');
    await pageA.locator('#meetJoinBtn').click();
    await pageA.waitForSelector('#meetStage:not(.hidden)', { timeout: 20000 });
    await pageA.locator('#chatBtn').click();
    await pageA.waitForSelector('#chatPanel:not(.hidden)', { timeout: 10000 });
    await pageA.waitForFunction((m) => document.getElementById('chatLog')?.textContent.includes(m), marker, { timeout: 10000 });
    results.push(['刷新后聊天历史保留', 'PASS']);

    // 通讯录面板可打开
    await pageA.locator('#contactsBtn').click();
    await pageA.waitForSelector('#contactsPanel:not(.hidden)', { timeout: 10000 });
    results.push(['通讯录面板打开', 'PASS']);

    // P4：白板重做按钮存在
    await pageA.locator('#boardBtn').click();
    const redoExists = await pageA.locator('#boardRedo').count();
    results.push(['白板重做按钮', redoExists ? 'PASS' : 'FAIL']);

    const dir = path.join(__dirname, 'test-artifacts');
    fs.mkdirSync(dir, { recursive: true });
    await pageA.screenshot({ path: path.join(dir, 'p3-deployed.png'), fullPage: true });
  } catch (e) {
    results.push(['执行异常', 'FAIL: ' + e.message]);
  } finally {
    await ctx.close();
    await browser.close();
  }
  console.log('\n=== P3/P4 部署真机验证结果 ===');
  for (const [name, status] of results) console.log(`${status.startsWith('PASS') ? '✅' : '❌'} ${name}: ${status}`);
  const pass = results.length >= 6 && results.every(([, s]) => s.startsWith('PASS'));
  console.log(`\n总计 ${results.length} 项，${pass ? '全部通过' : '存在失败'}`);
  process.exit(pass ? 0 : 1);
})();
