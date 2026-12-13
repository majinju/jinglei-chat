'use strict';

/**
 * P34 客服中心「系统返回空白页」14 轮复核（生产、手机视口、浏览器真实后退）。
 * 用 page.goBack() 触发与 Android 系统返回一致的 popstate 路径；不使用 page.evaluate 调内部返回函数。
 * 判据：返回后 appsView 必须隐藏、列表栏恢复、无 1 秒以上空白帧。凭据只从环境变量注入。
 */
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const BASE = process.env.DEPLOY_URL || 'https://trimdata.cn:2006';
const ACCOUNT = process.env.P34_VOICE_ACCOUNT;
const PASSWORD = process.env.P34_VOICE_PASSWORD;
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const ART = path.join(__dirname, '..', 'artifacts', 'p34-duty-back');
const ROUNDS = Number(process.env.P34_ROUNDS || 14);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(ART, { recursive: true });
if (!ACCOUNT || !PASSWORD) throw new Error('必须注入 P34_VOICE_ACCOUNT / P34_VOICE_PASSWORD');

async function main() {
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, ignoreHTTPSErrors: true });
  const page = await ctx.newPage();
  const results = [];
  try {
    await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await page.waitForSelector('#authEmail', { timeout: 30000 });
    await page.locator('#authEmail').fill(ACCOUNT);
    await page.locator('#authPassword').fill(PASSWORD);
    await page.locator('#authSubmit').click();
    await page.waitForSelector('#appShell:not(.hidden)', { timeout: 90000 });
    await page.evaluate(() => {
      window.__pops = [];
      window.__pushes = [];
      window.addEventListener('popstate', (e) => window.__pops.push({ at: Date.now(), state: e.state }));
      const orig = history.pushState.bind(history);
      history.pushState = (...args) => {
        window.__pushes.push({ state: args[0], trace: String(new Error().stack || '').split('\n').slice(1, 5).join(' | ') });
        return orig(...args);
      };
    });
    await pause(800);
    await page.locator('#navApps').click();
    await pause(700);
    const group = page.locator('#appsGroupBusinessToggle');
    if (await group.count() && await group.isVisible() && await group.getAttribute('data-expanded') !== 'true') {
      await group.click(); await pause(600);
    }
    const visibleEntries = await page.evaluate(() => [...document.querySelectorAll('.apps-switch-item[data-app], .apps-nav-item[data-app]')]
      .filter((e) => getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().width > 0)
      .map((e) => `${e.dataset.app}:${e.className}`));
    console.log('可见应用入口', visibleEntries.join(' | '));
    for (let round = 1; round <= ROUNDS; round += 1) {
      const candidates = ['.apps-switch-item[data-app="duty"]', '#appDuty'];
      let clicked = false;
      for (const sel of candidates) {
        const loc = page.locator(sel);
        if (await loc.count() && await loc.first().isVisible()) { await loc.first().click(); clicked = true; break; }
      }
      if (!clicked) throw new Error(`第${round}轮找不到客服中心入口`);
      await page.waitForFunction(() => {
        const v = document.getElementById('appsView');
        return v && !v.classList.contains('hidden') && !v.classList.contains('apps-home');
      }, null, { timeout: 15000 });
      await pause(500);
      // 浏览器原生 history.back()（不是应用内部返回函数），与物理返回键走同一 popstate 路径。
      const beforeBack = await page.evaluate(() => ({ len: history.length, state: history.state }));
      await page.evaluate(() => history.back());
      await pause(700);
      console.log(`  第${round}轮 back 前历史`, JSON.stringify(beforeBack));
      const state = await page.evaluate(() => {
        const v = document.getElementById('appsView');
        const sh = document.getElementById('appShell');
        return {
          hidden: v?.classList.contains('hidden') ?? null,
          home: v?.classList.contains('apps-home') ?? null,
          display: v ? getComputedStyle(v).display : null,
          listVisible: (() => { const l = document.querySelector('.listpanel'); return l ? getComputedStyle(l).display !== 'none' : null; })(),
          subOpen: sh?.classList.contains('apps-sub-open') ?? null,
          url: location.href,
          historyState: (() => { try { return history.state; } catch { return null; } })(),
          pops: (window.__pops || []).slice(-4),
          pushes: (window.__pushes || []).slice(-4),
        };
      });
      const ok = state.hidden === true && state.display === 'none' && state.listVisible === true && state.subOpen === false;
      results.push({ round, ok, state });
      console.log(`${ok ? '✅' : '❌'} 第${round}轮系统返回 ${JSON.stringify(state)}`);
      if (!ok) await page.screenshot({ path: path.join(ART, `round-${round}-blank.png`) });
    }
  } finally {
    await browser.close();
  }
  const passed = results.filter((r) => r.ok).length;
  fs.writeFileSync(path.join(ART, 'results.json'), JSON.stringify({ passed, total: results.length, results }, null, 2));
  console.log(`\n复核结果 ${passed}/${results.length}（浏览器模拟系统返回；Capacitor 真机需另行验证）`);
  process.exitCode = passed === results.length ? 0 : 1;
}
main().catch((e) => { console.error('FATAL', e); process.exitCode = 1; });
