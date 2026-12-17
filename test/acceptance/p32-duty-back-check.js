'use strict';

/**
 * P32 客服中心「系统返回键多次操作出现空白页」复现脚本（浏览器，手机视口）。
 * 模拟系统返回：调用 JingleiNavigation.back({native:true,useHistory:false})，与 Android
 * OnBackPressedCallback 走同一路径；每轮：进入客服 → 系统返回，重复 4 次。
 * 观察每次返回后：appsView 是否可见、是否 apps-home 空白态、stack 是否残留、iframe src。
 * page.evaluate 只做「触发返回」和「读状态」，不绕过业务逻辑。
 */
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const BASE = process.env.DEPLOY_URL || 'https://trimdata.cn:2006';
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const ART = path.join(__dirname, '..', 'artifacts', 'p32-duty-back');
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const locVisible = async (loc) => (await loc.count()) > 0 && await loc.first().isVisible();
fs.mkdirSync(ART, { recursive: true });

async function main() {
  const browser = await chromium.launch({ executablePath: CHROME, headless: true,
    args: ['--no-sandbox', '--use-fake-ui-for-media-stream'] });
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, ignoreHTTPSErrors: true,
  });
  const page = await ctx.newPage();
  try {
    await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await page.waitForSelector('#authEmail', { timeout: 30000 });
    await page.locator('#authEmail').fill('19900000001');
    await page.locator('#authPassword').fill('Jinglei@2026');
    await page.locator('#authSubmit').click();
    await page.waitForSelector('#appShell:not(.hidden)', { timeout: 90000 });
    await pause(500);

    const state = () => page.evaluate(() => {
      const v = document.getElementById('appsView');
      const f = document.getElementById('appsFrame');
      const sh = document.getElementById('appShell');
      const cs = v ? getComputedStyle(v) : null;
      return {
        stack: (window.JingleiNavigation?.stack || []).map((e) => e.key),
        appsViewHidden: v ? v.classList.contains('hidden') : null,
        appsHome: v ? v.classList.contains('apps-home') : null,
        appsViewDisplay: cs ? cs.display : null,
        appsViewRect: v ? (() => { const r = v.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; })() : null,
        frameSrc: f ? String(f.src).slice(-40) : null,
        subOpen: sh ? sh.classList.contains('apps-sub-open') : null,
        mobileMain: sh ? sh.classList.contains('mobile-main') : null,
        historyLen: history.length,
        historyState: (() => { try { return history.state; } catch { return null; } })(),
      };
    });

    // 进入应用中心；手机端「客服中心」在「业务支撑」折叠组内，先展开
    await page.locator('#navApps').click();
    await pause(800);
    const toggle = page.locator('#appsGroupBusinessToggle');
    if (await locVisible(toggle)) {
      const expanded = await toggle.getAttribute('data-expanded');
      if (expanded !== 'true') await toggle.click();
      await pause(400);
    }
    console.log('初始应用中心', JSON.stringify(await state()));

    for (let round = 1; round <= 4; round += 1) {
      // 手机端点主区域切换条或业务支撑组里的客服中心
      const selectors = ['.apps-switch-item[data-app="duty"]', '#appDuty'];
      let clicked = false;
      for (const sel of selectors) {
        const loc = page.locator(sel);
        if (await loc.count() && await loc.first().isVisible()) {
          await loc.first().click();
          clicked = true;
          break;
        }
      }
      if (!clicked) throw new Error('找不到可见的客服中心入口');
      await pause(1200);
      const inDuty = await state();
      console.log(`第${round}轮 进入客服`, JSON.stringify(inDuty));
      await page.screenshot({ path: path.join(ART, `r${round}-in-duty.png`) });

      // 系统返回：Android OnBackPressedCallback 调 back({native:true})，默认消费 history，
      // popstate 由 lastBackAt 700ms 窗口拦截，不会二次消费——和真机走同一条路径。
      await page.evaluate(() => window.JingleiNavigation.back({ native: true }));
      await pause(900);
      const after = await state();
      console.log(`第${round}轮 系统返回后`, JSON.stringify(after));
      await page.screenshot({ path: path.join(ART, `r${round}-after-back.png`) });

      // 判据：返回后 appsView 应隐藏（手机端回到应用中心列表）；若可见且 appsHome/无内容 → 空白页
      const blank = after.appsViewHidden === false && (after.appsHome === true || after.appsViewRect?.h > 200);
      console.log(`第${round}轮 判定: ${blank ? 'BLANK? 应用视图仍显示' : 'OK 应用视图已隐藏'}`);
    }
  } finally {
    await browser.close();
  }
}
main().catch((e) => { console.error('FATAL', e); process.exitCode = 1; });
