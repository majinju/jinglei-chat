'use strict';

const fs = require('node:fs');
const { before, after, beforeEach, afterEach, test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { createApp } = require('../server');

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
let browser;
let app;
let baseUrl;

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
    ],
  });
});

// 每个用例独立服务端，避免休眠宽限期内残留的终端互相干扰
beforeEach(async () => {
  if (!chromePath) return;
  app = createApp();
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

async function newPage() {
  const context = await browser.newContext({ permissions: ['microphone'] });
  const page = await context.newPage();
  await page.goto(baseUrl);
  await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });
  // 通话类测试：先切到「语音通话」tab，拨号卡与状态卡才可见
  await page.locator('#tabCall').click();
  return { context, page };
}

async function stateOf(page) {
  return page.evaluate(() => window.__voiceClient.state);
}

async function dial(page, target) {
  await page.locator('#targetInput').fill(target);
  await page.locator('#callBtn').click();
}

/** 读取 WebRTC 音频收发字节与播放状态 */
async function audioStats(page) {
  return page.evaluate(async () => {
    const pc = window.__voiceClient.pc;
    if (!pc) return null;
    const report = await pc.getStats();
    let inbound = 0;
    let outbound = 0;
    report.forEach((s) => {
      if (s.type === 'inbound-rtp' && s.kind === 'audio') inbound = Math.max(inbound, s.bytesReceived || 0);
      if (s.type === 'outbound-rtp' && s.kind === 'audio') outbound = Math.max(outbound, s.bytesSent || 0);
    });
    const audio = window.__voiceClient.dom.remoteAudio;
    return {
      inbound,
      outbound,
      paused: audio.paused,
      currentTime: audio.currentTime,
      tracks: audio.srcObject ? audio.srcObject.getAudioTracks().length : 0,
    };
  });
}

const browserTest = chromePath ? test : test.skip;

browserTest('双浏览器页面：呼叫 → 接听 → 真实语音连接 → 静音 → 挂断', async () => {
  const a = await newPage();
  const b = await newPage();
  try {
    const idA = await a.page.locator('#myId').textContent();
    const idB = await b.page.locator('#myId').textContent();
    assert.match(idA, /^\d{6}$/);
    assert.notEqual(idA, idB);

    // 在线列表互相可见
    assert.equal(await a.page.locator('#peerList .peer-chip').count(), 1);
    assert.match(await a.page.locator('#peerList').textContent(), new RegExp(idB));
    assert.match(await b.page.locator('#peerList').textContent(), new RegExp(idA));

    await dial(a.page, idB);
    await b.page.locator('#incoming').waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await b.page.locator('#incomingFrom').textContent(), idA);
    assert.equal(await stateOf(a.page), 'calling');

    await b.page.locator('#acceptBtn').click();
    await a.page.waitForFunction(() => window.__voiceClient.state === 'connected', null, { timeout: 20000 });
    await b.page.waitForFunction(() => window.__voiceClient.state === 'connected', null, { timeout: 20000 });

    const connectionStates = await Promise.all([
      a.page.evaluate(() => window.__voiceClient.pc.connectionState),
      b.page.evaluate(() => window.__voiceClient.pc.connectionState),
    ]);
    assert.deepEqual(connectionStates, ['connected', 'connected']);

    const remoteStreams = await Promise.all([
      a.page.evaluate(() => Boolean(window.__voiceClient.dom.remoteAudio.srcObject)),
      b.page.evaluate(() => Boolean(window.__voiceClient.dom.remoteAudio.srcObject)),
    ]);
    assert.deepEqual(remoteStreams, [true, true]);

    await a.page.locator('#muteBtn').click();
    assert.equal(await a.page.locator('#muteBtn').textContent(), '取消静音');
    assert.equal(await a.page.evaluate(() => window.__voiceClient.localStream.getAudioTracks()[0].enabled), false);

    await a.page.locator('#hangupBtn').click();
    await a.page.waitForFunction(() => window.__voiceClient.state === 'idle', null, { timeout: 5000 });
    await b.page.waitForFunction(() => window.__voiceClient.state === 'idle', null, { timeout: 5000 });
    assert.match(await b.page.locator('#toast').textContent(), /挂断/);
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

browserTest('双浏览器页面：通话中确实有音频数据流动且能播放', async () => {
  const a = await newPage();
  const b = await newPage();
  try {
    const idB = await b.page.locator('#myId').textContent();
    await dial(a.page, idB);
    await b.page.locator('#acceptBtn').click();
    await a.page.waitForFunction(() => window.__voiceClient.state === 'connected', null, { timeout: 20000 });
    await b.page.waitForFunction(() => window.__voiceClient.state === 'connected', null, { timeout: 20000 });

    // 等待媒体稳定流动
    await a.page.waitForTimeout(2000);

    const statsA = await audioStats(a.page);
    const statsB = await audioStats(b.page);

    // 双方都必须真的收到/发出音频数据
    assert.ok(statsA.outbound > 0, '主叫端未发出音频数据');
    assert.ok(statsA.inbound > 0, '主叫端未收到音频数据');
    assert.ok(statsB.outbound > 0, '被叫端未发出音频数据');
    assert.ok(statsB.inbound > 0, '被叫端未收到音频数据');

    // 远端音频已挂载并处于播放状态
    assert.equal(statsA.tracks, 1);
    assert.equal(statsA.paused, false);
    assert.ok(statsA.currentTime > 0, '远端音频未开始播放');
    assert.equal(statsB.paused, false);
    assert.ok(statsB.currentTime > 0, '远端音频未开始播放');
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

browserTest('双浏览器页面：窗口隐藏只标记为后台，不会显示离线', async () => {
  const a = await newPage();
  const b = await newPage();
  try {
    const idA = await a.page.locator('#myId').textContent();
    assert.equal(await b.page.locator('#peerList .peer-chip').count(), 1);

    // 模拟窗口隐藏（移动端切后台）
    await a.page.evaluate(() => window.__voiceClient.notifyHidden());
    await b.page.waitForFunction(
      (id) => {
        const chip = [...document.querySelectorAll('#peerList .peer-chip')]
          .find((el) => el.textContent.startsWith(id));
        return chip && chip.textContent.includes('后台');
      },
      idA,
      { timeout: 5000 },
    );

    // 关键断言：对方列表里仍然存在该终端，只是标记为后台，而不是消失
    assert.equal(await b.page.locator('#peerList .peer-chip').count(), 1);
    assert.equal(await b.page.locator('#peerList .peer-chip.asleep').count(), 1);

    // 回到前台后恢复为在线
    await a.page.evaluate(() => window.__voiceClient.notifyVisible());
    await b.page.waitForFunction(
      (id) => {
        const chip = [...document.querySelectorAll('#peerList .peer-chip')]
          .find((el) => el.textContent.startsWith(id));
        return chip && !chip.textContent.includes('后台');
      },
      idA,
      { timeout: 5000 },
    );
    assert.equal(await b.page.locator('#peerList .peer-chip.asleep').count(), 0);
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

browserTest('双浏览器页面：网络断开重连后编号保持不变，对方不会看到离线', async () => {
  const a = await newPage();
  const b = await newPage();
  try {
    const idA = await a.page.locator('#myId').textContent();

    // 模拟网络中断
    await a.page.evaluate(() => window.__voiceClient.ws.close());
    await a.page.waitForFunction(() => window.__voiceClient.state === 'offline', null, { timeout: 5000 });

    // 对方进入「后台」状态而不是被移除
    await b.page.waitForFunction(
      (id) => [...document.querySelectorAll('#peerList .peer-chip')].some((el) => el.textContent.startsWith(id)),
      idA,
      { timeout: 5000 },
    );
    assert.equal(await b.page.locator('#peerList .peer-chip').count(), 1);

    // 自动重连，编号复用
    await a.page.waitForFunction(() => window.__voiceClient.state === 'idle', null, { timeout: 15000 });
    assert.equal(await a.page.locator('#myId').textContent(), idA);
    await b.page.waitForFunction(
      (id) => {
        const chip = [...document.querySelectorAll('#peerList .peer-chip')]
          .find((el) => el.textContent.startsWith(id));
        return chip && !chip.textContent.includes('后台');
      },
      idA,
      { timeout: 8000 },
    );
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

browserTest('浏览器页面：呼叫中可以随时取消，对方来电弹窗同步关闭', async () => {
  const a = await newPage();
  const b = await newPage();
  try {
    const idB = await b.page.locator('#myId').textContent();
    await dial(a.page, idB);
    await b.page.locator('#incoming').waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await stateOf(a.page), 'calling');

    // 「取消呼叫」按钮必须可见可用
    const cancelBtn = a.page.locator('#hangupBtn');
    assert.equal(await cancelBtn.isVisible(), true);
    assert.equal((await cancelBtn.textContent()).trim(), '取消呼叫');
    await cancelBtn.click();

    await a.page.waitForFunction(() => window.__voiceClient.state === 'idle', null, { timeout: 5000 });
    await b.page.waitForFunction(
      () => document.getElementById('incoming').classList.contains('hidden'),
      null,
      { timeout: 5000 },
    );
    assert.equal(await stateOf(b.page), 'idle');
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

browserTest('浏览器页面：连接超时会自动回滚，不会一直卡在连接中', async () => {
  const a = await newPage();
  try {
    await a.page.evaluate(() => {
      const client = window.__voiceClient;
      client.connectTimeoutMs = 1200;
      client.peerId = '654321';
      client.setStatus('connecting', '654321');
      client._startConnectTimeout();
    });
    await a.page.waitForFunction(() => window.__voiceClient.state === 'idle', null, { timeout: 8000 });
    assert.equal(await a.page.locator('#statusCard').isVisible(), false);
  } finally {
    await a.context.close();
  }
});

browserTest('浏览器页面：通话协商异常时自动回滚并提示', async () => {
  const a = await newPage();
  const b = await newPage();
  try {
    const idB = await b.page.locator('#myId').textContent();
    // 人为让 createOffer 抛错，验证异常不会把界面卡在"连接中"
    await a.page.evaluate(() => {
      window.__origCreateOffer = RTCPeerConnection.prototype.createOffer;
      RTCPeerConnection.prototype.createOffer = () => { throw new Error('模拟协商失败'); };
    });
    await dial(a.page, idB);
    await b.page.locator('#incoming').waitFor({ state: 'visible', timeout: 5000 });
    await b.page.locator('#acceptBtn').click(); // 接听后才会进入 SDP 协商阶段
    await a.page.waitForFunction(() => window.__voiceClient.state === 'idle', null, { timeout: 8000 });
    assert.match(await a.page.locator('#toast').textContent(), /发起通话失败/);
    assert.equal(await a.page.locator('#statusCard').isVisible(), false);
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

browserTest('浏览器页面：通话中信令断开不会掐断通话，重连后自动恢复', async () => {
  const a = await newPage();
  const b = await newPage();
  try {
    const idB = await b.page.locator('#myId').textContent();
    await dial(a.page, idB);
    await b.page.locator('#acceptBtn').click();
    await a.page.waitForFunction(() => window.__voiceClient.state === 'connected', null, { timeout: 20000 });
    await b.page.waitForFunction(() => window.__voiceClient.state === 'connected', null, { timeout: 20000 });

    // 模拟手机切后台导致信令连接被回收
    await a.page.evaluate(() => window.__voiceClient.ws.close());
    await a.page.waitForTimeout(600);
    // 媒体通道保留，界面仍处于通话中
    assert.equal(await stateOf(a.page), 'connected');
    assert.equal(await a.page.evaluate(() => window.__voiceClient.pc.connectionState), 'connected');

    // 自动重连后恢复
    await a.page.waitForFunction(() => window.__voiceClient.ws.readyState === WebSocket.OPEN, null, { timeout: 15000 });
    await a.page.waitForTimeout(800);
    assert.equal(await stateOf(a.page), 'connected');
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

browserTest('双浏览器页面：拒绝呼叫后双方回到空闲', async () => {
  const a = await newPage();
  const b = await newPage();
  try {
    const idB = await b.page.locator('#myId').textContent();
    await dial(a.page, idB);
    await b.page.locator('#incoming').waitFor({ state: 'visible', timeout: 5000 });
    await b.page.locator('#rejectBtn').click();

    await a.page.waitForFunction(() => window.__voiceClient.state === 'idle', null, { timeout: 5000 });
    await b.page.waitForFunction(() => window.__voiceClient.state === 'idle', null, { timeout: 5000 });
    assert.match(await a.page.locator('#toast').textContent(), /拒绝/);
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

browserTest('浏览器页面：呼叫不在线编号时提示并返回空闲', async () => {
  const a = await newPage();
  try {
    await dial(a.page, '000000');
    await a.page.locator('#toast').waitFor({ state: 'visible', timeout: 5000 });
    assert.match(await a.page.locator('#toast').textContent(), /不在线/);
    assert.equal(await stateOf(a.page), 'idle');
  } finally {
    await a.context.close();
  }
});

// ---------------- 非安全上下文（手机 http 访问）与后台通话 ----------------

/** 取本机第一个局域网 IPv4，用于构造"非安全上下文"访问地址 */
function lanIPv4() {
  const os = require('node:os');
  for (const infos of Object.values(os.networkInterfaces())) {
    for (const info of infos ?? []) {
      if (info.family === 'IPv4' && !info.internal) return info.address;
    }
  }
  return null;
}

browserTest('非安全上下文（http + 局域网 IP）：页面不崩溃、明确提示、呼叫被拦截且不打扰对端', async () => {
  const lanIp = lanIPv4();
  if (!lanIp) return; // 没有局域网地址时跳过

  // 单独起一个监听 0.0.0.0 的服务，用局域网 IP 访问 = 浏览器判定为非安全上下文
  const lanApp = createApp();
  await new Promise((resolve) => lanApp.server.listen(0, '0.0.0.0', resolve));
  const lanPort = lanApp.server.address().port;
  const lanUrl = `http://${lanIp}:${lanPort}`;

  const ctx = await browser.newContext({ permissions: ['microphone'] });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  // 对端连同一个服务，但用 127.0.0.1 访问（安全上下文，可以正常呼叫）
  const peerCtx = await browser.newContext({ permissions: ['microphone'] });
  const peerPage = await peerCtx.newPage();

  try {
    await page.goto(lanUrl);
    await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });
    await page.locator('#tabCall').click();
    await peerPage.goto(`http://127.0.0.1:${lanPort}`);
    await peerPage.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });

    // 1. 脚本不能崩溃，客户端必须正常创建
    assert.deepEqual(errors, [], '非安全上下文下不应有未捕获异常');
    assert.equal(await page.evaluate(() => Boolean(window.__voiceClient)), true);

    // 2. 必须识别出媒体不可用，并给出醒目提示
    assert.equal(await page.evaluate(() => window.__voiceClient.mediaOk), false);
    assert.equal(await page.evaluate(() => window.isSecureContext), false);
    assert.equal(await page.evaluate(() => !document.getElementById('mediaWarn').classList.contains('hidden')), true);
    assert.match(await page.locator('#mediaWarnText').textContent(), /HTTPS|localhost/);
    assert.equal(await page.evaluate(() => document.getElementById('callBtn').disabled), true);

    // 3. 呼叫被本地拦截：不能发出呼叫信令，对端不应收到来电
    const peerId = await peerPage.locator('#myId').textContent();
    await page.locator('#targetInput').fill(peerId);
    await page.locator('#callBtn').click({ force: true });
    await page.waitForTimeout(1200);
    assert.equal(await stateOf(page), 'idle');
    assert.equal(await stateOf(peerPage), 'idle', '对端不应收到来电');
    assert.equal(
      await peerPage.evaluate(() => !document.getElementById('incoming').classList.contains('hidden')),
      false,
      '对端不应出现来电弹窗',
    );
    // 对端应能在在线列表里看到对方（说明连接本身是通的）
    assert.match(await peerPage.locator('#peerList').textContent(), /\d{6}/);
  } finally {
    await ctx.close();
    await peerCtx.close();
    await lanApp.close();
  }
});

browserTest('对方麦克风不可用：接听方明确拒接，发起方看到真实原因而不是"对方已挂断"', async () => {
  const lanIp = lanIPv4();
  if (!lanIp) return;

  const lanApp = createApp();
  await new Promise((resolve) => lanApp.server.listen(0, '0.0.0.0', resolve));
  const lanUrl = `http://${lanIp}:${lanApp.server.address().port}`;

  const noMicCtx = await browser.newContext({ permissions: ['microphone'] });
  const noMicPage = await noMicCtx.newPage();
  // 对端连同一个服务，用 127.0.0.1 访问（安全上下文，麦克风正常）
  const peerCtx = await browser.newContext({ permissions: ['microphone'] });
  const peerPage = await peerCtx.newPage();

  try {
    await noMicPage.goto(lanUrl);
    await noMicPage.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });
    await peerPage.goto(`http://127.0.0.1:${lanApp.server.address().port}`);
    await peerPage.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });
    await peerPage.locator('#tabCall').click();

    const noMicId = await noMicPage.locator('#myId').textContent();

    // 正常端发起呼叫
    await dial(peerPage, noMicId);
    await noMicPage.locator('#incoming').waitFor({ state: 'visible', timeout: 5000 });

    // 无麦克风端点接听 → 必须拒接并把原因告知对方
    await noMicPage.locator('#acceptBtn').click();
    await peerPage.locator('#toast').waitFor({ state: 'visible', timeout: 5000 });

    const peerToast = await peerPage.locator('#toast').textContent();
    assert.match(peerToast, /麦克风/, '发起方应看到对方麦克风不可用的真实原因');
    assert.doesNotMatch(peerToast, /已挂断/, '不应显示为"对方已挂断"');

    // 双方都必须回到空闲，且不会残留通话状态
    await peerPage.waitForFunction(() => window.__voiceClient.state === 'idle', null, { timeout: 5000 });
    assert.equal(await stateOf(peerPage), 'idle');
    assert.equal(await stateOf(noMicPage), 'idle');
  } finally {
    await noMicCtx.close();
    await peerCtx.close();
    await lanApp.close();
  }
});

browserTest('后台通话：页面隐藏时 WebRTC 通话不中断，音频仍在传输', async () => {
  const a = await newPage();
  const b = await newPage();
  try {
    const idA = await a.page.locator('#myId').textContent();
    const idB = await b.page.locator('#myId').textContent();

    await dial(a.page, idB);
    await b.page.locator('#acceptBtn').click();
    await a.page.waitForFunction(() => window.__voiceClient.state === 'connected', null, { timeout: 20000 });
    await b.page.waitForFunction(() => window.__voiceClient.state === 'connected', null, { timeout: 20000 });

    const before = await audioStats(a.page);

    // 模拟切到后台（visibilitychange = hidden）
    await a.page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await a.page.waitForTimeout(1500);

    // 状态应标记为"通话中（页面在后台）"，而不是被挂断
    assert.equal(await stateOf(a.page), 'connected');
    assert.match(await a.page.locator('#statusText').textContent(), /后台/);
    assert.equal(
      await a.page.evaluate(() => !document.getElementById('bgHint').classList.contains('hidden')),
      true,
      '应显示后台提示条',
    );

    // 媒体通道仍在传输音频
    const after = await audioStats(a.page);
    assert.equal(after.tracks, 1, '后台时远端音轨仍应挂载');
    assert.ok(after.inbound >= before.inbound, '后台时音频接收字节不应减少');

    // 回到前台后恢复常规文案
    await a.page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await a.page.waitForTimeout(500);
    assert.doesNotMatch(await a.page.locator('#statusText').textContent(), /后台/);
    assert.equal(await stateOf(a.page), 'connected');
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

browserTest('真实切标签页（窗口在后台）：通话保持不断，双方仍是通话中', async (t) => {
  // 同一 context 的两个 page 相当于同一浏览器窗口的两个标签页，
  // bringToFront 会让另一个真正进入 hidden 状态（浏览器会对其节流）
  const context = await browser.newContext({ permissions: ['microphone'] });
  const tabA = await context.newPage();
  const tabB = await context.newPage();
  try {
    await tabA.goto(baseUrl);
    await tabB.goto(baseUrl);
    await tabA.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });
    await tabB.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });
    await tabA.locator('#tabCall').click();

    const idA = await tabA.locator('#myId').textContent();
    const idB = await tabB.locator('#myId').textContent();

    await dial(tabA, idB);
    await tabB.locator('#acceptBtn').click();
    await tabA.waitForFunction(() => window.__voiceClient.state === 'connected', null, { timeout: 20000 });
    await tabB.waitForFunction(() => window.__voiceClient.state === 'connected', null, { timeout: 20000 });

    const before = await audioStats(tabA);

    // 切到另一个标签页，A 真正进入后台
    await tabB.bringToFront();
    let becameHidden = false;
    try {
      await tabA.waitForFunction(() => document.visibilityState === 'hidden', null, { timeout: 3000 });
      becameHidden = true;
    } catch {
      // headless 模式下浏览器可能不会真正切换可见性，退回到手动派发隐藏事件
      await tabA.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
    }
    await tabA.waitForTimeout(2000);

    // A 在后台：通话状态保持，媒体通道不中断
    assert.equal(await stateOf(tabA), 'connected', '切到后台后不应被挂断');
    assert.equal(await stateOf(tabB), 'connected', '对端也应保持通话中');
    const after = await audioStats(tabA);
    assert.equal(after.tracks, 1, '后台时远端音轨仍挂载');
    assert.ok(after.inbound >= before.inbound, '后台时音频接收字节不应倒退');
    assert.ok(after.outbound >= before.outbound, '后台时音频发送字节不应倒退');

    // 对端仍能听到声音（播放进度在推进）
    const bStats = await audioStats(tabB);
    assert.equal(bStats.paused, false, '对端音频应处于播放状态');

    // 切回 A：恢复常规文案，通话不中断
    await tabA.bringToFront();
    await tabA.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await tabA.waitForTimeout(800);
    assert.equal(await stateOf(tabA), 'connected');
    assert.doesNotMatch(await tabA.locator('#statusText').textContent(), /后台/);
    if (!becameHidden) {
      t.diagnostic('当前 headless 环境不会真实切换标签页可见性，已用 visibilitychange 事件等价验证');
    }
  } finally {
    await context.close();
  }
});

// ---------------- 多人会议（Mesh）----------------

test('三人加入同一会议后，彼此建立 WebRTC 连接并收到对端画面与声音', { timeout: 60000 }, async (t) => {
  if (!chromePath) return t.skip('未找到 Chrome');
  const context = await browser.newContext({ permissions: ['microphone', 'camera'] });
  try {
    const pages = [];
    for (let i = 0; i < 3; i += 1) {
      const page = await context.newPage();
      await page.goto(baseUrl);
      await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });
      await page.locator('#tabMeeting').click();
      pages.push(page);
    }

    for (const [index, page] of pages.entries()) {
      await page.locator('#meetRoomInput').fill('E2EROOM');
      await page.locator('#meetName').fill(`成员${index + 1}`);
      await page.locator('#meetJoinBtn').click();
      await page.waitForFunction(() => window.__voiceClient?.meeting?.joined === true, null, { timeout: 15000 });
    }

    // 等待三人的两两连接全部建立（每端 2 条）
    for (const [index, page] of pages.entries()) {
      await page.waitForFunction(() => {
        const m = window.__voiceClient?.meeting;
        if (!m) return false;
        const list = [...m.connections.values()];
        return list.length === 2 && list.every((c) => c.pc.connectionState === 'connected');
      }, null, { timeout: 25000 });
      const count = await page.evaluate(() => window.__voiceClient.meeting.connections.size);
      assert.equal(count, 2, `成员${index + 1} 应与另外两人各建一条连接`);
    }

    // 网格中每人应看到 3 个画面（1 本地 + 2 远端）
    for (const page of pages) {
      assert.equal(await page.locator('.meet-tile').count(), 3);
    }

    // 远端确实收到音频字节（真实媒体流，不只是连接 state）
    const stats = await pages[0].evaluate(async () => {
      const m = window.__voiceClient.meeting;
      const results = [];
      for (const c of m.connections.values()) {
        const report = await c.pc.getStats();
        let bytes = 0;
        report.forEach((s) => {
          if (s.type === 'inbound-rtp' && s.kind === 'audio') bytes = Math.max(bytes, s.bytesReceived || 0);
        });
        results.push(bytes);
      }
      return results;
    });
    assert.ok(stats.every((bytes) => bytes > 0), `每人应收到对端音频字节，实际 ${stats.join(',')}`);

    // 一人离开：其余两端连接数降为 1
    await pages[2].locator('#meetLeaveBtn2').click();
    for (const page of pages.slice(0, 2)) {
      await page.waitForFunction(() => window.__voiceClient.meeting?.connections.size === 1, null, { timeout: 10000 });
    }
  } finally {
    await context.close();
  }
});

test('多人白板：一端画笔迹，另一端实时同步', { timeout: 60000 }, async (t) => {
  if (!chromePath) return t.skip('未找到 Chrome');
  const context = await browser.newContext({ permissions: ['microphone', 'camera'] });
  try {
    const a = await context.newPage();
    const b = await context.newPage();
    for (const page of [a, b]) {
      await page.goto(baseUrl);
      await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });
      await page.locator('#tabMeeting').click();
      await page.locator('#meetRoomInput').fill('WBOARD');
      await page.locator('#meetJoinBtn').click();
      await page.waitForFunction(() => window.__voiceClient?.meeting?.joined === true, null, { timeout: 15000 });
      await page.locator('#boardBtn').click();
    }

    // A 在画布上画一笔
    const box = await a.locator('#boardCanvas').boundingBox();
    await a.mouse.move(box.x + 40, box.y + 40);
    await a.mouse.down();
    await a.mouse.move(box.x + 160, box.y + 120, { steps: 8 });
    await a.mouse.up();

    // B 的画布应收到相同笔迹（归一化坐标）
    await b.waitForFunction(() => window.__voiceClient.board?.strokes.length > 0, null, { timeout: 10000 });
    const strokes = await b.evaluate(() => window.__voiceClient.board.strokes.map((s) => s.points.length));
    assert.ok(strokes[0] >= 2, `对端应收到多点的笔画，实际 ${strokes}`);

    // B 清空后 A 也清空
    await b.locator('#boardClear').click();
    await a.waitForFunction(() => window.__voiceClient.board?.strokes.length === 0, null, { timeout: 10000 });
  } finally {
    await context.close();
  }
});

test('会议文件传输：一端发送，另一端接收并落地文件', { timeout: 60000 }, async (t) => {
  if (!chromePath) return t.skip('未找到 Chrome');
  const context = await browser.newContext({ permissions: ['microphone', 'camera'], acceptDownloads: true });
  try {
    const a = await context.newPage();
    const b = await context.newPage();
    for (const page of [a, b]) {
      await page.goto(baseUrl);
      await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });
      await page.locator('#tabMeeting').click();
      await page.locator('#meetRoomInput').fill('FTROOM');
      await page.locator('#meetJoinBtn').click();
      await page.waitForFunction(() => window.__voiceClient?.meeting?.joined === true, null, { timeout: 15000 });
    }

    const content = 'hello webth file transfer!\n'.repeat(100);
    await a.locator('#fileBtn').click();
    await a.locator('#fileInput').setInputFiles({
      name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from(content),
    });

    // 走真实交互：选文件后先进入「待发送」，需点「发送」才发出提议
    await a.locator('[data-send]').first().waitFor({ timeout: 5000 });
    await a.locator('[data-send]').first().click();

    // B 端应收到传输提议（即使没打开文件面板）
    await b.waitForFunction(() => window.__voiceClient.files?.receiving?.size > 0, null, { timeout: 10000 });
    await b.locator('#fileBtn').click();
    // 先注册下载监听，再点接收，避免小文件下载先于监听触发的竞态
    const downloadPromise = b.waitForEvent('download', { timeout: 15000 });
    await b.locator('[data-accept]').first().click();

    // B 端触发自动下载，校验内容
    const download = await downloadPromise;
    const path = await download.path();
    assert.equal(download.suggestedFilename(), 'notes.txt');
    assert.equal(fs.readFileSync(path, 'utf8'), content);
  } finally {
    await context.close();
  }
});
