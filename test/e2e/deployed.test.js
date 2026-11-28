'use strict';

/**
 * 部署验证测试：驱动本机 Chrome 访问[已部署的服务器地址]，在「全功能聊天首页」上逐项验证。
 *
 * P39 重写（2026-11-25）：旧版针对免登录的演示页（#myId/#tabCall 直呼），现首页需登录体验账号、
 * 会议需真实存在的房间号，故改造为：登录 A/B → 通话/录音/会议（创建+加入）/白板/文件/共享/PiP 全链路。
 * 用例编号与旧版一一对应，覆盖意图不变；三人会议降为双人（生产仅有 A/B 两个体验账号）。
 *
 * 用法：
 *   DEPLOY_URL=https://trimdata.cn:2006 CHROME_PATH="..." node --test test/e2e/deployed.test.js
 */
const fs = require('node:fs');
const path = require('node:path');
const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');

const DEPLOY_URL = process.env.DEPLOY_URL || 'https://127.0.0.1:2006';
const ACCOUNT_A = '19900000001'; // 体验账号一（id=191）
const ACCOUNT_B = '19900000002'; // 体验账号二（id=196，peerId=196）
const PASSWORD = 'Jinglei@2026';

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

const browserTest = chromePath ? test : test.skip;

// ------------------------------------------------------------------ 助手
/** 打开新页面并完成登录，返回 { context, page }。 */
async function newPage(account = ACCOUNT_A, opts = {}) {
  const context = await browser.newContext({
    permissions: ['microphone', 'camera'],
    ignoreHTTPSErrors: true,
    acceptDownloads: true,
    ...opts,
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await login(page, account);
  return { context, page, errors };
}

async function login(page, account) {
  await page.goto(DEPLOY_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForSelector('#authEmail', { timeout: 20000 });
  await page.locator('#authEmail').fill(account);
  await page.locator('#authPassword').fill(PASSWORD);
  await page.locator('#authSubmit').click();
  await page.waitForSelector('#appShell:not(.hidden)', { timeout: 25000 });
  await page.waitForFunction(() => window.__voiceClient?.ws?.readyState === 1, null, { timeout: 20000 });
  // 清理可能残留的通话状态（连续跑套件时上一轮的来电/呼叫状态会污染断言）
  await page.evaluate(() => {
    const vc = window.__voiceClient;
    vc?.sendQuiet?.({ type: 'reset-call' });
    vc?.endCall?.(false);
  });
  await page.waitForTimeout(400);
}

/** 在已登录页面发起对体验账号二（peerId=196）的 1:1 呼叫并接通，返回 B 的 page。 */
async function connectCall(a, b, { video = false } = {}) {
  await a.page.evaluate((v) => window.__voiceClient._callFriend?.(196, v), video);
  await b.page.locator('#incoming').waitFor({ state: 'visible', timeout: 10000 });
  await b.page.locator('#acceptBtn').click();
  await a.page.waitForFunction(() => window.__voiceClient?.state === 'connected', null, { timeout: 30000 });
  await b.page.waitForFunction(() => window.__voiceClient?.state === 'connected', null, { timeout: 30000 });
}

/** 发起会议（当前登录账号为创建者并自动入会），返回房间号。 */
async function startMeeting(page, { mode = 'mesh' } = {}) {
  await page.evaluate(() => document.getElementById('navMeet').click());
  await page.waitForTimeout(500);
  // 模式选择器在「加入」子页里（可能隐藏），直接设值 + 派发 change
  await page.evaluate((m) => {
    const sel = document.getElementById('meetMode');
    if (sel) {
      sel.value = m;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }, mode);
  await page.locator('#meetStartBtn').click();
  await page.waitForFunction(() => window.__voiceClient?.meeting?.joined === true, null, { timeout: 45000 });
  return page.evaluate(() => window.__voiceClient.meeting.roomId);
}

/** 以指定模式加入已有会议。 */
async function joinMeeting(page, roomId, { mode = 'mesh' } = {}) {
  await page.evaluate(() => document.getElementById('navMeet').click());
  await page.waitForTimeout(500);
  await page.evaluate(({ rid, m }) => {
    document.getElementById('meetRoomInput').value = rid;
    const sel = document.getElementById('meetMode');
    sel.value = m;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    document.getElementById('meetJoinBtn').click();
  }, { rid: roomId, m: mode });
  await page.waitForFunction(() => window.__voiceClient?.meeting?.joined === true, null, { timeout: 45000 });
}

async function leaveMeeting(page) {
  await page.evaluate(() => {
    const btn = document.getElementById('meetLeaveBtn');
    if (btn && !btn.classList.contains('hidden')) btn.click();
  }).catch(() => {});
  await page.waitForTimeout(600);
}

// ------------------------------------------------------------------ 基础
browserTest(`① 部署加载 + 登录 + WebSocket 在线 + 安全上下文（${DEPLOY_URL}）`, async () => {
  const a = await newPage(ACCOUNT_A);
  try {
    assert.equal(await a.page.evaluate(() => window.isSecureContext), true, '应为安全上下文');
    assert.equal(await a.page.evaluate(() => window.__voiceClient?.ws?.readyState), 1, '信令 WS 应在线');
    assert.equal(await a.page.evaluate(() => Boolean(document.getElementById('appShell')?.offsetParent)), true, '应进入主界面');
    assert.deepEqual(a.errors, [], '页面不应有未捕获异常');
  } finally {
    await a.context.close();
  }
});

// ------------------------------------------------------------------ 1:1 语音
browserTest('② 1:1 语音通话：呼叫 → 接听 → 真实音频流动 → 静音 → 挂断', { timeout: 90000 }, async () => {
  const a = await newPage(ACCOUNT_A);
  const b = await newPage(ACCOUNT_B);
  try {
    await connectCall(a, b, { video: false });
    await a.page.waitForTimeout(1800);
    const stats = await a.page.evaluate(async () => {
      const pc = window.__voiceClient.pc;
      const r = await pc.getStats();
      let inbound = 0;
      let outbound = 0;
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
browserTest('③ 1:1 视频通话：视频呼叫 → 接听 → 双方视频面板显示画面', { timeout: 90000 }, async () => {
  const a = await newPage(ACCOUNT_A);
  const b = await newPage(ACCOUNT_B);
  try {
    await connectCall(a, b, { video: true });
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
browserTest('④ 通话录音：接通后开始录音 → 徽标显示 → 停止复位', { timeout: 90000 }, async () => {
  const a = await newPage(ACCOUNT_A);
  const b = await newPage(ACCOUNT_B);
  try {
    await connectCall(a, b, { video: false });

    assert.equal(await a.page.locator('#recordBtn').isVisible(), true, '接通后录音按钮应可见');
    await a.page.locator('#recordBtn').click();
    await a.page.waitForFunction(
      () => window.__voiceClient.dom?.recordBtn?.classList.contains('is-recording'),
      null,
      { timeout: 8000 },
    );
    assert.equal(await a.page.locator('#recBadge').isVisible(), true, '录音中徽标应显示');
    await a.page.locator('#recordBtn').click(); // 停止
    await a.page.waitForFunction(
      () => !window.__voiceClient.dom?.recordBtn?.classList.contains('is-recording'),
      null,
      { timeout: 8000 },
    );
    assert.deepEqual(a.errors, [], '录音起停不应产生未捕获异常');
    await a.page.locator('#hangupBtn').click();
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

// ------------------------------------------------------------------ Mesh 会议
browserTest('⑤ 双人会议 Mesh：创建 + 加入 → 建连 → 网格 2 画面', { timeout: 120000 }, async () => {
  const a = await newPage(ACCOUNT_A);
  const b = await newPage(ACCOUNT_B);
  try {
    const roomId = await startMeeting(a.page, { mode: 'mesh' });
    assert.match(roomId, /^[A-Z0-9]{4,8}$/, `应返回房间号，实际 ${roomId}`);
    await joinMeeting(b.page, roomId, { mode: 'mesh' });
    for (const { page } of [a, b]) {
      await page.waitForFunction(() => {
        const m = window.__voiceClient?.meeting;
        if (!m) return false;
        const list = [...m.connections.values()];
        return list.length === 1 && list.every((c) => c.pc.connectionState === 'connected');
      }, null, { timeout: 40000 });
      assert.equal(await page.locator('.meet-tile').count(), 2, '网格应显示 2 个画面');
    }
  } finally {
    for (const { page } of [a, b]) await leaveMeeting(page);
    await a.context.close();
    await b.context.close();
  }
});

// ------------------------------------------------------------------ SFU 会议
browserTest('⑥ 双人会议 SFU：创建 + 加入 → mediasoup producer/consumer 订阅音频', { timeout: 120000 }, async () => {
  const a = await newPage(ACCOUNT_A);
  const b = await newPage(ACCOUNT_B);
  try {
    const roomId = await startMeeting(a.page, { mode: 'sfu' });
    await joinMeeting(b.page, roomId, { mode: 'sfu' });
    for (const { page } of [a, b]) {
      await page.waitForFunction(() => {
        const c = window.__voiceClient;
        const s = c.sfuSession || c.meeting?.sfu || c.meeting;
        const producers = s?.producers?.size ?? s?.producers?.length ?? 0;
        const consumers = s?.consumers?.size ?? s?.consumers?.length ?? 0;
        return producers >= 1 && consumers >= 1;
      }, null, { timeout: 50000 });
      assert.equal(await page.locator('.meet-tile').count(), 2, 'SFU 网格应显示 2 个画面');
    }
  } finally {
    for (const { page } of [a, b]) await leaveMeeting(page);
    await a.context.close();
    await b.context.close();
  }
});

// ------------------------------------------------------------------ 白板
browserTest('⑦ 会议白板：A 画笔迹 → B 实时同步 → 清空广播', { timeout: 120000 }, async () => {
  const a = await newPage(ACCOUNT_A);
  const b = await newPage(ACCOUNT_B);
  try {
    const roomId = await startMeeting(a.page, { mode: 'mesh' });
    await joinMeeting(b.page, roomId, { mode: 'mesh' });
    for (const { page } of [a, b]) await page.locator('#boardBtn').click();
    const box = await a.page.locator('#boardCanvas').boundingBox();
    await a.page.mouse.move(box.x + 40, box.y + 40);
    await a.page.mouse.down();
    await a.page.mouse.move(box.x + 180, box.y + 130, { steps: 10 });
    await a.page.mouse.up();
    await b.page.waitForFunction(() => window.__voiceClient.board?.strokes.length > 0, null, { timeout: 15000 });
    const pts = await b.page.evaluate(() => window.__voiceClient.board.strokes[0].points.length);
    assert.ok(pts >= 2, `对端应收到多点笔画，实际 ${pts}`);
    await b.page.locator('#boardClear').click();
    await a.page.waitForFunction(() => window.__voiceClient.board?.strokes.length === 0, null, { timeout: 15000 });
  } finally {
    for (const { page } of [a, b]) await leaveMeeting(page);
    await a.context.close();
    await b.context.close();
  }
});

// ------------------------------------------------------------------ 文件传输
browserTest('⑧ 会议文件传输：A 发送 → B 接收确认 → 落地内容校验', { timeout: 120000 }, async () => {
  const a = await newPage(ACCOUNT_A);
  const b = await newPage(ACCOUNT_B);
  try {
    const roomId = await startMeeting(a.page, { mode: 'mesh' });
    await joinMeeting(b.page, roomId, { mode: 'mesh' });
    const content = 'deployed file transfer test\n'.repeat(120);
    // P7：文件传输在会议聊天中完成，独立传文件入口已隐藏
    for (const { page } of [a, b]) await page.locator('#meetChatBtn').click();
    await a.page.locator('#meetChatFileInput').setInputFiles({
      name: 'deploy.txt', mimeType: 'text/plain', buffer: Buffer.from(content),
    });
    for (const { page } of [a, b]) {
      await page.waitForFunction(
        () => Boolean(document.querySelector('#meetChatLog .chat-file a[download="deploy.txt"]')),
        null,
        { timeout: 20000 },
      );
      const href = await page.locator('#meetChatLog .chat-file a').getAttribute('href');
      // P7 起文件上传走服务端：href 是 /api/chat/file/<name>?download=1&name=...
      // 只有更早的历史消息才用 data URL。两种方案都要能校验落地内容。
      const downloaded = String(href).startsWith('data:')
        ? Buffer.from(String(href).split(',')[1] || '', 'base64').toString('utf8')
        : await (async () => {
            const res = await page.request.get(new URL(href, DEPLOY_URL).toString());
            assert.equal(res.status(), 200, `文件下载应 200，实际 ${res.status()}`);
            return res.text();
          })();
      assert.equal(downloaded, content);
    }
  } finally {
    for (const { page } of [a, b]) await leaveMeeting(page);
    await a.context.close();
    await b.context.close();
  }
});

// ------------------------------------------------------------------ 桌面共享
browserTest('⑨ 桌面共享：入会后点击共享 → 共享轨道生效', { timeout: 120000 }, async () => {
  const a = await newPage(ACCOUNT_A);
  try {
    await startMeeting(a.page, { mode: 'mesh' });
    await a.page.locator('#shareBtn').click();
    await a.page.waitForTimeout(1500);
    const sharing = await a.page.evaluate(() => {
      const c = window.__voiceClient;
      // 桌面共享会设置 sharing 标志或替换轨道，检测任一种
      if (c.sharing === true) return true;
      const m = c.meeting;
      if (m?.screenStream) return true;
      if (m?.localStream?.getVideoTracks?.().some((t) => t.label.includes('screen') || t.label.includes('Screen'))) return true;
      return false;
    });
    assert.equal(sharing, true, '应进入桌面共享状态');
    await a.page.locator('#shareBtn').click(); // 停止共享
  } finally {
    await leaveMeeting(a.page);
    await a.context.close();
  }
});

// ------------------------------------------------------------------ 悬浮窗
browserTest('⑩ 悬浮窗：点击后出现 PiP 或降级小窗', { timeout: 90000 }, async () => {
  const a = await newPage(ACCOUNT_A);
  try {
    await startMeeting(a.page, { mode: 'mesh' });
    await a.page.locator('#pipBtn').click();
    await a.page.waitForTimeout(1200);
    const pipState = await a.page.evaluate(() => {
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
    await leaveMeeting(a.page);
    await a.context.close();
  }
});
