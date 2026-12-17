'use strict';

/** P40 部署验收：PC + 手机浏览器真实点击/触控，验证应用中心导航与返回 */
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const BASE = process.env.DEPLOY_URL || 'https://trimdata.cn:2006';
// §2.5：账号由环境变量注入（TEST_USER/TEST_PASSWORD），兜底为生产库里的临时测试账号
const ACCOUNT = process.env.TEST_USER || '19900000001';
const PASSWORD = process.env.TEST_PASSWORD || 'Jinglei@2026';
const ARTIFACTS = path.join(__dirname, '..', 'artifacts', 'p40-deployed');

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

async function login(page) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 40000 });
  await page.waitForSelector('#authEmail', { timeout: 20000 });
  await page.locator('#authEmail').fill(ACCOUNT);
  await page.locator('#authPassword').fill(PASSWORD);
  await page.locator('#authSubmit').click();
  await page.waitForSelector('#appShell:not(.hidden)', { timeout: 30000 });
  await page.waitForFunction(() => window.__voiceClient?.ws?.readyState === 1, null, { timeout: 20000 });
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function swipe(page, x1, y1, x2, y2) {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x1, y: y1 }] });
    await pause(30);
    for (let i = 1; i <= 8; i += 1) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: x1 + (x2 - x1) * i / 8, y: y1 + (y2 - y1) * i / 8 }],
      });
      await pause(16);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await pause(80);
  } finally {
    await cdp.detach();
  }
}
async function swipeUntil(page, x1, y1, x2, y2, predicate) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await swipe(page, x1, y1, x2, y2);
    try {
      await page.waitForFunction(predicate, null, { timeout: 6000 });
      return;
    } catch (e) {
      if (attempt === 3) throw e;
      await page.waitForTimeout(500);
    }
  }
}

async function swipeNav(page, x1, x2, expected) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await swipe(page, x1, 360, x2, 360);
    try {
      await page.waitForFunction((nav) => window.__voiceClient?.activeNav === nav, expected, { timeout: 6000 });
      return;
    } catch (e) {
      if (attempt === 1) throw e;
      await page.waitForTimeout(600);
    }
  }
}

(async () => {
  const chromePath = findChrome();
  if (!chromePath) throw new Error('未找到 Chrome，请设置 CHROME_PATH');
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  const browser = await chromium.launch({
    executablePath: chromePath,
    headless: true,
    args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
    ignoreHTTPSErrors: true,
  });
  try {
    // ---------- PC ----------
    {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, ignoreHTTPSErrors: true });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      try {
        await login(page);
        check('PC 一级菜单只有三项', await page.locator('.rail-btn:visible').count() === 3);
        check('PC 会议/聊聊不在一级菜单', !(await page.locator('#navMeet').isVisible()) && !(await page.locator('#navMoments').isVisible()));
        await page.locator('#navApps').click();
        const order = await page.locator('#appsNav .apps-nav-item').evaluateAll((ns) => ns.slice(0, 2).map((n) => n.id));
        check('PC 应用中心前两项为会议/聊聊', JSON.stringify(order) === JSON.stringify(['appMeet', 'appMoments']), JSON.stringify(order));
        await page.locator('#appMeet').click();
        await page.waitForFunction(() => window.__voiceClient?.activeApp === 'meet', null, { timeout: 8000 });
        await page.screenshot({ path: path.join(ARTIFACTS, 'pc-meet.png') });
        check('PC 应用中心会议入口居中且保留二级菜单',
          (await page.locator('#viewMeet').isVisible()) && (await page.locator('#viewApps').isVisible()) &&
          (await page.evaluate(() => window.__voiceClient.activeNav)) === 'apps');
        await page.locator('#appMoments').click();
        await page.waitForFunction(() => window.__voiceClient?.activeApp === 'moments', null, { timeout: 8000 });
        await page.screenshot({ path: path.join(ARTIFACTS, 'pc-moments.png') });
        check('PC 聊聊不跳转且保留二级菜单',
          (await page.locator('#momentsView').isVisible()) && (await page.locator('#viewApps').isVisible()) &&
          (await page.evaluate(() => window.__voiceClient.activeNav)) === 'apps');
        check('PC 无页面异常', errors.length === 0, errors.join('; '));
      } finally {
        await context.close();
      }
    }

    // ---------- 手机 ----------
    {
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, ignoreHTTPSErrors: true,
      });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      try {
        await login(page);
        check('手机一级菜单只有三项', await page.locator('.rail-btn:visible').count() === 3);
        await swipeNav(page, 300, 90, 'contacts');
        await swipeNav(page, 200, 360, 'chat');
        await swipeNav(page, 300, 90, 'contacts');
        await swipeNav(page, 300, 90, 'apps');
        check('手机左右滑动切换一级菜单', true);

        await page.locator('#navContacts').click();
        await page.locator('.contact-row').first().click();
        await page.waitForFunction(() => !document.getElementById('contactProfile').classList.contains('hidden'));
        // 边缘右滑偶发竞态（P34/P35 复核同结论）：单次 swipe 不稳，用 swipeUntil 重试（同文件设置页已验证的模式）
        await swipeUntil(page, 8, 400, 220, 400, () => document.getElementById('contactProfile').classList.contains('hidden'));
        check('手机资料页边缘右滑返回', true);

        await page.locator('.contact-row').first().click();
        await page.locator('#cpChat').click();
        await page.waitForFunction(() => !document.getElementById('chatWindow').classList.contains('hidden'));
        await page.screenshot({ path: path.join(ARTIFACTS, 'mobile-dm.png') });
        await swipeUntil(page, 8, 400, 220, 400, () => document.getElementById('chatWindow').classList.contains('hidden'));
        check('手机会话页边缘右滑返回', true);

        await page.locator('#authUserInfo').click();
        check('手机二级菜单含个人设置', await page.locator('[data-menu="profile"]').isVisible());
        check('设置打开时头像高亮且一级菜单无高亮',
          (await page.locator('#authUserInfo.active').count()) === 1 && (await page.locator('.rail-btn.active').count()) === 0);
        check('个人设置默认选中', await page.locator('[data-menu="profile"].active').count() === 1);
        await page.locator('[data-menu="system"]').click();
        await page.waitForFunction(() => !document.getElementById('settingsPage').classList.contains('hidden'));
        check('浏览器设置含个人设置/安装入口且隐藏原生面板',
          (await page.locator('.settings-nav-item[data-settings="profile"]').count()) === 1 &&
          (await page.locator('#browserInstallBtn').isVisible()) &&
          !(await page.locator('#nativeSettingsGroup').isVisible()));
        await page.evaluate(() => document.querySelector('[data-settings="records"]')?.click());
        check('设置分区只通过点击切换', await page.locator('[data-settings-pane="records"]').isVisible());
        await swipeUntil(page, 200, 300, 380, 300, () => {
          const p = document.getElementById('settingsPage');
          return Boolean(p && p.classList.contains('hidden'));
        });
        check('设置子页右滑直接回应用中心', await page.evaluate(() => window.__voiceClient?.activeNav) === 'apps');

        await page.locator('#navApps').click();
        check('手机应用中心只显示二级菜单',
          (await page.locator('#viewApps').isVisible()) && !(await page.locator('#mainArea').isVisible()));
        check('应用中心首页不高亮客服',
          (await page.locator('.apps-nav-item.active').count()) === 0 &&
          (await page.locator('.apps-switch-item.active').count()) === 0);
        await swipeUntil(page, 200, 360, 380, 360, () => window.__voiceClient?.activeNav === 'contacts');
        check('应用中心右滑回到通讯录', await page.evaluate(() => window.__voiceClient?.activeNav) === 'contacts');
        await swipeUntil(page, 300, 360, 120, 360, () => window.__voiceClient?.activeNav === 'apps');
        await swipeUntil(page, 300, 360, 120, 360, () => {
          const p = document.getElementById('settingsPage');
          return Boolean(p && !p.classList.contains('hidden'));
        });
        check('应用中心左滑进入设置', await page.locator('#settingsMenu').isVisible());
        await page.locator('[data-menu="system"]').click();
        await page.waitForFunction(() => !document.querySelector('[data-settings-pane="system"]').classList.contains('hidden'));
        await swipeUntil(page, 200, 300, 380, 300, () => {
          const p = document.getElementById('settingsPage');
          return Boolean(p && p.classList.contains('hidden'));
        });
        check('设置子页右滑回应用中心', await page.evaluate(() => window.__voiceClient?.activeNav) === 'apps');
        await page.locator('#appMeet').click();
        await page.waitForFunction(() => window.__voiceClient?.activeApp === 'meet', null, { timeout: 8000 });
        await page.screenshot({ path: path.join(ARTIFACTS, 'mobile-meet-entry.png') });
        check('手机会议入口可从二级菜单进入', await page.locator('#viewMeet').isVisible());
        await swipe(page, 8, 400, 220, 400);
        await page.waitForFunction(() => !window.__voiceClient?._appsSubOpen, null, { timeout: 6000 });
        check('手机会议入口返回二级菜单', await page.locator('#viewApps').isVisible());

        await page.locator('#appMoments').click();
        await page.waitForFunction(() => window.__voiceClient?.activeApp === 'moments', null, { timeout: 8000 });
        await page.screenshot({ path: path.join(ARTIFACTS, 'mobile-moments.png') });
        check('手机聊聊从二级菜单进入', await page.locator('#momentsView').isVisible());
        await swipe(page, 8, 400, 220, 400);
        await page.waitForFunction(() => !window.__voiceClient?._appsSubOpen, null, { timeout: 6000 });
        check('手机聊聊返回二级菜单', await page.locator('#viewApps').isVisible());

        // 应用中心已分组化（§13.27）：客服中心在默认折叠的「业务支撑」分组里，先展开再点
        await page.locator('#appsGroupBusinessToggle').click();
        await page.waitForFunction(() => document.querySelector('[data-group="business"]')?.getAttribute('data-expanded') === 'true', null, { timeout: 6000 });
        await page.locator('#appDuty').click();
        // #12：iframe 改走 frameNav(location.replace)，src 属性保持不变，须读实际文档地址
        await page.waitForFunction(() => {
          const frame = document.getElementById('appsFrame');
          try { return /duty\.html/.test(frame.contentWindow.location.href); } catch { return false; }
        }, null, { timeout: 8000 });
        await swipe(page, 8, 30, 220, 30);
        await page.waitForFunction(() => !window.__voiceClient?._appsSubOpen, null, { timeout: 6000 });
        check('手机内嵌应用返回二级菜单', await page.locator('#viewApps').isVisible());
        check('手机无页面异常', errors.length === 0, errors.join('; '));
      } finally {
        await context.close();
      }
    }

    // ---------- 手机浏览器返回键（独立 history，避免上面多次手势干扰） ----------
    {
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, ignoreHTTPSErrors: true,
      });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      try {
        await login(page);
        await page.locator('#navContacts').click();
        await page.locator('.contact-row').first().click();
        await page.locator('#cpChat').click();
        await page.waitForFunction(() => !document.getElementById('chatWindow').classList.contains('hidden'));
        await page.goBack({ waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => document.getElementById('chatWindow').classList.contains('hidden'), null, { timeout: 6000 });
        check('手机浏览器返回键回到列表', true);
        check('手机浏览器返回无页面异常', errors.length === 0, errors.join('; '));
      } finally {
        await context.close();
      }
    }
    // ---------- #12：手机原生 history.back() 连续 3 轮（iframe 联合历史回归） ----------
    {
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, ignoreHTTPSErrors: true,
      });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      try {
        await login(page);
        await page.locator('#navApps').click();
        const toggle = page.locator('#appsGroupBusinessToggle');
        if (await toggle.count() && await toggle.isVisible() && await toggle.getAttribute('data-expanded') !== 'true') {
          await toggle.click();
        }
        await page.evaluate(() => {
          window.__issue12Pops = [];
          window.addEventListener('popstate', (e) => window.__issue12Pops.push(e.state));
        });
        let rounds = 0;
        for (let round = 1; round <= 3; round += 1) {
          await page.locator('#appDuty').click();
          await page.waitForFunction(() => {
            const frame = document.getElementById('appsFrame');
            try { return /duty\.html/.test(frame.contentWindow.location.href); } catch { return false; }
          }, null, { timeout: 8000 });
          const before = await page.evaluate(() => ({
            pops: window.__issue12Pops.length,
            state: history.state,
            len: history.length,
          }));
          if (!before.state?.__jingleiNav) throw new Error(`#12 R${round} 进入子页未 push 导航历史`);
          await page.evaluate(() => history.back());
          await page.waitForFunction((n) => window.__issue12Pops.length > n, before.pops, { timeout: 6000 })
            .catch(() => { throw new Error(`#12 R${round} 原生返回未触发 popstate`); });
          const after = await page.evaluate(() => ({
            pops: window.__issue12Pops.length,
            state: history.state,
            len: history.length,
            stack: (window.JingleiNavigation?.stack || []).length,
            subOpen: document.getElementById('appShell')?.classList.contains('apps-sub-open'),
            frame: (() => { try { return document.getElementById('appsFrame').contentWindow.location.href; } catch { return 'ERR'; } })(),
          }));
          if (after.pops !== before.pops + 1 || after.state !== null || after.stack !== 0 ||
              after.subOpen !== false || after.frame !== 'about:blank' || after.len > before.len) {
            throw new Error(`#12 R${round} 返回后状态异常：${JSON.stringify(after)}`);
          }
          rounds = round;
          await new Promise((r) => setTimeout(r, 750));
        }
        check(`手机原生返回连续 ${rounds} 轮每轮触发 popstate 且回到应用中心`, true);
        check('手机原生返回无页面异常', errors.length === 0, errors.join('; '));
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nP40 部署验收：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) process.exitCode = 1;
})().catch((e) => {
  console.error('P40 部署验收失败：', e);
  process.exitCode = 1;
});
