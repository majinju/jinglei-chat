'use strict';

/**
 * P4 部署真机验证（准则 8.0）：Mesh 不开视频入会 → 共享屏幕对端可见（像素证据）
 * 针对 P4 修复：入会无视频轨时预建 sendonly video transceiver，共享时 replaceTrack，
 *               避免 addTrack 触发重协商被 impolite 方忽略。
 * 运行：SEED_PASSWORD=... node test/p4-mesh-share-verify.js
 */
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const URL = process.env.DEPLOY_URL || 'https://example.com:2006';
const CHROME = process.env.CHROME_PATH || [
  'C:\\Users\\Hi\\AppData\\Local\\ms-playwright\\chromium-1248\\chrome-win64\\chrome.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium',
].find((p) => fs.existsSync(p));
const ART = path.join(__dirname, 'test-artifacts');
fs.mkdirSync(ART, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function login(page) {
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction(() => {
    if (window.__voiceClient) return true;
    const el = document.getElementById('authPage');
    return !!(el && !el.classList.contains('hidden'));
  }, null, { timeout: 20000 });
  const needLogin = await page.evaluate(() => {
    const el = document.getElementById('authPage');
    return !!(el && !el.classList.contains('hidden'));
  });
  if (!needLogin) return;
  const pwd = process.env.SEED_PASSWORD;
  if (!pwd) throw new Error('需设置 SEED_PASSWORD 环境变量');
  await page.locator('#authEmail').fill(process.env.SEED_ACCOUNT || '13800000000');
  await page.locator('#authPassword').fill(pwd);
  await page.locator('#authSubmit').click();
  await page.locator('#authPage').waitFor({ state: 'hidden', timeout: 20000 });
  try {
    await page.waitForFunction(() => window.__voiceClient?.ws?.readyState === 1, null, { timeout: 25000 });
  } catch (e) {
    // 部署环境偶发 WSS 握手卡在 CONNECTING：主动关闭旧连接后重连（最多 3 次）
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await page.evaluate(() => {
        const c = window.__voiceClient;
        if (!c) return;
        try { c.ws?.close(); } catch { /* CONNECTING 状态 close 可能抛错 */ }
        c.ws = null;
        c.connect();
      });
      try {
        await page.waitForFunction(() => window.__voiceClient?.ws?.readyState === 1, null, { timeout: 15000 });
        break;
      } catch (e2) {
        if (attempt === 2) throw e2;
      }
    }
  }
}

async function joinMesh(page, room) {
  await page.locator('#tabMeeting').click();
  await page.locator('#meetMode').selectOption('mesh');
  await page.locator('#meetRoomInput').fill(room);
  // 关键：不勾选 meetVideo，复现"未开视频入会后共享"的协商路径
  if (await page.locator('#meetVideo').isChecked()) await page.locator('#meetVideo').uncheck();
  await page.locator('#meetJoinBtn').click();
  await page.waitForSelector('#meetStage:not(.hidden)', { timeout: 30000 });
}

function mockScreen(page, patchSendrecv = false) {
  return page.addInitScript((patch) => {
    window.__PATCH_SENDRECV__ = patch;
    window.__trace = [];
    const origReplace = RTCRtpSender.prototype.replaceTrack;
    RTCRtpSender.prototype.replaceTrack = function (t) {
      window.__trace.push('replaceTrack:' + (t?.kind || 'null') + ':mid=' + this.mid);
      return origReplace.call(this, t);
    };
    const origAdd = RTCPeerConnection.prototype.addTrack;
    RTCPeerConnection.prototype.addTrack = function (t) {
      window.__trace.push('addTrack:' + t.kind);
      return origAdd.apply(this, arguments);
    };
    // 诊断用：把预建的 sendonly transceiver 临时改成 sendrecv，验证协商方向是否为根因
    if (window.__PATCH_SENDRECV__) {
      const origTr = RTCPeerConnection.prototype.addTransceiver;
      RTCPeerConnection.prototype.addTransceiver = function (kind, init) {
        if (kind === 'video' && init?.direction === 'sendonly') {
          window.__trace.push('patch:sendonly->sendrecv');
          return origTr.call(this, kind, { ...init, direction: 'sendrecv' });
        }
        return origTr.apply(this, arguments);
      };
    }
    const origSld = RTCPeerConnection.prototype.setLocalDescription;
    RTCPeerConnection.prototype.setLocalDescription = function () {
      window.__trace.push('setLocal:' + this.signalingState);
      return origSld.apply(this, arguments);
    };
    navigator.mediaDevices.getDisplayMedia = async () => {
      const c = document.createElement('canvas');
      c.width = 640; c.height = 360;
      const g = c.getContext('2d');
      let n = 0;
      setInterval(() => {
        g.fillStyle = `hsl(${(n++ * 20) % 360}, 85%, 50%)`;
        g.fillRect(0, 0, 640, 360);
      }, 100);
      return c.captureStream(15);
    };
  });
}

async function sampleSharePixels(page) {
  const read = () => page.evaluate(() => {
    const v = document.querySelector('#meetGrid .tile-share[data-sharer] video');
    if (!v || !v.videoWidth) return { w: 0, mn: 0, mx: 0, avg: 0 };
    const c = document.createElement('canvas');
    c.width = 16; c.height = 9;
    const ctx = c.getContext('2d');
    ctx.drawImage(v, 0, 0, 16, 9);
    const d = ctx.getImageData(0, 0, 16, 9).data;
    let mn = 255, mx = 0, sum = 0, r = 0, g = 0, b = 0;
    for (let i = 0; i < d.length; i += 4) {
      const l = (d[i] + d[i + 1] + d[i + 2]) / 3;
      mn = Math.min(mn, l); mx = Math.max(mx, l); sum += l;
      r += d[i]; g += d[i + 1]; b += d[i + 2];
    }
    const n = d.length / 4;
    return {
      w: v.videoWidth, mn: Math.round(mn), mx: Math.round(mx), avg: Math.round(sum / n),
      r: Math.round(r / n), g: Math.round(g / n), b: Math.round(b / n),
    };
  });
  // mock 屏幕每 100ms 换色，单帧是纯色；跨时间采样才能证明画面真的在流动
  const first = await read();
  await sleep(500);
  const second = await read();
  return {
    w: second.w,
    mn: Math.min(first.mn, second.mn),
    mx: Math.max(first.mx, second.mx),
    dynamic: second.w > 0 && (Math.max(
      Math.abs(second.r - first.r), Math.abs(second.g - first.g), Math.abs(second.b - first.b)
    ) > 8 || (second.mx - second.mn) > 10),
  };
}

(async () => {
  if (!CHROME) { console.error('NO_CHROME'); process.exit(2); }
  const room = 'P4MESH' + Math.floor(Math.random() * 900 + 100);
  const browser = await chromium.launch({
    executablePath: CHROME, headless: true,
    args: ['--ignore-certificate-errors', '--no-sandbox', '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });
  const results = [];
  try {
    const ctxA = await browser.newContext({ ignoreHTTPSErrors: true, permissions: ['camera', 'microphone'] });
    const ctxB = await browser.newContext({ ignoreHTTPSErrors: true, permissions: ['camera', 'microphone'] });
    const a = await ctxA.newPage();
    const b = await ctxB.newPage();
    const patchSendrecv = process.env.PATCH_SENDRECV === '1';
    await mockScreen(a, patchSendrecv);
    await mockScreen(b, patchSendrecv);
    await login(a);
    await login(b);
    results.push(['双端登录', 'PASS']);

    await joinMesh(a, room);
    await joinMesh(b, room);
    results.push(['Mesh 不开视频入会', 'PASS']);
    await sleep(4000);

    // 先确认 Mesh 对端 tile 存在（否则共享可见无从谈起）
    const peerTiles = await b.evaluate(() => document.querySelectorAll('#meetGrid .meet-tile[data-peer]').length);
    results.push(['Mesh 对端出现', peerTiles > 0 ? 'PASS' : `FAIL(tiles=${peerTiles})`]);

    await a.locator('#shareBtn').click();
    let shareOk = false;
    let pixels = { w: 0, mn: 0, mx: 0 };
    try {
      await b.waitForFunction(() => !!document.querySelector('#meetGrid .tile-share[data-sharer]'), null, { timeout: 15000 });
      await sleep(2000);
      pixels = await sampleSharePixels(b);
      shareOk = pixels.w > 0 && pixels.dynamic;
      if (!shareOk) {
        const collect = (page) => page.evaluate(() => {
          const c = window.__voiceClient;
          const m = c?.meeting;
          const conns = [...(m?.connections?.values() || [])].map((cn) => ({
            id: cn.id, polite: cn.polite, pc: cn.pc?.connectionState, sig: cn.pc?.signalingState,
            hasVT: !!cn.videoTransceiver,
            tr: cn.pc?.getTransceivers().map((t) => ({
              mid: t.mid, dir: t.direction, cur: t.currentDirection,
              send: t.sender.track?.kind || null, recvMuted: t.receiver.track?.muted,
            })),
            stream: cn.stream?.getTracks().map((t) => ({ kind: t.kind, muted: t.muted })),
            sdpLocal: (cn.pc?.localDescription?.sdp || '').split('\n').filter((l) => l.startsWith('m=video') || /^a=(sendrecv|sendonly|recvonly|inactive)/.test(l)),
            sdpRemote: (cn.pc?.remoteDescription?.sdp || '').split('\n').filter((l) => l.startsWith('m=video') || /^a=(sendrecv|sendonly|recvonly|inactive)/.test(l)),
          }));
          const v = document.querySelector('#meetShareVideo');
          return {
            localTracks: m?.localStream?.getTracks().map((t) => ({ kind: t.kind, enabled: t.enabled })),
            sharerId: c?.sharerId, conns,
            tile: v ? { src: !!v.srcObject, tracks: v.srcObject?.getTracks().map((t) => ({ kind: t.kind, muted: t.muted })) } : null,
            screen: m?.screenStream?.getTracks().map((t) => ({ kind: t.kind, state: t.readyState })),
          };
        });
        console.log('[P4] B端诊断:', JSON.stringify(await collect(b)));
        console.log('[P4] A端诊断:', JSON.stringify(await collect(a)));
        console.log('[P4] A端轨迹:', JSON.stringify(await a.evaluate(() => window.__trace || [])));
        console.log('[P4] B端轨迹:', JSON.stringify(await b.evaluate(() => window.__trace || [])));
      }
    } catch (e) {
      console.log('  共享失败:', String(e).slice(0, 160));
    }
    results.push(['Mesh 共享对端可见(像素)', shareOk ? 'PASS' : `FAIL(${JSON.stringify(pixels)})`]);

    const shot = path.join(ART, 'p4-mesh-share.png');
    await b.screenshot({ path: shot, fullPage: true });
    console.log('[P4] 截图:', shot);
    await ctxA.close(); await ctxB.close();
  } catch (e) {
    results.push(['执行异常', 'FAIL: ' + e.message]);
  } finally {
    await browser.close();
  }
  console.log('\n=== P4 Mesh 共享部署真机验证 ===');
  for (const [name, status] of results) console.log(`${status.startsWith('PASS') ? '✅' : '❌'} ${name}: ${status}`);
  const pass = results.length === 4 && results.every(([, s]) => s.startsWith('PASS'));
  console.log(`\n总计 ${results.length} 项，${pass ? '全部通过' : '存在失败'}`);
  process.exit(pass ? 0 : 1);
})();
