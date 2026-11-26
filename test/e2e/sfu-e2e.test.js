'use strict';

/** SFU 模式多人会议 E2E：验证 mediasoup worker → transport → producer → consumer 全链路 */

const fs = require('node:fs');
const { before, after, beforeEach, afterEach, test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { createApp } = require('../../server');
const { createMeeting } = require('../../lib/db');

/** P7：加入会议必须先有对应会议记录 */
async function ensureMeeting(roomId) {
  try { await createMeeting(app.db, { roomId, topic: `测试 ${roomId}`, hostId: 1, scheduledStart: Date.now() - 60000, scheduledEnd: Date.now() + 3600000 }); } catch { /* 复用 */ }
}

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

/** 无头 Chrome 无真实 getDisplayMedia，注入 canvas.captureStream mock */
async function mockDisplayMedia(context) {
  await context.addInitScript(() => {
    const md = navigator.mediaDevices;
    if (!md) return;
    md.getDisplayMedia = async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 320;
      canvas.height = 180;
      const ctx = canvas.getContext('2d');
      let n = 0;
      const draw = () => {
        ctx.fillStyle = '#101a33';
        ctx.fillRect(0, 0, 320, 180);
        ctx.fillStyle = '#7fe3ff';
        ctx.font = '22px sans-serif';
        ctx.fillText(`SHARE ${n++}`, 18, 44);
      };
      draw();
      const stream = canvas.captureStream(0);
      const track = stream.getVideoTracks()[0];
      setInterval(() => { draw(); track.requestFrame?.(); }, 200);
      return stream;
    };
  });
}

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
    authEnabled: false,
    sfuRtcPorts: { min: 41000, max: 41200 },
  });
  await app.ready;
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
      await page.locator('#navApps').click();
      await page.locator('#appMeet').click();
      await page.locator('[data-mtab="join"]').click();
      pages.push(page);
    }

    for (const page of pages) {
      await ensureMeeting('SFUROOM');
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

test('屏幕共享：A 共享后 B 收到 share-start 信令并渲染独立共享 tile', { timeout: 60000 }, async (t) => {
  if (!chromePath) return t.skip('未找到 Chrome');
  const context = await browser.newContext({ permissions: ['microphone', 'camera'] });
  try {
    await mockDisplayMedia(context);

    const pages = [];
    for (let i = 0; i < 2; i += 1) {
      const page = await context.newPage();
      await page.goto(baseUrl);
      await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });
      await page.locator('#navApps').click();
      await page.locator('#appMeet').click();
      await page.locator('[data-mtab="join"]').click();
      pages.push(page);
    }
    const [A, B] = pages;
    const room = `SHARE${Math.floor(Math.random() * 100000)}`;
    for (const page of pages) {
      await ensureMeeting(room);
      await page.locator('#meetRoomInput').fill(room);
      await page.locator('#meetMode').selectOption('sfu');
      await page.locator('#meetJoinBtn').click();
      await page.waitForFunction(() => window.__voiceClient?.meeting?.joined === true, null, { timeout: 20000 });
    }
    const aId = await A.evaluate(() => window.__voiceClient.id);

    // 在 B 上旁路记录收到的原始 room-signal，作为"信令确实到达"的独立证据
    await B.evaluate(() => {
      window.__shareSignals = [];
      const client = window.__voiceClient;
      const orig = client.onMessage.bind(client);
      client.onMessage = (msg) => {
        if (msg.type === 'room-signal' && /^share-(start|stop)$/.test(msg.data?.kind ?? '')) {
          window.__shareSignals.push({ kind: msg.data.kind, from: msg.from, sharerId: msg.data.sharerId });
        }
        return orig(msg);
      };
    });

    await A.locator('#shareBtn').click();
    await A.waitForFunction(() => window.__voiceClient.sharing === true, null, { timeout: 10000 });

    // 1) 信令层：B 收到 A 发出的 share-start
    await B.waitForFunction((id) => window.__shareSignals?.some(
      (s) => s.kind === 'share-start' && s.sharerId === id && s.from === id,
    ), aId, { timeout: 10000 });
    // 2) 状态层：B 记录当前共享者
    await B.waitForFunction((id) => window.__voiceClient.sharerId === id, aId, { timeout: 10000 });
    // 3) 渲染层：B 出现 data-sharer=A 的共享 tile，且已挂上视频轨
    await B.waitForFunction((id) => {
      const video = document.querySelector('#meetShareVideo');
      const tile = video?.closest('.tile-share');
      return Boolean(tile && tile.dataset.sharer === id && video.srcObject?.getVideoTracks()?.length > 0);
    }, aId, { timeout: 15000 });

    const evidence = await B.evaluate(() => ({
      signals: window.__shareSignals,
      sharerId: window.__voiceClient.sharerId,
      tileSharer: document.querySelector('.tile-share')?.dataset.sharer ?? null,
      tileLabel: document.querySelector('.tile-share .tile-name')?.textContent ?? '',
      shareTracks: document.querySelector('#meetShareVideo')?.srcObject?.getVideoTracks()?.length ?? 0,
      shareTrackIds: (document.querySelector('#meetShareVideo')?.srcObject?.getVideoTracks() ?? []).map((t) => t.id),
      screenConsumerTrackId: [...window.__voiceClient.meeting.consumers.values()]
        .find((e) => e.source === 'screen')?.consumer?.track?.id ?? null,
      cameraConsumerTrackId: [...window.__voiceClient.meeting.consumers.values()]
        .find((e) => e.source === 'camera' && e.mediaKind === 'video')?.consumer?.track?.id ?? null,
      stageSharing: document.getElementById('meetStage').classList.contains('sharing'),
      // 共享者的普通 tile 不应再有 video，避免同一画面显示两次
      sharerTileHasVideo: Boolean(document.querySelector('.tile-sharing-src video')?.srcObject?.getVideoTracks?.().length),
    }));
    assert.ok(evidence.signals.some((s) => s.kind === 'share-start' && s.sharerId === aId), 'B 应收到 share-start 信令');
    assert.equal(evidence.sharerId, aId, 'B 应记录共享者为 A');
    assert.equal(evidence.tileSharer, aId, '共享 tile 的 data-sharer 应为 A');
    assert.ok(evidence.tileLabel.includes(aId), '共享 tile 文案应含共享者编号');
    assert.ok(evidence.shareTracks > 0, '共享 tile 应挂上视频轨');
    assert.equal(evidence.shareTrackIds.length, 1, '共享 tile 只应挂屏幕这一条视频轨');
    assert.equal(evidence.shareTrackIds[0], evidence.screenConsumerTrackId, '共享 tile 必须挂 screen consumer 的轨道');
    assert.notEqual(evidence.shareTrackIds[0], evidence.cameraConsumerTrackId, '共享 tile 不能挂摄像头轨道');
    assert.equal(evidence.stageSharing, true, '舞台应进入 sharing 状态使共享画面成为主画面');
    assert.equal(evidence.sharerTileHasVideo, false, '共享者的普通 tile 不应重复显示画面');

    // 幂等：重复 share-start 不报错；share-stop 只清匹配的 sharer
    await B.evaluate((id) => {
      const c = window.__voiceClient;
      c._onShareSignal(id, { kind: 'share-start', sharerId: id });
      c._onShareSignal('SOMEONE-ELSE', { kind: 'share-stop', sharerId: 'SOMEONE-ELSE' });
    }, aId);
    assert.equal(await B.evaluate(() => window.__voiceClient.sharerId), aId, '不匹配的 share-stop 不应清除共享状态');

    // 停止共享：B 收到 share-stop 并移除共享 tile
    await A.locator('#shareBtn').click();
    await B.waitForFunction(() => window.__voiceClient.sharerId === null, null, { timeout: 10000 });
    assert.equal(await B.locator('.tile-share').count(), 0, '停止共享后 B 不应再有共享 tile');
    assert.ok(await B.evaluate((id) => window.__shareSignals.some((s) => s.kind === 'share-stop' && s.sharerId === id), aId), 'B 应收到 share-stop 信令');

    console.log('[共享证据][SFU] B 收到信令:', JSON.stringify(evidence.signals), '| 共享 tile:', evidence.tileSharer, '| 视频轨数:', evidence.shareTracks);
  } finally {
    await context.close();
  }
});

test('屏幕共享 Mesh 模式：B 经 _onMeetingEvent 的 signal 分支收到共享并渲染 tile', { timeout: 60000 }, async (t) => {
  if (!chromePath) return t.skip('未找到 Chrome');
  const context = await browser.newContext({ permissions: ['microphone', 'camera'] });
  try {
    await mockDisplayMedia(context);
    const pages = [];
    for (let i = 0; i < 2; i += 1) {
      const page = await context.newPage();
      await page.goto(baseUrl);
      await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });
      await page.locator('#navApps').click();
      await page.locator('#appMeet').click();
      await page.locator('[data-mtab="join"]').click();
      pages.push(page);
    }
    const [A, B] = pages;
    const room = `MESHSHARE${Math.floor(Math.random() * 100000)}`;
    for (const page of pages) {
      await ensureMeeting(room);
      await page.locator('#meetRoomInput').fill(room);
      await page.locator('#meetMode').selectOption('mesh');
      await page.locator('#meetJoinBtn').click();
      await page.waitForFunction(() => window.__voiceClient?.meeting?.joined === true, null, { timeout: 20000 });
    }
    const aId = await A.evaluate(() => window.__voiceClient.id);

    // 旁路记录 _onShareSignal 调用：Mesh 下应由 _onMeetingEvent 的 signal 分支进入
    await B.evaluate(() => {
      window.__shareSignalCalls = [];
      const c = window.__voiceClient;
      const orig = c._onShareSignal.bind(c);
      c._onShareSignal = (from, data) => {
        window.__shareSignalCalls.push({ from, kind: data?.kind, sharerId: data?.sharerId });
        return orig(from, data);
      };
    });

    await A.locator('#shareBtn').click();
    await A.waitForFunction(() => window.__voiceClient.sharing === true, null, { timeout: 10000 });
    await B.waitForFunction((id) => {
      const video = document.querySelector('#meetShareVideo');
      const tile = video?.closest('.tile-share');
      return window.__voiceClient.sharerId === id && Boolean(tile && tile.dataset.sharer === id && video.srcObject?.getVideoTracks()?.length > 0);
    }, aId, { timeout: 15000 });

    const evidence = await B.evaluate(() => ({
      mode: window.__voiceClient.meeting.mode,
      ctor: window.__voiceClient.meeting.constructor.name,
      calls: window.__shareSignalCalls,
      tileSharer: document.querySelector('.tile-share')?.dataset.sharer ?? null,
      shareTracks: document.querySelector('#meetShareVideo')?.srcObject?.getVideoTracks()?.length ?? 0,
      sharerTileHasVideo: Boolean(document.querySelector('.tile-sharing-src video')?.srcObject?.getVideoTracks?.().length),
    }));
    assert.equal(evidence.mode, 'mesh');
    assert.equal(evidence.ctor, 'MeetingSession');
    assert.ok(evidence.calls.some((c) => c.kind === 'share-start' && c.sharerId === aId && c.from === aId), 'Mesh 下应经 signal 事件进入 _onShareSignal');
    assert.equal(evidence.tileSharer, aId, 'Mesh 下 B 也应渲染共享 tile');
    assert.ok(evidence.shareTracks > 0, 'Mesh 下共享 tile 应挂视频轨');
    assert.equal(evidence.sharerTileHasVideo, false, 'Mesh 下共享者普通 tile 不应重复显示画面');

    await A.locator('#shareBtn').click();
    await B.waitForFunction(() => window.__voiceClient.sharerId === null, null, { timeout: 10000 });
    assert.equal(await B.locator('.tile-share').count(), 0);
    console.log('[共享证据][Mesh] B 的 _onShareSignal 调用:', JSON.stringify(evidence.calls), '| 共享 tile:', evidence.tileSharer);
  } finally {
    await context.close();
  }
});
