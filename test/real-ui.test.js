'use strict';

/**
 * 真实 UI 回归测试（TDD RED 阶段）
 *
 * 与 e2e.test.js / deployed.test.js 的关键区别：所有业务动作都通过真实
 * locator.click() / 真实鼠标事件完成，不直接调用 window.__voiceClient 的内部
 * 业务方法。内部状态仅在断言"结果是否同步到位"时读取。
 *
 * 目标地址默认 https://example.com:2006（自签名证书，context 需 ignoreHTTPSErrors）。
 *   DEPLOY_URL=https://example.com:2006 CHROME_PATH="..." npm run test:real-ui
 */
const fs = require('node:fs');
const path = require('node:path');
const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');

const DEPLOY_URL = process.env.DEPLOY_URL || 'https://example.com:2006';
const ARTIFACTS_DIR = path.join(__dirname, 'test-artifacts');
fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });

function findChrome() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  return candidates.find((p) => fs.existsSync(p));
}

const chromePath = findChrome();
const browserTest = chromePath ? test : test.skip;
let browser;

before(async () => {
  if (!chromePath) return;
  browser = await chromium.launch({
    executablePath: chromePath,
    headless: true,
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      '--ignore-certificate-errors',
      '--no-sandbox',
    ],
  });
});

after(async () => {
  if (browser) await browser.close();
});

/** 创建一个已加载部署页、进入 idle 的浏览器上下文/页面 */
async function newPage() {
  const context = await browser.newContext({
    permissions: ['microphone', 'camera'],
    ignoreHTTPSErrors: true, // 自签名证书
    acceptDownloads: true,   // 测试 B 需要接收文件
  });
  const page = await context.newPage();
  await page.goto(DEPLOY_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 20000 });
  return { context, page };
}

/** 随机会议号（4~16 位字母数字），避免并发/重跑时互相干扰 */
function randomRoom(prefix) {
  return `${prefix}${Date.now().toString(36).toUpperCase()}${Math.floor(Math.random() * 1000)}`.slice(0, 16);
}

/** 通过真实 UI 加入会议 */
async function joinMeeting(page, room, { video = false, mode = 'mesh' } = {}) {
  // 入会前先切到「多人会议」tab，会议表单才可见
  await page.locator('#tabMeeting').click();
  await page.locator('#meetRoomInput').fill(room);
  await page.locator('#meetMode').selectOption(mode);
  if (video) await page.locator('#meetVideo').check();
  else await page.locator('#meetVideo').uncheck();
  await page.locator('#meetJoinBtn').click();
  await page.waitForFunction(() => window.__voiceClient?.meeting?.joined === true, null, { timeout: 25000 });
}

/** 等待两人会议的两两 Mesh 连接建立（不固定 sleep） */
async function waitForMeshPeer(page) {
  await page.waitForFunction(() => {
    const m = window.__voiceClient?.meeting;
    if (!m) return false;
    const conns = [...(m.connections?.values() ?? [])];
    return conns.length >= 1 && conns.every((c) => c.pc.connectionState === 'connected');
  }, null, { timeout: 40000 });
}

/** 远端 tile 里的 video（排除本地画面与共享画面） */
const REMOTE_VIDEO = '#meetGrid .meet-tile[data-peer] video';

// ---------------------------------------------------------------- 测试 A
browserTest('测试A：远端视频真实渲染（非黑屏像素采样 + 截图）', { timeout: 180000 }, async (t) => {
  const room = randomRoom('VID');
  const a = await newPage();
  const b = await newPage();
  try {
    await joinMeeting(a.page, room, { video: true, mode: 'mesh' });
    await joinMeeting(b.page, room, { video: true, mode: 'mesh' });
    await Promise.all([waitForMeshPeer(a.page), waitForMeshPeer(b.page)]);

    for (const { page } of [a, b]) {
      await page.locator(REMOTE_VIDEO).first().waitFor({ state: 'attached', timeout: 20000 });
      // 条件等待：远端 video 真正有画面并在播放，而不是固定 sleep
      await page.waitForFunction((selector) => {
        const videos = [...document.querySelectorAll(selector)];
        return videos.length > 0 && videos.every(
          (v) => v.videoWidth > 0 && v.readyState >= 2 && !v.paused && v.currentTime > 0,
        );
      }, REMOTE_VIDEO, { timeout: 30000 });
    }

    for (const [label, { page }] of [['A', a], ['B', b]]) {
      // 离屏 canvas 采样：返回每个远端 video 的亮度 min/max/avg；
      // 跨域/tainted 之类异常在页面内 catch 后回落为播放进度断言。
      const samples = await page.evaluate((selector) => {
        const videos = [...document.querySelectorAll(selector)];
        return videos.map((video, index) => {
          const base = {
            index,
            videoWidth: video.videoWidth,
            readyState: video.readyState,
            paused: video.paused,
            currentTime: video.currentTime,
          };
          try {
            const canvas = document.createElement('canvas');
            canvas.width = 64;
            canvas.height = 64;
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
            let min = 255;
            let max = 0;
            let sum = 0;
            for (let p = 0; p < data.length; p += 4) {
              const lum = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
              min = Math.min(min, lum);
              max = Math.max(max, lum);
              sum += lum;
            }
            return { ...base, min, max, avg: sum / (data.length / 4), error: null };
          } catch (err) {
            return { ...base, min: null, max: null, avg: null, error: String(err) };
          }
        });
      }, REMOTE_VIDEO);

      assert.ok(samples.length > 0, `${label} 端应至少有一个远端 video`);
      for (const s of samples) {
        assert.ok(
          s.videoWidth > 0 && s.readyState >= 2 && !s.paused,
          `${label} 端远端视频应真实播放，实际 ${JSON.stringify(s)}`,
        );
        if (!s.error && s.min !== null) {
          assert.ok(
            s.max - s.min > 10 || s.avg > 5,
            `${label} 端远端画面不应是全黑，实际亮度 ${JSON.stringify(s)}`,
          );
        } else {
          t.diagnostic(`${label} 端像素采样不可用（${s.error}），改用 currentTime 递增作为 fallback`);
          await page.waitForFunction(
            ({ selector, index, before }) => {
              const v = [...document.querySelectorAll(selector)][index];
              return v && v.videoWidth > 0 && v.readyState >= 2 && !v.paused && v.currentTime > before + 0.1;
            },
            { selector: REMOTE_VIDEO, index: s.index, before: s.currentTime },
            { timeout: 10000 },
          );
        }
      }

      const shot = path.join(ARTIFACTS_DIR, `real-ui-remote-video-${label}.png`);
      await page.screenshot({ path: shot, fullPage: true });
      t.diagnostic(`${label} 端截图已保存：${shot}`);
    }
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

// ---------------------------------------------------------------- 测试 B
browserTest('测试B：文件传输真实 UI 路径（待发送 → 发送 → 接收提示 → 下载落地）', { timeout: 150000 }, async (t) => {
  const room = randomRoom('FILE');
  const sender = await newPage();
  const receiver = await newPage();
  try {
    await joinMeeting(sender.page, room, { video: false });
    await joinMeeting(receiver.page, room, { video: false });
    await Promise.all([waitForMeshPeer(sender.page), waitForMeshPeer(receiver.page)]);

    const content = 'real-ui file transfer path\n'.repeat(200);

    // 全程只走真实 UI：打开面板 → 点"选择文件" → setInputFiles
    await sender.page.locator('#fileBtn').click();
    await sender.page.locator('#filePanel').waitFor({ state: 'visible', timeout: 5000 });
    await sender.page.locator('#filePick').click();
    await sender.page.locator('#fileInput').setInputFiles({
      name: 'real-ui.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from(content),
    });

    // 关键期望：选文件后应先进入"待发送"列表，有一个 [data-send]「发送」按钮。
    await sender.page.locator('#fileList .file-row').first().waitFor({ state: 'visible', timeout: 5000 });
    const sendButton = sender.page.locator('[data-send]').first();
    assert.ok(
      await sender.page.locator('[data-send]').count() > 0,
      `选择文件后应出现「待发送」行及 [data-send]「发送」按钮；当前文件列表：${await sender.page.locator('#fileList').innerText()}`,
    );
    await sendButton.click();

    // 接收方即使没打开 #filePanel，也应该有可见的接收提示（含 data-accept）
    assert.equal(
      await receiver.page.locator('#filePanel').isVisible(),
      false,
      '本测试刻意不打开接收方的文件面板，接收提示应常驻可见',
    );
    const acceptButton = receiver.page.locator('[data-accept]').first();
    await acceptButton.waitFor({ state: 'visible', timeout: 12000 });

    const downloadPromise = receiver.page.waitForEvent('download', { timeout: 20000 });
    await acceptButton.click();
    const download = await downloadPromise;
    assert.equal(download.suggestedFilename(), 'real-ui.txt');
    const downloadPath = await download.path();
    assert.equal(fs.readFileSync(downloadPath, 'utf8'), content, '下载文件的内容应与发送内容一致');
    t.diagnostic('文件已通过真实 UI 路径落地并校验一致');
  } finally {
    await sender.context.close();
    await receiver.context.close();
  }
});

// ---------------------------------------------------------------- 测试 C
browserTest('测试C：白板真实绘制同步（鼠标画线 → 对端 strokes 同步）', { timeout: 150000 }, async (t) => {
  const room = randomRoom('BOARD');
  const a = await newPage();
  const b = await newPage();
  try {
    await joinMeeting(a.page, room, { video: false });
    await joinMeeting(b.page, room, { video: false });
    await Promise.all([waitForMeshPeer(a.page), waitForMeshPeer(b.page)]);

    for (const { page } of [a, b]) {
      await page.locator('#boardBtn').click();
      await page.locator('#boardPanel').waitFor({ state: 'visible', timeout: 5000 });
      await page.locator('#boardCanvas').scrollIntoViewIfNeeded();
      // 面板由 hidden 变可见后 canvas 才拿到真实尺寸
      await page.waitForFunction(() => {
        const c = document.getElementById('boardCanvas');
        return Boolean(c && c.width > 0 && c.height > 0);
      }, null, { timeout: 5000 });
    }

    const box = await a.page.locator('#boardCanvas').boundingBox();
    assert.ok(box, '白板画布应可见并有尺寸');
    await a.page.mouse.move(box.x + 30, box.y + 30);
    await a.page.mouse.down();
    await a.page.mouse.move(box.x + 180, box.y + 140, { steps: 12 });
    await a.page.mouse.up();

    // 绘制动作走真实鼠标事件；这里读取状态仅用于断言同步结果
    await b.page.waitForFunction(() => window.__voiceClient.board?.strokes.length > 0, null, { timeout: 12000 });
    const strokeCount = await b.page.evaluate(() => window.__voiceClient.board.strokes.length);
    assert.ok(strokeCount > 0, `对端应同步到至少一笔，实际 ${strokeCount}`);
    t.diagnostic(`对端已同步 ${strokeCount} 笔`);
  } finally {
    await a.context.close();
    await b.context.close();
  }
});
