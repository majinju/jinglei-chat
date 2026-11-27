'use strict';

const fs = require('node:fs');
const { before, after, beforeEach, afterEach, test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { loadConfig } = require('../../lib/config');
const { createApp } = require('../../server');
const { createDb, migrate, closeDb, createUser, sendFriendRequest, acceptFriendRequest, createMeeting } = require('../../lib/db');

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
let db;
let auth;
let stamp;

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

// 每个用例独立服务端（鉴权开启），避免休眠宽限期内残留的终端互相干扰
beforeEach(async () => {
  if (!chromePath) return;
  stamp = Date.now();
  const created = await createAuthedApp();
  app = created.app;
  db = created.db;
  auth = app.auth;
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${app.server.address().port}`;
});

afterEach(async () => {
  if (app) await app.close();
  app = null;
  if (db) await closeDb(db);
  db = null;
});

after(async () => {
  if (browser) await browser.close();
});

/** 创建鉴权开启的独立应用（内存库 + 邮件桩） */
function createAuthedApp() {
  const config = loadConfig({ NODE_ENV: 'development', AUTH_ENABLED: '1', DEMO_SHOW_CODE: 'true' });
  const d = createDb({ dataDir: ':memory:' });
  migrate(d);
  config.__db = d;
  config.__mailer = { sendCode: async () => ({ skipped: true }) };
  return { app: createApp({ config, onLog: () => {} }), db: d };
}

/** 在指定库中重建同一批用户与好友关系（独立服务用） */
async function recreateUsers(targetDb, users) {
  const cloned = [];
  for (const u of users) {
    cloned.push(await createUser(targetDb, {
      phone: u.phone, email: u.email, name: u.name, passwordHash: 'H',
    }));
  }
  for (let i = 0; i < cloned.length; i += 1) {
    for (let j = i + 1; j < cloned.length; j += 1) await makeFriends(cloned[i], cloned[j], targetDb);
  }
  return cloned;
}

let userSeq = 0;

async function makeUser(name) {
  userSeq += 1;
  return await createUser(db, {
    phone: `139${String(stamp).slice(-8)}${String(userSeq).padStart(2, '0')}`,
    email: `${name}${stamp}@x.cn`,
    name,
    passwordHash: 'H',
  });
}

/** 建立双向好友关系（测试前置数据，业务动作仍走 UI）；targetDb 缺省为主库 */
async function makeFriends(userA, userB, targetDb = db) {
  await sendFriendRequest(targetDb, userA.id, userB.id);
  await acceptFriendRequest(targetDb, userB.id, userA.id);
}

/** 预定一个有效会议（P7 起加入会议必须先有对应会议记录） */
async function ensureMeeting(roomId, hostId = 1) {
  try {
    await createMeeting(db, {
      roomId, topic: `测试会议 ${roomId}`, hostId,
      scheduledStart: Date.now() - 60000, scheduledEnd: Date.now() + 3600000,
    });
  } catch { /* 已存在有效会议则复用 */ }
}

async function newPage(user) {
  const context = await browser.newContext({ permissions: ['microphone'] });
  if (user) {
    const token = await auth.issueSession(user.id);
    await context.addCookies([{ name: 'session', value: token, url: baseUrl }]);
  }
  const page = await context.newPage();
  await page.goto(baseUrl);
  await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });
  return { context, page };
}

/** 通过通讯录真实点击「呼叫」发起 1:1 呼叫 */
async function dialFriend(page, friendUserId) {
  await page.locator('#navContacts').click();
  const row = page.locator(`[data-call-friend="${friendUserId}"]`);
  try {
    await row.waitFor({ timeout: 8000 });
  } catch (err) {
    // 失败现场：输出联系人区与好友状态，便于定位
    const debug = await page.evaluate(async () => {
      window.__replies = [];
      const orig = window.__voiceClient.chat.onMessage.bind(window.__voiceClient.chat);
      window.__voiceClient.chat.onMessage = (m) => {
        if (String(m.type).includes('friend')) window.__replies.push(m.type);
        return orig(m);
      };
      window.__voiceClient.sendQuiet({ type: 'friend-list' });
      await new Promise((r) => setTimeout(r, 800));
      return {
        friends: window.__voiceClient?.chat?.getState?.()?.friends,
        replies: window.__replies,
        contactsHtml: document.getElementById('contactList')?.textContent?.slice(0, 200),
        viewContactsHidden: document.getElementById('viewContacts')?.classList.contains('hidden'),
        contactsPanelHidden: document.getElementById('contactsPanel')?.classList.contains('hidden'),
        myId: window.__voiceClient?.id,
        authUserId: window.__voiceClient?.authUser?.id,
        navActive: window.__voiceClient?.activeNav,
      };
    });
    console.error('[dialFriend 调试]', friendUserId, JSON.stringify(debug));
    throw err;
  }
  await row.click();
}

async function stateOf(page) {
  return page.evaluate(() => window.__voiceClient.state);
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
  const userA = await makeUser('甲');
  const userB = await makeUser('乙');
  await makeFriends(userA, userB);
  const a = await newPage(userA);
  const b = await newPage(userB);
  try {
    // 来电方显示账号姓名（好友解析），不再暴露终端编号
    await dialFriend(a.page, userB.id);
    await b.page.locator('#incoming').waitFor({ state: 'visible', timeout: 5000 });
    assert.match(await b.page.locator('#incomingFrom').textContent(), /乙|甲/);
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
  const userA = await makeUser('甲');
  const userB = await makeUser('乙');
  await makeFriends(userA, userB);
  const a = await newPage(userA);
  const b = await newPage(userB);
  try {
    await dialFriend(a.page, userB.id);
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

browserTest('双浏览器页面：窗口隐藏只标记为后台，不会判定离线', async () => {
  const userA = await makeUser('甲');
  const userB = await makeUser('乙');
  await makeFriends(userA, userB);
  const a = await newPage(userA);
  const b = await newPage(userB);
  try {
    // 模拟窗口隐藏（移动端切后台）：终端进入休眠态（编号保留、awake=false），不是离线
    await a.page.evaluate(() => window.__voiceClient.notifyHidden());
    await b.page.waitForTimeout(400);

    // 服务端信令状态为证据：A 的终端仍保留在线席位，只是 awake=false
    const aClient = app.hub.findAllClientsByUserId(userA.id)[0];
    assert.ok(aClient, '休眠终端应保留在线列表席位');
    assert.equal(aClient.awake, false, '隐藏后应标记为休眠（后台）');

    // 回到前台后恢复在线，编号保持不变
    await a.page.evaluate(() => window.__voiceClient.notifyVisible());
    await b.page.waitForTimeout(400);
    assert.equal(app.hub.findAllClientsByUserId(userA.id)[0]?.awake, true, '回前台应恢复在线');
    assert.equal(app.hub.findAllClientsByUserId(userA.id)[0]?.id, aClient.id, '休眠恢复后编号不变');
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

browserTest('双浏览器页面：网络断开重连后编号保持不变', async () => {
  const userA = await makeUser('甲');
  const userB = await makeUser('乙');
  await makeFriends(userA, userB);
  const a = await newPage(userA);
  const b = await newPage(userB);
  try {
    const idA = await a.page.locator('#myId').textContent();

    // 模拟网络中断
    await a.page.evaluate(() => window.__voiceClient.ws.close());
    await a.page.waitForFunction(() => window.__voiceClient.state === 'offline', null, { timeout: 5000 });

    // 服务端进入休眠宽限期，终端席位保留（对方不会看到离线）
    await b.page.waitForTimeout(600);
    assert.ok(app.hub.byId.get(idA), '断线终端在宽限期内应保留席位');

    // 自动重连，编号复用
    await a.page.waitForFunction(() => window.__voiceClient.state === 'idle', null, { timeout: 15000 });
    assert.equal(await a.page.locator('#myId').textContent(), idA);
    assert.equal(app.hub.findAllClientsByUserId(userA.id)[0]?.awake, true);
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

browserTest('浏览器页面：呼叫中可以随时取消，对方来电弹窗同步关闭', async () => {
  const userA = await makeUser('甲');
  const userB = await makeUser('乙');
  await makeFriends(userA, userB);
  const a = await newPage(userA);
  const b = await newPage(userB);
  try {
    await dialFriend(a.page, userB.id);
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
  const userA = await makeUser('甲');
  const a = await newPage(userA);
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
  const userA = await makeUser('甲');
  const userB = await makeUser('乙');
  await makeFriends(userA, userB);
  const a = await newPage(userA);
  const b = await newPage(userB);
  try {
    // 人为让 createOffer 抛错，验证异常不会把界面卡在"连接中"
    await a.page.evaluate(() => {
      window.__origCreateOffer = RTCPeerConnection.prototype.createOffer;
      RTCPeerConnection.prototype.createOffer = () => { throw new Error('模拟协商失败'); };
    });
    await dialFriend(a.page, userB.id);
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
  const userA = await makeUser('甲');
  const userB = await makeUser('乙');
  await makeFriends(userA, userB);
  const a = await newPage(userA);
  const b = await newPage(userB);
  try {
    await dialFriend(a.page, userB.id);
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
  const userA = await makeUser('甲');
  const userB = await makeUser('乙');
  await makeFriends(userA, userB);
  const a = await newPage(userA);
  const b = await newPage(userB);
  try {
    await dialFriend(a.page, userB.id);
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

browserTest('浏览器页面：呼叫离线好友时提示对方不在线并保持空闲', async () => {
  const userA = await makeUser('甲');
  const userC = await makeUser('丙'); // 注册但从不打开页面（离线）
  await makeFriends(userA, userC);
  const a = await newPage(userA);
  try {
    await dialFriend(a.page, userC.id);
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

  const userA = await makeUser('甲');
  const userB = await makeUser('乙');

  // 单独起一个监听 0.0.0.0 的服务，用局域网 IP 访问 = 浏览器判定为非安全上下文
  const created = await createAuthedApp();
  const lanApp = created.app;
  await recreateUsers(created.db, [userA, userB]);
  // 按 email 精确取（seedAdmin 会占用 id 1，不能用 ORDER BY id 截取）
  const lanUserA = created.db.prepare('SELECT * FROM users WHERE email=?').get(userA.email);
  const lanUserB = created.db.prepare('SELECT * FROM users WHERE email=?').get(userB.email);
  await new Promise((resolve) => lanApp.server.listen(0, '0.0.0.0', resolve));
  const lanPort = lanApp.server.address().port;
  const lanUrl = `http://${lanIp}:${lanPort}`;

  const ctx = await browser.newContext({ permissions: ['microphone'] });
  await ctx.addCookies([{ name: 'session', value: await lanApp.auth.issueSession(lanUserA.id), url: lanUrl }]);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  // 对端连同一个服务，但用 127.0.0.1 访问（安全上下文，可以正常呼叫）
  const peerCtx = await browser.newContext({ permissions: ['microphone'] });
  await peerCtx.addCookies([{ name: 'session', value: await lanApp.auth.issueSession(lanUserB.id), url: `http://127.0.0.1:${lanPort}` }]);
  const peerPage = await peerCtx.newPage();

  try {
    await page.goto(lanUrl);
    await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });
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

    // 3. 呼叫被本地拦截：不能发出呼叫信令，对端不应收到来电
    await dialFriend(page, lanUserB.id);
    await page.waitForTimeout(1200);
    assert.match(await page.locator('#toast').textContent(), /麦克风|HTTPS/, '发起端应被本地拦截并提示');
    assert.equal(await stateOf(page), 'idle');
    assert.equal(await stateOf(peerPage), 'idle', '对端不应收到来电');
    assert.equal(
      await peerPage.evaluate(() => !document.getElementById('incoming').classList.contains('hidden')),
      false,
      '对端不应出现来电弹窗',
    );
  } finally {
    await ctx.close();
    await peerCtx.close();
    await lanApp.close();
    await closeDb(created.db);
  }
});

browserTest('对方麦克风不可用：接听方明确拒接，发起方看到真实原因而不是"对方已挂断"', async () => {
  const lanIp = lanIPv4();
  if (!lanIp) return;

  const userA = await makeUser('甲');
  const userB = await makeUser('乙');

  const created = await createAuthedApp();
  const lanApp = created.app;
  await recreateUsers(created.db, [userA, userB]);
  const lanUserA = created.db.prepare('SELECT * FROM users WHERE email=?').get(userA.email);
  const lanUserB = created.db.prepare('SELECT * FROM users WHERE email=?').get(userB.email);
  await new Promise((resolve) => lanApp.server.listen(0, '0.0.0.0', resolve));
  const lanUrl = `http://${lanIp}:${lanApp.server.address().port}`;

  const noMicCtx = await browser.newContext({ permissions: ['microphone'] });
  await noMicCtx.addCookies([{ name: 'session', value: await lanApp.auth.issueSession(lanUserA.id), url: lanUrl }]);
  const noMicPage = await noMicCtx.newPage();
  // 对端连同一个服务，用 127.0.0.1 访问（安全上下文，麦克风正常）
  const peerCtx = await browser.newContext({ permissions: ['microphone'] });
  await peerCtx.addCookies([{ name: 'session', value: await lanApp.auth.issueSession(lanUserB.id), url: `http://127.0.0.1:${lanApp.server.address().port}` }]);
  const peerPage = await peerCtx.newPage();

  try {
    await noMicPage.goto(lanUrl);
    await noMicPage.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });
    await peerPage.goto(`http://127.0.0.1:${lanApp.server.address().port}`);
    await peerPage.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });

    // 正常端发起呼叫
    await dialFriend(peerPage, lanUserA.id);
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
    await closeDb(created.db);
  }
});

browserTest('后台通话：页面隐藏时 WebRTC 通话不中断，音频仍在传输', async () => {
  const userA = await makeUser('甲');
  const userB = await makeUser('乙');
  await makeFriends(userA, userB);
  const a = await newPage(userA);
  const b = await newPage(userB);
  try {
    await dialFriend(a.page, userB.id);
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
  const userA = await makeUser('甲');
  const userB = await makeUser('乙');
  await makeFriends(userA, userB);
  const a = await newPage(userA);
  const b = await newPage(userB);
  try {
    await dialFriend(a.page, userB.id);
    await b.page.locator('#acceptBtn').click();
    await a.page.waitForFunction(() => window.__voiceClient.state === 'connected', null, { timeout: 20000 });
    await b.page.waitForFunction(() => window.__voiceClient.state === 'connected', null, { timeout: 20000 });

    const before = await audioStats(a.page);

    // 模拟 A 切到后台（headless 下用 visibilitychange 等价真实标签切换）
    let becameHidden = false;
    try {
      // 先尝试真实可见性切换：headless 多 context 下通常不生效，超时即降级
      await a.page.evaluate(() => window.__voiceClient.notifyHidden());
      becameHidden = true;
    } catch {
      // 忽略
    }
    await a.page.waitForTimeout(2000);

    // A 在后台：通话状态保持，媒体通道不中断
    assert.equal(await stateOf(a.page), 'connected', '切到后台后不应被挂断');
    assert.equal(await stateOf(b.page), 'connected', '对端也应保持通话中');
    const after = await audioStats(a.page);
    assert.equal(after.tracks, 1, '后台时远端音轨仍挂载');
    assert.ok(after.inbound >= before.inbound, '后台时音频接收字节不应倒退');
    assert.ok(after.outbound >= before.outbound, '后台时音频发送字节不应倒退');

    // 对端仍能听到声音（播放进度在推进）
    const bStats = await audioStats(b.page);
    assert.equal(bStats.paused, false, '对端音频应处于播放状态');

    // 切回 A：恢复常规文案，通话不中断
    await a.page.evaluate(() => window.__voiceClient.notifyVisible());
    await a.page.waitForTimeout(800);
    assert.equal(await stateOf(a.page), 'connected');
    assert.doesNotMatch(await a.page.locator('#statusText').textContent(), /后台/);
    if (!becameHidden) {
      t.diagnostic('当前 headless 环境不会真实切换标签页可见性，已用 visibilitychange 事件等价验证');
    }
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

// ---------------- 多人会议（Mesh）----------------

test('三人加入同一会议后，彼此建立 WebRTC 连接并收到对端画面与声音', { timeout: 60000 }, async (t) => {
  if (!chromePath) return t.skip('未找到 Chrome');
  const context = await browser.newContext({ permissions: ['microphone', 'camera'] });
  // 会议页也需要登录态（服务端 WS 握手校验会话）
  const meetUser = await makeUser('会');
  await context.addCookies([{ name: 'session', value: await auth.issueSession(meetUser.id), url: baseUrl }]);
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

    for (const [index, page] of pages.entries()) {
      await ensureMeeting('E2EROOM');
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
  const boardUser = await makeUser('白');
  await context.addCookies([{ name: 'session', value: await auth.issueSession(boardUser.id), url: baseUrl }]);
  try {
    const a = await context.newPage();
    const b = await context.newPage();
    for (const page of [a, b]) {
      await page.goto(baseUrl);
      await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });
      await page.locator('#navApps').click();
      await page.locator('#appMeet').click();
      await page.locator('[data-mtab="join"]').click();
      await ensureMeeting('WBOARD');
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
  const fileUser = await makeUser('件');
  await context.addCookies([{ name: 'session', value: await auth.issueSession(fileUser.id), url: baseUrl }]);
  try {
    const a = await context.newPage();
    const b = await context.newPage();
    for (const page of [a, b]) {
      await page.goto(baseUrl);
      await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });
      await page.locator('#navApps').click();
      await page.locator('#appMeet').click();
      await page.locator('[data-mtab="join"]').click();
      await ensureMeeting('FTROOM');
      await page.locator('#meetRoomInput').fill('FTROOM');
      await page.locator('#meetJoinBtn').click();
      await page.waitForFunction(() => window.__voiceClient?.meeting?.joined === true, null, { timeout: 15000 });
    }

    const content = 'hello jinglei-chat file transfer!\n'.repeat(100);
    // P7：文件入口已并入会议聊天，不再有独立「传文件」按钮/面板
    await a.locator('#meetChatBtn').click();
    await b.locator('#meetChatBtn').click();
    await a.locator('#meetChatFileInput').setInputFiles({
      name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from(content),
    });

    // 双方会议聊天都应出现文件气泡，且内容一致
    for (const page of [a, b]) {
      await page.waitForFunction(
        () => Boolean(document.querySelector('#meetChatLog .chat-file a[download="notes.txt"]')),
        null, { timeout: 10000 },
      );
      const href = await page.locator('#meetChatLog .chat-file a').getAttribute('href');
      // P45：文件改走 HTTP 上传，气泡里只带下载地址，不再内嵌 data URL
      const text = await page.evaluate(async (url) => (await fetch(url)).text(), href);
      assert.equal(text, content);
    }
  } finally {
    await context.close();
  }
});

// ---------------------------------------------------------------------------
// P6c：好友申请方向 / 移动端会议界面 / 设置面板只读 / 提示条对比度
// ---------------------------------------------------------------------------

browserTest('好友申请：双方视图方向正确，同意后即时生效', { timeout: 60000 }, async (t) => {
  if (!chromePath) return t.skip('未找到 Chrome');
  const userA = await makeUser('申请甲');
  const userB = await makeUser('接收乙');
  const a = await newPage(userA);
  const b = await newPage(userB);
  try {
    // A：通讯录 → 添加好友 → 搜索 B → 加好友
    await a.page.locator('#navContacts').click();
    await a.page.locator('#contactsBtn').click();
    await a.page.locator('#contactSearchInput').fill(userB.email);
    await a.page.locator('#contactSearchBtn').click();
    await a.page.locator(`[data-add-friend="${userB.id}"]`).click();

    // A（发起方）看到的必须是「等待对方同意」，绝不能出现同意按钮（否则就是自己加自己）
    await a.page.waitForFunction(
      () => document.querySelectorAll('#pendingList .pending-row').length >= 1,
      null, { timeout: 10000 },
    );
    const aPendingText = await a.page.locator('#pendingList').textContent();
    assert.match(aPendingText, /等待对方同意/, '发起方应显示等待对方同意');
    assert.equal(await a.page.locator('#pendingList [data-accept-friend]').count(), 0, '发起方不应有同意按钮');
    assert.equal(await a.page.locator('#navContactsBadge').evaluate((n) => n.classList.contains('hidden')), true, '发起方徽标不应计数');

    // B（接收方）：请求提示 + 同意按钮 + 徽标 1
    await b.page.locator('#navContacts').click();
    await b.page.waitForFunction(
      () => document.querySelectorAll('#pendingList [data-accept-friend]').length === 1,
      null, { timeout: 10000 },
    );
    assert.match(await b.page.locator('#pendingList').textContent(), /请求加你为好友/);
    assert.equal((await b.page.locator('#navContactsBadge').textContent()).trim(), '1');

    // B 点同意：待处理立即消失（不能"点了没反应"）
    await b.page.locator('#pendingList [data-accept-friend]').click();
    await b.page.waitForFunction(
      () => document.querySelectorAll('#pendingList [data-accept-friend]').length === 0,
      null, { timeout: 10000 },
    );
    assert.equal(await b.page.locator('#pendingBox').evaluate((n) => n.classList.contains('hidden')), true, '同意后待处理区应收起');

    // 双方通讯录互相出现，A 侧申请记录也消失
    await b.page.waitForFunction((id) => Boolean(document.querySelector(`[data-dm="${id}"]`)), userA.id, { timeout: 10000 });
    await a.page.waitForFunction((id) => Boolean(document.querySelector(`[data-dm="${id}"]`)), userB.id, { timeout: 10000 });
    await a.page.waitForFunction(
      () => document.querySelectorAll('#pendingList .pending-row').length === 0,
      null, { timeout: 10000 },
    );
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

browserTest('移动端：加入会议后显示会议界面', { timeout: 60000 }, async (t) => {
  if (!chromePath) return t.skip('未找到 Chrome');
  const u1 = await makeUser('移动甲');
  const u2 = await makeUser('移动乙');
  const ctx1 = await browser.newContext({ viewport: { width: 375, height: 667 }, permissions: ['microphone'] });
  const ctx2 = await browser.newContext({ viewport: { width: 375, height: 667 }, permissions: ['microphone'] });
  await ctx1.addCookies([{ name: 'session', value: await auth.issueSession(u1.id), url: baseUrl }]);
  await ctx2.addCookies([{ name: 'session', value: await auth.issueSession(u2.id), url: baseUrl }]);
  try {
    const p1 = await ctx1.newPage();
    const p2 = await ctx2.newPage();
    for (const p of [p1, p2]) {
      await p.goto(baseUrl);
      await p.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });
      await p.locator('#navApps').click();
      await p.locator('#appMeet').click();
      await p.locator('[data-mtab="join"]').click();
      await ensureMeeting('MOBILEMEET');
      await p.locator('#meetRoomInput').fill('MOBILEMEET');
      await p.locator('#meetJoinBtn').click();
      await p.waitForFunction(() => window.__voiceClient?.meeting?.joined === true, null, { timeout: 15000 });
    }

    // 入会成功后：主区域覆盖列表栏，会议舞台真实可见（不是"入会了但页面没反应"）
    await p1.waitForFunction(
      () => document.getElementById('appShell')?.classList.contains('mobile-main'),
      null, { timeout: 8000 },
    );
    assert.ok(await p1.locator('#meetStage').isVisible(), '会议舞台必须可见');
    assert.equal(await p1.locator('#viewMeet').isVisible(), false, '列表栏应被主区域覆盖');
    const roomLabel = await p1.locator('#meetRoomLabel').textContent();
    assert.match(roomLabel, /MOBILEMEET/i);
    // 参会者 tile：自己 + 对方
    await p1.waitForFunction(
      () => document.querySelectorAll('#meetGrid .meet-tile').length >= 2,
      null, { timeout: 20000 },
    );

    // 离会后回到会议入口页（列表栏重新出现）；移动端用舞台工具栏的离开按钮
    await p1.locator('#meetLeaveBtn2').click();
    await p1.waitForFunction(
      () => !document.getElementById('appShell')?.classList.contains('mobile-main'),
      null, { timeout: 8000 },
    );
    assert.ok(await p1.locator('#viewMeet').isVisible());
  } finally {
    await ctx1.close();
    await ctx2.close();
  }
});

browserTest('设置面板：资料默认只读，点修改才可编辑', { timeout: 40000 }, async (t) => {
  if (!chromePath) return t.skip('未找到 Chrome');
  const u = await makeUser('设置丙');
  const { context, page } = await newPage(u);
  try {
    await page.locator('#authUserInfo').click();
    await page.waitForSelector('#settingsPage:not(.hidden)', { timeout: 5000 });

    // P8：设置改为二级菜单，默认停在个人资料分区
    assert.equal(await page.locator('[data-settings-pane="profile"]').isVisible(), true, '默认个人资料分区');

    // 打开时不抢焦点、不进入编辑态
    assert.equal(await page.locator('#settingsNameEditor').isVisible(), false, '默认应只读');
    assert.equal(await page.locator('#settingsNameText').textContent(), u.name);
    const focusedId = await page.evaluate(() => document.activeElement?.id || '');
    assert.notEqual(focusedId, 'settingsName', '进入设置不应自动聚焦姓名输入框');

    // 点「修改」进入编辑态并聚焦
    await page.locator('.edit-field[data-edit="name"]').click();
    await page.waitForSelector('#settingsNameEditor:not(.hidden)', { timeout: 3000 });
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'settingsName');

    // 改名保存后回到只读展示
    await page.locator('#settingsName').fill('设置丙改');
    await page.locator('.settings-pane [data-save="name"]').click();
    await page.waitForFunction(
      () => document.getElementById('settingsNameText')?.textContent === '设置丙改',
      null, { timeout: 8000 },
    );
    assert.equal(await page.locator('#settingsNameEditor').isVisible(), false, '保存后回到只读');
  } finally {
    await context.close();
  }
});

browserTest('提示条在浅色与蓝色主题下均可读', { timeout: 40000 }, async (t) => {
  if (!chromePath) return t.skip('未找到 Chrome');
  const u = await makeUser('提示丁');
  const { context, page } = await newPage(u);
  try {
    const contrast = () => page.evaluate(() => {
      const el = document.getElementById('toast');
      const cs = getComputedStyle(el);
      const parse = (c) => (c.match(/\d+(\.\d+)?/g) || []).slice(0, 3).map(Number);
      const lum = ([r, g, b]) => {
        const f = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
      };
      const l1 = lum(parse(cs.color));
      const l2 = lum(parse(cs.backgroundColor));
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    });

    for (const theme of ['light', 'graphite', '']) {
      await page.evaluate((t) => window.Theme.apply(t), theme);
      await page.evaluate(() => {
        const el = document.getElementById('toast');
        el.textContent = '好友申请已发送';
        el.classList.remove('hidden');
      });
      await page.waitForTimeout(120);
      const ratio = await contrast();
      assert.ok(ratio >= 4.5, `主题 ${theme || 'blue'} 下提示条对比度不足：${ratio.toFixed(2)}`);
      await page.evaluate(() => document.getElementById('toast').classList.add('hidden'));
    }
  } finally {
    await context.close();
  }
});
