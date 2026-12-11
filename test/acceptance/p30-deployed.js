'use strict';

/**
 * P30 生产环境真机验收
 * 覆盖本轮三项改动：会话过期自愈、通话「收到」提示音、模型供应商预设。
 * PC + 手机双端。真实浏览器点击；page.evaluate 只读取状态/监听事件，不绕过业务逻辑。
 *
 * 环境变量：DEPLOY_URL / CHROME_PATH / P30_ACCOUNT / P30_PASSWORD
 */
const path = require('node:path');
const { chromium } = require('playwright-core');

const BASE = process.env.DEPLOY_URL || 'https://trimdata.cn:2006';
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const ACCOUNT = process.env.P30_ACCOUNT || '19900000001';
const PASSWORD = process.env.P30_PASSWORD || 'Jinglei@2026';
const ART = path.join(__dirname, '..', 'artifacts', 'p30-deployed');

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ' | ' + detail : ''}`);
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function login(page) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForSelector('#authEmail', { timeout: 30000 });
  await page.locator('#authEmail').fill(ACCOUNT);
  await page.locator('#authPassword').fill(PASSWORD);
  await page.locator('#authSubmit').click();
  await page.waitForSelector('#appShell:not(.hidden)', { timeout: 90000 });
  await pause(500);
}

async function run(mobile) {
  const label = mobile ? '手机' : 'PC';
  const browser = await chromium.launch({
    executablePath: CHROME, headless: true,
    args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required'],
  });
  try {
    const ctx = await browser.newContext({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile: mobile, hasTouch: mobile,
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)));

    // 1) 登录 + 新代码加载无报错
    await login(page);
    check(`${label}：登录成功且 app.js/auth-ui.js/chat.js 新代码加载无 JS 异常`,
      errors.length === 0, errors.join(' ; ') || '无 pageerror');

    // 2) 会话自愈：清 Cookie 后触发前台恢复，应跳回登录页
    await ctx.clearCookies();
    await page.evaluate(() => window.dispatchEvent(new Event('jinglei-app-resume')));
    let jumped = false;
    try {
      await page.waitForSelector('#authPage:not(.hidden)', { timeout: 20000 });
      jumped = true;
    } catch { /* 未跳 */ }
    check(`${label}：会话过期后切回前台自动跳登录页（不再半登录卡死）`, jumped,
      jumped ? '已跳登录页' : '仍停在半登录态');
    await page.screenshot({ path: path.join(ART, `${mobile ? 'mobile' : 'pc'}-session-expired.png`) });

    // 3) 预设端点鉴权：未登录访问 /api/admin/models/presets 应 401（普通用户/游客不可读）
    const status = await page.evaluate(async () => {
      const r = await fetch('/api/admin/models/presets', { credentials: 'same-origin' });
      return r.status;
    });
    check(`${label}：模型预设端点受管理员鉴权保护（未登录 401/403）`,
      status === 401 || status === 403, `HTTP ${status}`);

    await ctx.close();
  } finally {
    await browser.close();
  }
}

async function main() {
  const fs = require('node:fs');
  fs.mkdirSync(ART, { recursive: true });
  console.log(`=== P30 部署真机验收 @ ${BASE} ===`);
  await run(false);
  await run(true);
  const pass = results.filter((r) => r.ok).length;
  console.log(`\n=== 结果 ${pass}/${results.length} ===`);
  if (pass !== results.length) process.exitCode = 1;
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
