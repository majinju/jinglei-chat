'use strict';

/**
 * 线上验收：网关大屏「会议」入口 → 生产聊天系统完整链路
 * ------------------------------------------------------------------
 * 票据由生产网关 GET /api/duty/meeting 真实签发（standby 语义，不预检坐席在线），
 * 浏览器直接用该 URL 进入 https://trimdata.cn:2006，验证：
 *   1. 票据自动登录（不停在登录页）
 *   2. 自动打开会议应用并落在「加入会议」标签
 *   3. 左侧一级菜单显示「返回大屏」按钮
 *   4. 点击按钮跳回 back 指定的大屏地址
 *   5. 非网关来源（无 from=gateway）不显示返回按钮
 *
 * 用法：node test/acceptance/gateway-meeting-deployed.js
 * 环境变量：DEPLOY_URL / GATEWAY_URL / BACK_URL / CHROME_PATH
 */
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const BASE = process.env.DEPLOY_URL || 'https://trimdata.cn:2006';
const GATEWAY = process.env.GATEWAY_URL || 'http://10.9.0.8:8081';
const BACK = process.env.BACK_URL || 'https://10.9.0.8:8443/alarm.html?kiosk=1';
const ARTIFACTS = path.join(__dirname, '..', 'artifacts', 'gateway-meeting-deployed');

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ` —— ${detail}` : ''}`);
}

function findChrome() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  return [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].find((p) => fs.existsSync(p));
}

async function meetingUrl() {
  const u = new URL('/api/duty/meeting', GATEWAY);
  u.searchParams.set('back', BACK);
  const res = await fetch(u, { signal: AbortSignal.timeout(20000) });
  const body = await res.json();
  if (!res.ok || !body.success || !body.data?.url) {
    throw new Error(`网关会议票据失败：${res.status} ${JSON.stringify(body).slice(0, 300)}`);
  }
  return body.data.url;
}

async function main() {
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  const entry = await meetingUrl();
  console.log(`会议入口：${entry.replace(/ticket=[^&]+/, 'ticket=***')}`);
  check('网关签出完整首页 URL（带来源/会议/落点/返回地址）',
    entry.includes('from=gateway') && entry.includes('app=meet') &&
    entry.includes('mtab=join') && entry.includes('back='));

  const browser = await chromium.launch({
    executablePath: findChrome(),
    headless: true,
    args: ['--no-sandbox', '--ignore-certificate-errors',
      '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  });
  try {
    // ---- 网关入口 ----
    const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await page.goto(entry, { waitUntil: 'domcontentloaded', timeout: 45000 });

    await page.waitForFunction(() => {
      const a = document.getElementById('authPage');
      return !a || a.classList.contains('hidden');
    }, null, { timeout: 30000 });
    check('票据自动登录（不停在登录页）',
      await page.$eval('#authPage', (el) => el.classList.contains('hidden')));

    await page.waitForFunction(() => document.querySelector('.meet-tab.active')?.dataset.mtab === 'join',
      null, { timeout: 30000 });
    const activeTab = await page.$eval('.meet-tab.active', (el) => el.dataset.mtab);
    check('默认落在「加入会议」标签', activeTab === 'join', `active=${activeTab}`);
    check('加入会议面板可见', await page.$eval('#meetTabJoin', (el) => !el.classList.contains('hidden')));
    check('会议应用视图已打开', await page.$eval('#viewMeet', (el) => !el.classList.contains('hidden')));
    check('网关入口显示「返回大屏」按钮',
      await page.$eval('#navBackToScreen', (el) => !el.classList.contains('hidden')));
    check('票据兑换后 URL 不再含 ticket', !page.url().includes('ticket='));

    await page.waitForSelector('#meetTabJoin input[placeholder*="会议号"]', { timeout: 15000 });
    await page.waitForTimeout(600);
    await page.screenshot({ path: path.join(ARTIFACTS, 'gateway-meeting-join.png') });

    await Promise.all([
      page.waitForURL((u) => u.pathname === '/alarm.html', { timeout: 20000 }).catch(() => {}),
      page.click('#navBackToScreen'),
    ]);
    check('点击「返回大屏」跳回大屏地址', /alarm\.html/.test(page.url()), page.url());
    await ctx.close();

    // ---- 非网关来源：不应出现返回按钮 ----
    const ctx2 = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 900 } });
    const page2 = await ctx2.newPage();
    const plain = new URL(entry);
    plain.searchParams.delete('from');
    plain.searchParams.delete('back');
    await page2.goto(plain.toString(), { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page2.waitForFunction(() => {
      const a = document.getElementById('authPage');
      return !a || a.classList.contains('hidden');
    }, null, { timeout: 30000 });
    check('普通来源不显示「返回大屏」按钮',
      await page2.$eval('#navBackToScreen', (el) => el.classList.contains('hidden')));
    await ctx2.close();

    // ---- 从生产大屏真实点击「会议」按钮 ----
    const ctx3 = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 900 } });
    const page3 = await ctx3.newPage();
    await page3.goto('https://10.9.0.8:8443/alarm.html?kiosk=1',
      { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page3.waitForSelector('#btn-meeting', { state: 'visible', timeout: 20000 });
    await Promise.all([
      page3.waitForURL((u) => u.hostname === 'trimdata.cn', { timeout: 30000 }).catch(() => {}),
      page3.click('#btn-meeting'),
    ]);
    check('大屏点击「会议」跳到生产聊天系统', page3.url().includes('trimdata.cn:2006'), page3.url().slice(0, 120));
    await page3.waitForFunction(() => {
      const a = document.getElementById('authPage');
      return !a || a.classList.contains('hidden');
    }, null, { timeout: 30000 });
    await page3.waitForFunction(() => document.querySelector('.meet-tab.active')?.dataset.mtab === 'join',
      null, { timeout: 30000 });
    check('大屏入口自动登录并落在加入会议标签',
      await page3.$eval('#authPage', (el) => el.classList.contains('hidden')) &&
      await page3.$eval('.meet-tab.active', (el) => el.dataset.mtab) === 'join');
    await page3.waitForSelector('#meetTabJoin input[placeholder*="会议号"]', { timeout: 15000 });
    await page3.waitForTimeout(600);
    await page3.screenshot({ path: path.join(ARTIFACTS, 'from-screen-meeting.png') });

    // 进入后是完整聊天系统（非受限 widget）：其它一级菜单可正常使用
    await page3.click('#navChat');
    check('网关入口进入后聊天可用', await page3.$eval('#viewChatList', (el) => !el.classList.contains('hidden')));
    await page3.click('#navContacts');
    check('网关入口进入后通讯录可用', await page3.$eval('#viewContacts', (el) => !el.classList.contains('hidden')));
    await page3.click('#navApps');
    await page3.waitForTimeout(400);
    check('切回应用中心显示入口首页（P41/P42 既有约定：切走即清空下级页）',
      await page3.$eval('#viewApps', (el) => !el.classList.contains('hidden')));
    await page3.click('#appMeet');
    await page3.waitForFunction(() => document.querySelector('.meet-tab.active')?.dataset.mtab === 'join',
      null, { timeout: 10000 });
    check('从应用中心可再次进入会议加入页',
      await page3.$eval('#viewMeet', (el) => !el.classList.contains('hidden')));

    await Promise.all([
      page3.waitForURL((u) => u.pathname === '/alarm.html', { timeout: 20000 }).catch(() => {}),
      page3.click('#navBackToScreen'),
    ]);
    check('从聊天系统返回大屏', /alarm\.html/.test(page3.url()), page3.url());
    await ctx3.close();
  } finally {
    await browser.close();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过；截图 ${ARTIFACTS}`);
  if (failed.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error('线上验收失败：', err);
  process.exitCode = 1;
});
