'use strict';

/**
 * P2 部署真机验证（准则 8.0：以部署服务器浏览器真实测试为准）
 * 目标：https://example.com:2006
 * 验证：未登录拦截 → 登录页渲染 → 种子管理员登录 → 主界面 → 刷新保持 → 登出
 * 运行：CHROME_PATH=... node test/p2-deployed-verify.js
 */
const fs = require('node:fs');
const { chromium } = require('playwright-core');

const URL = process.env.DEPLOY_URL || 'https://example.com:2006';
const CHROME = process.env.CHROME_PATH;

function findChrome() {
  if (CHROME && fs.existsSync(CHROME)) return CHROME;
  const candidates = [
    'C:\\Users\\Hi\\AppData\\Local\\ms-playwright\\chromium-1248\\chrome-win64\\chrome.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium',
  ];
  return candidates.find((p) => fs.existsSync(p));
}

(async () => {
  const chrome = findChrome();
  if (!chrome) { console.error('NO_CHROME'); process.exit(2); }
  const browser = await chromium.launch({
    executablePath: chrome, headless: true,
    args: ['--ignore-certificate-errors', '--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  });
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await ctx.newPage();
  const results = [];
  try {
    // 1. 未登录访问 → 显示登录页
    await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector('#authPage:not(.hidden)', { timeout: 15000 });
    results.push(['未登录拦截登录页', 'PASS']);

    // 2. 登录页表单渲染
    await page.waitForSelector('#authForm');
    const hasAccount = await page.locator('#authEmail').count();
    const hasPassword = await page.locator('#authPassword').count();
    results.push(['登录表单渲染', hasAccount && hasPassword ? 'PASS' : 'FAIL']);

    // 3. 种子管理员登录（手机号 + 密码）；凭据从环境变量读取，绝不硬编码入库
    const seedAccount = process.env.SEED_ACCOUNT || '13800000000';
    const seedPassword = process.env.SEED_PASSWORD;
    if (!seedPassword) { console.error('需设置 SEED_PASSWORD 环境变量'); process.exit(3); }
    await page.locator('#authEmail').fill(seedAccount);
    await page.locator('#authPassword').fill(seedPassword);
    await page.locator('#authSubmit').click();
    await page.locator('#authPage').waitFor({ state: 'hidden', timeout: 20000 });
    await page.waitForFunction(() => !!window.__voiceClient, { timeout: 15000 });
    results.push(['种子管理员登录进入主界面', 'PASS']);

    // 4. 刷新保持登录
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#authPage').waitFor({ state: 'hidden', timeout: 15000 });
    await page.waitForFunction(() => !!window.__voiceClient, { timeout: 15000 });
    results.push(['刷新保持登录', 'PASS']);

    // 5. 当前用户显示
    const userInfo = await page.locator('#authUserInfo').textContent();
    results.push(['当前用户显示', userInfo && userInfo.includes('管理员') ? 'PASS' : `FAIL(${userInfo})`]);

    // 6. 登出
    await page.locator('#logoutBtn').click();
    await page.waitForSelector('#authPage:not(.hidden)', { timeout: 15000 });
    results.push(['登出回登录页', 'PASS']);

    // 7. 错误密码被拒
    await page.locator('#authEmail').fill('13800000000');
    await page.locator('#authPassword').fill('wrongpass');
    await page.locator('#authSubmit').click();
    await page.waitForSelector('#authError:not(.hidden)', { timeout: 15000 });
    const errText = await page.locator('#authError').textContent();
    results.push(['错误密码被拒', errText && errText.length > 0 ? 'PASS' : 'FAIL']);

    // 截图证据
    const dir = require('node:path').join(__dirname, 'test-artifacts');
    require('node:fs').mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: require('node:path').join(dir, 'p2-deployed-login.png'), fullPage: true });
  } catch (e) {
    results.push(['执行异常', 'FAIL: ' + e.message]);
  } finally {
    await browser.close();
  }
  console.log('\n=== P2 部署真机验证结果 ===');
  for (const [name, status] of results) console.log(`${status.startsWith('PASS') ? '✅' : '❌'} ${name}: ${status}`);
  const pass = results.every(([, s]) => s.startsWith('PASS'));
  console.log(`\n总计 ${results.length} 项，${pass ? '全部通过' : '存在失败'}`);
  process.exit(pass ? 0 : 1);
})();
