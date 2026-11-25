'use strict';

/**
 * P17 部署验收：验证线上 Web 端已加载原生桥接与本地存储，并在浏览器模式下安全降级。
 * 用法：node test/manual/p17-native-deployed.js
 */
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const URL = process.env.DEPLOY_URL || 'https://trimdata.cn:2006';
const OUT = path.join(__dirname, '..', 'artifacts', 'p17-native');

function findChrome() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const base = path.join(process.env.LOCALAPPDATA || '', 'ms-playwright');
  if (fs.existsSync(base)) {
    for (const dir of fs.readdirSync(base)) {
      if (!dir.startsWith('chromium-')) continue;
      for (const rel of ['chrome-win64/chrome.exe', 'chrome-win/chrome.exe', 'chrome-linux/chrome', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium']) {
        const p = path.join(base, dir, rel);
        if (fs.existsSync(p)) return p;
      }
    }
  }
  return '/usr/bin/chromium';
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({
    executablePath: findChrome(),
    headless: true,
    args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
    ignoreHTTPSErrors: true,
  });
  const results = [];
  const check = (name, ok, detail) => results.push({ name, ok: Boolean(ok), detail });

  try {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });

    // 体验账号登录（共享账号，仅用于验收）
    await page.waitForFunction(() => Boolean(window.createChatUI), null, { timeout: 20000 });
    await page.waitForSelector('#authForm', { state: 'visible', timeout: 10000 }).catch(() => {});
    if (await page.locator('#authForm').isVisible().catch(() => false)) {
      await page.locator('#authEmail').fill('19900000001');
      await page.locator('#authPassword').fill('Jinglei@2026');
      await page.locator('#authForm button[type="submit"]').click();
    }
    await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 20000 });

    const bridge = await page.evaluate(async () => {
      const b = window.JingleiNativeBridge;
      if (!b) return null;
      await b.storeSet('p17-check', 'ok');
      return { isNative: b.isNative, platform: b.platform, value: await b.storeGet('p17-check') };
    });
    check('原生桥接脚本已加载', Boolean(bridge), bridge);
    check('浏览器环境安全降级', bridge && bridge.isNative === false && bridge.platform === 'web', bridge);
    check('本地键值存储可用', bridge && bridge.value === 'ok', bridge);

    const local = await page.evaluate(async () => {
      const l = window.JingleiLocal;
      if (!l) return null;
      await l.init(19900000001);
      await l.merge('dm', 196, [{ seq: 1, content: 'P17 本地缓存验收', senderId: 19900000001 }]);
      const msgs = await l.load('dm', 196);
      const stats = await l.stats();
      return { count: msgs.length, content: msgs[0]?.content, stats };
    });
    check('聊天记录本地存储可用', local && local.count === 1 && local.content === 'P17 本地缓存验收', local);

    await page.evaluate(() => window.SettingsPanel?.open?.());
    await page.waitForSelector('#settingsPage:not(.hidden)');
    await page.locator('.settings-nav-item[data-settings="system"]').click();
    await page.waitForSelector('[data-settings-pane="system"]:not(.hidden)');
    await page.waitForFunction(() => /已缓存/.test(document.querySelector('#localStoreStats')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
    const panel = await page.locator('#nativeSettingsGroup').isVisible();
    const statsText = await page.locator('#localStoreStats').textContent();
    check('设置页显示原生/本地存储区', panel, statsText);
    check('设置页本地缓存统计正确', /已缓存\s*1\s*条消息/.test(statsText || ''), statsText);
    await page.screenshot({ path: path.join(OUT, 'settings-native.png'), fullPage: true });

    check('页面无未捕获异常', errors.length === 0, errors);
    await context.close();
  } finally {
    await browser.close();
  }

  const passed = results.filter((r) => r.ok).length;
  console.log(JSON.stringify({ url: URL, passed, total: results.length, results }, null, 2));
  if (passed !== results.length) process.exitCode = 1;
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
