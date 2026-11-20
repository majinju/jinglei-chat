'use strict';
/**
 * P10 部署真机交叉验证（桌面 + 手机视口 + 同账号多终端）：
 *  1. 浏览器消息通知开关：关闭静默、开启只弹一次（去重）
 *  2. 手机呼叫电脑：同账号电脑端所有终端同时振铃，别处接听后其余终端收起
 *  3. 手机接通后通话层铺满整屏（微信式）
 *  4. 桌面设置页一级菜单常驻
 *  5. 会议录制产生有效非空文件并落库
 *  6. 成员 tile 固定 16:9，不再压成横条；视频元素在按钮互切中复用
 *  7. 会议全部按钮 + 桌面/手机交叉切换矩阵
 * 运行：DEPLOY_MYSQL_PWD=<pwd> node test/p10-deployed.js
 */
const fs = require('node:fs');
const { execSync } = require('node:child_process');
const { chromium } = require('playwright-core');

const BASE = process.env.DEPLOY_URL || 'https://example.com:2006';
const SSH_HOST = process.env.DEPLOY_SSH_HOST || 'root@192.0.2.10';
const MYSQL_PWD = process.env.DEPLOY_MYSQL_PWD;
if (!MYSQL_PWD) {
  console.error('缺少 DEPLOY_MYSQL_PWD，无法读取测试验证码');
  process.exit(3);
}
const OUT = 'test-artifacts/p10-deployed';
const SFX = Date.now().toString().slice(-6);
fs.mkdirSync(OUT, { recursive: true });

let pass = 0;
let fail = 0;
const check = (name, cond, extra = '') => {
  console.log(`  ${cond ? 'ok' : 'FAIL'} ${name}${extra ? ` ${extra}` : ''}`);
  cond ? pass++ : fail++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChrome() {
  const pwRoot = 'C:\\Users\\Hi\\AppData\\Local\\ms-playwright';
  const candidates = [process.env.CHROME_PATH];
  if (fs.existsSync(pwRoot)) {
    for (const dir of fs.readdirSync(pwRoot).filter((d) => d.startsWith('chromium-'))) {
      for (const bin of ['chrome-win64/chrome.exe', 'chrome-linux/chrome', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium']) {
        candidates.push(`${pwRoot}/${dir}/${bin}`);
      }
    }
  }
  candidates.push('/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  return candidates.find((p) => p && fs.existsSync(p));
}

function mysql(sql) {
  return execSync(
    `ssh -o BatchMode=yes -o ConnectTimeout=12 ${SSH_HOST} docker exec -i -e MYSQL_PWD='${MYSQL_PWD}' mysql mysql -uwebth --default-character-set=utf8mb4 webth -N`,
    { encoding: 'utf8', maxBuffer: 12 * 1024 * 1024, input: sql },
  ).trim();
}

async function readEmailCode(email) {
  for (let i = 0; i < 12; i += 1) {
    await sleep(1200);
    const out = mysql(`SELECT code FROM email_codes WHERE email='${email}' ORDER BY sent_at DESC LIMIT 1;`)
      .split('\n').pop().trim();
    if (/^\d{6}$/.test(out)) return out;
  }
  throw new Error(`未读到验证码：${email}`);
}

async function register(tag) {
  const email = `p10${tag}${SFX}@example.cn`;
  const phone = `138${SFX}${tag === 'a' ? '1' : '2'}`;
  const password = 'p10pass123';
  await fetch(`${BASE}/api/auth/send-code`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  const code = await readEmailCode(email);
  const res = await fetch(`${BASE}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, phone, name: `P10${tag.toUpperCase()}`, password, code }),
  });
  const data = await res.json();
  const raw = res.headers.get('set-cookie')?.split(';')[0];
  if (!raw) throw new Error(`注册失败：${JSON.stringify(data)}`);
  return { id: data.user.id, email, phone, cookie: raw.replace('session=', '') };
}

async function newLoggedPage(browser, user, { mobile = false, notificationStub = false } = {}) {
  const ctx = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 },
    isMobile: mobile,
    hasTouch: mobile,
    ignoreHTTPSErrors: true,
    permissions: ['microphone', 'camera', 'notifications'],
  });
  await ctx.addCookies([{ name: 'session', value: user.cookie, url: BASE }]);
  await ctx.addInitScript(() => {
    // 部署环境没有真实摄像头时，用持续变化的 canvas 画面替代 getUserMedia 的视频部分；
    // 麦克风仍走浏览器真实采集，呼叫/会议 UI 与 WebRTC 链路完全不变。
    const originalGum = navigator.mediaDevices?.getUserMedia?.bind(navigator.mediaDevices);
    if (originalGum) {
      window.__camLabel = Math.random().toString(36).slice(2, 6).toUpperCase();
      navigator.mediaDevices.getUserMedia = async (constraints = {}) => {
        if (!constraints.video) return originalGum(constraints);
        if (!window.__camCanvas) {
          const c = document.createElement('canvas');
          c.width = 640; c.height = 360;
          window.__camCanvas = c;
          const ctx = c.getContext('2d');
          let n = 0;
          const draw = () => {
            n += 1;
            ctx.fillStyle = n % 2 ? '#1677ff' : '#ff7a45';
            ctx.fillRect(0, 0, 640, 360);
            ctx.fillStyle = '#fff';
            ctx.font = 'bold 44px sans-serif';
            ctx.fillText(`CAM ${window.__camLabel} ${n}`, 36, 170);
            ctx.fillStyle = n % 2 ? '#ff7a45' : '#1677ff';
            ctx.fillRect(36 + (n % 12) * 42, 220, 24, 24);
          };
          draw();
          clearInterval(window.__camTimer);
          window.__camTimer = setInterval(draw, 80);
        }
        const videoTrack = window.__camCanvas.captureStream(15).getVideoTracks()[0];
        const tracks = [videoTrack];
        if (constraints.audio) {
          const audioStream = await originalGum({ ...constraints, video: false });
          tracks.push(...audioStream.getAudioTracks());
        }
        return new MediaStream(tracks);
      };
    }
    // 真实浏览器内提供可计的屏幕共享画面，UI 仍走 getDisplayMedia 点击流程
    window.__shareCanvas = null;
    const original = navigator.mediaDevices?.getDisplayMedia;
    if (original) {
      navigator.mediaDevices.getDisplayMedia = async () => {
        if (!window.__shareCanvas) {
          const c = document.createElement('canvas');
          c.width = 640; c.height = 360;
          window.__shareCanvas = c;
        }
        const ctx = window.__shareCanvas.getContext('2d');
        let n = 0;
        clearInterval(window.__shareTimer);
        window.__shareTimer = setInterval(() => {
          n += 1;
          ctx.fillStyle = n % 2 ? '#1558d6' : '#d6155a';
          ctx.fillRect(0, 0, 640, 360);
          ctx.fillStyle = '#fff';
          ctx.font = 'bold 48px sans-serif';
          ctx.fillText(`SHARE ${n}`, 40, 180);
        }, 100);
        return window.__shareCanvas.captureStream(15);
      };
    }
  });
  if (notificationStub) {
    await ctx.addInitScript(() => {
      window.__notifications = [];
      class CountedNotification {
        static permission = 'granted';
        static requestPermission = async () => 'granted';
        constructor(title, options = {}) {
          window.__notifications.push({ title, body: options.body || '' });
        }
        close() {}
      }
      window.Notification = CountedNotification;
    });
  }
  const page = await ctx.newPage();
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction(
    () => !!window.__voiceClient && window.__voiceClient.ws?.readyState === 1,
    null,
    { timeout: 25000 },
  );
  return { ctx, page };
}

async function meetingCamDiag(page) {
  return page.evaluate(() => {
    const m = window.__voiceClient.meeting;
    const trackText = (t) => (t ? `${t.id}:${t.readyState}:${t.enabled}` : null);
    return {
      mode: m?.mode,
      joined: m?.joined,
      videoEnabled: m?.videoEnabled,
      localTracks: (m?.localStream?.getVideoTracks() || []).map(trackText),
      connections: m?.connections ? [...m.connections.values()].map((c) => ({
        id: c.id,
        state: c.pc.connectionState,
        videoSenders: c.pc.getSenders()
          .filter((s) => s === c.videoTransceiver?.sender || s.track?.kind === 'video')
          .map((s) => ({ track: trackText(s.track), transceiver: s === c.videoTransceiver?.sender })),
      })) : undefined,
      producers: m?.producers ? [...m.producers.entries()].map(([k, p]) => ({
        source: k, kind: p.kind, track: trackText(p.track), paused: p.paused, closed: p.closed,
      })) : undefined,
      remoteVideo: (m?.remoteStreams() || []).map((p) => ({
        id: p.id, tracks: p.stream.getVideoTracks().map(trackText),
      })),
      toast: document.getElementById('toast')?.textContent || '',
    };
  });
}

/** 直接数视频帧回调，比低分辨率像素采样更能识别"画面停在最后一帧" */
async function countFrames(page, selector, timeoutMs = 2500) {
  return page.evaluate(({ sel, timeout }) => new Promise((resolve) => {
    const v = document.querySelector(sel);
    if (!v || typeof v.requestVideoFrameCallback !== 'function') return resolve(0);
    let frames = 0;
    const done = setTimeout(() => resolve(frames), timeout);
    const cb = () => {
      frames += 1;
      if (frames >= 3) { clearTimeout(done); resolve(frames); return; }
      v.requestVideoFrameCallback(cb);
    };
    v.requestVideoFrameCallback(cb);
  }), { sel: selector, timeout: timeoutMs });
}

(async () => {
  console.log('== 0. 准备账号、好友关系与浏览器 ==');
  const A = await register('a');
  const B = await register('b');
  const browser = await chromium.launch({
    executablePath: findChrome(),
    args: ['--ignore-certificate-errors', '--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  });
  try {
    const a = await newLoggedPage(browser, A, { notificationStub: true });
    const a2 = await newLoggedPage(browser, A); // 同账号第二个终端
    const b = await newLoggedPage(browser, B, { mobile: true });
    const pages = [a.page, a2.page, b.page];
    const errors = [];
    for (const p of pages) p.on('pageerror', (e) => errors.push(String(e)));

    await a.page.evaluate((id) => window.__voiceClient.send({ type: 'friend-request', toUserId: id }), B.id);
    await sleep(800);
    await b.page.evaluate((id) => window.__voiceClient.send({ type: 'friend-accept', fromUserId: id }), A.id);
    await sleep(1000);
    const friendOk = await a.page.evaluate((id) => (window.__voiceClient.chat?.getState?.()?.friends || []).some((f) => f.id === id), B.id);
    check('A/B 通过产品 WS 成为好友', friendOk);
    if (!friendOk) throw new Error('好友关系建立失败');

    console.log('== 1. 浏览器消息通知开关（关闭静默 / 开启只弹一次）==');
    await a.page.locator('#authUserInfo').click();
    await sleep(300);
    await a.page.locator('[data-settings="system"]').click();
    const label = await a.page.locator('[data-settings-pane="system"] .settings-row-title').first().textContent();
    check('设置项文案已改为浏览器消息通知', String(label).includes('浏览器消息通知'), String(label));
    // 先关闭
    await a.page.evaluate(() => { if (window.WebthNotify?.enabled?.()) document.getElementById('notifyToggle').click(); });
    await sleep(200);
    const offEnabled = await a.page.evaluate(() => window.WebthNotify.enabled());
    check('通知开关可关闭', !offEnabled);
    const beforeOff = await a.page.evaluate(() => window.__notifications.length);
    await b.page.evaluate((id) => window.__voiceClient.chat.openDm(id, 'P10A'), A.id);
    await b.page.locator('#chatInput').fill('静默测试消息');
    await b.page.locator('#chatSend').click();
    await sleep(1200);
    const offResult = await a.page.evaluate(() => ({
      count: window.__notifications.length,
      toast: document.getElementById('toast')?.classList.contains('hidden'),
    }));
    check('关闭后无系统通知', offResult.count === beforeOff, `${beforeOff}→${offResult.count}`);
    check('关闭后无重复系统提示', offResult.toast === true);
    // 再开启
    await a.page.locator('#notifyToggle').click();
    await sleep(300);
    const onEnabled = await a.page.evaluate(() => window.WebthNotify.enabled());
    check('通知开关可开启', onEnabled);
    const beforeOn = await a.page.evaluate(() => window.__notifications.length);
    await b.page.locator('#chatInput').fill('通知去重测试');
    await b.page.locator('#chatSend').click();
    await sleep(1200);
    const onResult = await a.page.evaluate(() => ({
      count: window.__notifications.length,
      toast: document.getElementById('toast')?.classList.contains('hidden'),
    }));
    check('开启后每条消息只弹一次系统通知', onResult.count === beforeOn + 1, `${beforeOn}→${onResult.count}`);
    check('开启后不再叠加页面提示', onResult.toast === true);
    await a.page.screenshot({ path: `${OUT}/01-notification-settings.png` });

    console.log('== 2. 桌面设置页一级菜单常驻 ==');
    const railVisible = await a.page.locator('nav.rail').isVisible();
    const railBox = await a.page.locator('nav.rail').boundingBox();
    check('桌面设置页打开时一级菜单可见', railVisible);
    check('桌面一级菜单位于左侧且可点击', Boolean(railBox && railBox.x < 2 && railBox.width >= 60), JSON.stringify(railBox));
    await a.page.locator('#navMeet').click();
    await sleep(300);
    check('点一级菜单可切走并关闭设置', !(await a.page.locator('#settingsPage').isVisible()));

    console.log('== 3. 手机呼叫电脑：同账号多终端同时振铃、别处接听收起 ==');
    await b.page.evaluate((id) => window.__voiceClient._callFriend(id, false), A.id);
    await sleep(1500);
    const incomingA1 = await a.page.locator('#incoming').isVisible();
    const incomingA2 = await a2.page.locator('#incoming').isVisible();
    check('电脑主窗口收到来电', incomingA1);
    check('同账号第二终端也收到来电', incomingA2);
    await a.page.screenshot({ path: `${OUT}/02-desktop-incoming.png` });
    await b.page.screenshot({ path: `${OUT}/03-mobile-calling.png` });
    if (incomingA1) {
      await a.page.locator('#acceptBtn').click();
      await sleep(8000);
      const states = {
        a: await a.page.evaluate(() => window.__voiceClient.state),
        a2: await a2.page.evaluate(() => window.__voiceClient.state),
        b: await b.page.evaluate(() => window.__voiceClient.state),
      };
      check('接听端通话接通', states.a === 'connected', JSON.stringify(states));
      check('主叫手机接通', states.b === 'connected', JSON.stringify(states));
      check('另一终端不再停留在来电中', states.a2 === 'idle', JSON.stringify(states));
      await a2.page.screenshot({ path: `${OUT}/04-answered-elsewhere.png` });
      await b.page.evaluate(() => window.__voiceClient.endCall(true));
      await sleep(1500);
    }

    console.log('== 4. 手机接通后通话全屏 ==');
    await a.page.evaluate((id) => window.__voiceClient._callFriend(id, true), B.id);
    await sleep(1200);
    const incomingB = await b.page.locator('#incoming').isVisible();
    check('手机收到视频来电', incomingB);
    if (incomingB) {
      await b.page.locator('#acceptBtn').click();
      await sleep(7000);
      const metrics = await b.page.evaluate(() => {
        const el = document.getElementById('panelCall');
        const r = el.getBoundingClientRect();
        return {
          w: Math.round(r.width), h: Math.round(r.height),
          vw: window.innerWidth, vh: window.innerHeight,
          state: window.__voiceClient.state,
          callLayerZ: getComputedStyle(el).zIndex,
        };
      });
      check('手机通话层铺满视口', Math.abs(metrics.w - metrics.vw) <= 2 && Math.abs(metrics.h - metrics.vh) <= 2, JSON.stringify(metrics));
      check('手机通话层高于普通页面', Number(metrics.callLayerZ) >= 150, metrics.callLayerZ);
      await b.page.screenshot({ path: `${OUT}/05-mobile-fullscreen-call.png` });
      await b.page.evaluate(() => window.__voiceClient.endCall(true));
      await sleep(1200);
    }

    console.log('== 5. 会议按钮矩阵与桌面/手机交叉切换 ==');
    await a.page.waitForFunction(() => window.__voiceClient.state === 'idle', null, { timeout: 10000 });
    await a.page.locator('#meetNewTopic').fill('P10交叉验收');
    await a.page.locator('#meetAudio').check();
    await a.page.locator('#meetVideo').check();
    await a.page.locator('#meetStartBtn').click();
    await sleep(3500);
    const startDiag = await a.page.evaluate(() => ({
      state: window.__voiceClient.state,
      active: window.__voiceClient.meetingActive,
      roomId: window.__voiceClient.meeting?.roomId || '',
      toast: document.getElementById('toast')?.textContent || '',
    }));
    const roomId = startDiag.roomId;
    check('桌面端发起会议', Boolean(roomId), JSON.stringify(startDiag));
    if (!roomId) throw new Error('会议发起失败：' + JSON.stringify(startDiag));

    await b.page.locator('#navMeet').click();
    await b.page.locator('[data-mtab="join"]').click();
    await b.page.locator('#meetRoomInput').fill(roomId);
    await b.page.locator('#joinMeetAudio').check();
    await b.page.locator('#joinMeetVideo').check();
    await b.page.locator('#meetJoinBtn').click();
    await b.page.waitForFunction(() => window.__voiceClient?.meetingActive === true, null, { timeout: 20000 });
    await sleep(6000);
    const peerCount = await a.page.evaluate(() => window.__voiceClient.meeting.remoteStreams().length);
    check('手机端加入同一会议并被桌面端看到', peerCount >= 1, `peers=${peerCount}`);

    // 记录所有 tile 的 video 对象，后续按钮互切必须复用
    await a.page.evaluate(() => {
      window.__taggedVideos = new Map();
      for (const [k, e] of window.__voiceClient._meetTiles) window.__taggedVideos.set(k, e.video);
    });
    await b.page.evaluate(() => {
      window.__taggedVideos = new Map();
      for (const [k, e] of window.__voiceClient._meetTiles) window.__taggedVideos.set(k, e.video);
    });

    // 交叉序列：手机关摄像头 → 桌面切布局 → 手机开摄像头 → 桌面共享 → 手机显示成员 → 桌面白板/聊天/工具
    const camBefore = await meetingCamDiag(b.page);
    await b.page.locator('#meetCamBtn').click();
    await sleep(500);
    const camOffDiag = await meetingCamDiag(b.page);
    const camOff = camOffDiag.videoEnabled === false;
    check('手机可关闭摄像头（使用替换轨而非冻结帧）', camOff, JSON.stringify({ before: camBefore, after: camOffDiag }));
    await a.page.locator('#meetLayoutBtn').click();
    await sleep(400);
    check('桌面切换到演讲者布局', await a.page.locator('#meetGrid').evaluate((e) => e.classList.contains('layout-speaker')));
    await b.page.locator('#meetCamBtn').click();
    await sleep(2500);
    const camOnDiag = await meetingCamDiag(b.page);
    const camOn = camOnDiag.videoEnabled === true;
    check('手机可重新开启摄像头', camOn, JSON.stringify(camOnDiag));

    // 帧活性：2.5 秒内至少应收到 3 个新视频帧，而不是停在最后一帧
    await a.page.bringToFront();
    await sleep(500);
    const frameDiag = await a.page.evaluate(() => {
      const v = document.querySelector('[data-peer] video');
      return {
        visibility: document.visibilityState,
        exists: !!v,
        readyState: v?.readyState,
        videoWidth: v?.videoWidth,
        paused: v?.paused,
        tracks: v?.srcObject?.getVideoTracks().map((t) => `${t.id}:${t.readyState}:${t.enabled}`) || [],
      };
    });
    const frames = await countFrames(a.page, '[data-peer] video');
    check('桌面端看到的远端画面持续出帧', frames >= 3, `frames=${frames} ${JSON.stringify(frameDiag)}`);

    await a.page.locator('#shareBtn').click();
    await sleep(1800);
    const shareState = await a.page.evaluate(() => ({
      sharing: document.getElementById('meetStage').classList.contains('sharing'),
      hasTile: !!document.getElementById('meetShareVideo'),
    }));
    check('桌面共享后生成独立共享主画面', shareState.sharing && shareState.hasTile, JSON.stringify(shareState));
    await b.page.locator('#meetMembersBtn').click();
    await sleep(400);
    check('手机端可切换成员显示', await b.page.evaluate(() => !window.__voiceClient.membersHidden));

    const tileRatio = await b.page.evaluate(() => {
      const tiles = [...document.querySelectorAll('#meetGrid .meet-tile:not(.tile-share)')];
      const r = tiles[0]?.getBoundingClientRect();
      return r ? Number((r.width / r.height).toFixed(2)) : null;
    });
    check('成员画面保持 16:9 不被压扁', tileRatio !== null && Math.abs(tileRatio - 16 / 9) < 0.25, `ratio=${tileRatio}`);
    await b.page.screenshot({ path: `${OUT}/06-mobile-sharing-tiles.png` });
    await a.page.screenshot({ path: `${OUT}/07-desktop-sharing.png` });

    await a.page.locator('#boardBtn').click();
    check('白板可打开', await a.page.locator('#boardPanel').isVisible());
    await a.page.locator('#boardBtn').click();
    await a.page.locator('#meetChatBtn').click();
    check('会议聊天可打开', await a.page.locator('#chatPanel').isVisible());
    await a.page.locator('#chatClose').click();
    await a.page.locator('#meetToolsToggle').click();
    check('工具条可收起', await a.page.locator('#meetStage').evaluate((e) => e.classList.contains('tools-hidden')));
    await a.page.locator('#meetToolsShow').click();
    check('工具条可展开', await a.page.locator('#meetStage').evaluate((e) => !e.classList.contains('tools-hidden')));
    await a.page.locator('#pipBtn').click();
    await sleep(600);
    check('悬浮窗点击无异常', errors.length === 0, errors.slice(0, 2).join(' | '));
    await a.page.locator('#pipBtn').click();

    const reuse = await a.page.evaluate(() => {
      const c = window.__voiceClient;
      for (const [k, v] of window.__taggedVideos || []) {
        if (c._meetTiles.get(k)?.video !== v) return false;
      }
      return true;
    });
    const reuseMobile = await b.page.evaluate(() => {
      const c = window.__voiceClient;
      for (const [k, v] of window.__taggedVideos || []) {
        if (c._meetTiles.get(k)?.video !== v) return false;
      }
      return true;
    });
    check('桌面视频元素在互切中复用', reuse);
    check('手机视频元素在互切中复用', reuseMobile);

    console.log('== 6. 会议录像有效文件落库 ==');
    const recBefore = Number(mysql(`SELECT COUNT(*) FROM call_records WHERE room_id='${roomId}' AND kind='meeting-video';`).split('\n').pop().trim());
    await a.page.locator('#shareBtn').click(); // 先停止共享，录普通会议画面
    await sleep(600);
    await a.page.locator('#meetRecordBtn').click();
    await sleep(3200);
    await a.page.locator('#meetRecordBtn').click();
    await sleep(2500);
    const recAfter = Number(mysql(`SELECT COUNT(*) FROM call_records WHERE room_id='${roomId}' AND kind='meeting-video';`).split('\n').pop().trim());
    check('会议录像落库新增记录', recAfter === recBefore + 1, `${recBefore}→${recAfter}`);
    const recRow = mysql(`SELECT id,file_path FROM call_records WHERE room_id='${roomId}' AND kind='meeting-video' ORDER BY id DESC LIMIT 1;`).split('\n').pop().trim();
    check('录像文件路径存在', Boolean(recRow && recRow.includes('/')), recRow);
    const recId = recRow.split('\t')[0];
    if (recId) {
      const media = await fetch(`${BASE}/api/records/${recId}/media`, {
        headers: { Cookie: `session=${A.cookie}` },
      });
      const bytes = Buffer.from(await media.arrayBuffer());
      check('录像文件非空且可播放下载', media.status === 200 && bytes.length > 1024, `${media.status} ${bytes.length}B ${media.headers.get('content-type')}`);
    }

    console.log('== 7. 离会与运行时错误 ==');
    await a.page.locator('#meetLeaveBtn2').click();
    await sleep(500);
    check('桌面离开会议', await a.page.locator('#meetStage').evaluate((e) => e.classList.contains('hidden')));
    await b.page.locator('#meetLeaveBtn2').click();
    await sleep(500);
    check('手机离开会议', !(await b.page.evaluate(() => window.__voiceClient.meetingActive)));
    check('三端无运行时错误', errors.length === 0, errors.slice(0, 3).join(' | '));
    await b.page.screenshot({ path: `${OUT}/08-final.png` });
  } finally {
    await browser.close();
  }

  console.log(`\n== P10 结果：${pass} pass / ${fail} fail ==`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
