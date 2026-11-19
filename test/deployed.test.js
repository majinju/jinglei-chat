'use strict';

/**
 * 部署验证测试：驱动本机 Chrome 访问[已部署的服务器地址]，逐项验证功能。
 * 与 e2e.test.js 不同，这里不启动本地服务，直接打真实 HTTPS 部署地址。
 *
 * 用法：
 *   DEPLOY_URL=https://192.0.2.10:2006 CHROME_PATH="..." node --test test/deployed.test.js
 */
const fs = require('node:fs');
const path = require('node:path');
const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');

const DEPLOY_URL = process.env.DEPLOY_URL || 'https://127.0.0.1:2006';

function findChrome() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ];
  return candidates.find((p) => fs.existsSync(p));
}

const chromePath = findChrome();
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
      '--no-sandbox',
      // 自签名证书 & 允许 getDisplayMedia 自动选择（桌面共享测试）
      '--auto-select-desktop-capture-source=Entire screen',
      '--allow-http-screen-capture',
    ],
    ignoreHTTPSErrors: true,
  });
});

after(async () => {
  if (browser) await browser.close();
});

async function newPage(opts = {}) {
  const context = await browser.newContext({
    permissions: ['microphone', 'camera'],
    ignoreHTTPSErrors: true,
    acceptDownloads: true,
    ...opts,
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(DEPLOY_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 15000 });
  // 1:1 通话类用例先切到「语音通话」tab
  await page.locator('#tabCall').click();
  return { context, page, errors };
}

const browserTest = chromePath ? test : test.skip;

// ------------------------------------------------------------------ 基础
browserTest(`① 部署页加载 + 自动分配编号 + WebSocket 连上（${DEPLOY_URL}）`, async () => {
  const { context, page, errors } = await newPage();
  try {
    const id = await page.locator('#myId').textContent();
    assert.match(id, /^\d{6}$/, '应分配 6 位编号');
    assert.deepEqual(errors, [], '页面不应有未捕获异常');
    const mediaOk = await page.evaluate(() => window.__voiceClient.mediaOk);
    assert.equal(mediaOk, true, 'HTTPS 安全上下文下媒体应可用');
    const secure = await page.evaluate(() => window.isSecureContext);
    assert.equal(secure, true, '应为安全上下文');
  } finally {
    await context.close();
  }
});

// ------------------------------------------------------------------ 1:1 语音
browserTest('② 1:1 语音通话：呼叫 → 接听 → 真实音频流动 → 静音 → 挂断', async () => {
  const a = await newPage();
  const b = await newPage();
  try {
    const idB = await b.page.locator('#myId').textContent();
    await a.page.locator('#targetInput').fill(idB);
    await a.page.locator('#callBtn').click();
    await b.page.locator('#incoming').waitFor({ state: 'visible', timeout: 8000 });
    await b.page.locator('#acceptBtn').click();
    await a.page.waitForFunction(() => window.__voiceClient.state === 'connected', null, { timeout: 25000 });
    await b.page.waitForFunction(() => window.__voiceClient.state === 'connected', null, { timeout: 25000 });
    await a.page.waitForTimeout(1800);

    const stats = await a.page.evaluate(async () => {
      const pc = window.__voiceClient.pc;
      const r = await pc.getStats();
      let inbound = 0, outbound = 0;
      r.forEach((s) => {
        if (s.type === 'inbound-rtp' && s.kind === 'audio') inbound = Math.max(inbound, s.bytesReceived || 0);
        if (s.type === 'outbound-rtp' && s.kind === 'audio') outbound = Math.max(outbound, s.bytesSent || 0);
      });
      return { inbound, outbound, connectionState: pc.connectionState };
    });
    assert.equal(stats.connectionState, 'connected');
    assert.ok(stats.outbound > 0 && stats.inbound > 0, `音频应双向流动，实际 ${JSON.stringify(stats)}`);

    await a.page.locator('#muteBtn').click();
    assert.equal(await a.page.evaluate(() => window.__voiceClient.localStream.getAudioTracks()[0].enabled), false);
    await a.page.locator('#hangupBtn').click();
    await a.page.waitForFunction(() => window.__voiceClient.state === 'idle', null, { timeout: 8000 });
    await b.page.waitForFunction(() => window.__voiceClient.state === 'idle', null, { timeout: 8000 });
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

// ------------------------------------------------------------------ 1:1 视频
browserTest('③ 1:1 视频通话：视频开关 → 呼叫 → 双方视频面板显示画面', async () => {
  const a = await newPage();
  const b = await newPage();
  try {
    const idB = await b.page.locator('#myId').textContent();
    await a.page.locator('#videoToggle').check();
    await a.page.locator('#targetInput').fill(idB);
    await a.page.locator('#callBtn').click();
    await b.page.locator('#incoming').waitFor({ state: 'visible', timeout: 8000 });
    await b.page.locator('#acceptBtn').click();
    await a.page.waitForFunction(() => window.__voiceClient.state === 'connected', null, { timeout: 25000 });
    await b.page.waitForFunction(() => window.__voiceClient.state === 'connected', null, { timeout: 25000 });
    await a.page.waitForTimeout(1500);
    assert.equal(await a.page.locator('#videoPanel').isVisible(), true, '主叫应显示视频面板');
    // 远端视频应挂载媒体流（fake device 提供画面）
    const remoteHasStream = await a.page.evaluate(() => Boolean(window.__voiceClient.dom.remoteVideo.srcObject));
    assert.equal(remoteHasStream, true, '主叫应看到远端视频流');
    await a.page.locator('#hangupBtn').click();
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

// ------------------------------------------------------------------ 录音
browserTest('④ 通话录音：接通后开始录音 → 停止 → 录音列表生成条目', async () => {
  const a = await newPage();
  const b = await newPage();
  try {
    const idB = await b.page.locator('#myId').textContent();
    await a.page.locator('#targetInput').fill(idB);
    await a.page.locator('#callBtn').click();
    await b.page.locator('#acceptBtn').click();
    await a.page.waitForFunction(() => window.__voiceClient.state === 'connected', null, { timeout: 25000 });
    await b.page.waitForFunction(() => window.__voiceClient.state === 'connected', null, { timeout: 25000 });

    assert.equal(await a.page.locator('#recordBtn').isVisible(), true, '接通后录音按钮应可见');
    await a.page.locator('#recordBtn').click();
    await a.page.waitForTimeout(1200);
    assert.equal(await a.page.locator('#recBadge').isVisible(), true, '录音中徽标应显示');
    await a.page.locator('#recordBtn').click(); // 停止
    await a.page.waitForTimeout(600);
    const count = await a.page.locator('#recordings > *').count();
    assert.ok(count >= 1, `录音列表应至少生成一条记录，实际 ${count}`);
    await a.page.locator('#hangupBtn').click();
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

// ------------------------------------------------------------------ Mesh 会议
browserTest('⑤ 多人会议 Mesh：三人加入同一会议 → 两两建连 → 网格 3 画面', { timeout: 70000 }, async () => {
  const context = await browser.newContext({ permissions: ['microphone', 'camera'], ignoreHTTPSErrors: true });
  try {
    const pages = [];
    for (let i = 0; i < 3; i += 1) {
      const page = await context.newPage();
      await page.goto(DEPLOY_URL);
      await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 15000 });
      await page.locator('#tabMeeting').click();
      await page.locator('#meetRoomInput').fill('DEPLMESH');
      await page.locator('#meetName').fill(`成员${i + 1}`);
      await page.locator('#meetMode').selectOption('mesh');
      await page.locator('#meetJoinBtn').click();
      await page.waitForFunction(() => window.__voiceClient?.meeting?.joined === true, null, { timeout: 20000 });
      pages.push(page);
    }
    for (const page of pages) {
      await page.waitForFunction(() => {
        const m = window.__voiceClient?.meeting;
        if (!m) return false;
        const list = [...m.connections.values()];
        return list.length === 2 && list.every((c) => c.pc.connectionState === 'connected');
      }, null, { timeout: 30000 });
      assert.equal(await page.locator('.meet-tile').count(), 3, '网格应显示 3 个画面');
    }
    await pages[2].locator('#meetLeaveBtn2').click();
  } finally {
    await context.close();
  }
});

// ------------------------------------------------------------------ SFU 会议
browserTest('⑥ 多人会议 SFU：三人加入 → mediasoup producer/consumer 订阅音频', { timeout: 80000 }, async () => {
  const context = await browser.newContext({ permissions: ['microphone', 'camera'], ignoreHTTPSErrors: true });
  try {
    const pages = [];
    for (let i = 0; i < 3; i += 1) {
      const page = await context.newPage();
      await page.goto(DEPLOY_URL);
      await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 15000 });
      await page.locator('#tabMeeting').click();
      await page.locator('#meetRoomInput').fill('DEPLSFU');
      await page.locator('#meetName').fill(`S${i + 1}`);
      await page.locator('#meetMode').selectOption('sfu');
      await page.locator('#meetJoinBtn').click();
      await page.waitForFunction(() => window.__voiceClient?.meeting?.joined === true, null, { timeout: 20000 });
      pages.push(page);
    }
    // SFU 会话在 app 里以 sfuSession 暴露；等待每人建立 producer 与 consumer
    for (const page of pages) {
      await page.waitForFunction(() => {
        const c = window.__voiceClient;
        const s = c.sfuSession || c.meeting?.sfu || c.meeting;
        const producers = s?.producers?.size ?? s?.producers?.length ?? 0;
        const consumers = s?.consumers?.size ?? s?.consumers?.length ?? 0;
        return producers >= 1 && consumers >= 2;
      }, null, { timeout: 40000 });
    }
    assert.equal(await pages[0].locator('.meet-tile').count(), 3, 'SFU 网格应显示 3 个画面');
    await pages[2].locator('#meetLeaveBtn2').click();
  } finally {
    await context.close();
  }
});

// ------------------------------------------------------------------ 白板
browserTest('⑦ 多人白板：A 画笔迹 → B 实时同步 → 清空广播', { timeout: 60000 }, async () => {
  const context = await browser.newContext({ permissions: ['microphone', 'camera'], ignoreHTTPSErrors: true });
  try {
    const a = await context.newPage();
    const b = await context.newPage();
    for (const page of [a, b]) {
      await page.goto(DEPLOY_URL);
      await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 15000 });
      await page.locator('#tabMeeting').click();
      await page.locator('#meetRoomInput').fill('DEPLBOARD');
      await page.locator('#meetJoinBtn').click();
      await page.waitForFunction(() => window.__voiceClient?.meeting?.joined === true, null, { timeout: 20000 });
      await page.locator('#boardBtn').click();
    }
    const box = await a.locator('#boardCanvas').boundingBox();
    await a.mouse.move(box.x + 40, box.y + 40);
    await a.mouse.down();
    await a.mouse.move(box.x + 180, box.y + 130, { steps: 10 });
    await a.mouse.up();
    await b.waitForFunction(() => window.__voiceClient.board?.strokes.length > 0, null, { timeout: 12000 });
    const pts = await b.evaluate(() => window.__voiceClient.board.strokes[0].points.length);
    assert.ok(pts >= 2, `对端应收到多点笔画，实际 ${pts}`);
    await b.locator('#boardClear').click();
    await a.waitForFunction(() => window.__voiceClient.board?.strokes.length === 0, null, { timeout: 12000 });
  } finally {
    await context.close();
  }
});

// ------------------------------------------------------------------ 文件传输
browserTest('⑧ 会议文件传输：A 发送 → B 接收确认 → 落地内容校验', { timeout: 60000 }, async () => {
  const context = await browser.newContext({
    permissions: ['microphone', 'camera'], ignoreHTTPSErrors: true, acceptDownloads: true,
  });
  try {
    const a = await context.newPage();
    const b = await context.newPage();
    for (const page of [a, b]) {
      await page.goto(DEPLOY_URL);
      await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 15000 });
      await page.locator('#tabMeeting').click();
      await page.locator('#meetRoomInput').fill('DEPLFILE');
      await page.locator('#meetJoinBtn').click();
      await page.waitForFunction(() => window.__voiceClient?.meeting?.joined === true, null, { timeout: 20000 });
    }
    const content = 'deployed file transfer test\n'.repeat(120);
    await a.locator('#fileBtn').click();
    await a.locator('#fileInput').setInputFiles({
      name: 'deploy.txt', mimeType: 'text/plain', buffer: Buffer.from(content),
    });
    // 走真实交互：先进入「待发送」，点「发送」后才发出提议
    await a.locator('[data-send]').first().waitFor({ timeout: 5000 });
    await a.locator('[data-send]').first().click();
    await b.waitForFunction(() => window.__voiceClient.files?.receiving?.size > 0, null, { timeout: 12000 });
    await b.locator('#fileBtn').click();
    // 先注册下载监听再点接收，规避小文件下载竞态
    const downloadPromise = b.waitForEvent('download', { timeout: 20000 });
    await b.locator('[data-accept]').first().click();
    const download = await downloadPromise;
    assert.equal(download.suggestedFilename(), 'deploy.txt');
    const p = await download.path();
    assert.equal(fs.readFileSync(p, 'utf8'), content);
  } finally {
    await context.close();
  }
});

// ------------------------------------------------------------------ 桌面共享
browserTest('⑨ 桌面共享：加入会议后点击共享 → 共享轨道生效', { timeout: 60000 }, async () => {
  const context = await browser.newContext({ permissions: ['microphone', 'camera'], ignoreHTTPSErrors: true });
  try {
    const page = await context.newPage();
    await page.goto(DEPLOY_URL);
    await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 15000 });
    await page.locator('#tabMeeting').click();
    await page.locator('#meetRoomInput').fill('DEPLSHARE');
    await page.locator('#meetJoinBtn').click();
    await page.waitForFunction(() => window.__voiceClient?.meeting?.joined === true, null, { timeout: 20000 });
    await page.locator('#shareBtn').click();
    await page.waitForTimeout(1500);
    const sharing = await page.evaluate(() => {
      const c = window.__voiceClient;
      // 桌面共享会设置 sharing 标志或替换轨道，检测任一种
      if (c.sharing === true) return true;
      const m = c.meeting;
      if (m?.screenStream) return true;
      if (m?.localStream?.getVideoTracks?.().some((t) => t.label.includes('screen') || t.label.includes('Screen'))) return true;
      return false;
    });
    assert.equal(sharing, true, '应进入桌面共享状态');
    await page.locator('#shareBtn').click(); // 停止共享
  } finally {
    await context.close();
  }
});

// ------------------------------------------------------------------ 悬浮窗
browserTest('⑩ 悬浮窗：点击后出现 PiP 或降级小窗', { timeout: 40000 }, async () => {
  const context = await browser.newContext({ permissions: ['microphone', 'camera'], ignoreHTTPSErrors: true });
  try {
    const page = await context.newPage();
    await page.goto(DEPLOY_URL);
    await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 15000 });
    await page.locator('#tabMeeting').click();
    await page.locator('#meetRoomInput').fill('DEPLPIP');
    await page.locator('#meetJoinBtn').click();
    await page.waitForFunction(() => window.__voiceClient?.meeting?.joined === true, null, { timeout: 20000 });
    await page.locator('#pipBtn').click();
    await page.waitForTimeout(1200);
    const pipState = await page.evaluate(() => {
      const c = window.__voiceClient;
      const docPip = Boolean(c.pipWindow) || Boolean(document.pictureInPictureElement);
      const inPage = document.getElementById('inPagePip');
      const fallback = Boolean(inPage && !inPage.classList.contains('hidden'));
      const btnClosed = c.dom?.pipBtn?.textContent?.includes('关闭');
      return { docPip, fallback, btnClosed };
    });
    assert.ok(pipState.docPip || pipState.fallback || pipState.btnClosed,
      `应出现 PiP 或降级小窗，实际 ${JSON.stringify(pipState)}`);
  } finally {
    await context.close();
  }
});
