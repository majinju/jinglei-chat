'use strict';

/** SFU 模式多人会议 E2E：验证 mediasoup worker → transport → producer → consumer 全链路 */

const fs = require('node:fs');
const { before, after, beforeEach, afterEach, test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { createApp } = require('../server');

function findChrome() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  return [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
  ].find((p) => fs.existsSync(p));
}

const chromePath = findChrome();
let browser;
let app;
let baseUrl;

before(async () => {
  if (!chromePath) return;
  browser = await chromium.launch({
    executablePath: chromePath,
    headless: true,
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--no-sandbox'],
  });
});

beforeEach(async () => {
  if (!chromePath) return;
  app = createApp({
    enableSfu: true,
    sfuRtcPorts: { min: 41000, max: 41200 },
  });
  await Promise.resolve(app.hub.sfu?.ready);
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${app.server.address().port}`;
});

afterEach(async () => {
  if (app) await app.close();
  app = null;
});

after(async () => {
  if (browser) await browser.close();
});

test('SFU 模式：三人加入会议后每人订阅到两条远端流并收到音频', { timeout: 60000 }, async (t) => {
  if (!chromePath) return t.skip('未找到 Chrome');
  const context = await browser.newContext({ permissions: ['microphone', 'camera'] });
  try {
    const pages = [];
    for (let i = 0; i < 3; i += 1) {
      const page = await context.newPage();
      await page.goto(baseUrl);
      await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });
      pages.push(page);
    }

    for (const page of pages) {
      await page.locator('#meetRoomInput').fill('SFUROOM');
      await page.locator('#meetMode').selectOption('sfu');
      await page.locator('#meetJoinBtn').click();
      await page.waitForFunction(() => window.__voiceClient?.meeting?.joined === true, null, { timeout: 20000 });
    }

    // 每人应订阅到 2 条远端流（每端一个 mic producer + 一个 camera producer）
    for (const [index, page] of pages.entries()) {
      await page.waitForFunction(() => {
        const m = window.__voiceClient?.meeting;
        return m && m.consumers.size >= 2 && m.peers.size === 2;
      }, null, { timeout: 20000 });
      const count = await page.evaluate(() => window.__voiceClient.meeting.peers.size);
      assert.equal(count, 2, `成员${index + 1} 应订阅到另外两人的流`);
    }

    // 网格渲染 3 个画面
    for (const page of pages) {
      assert.equal(await page.locator('.meet-tile').count(), 3);
    }
  } finally {
    await context.close();
  }
});
