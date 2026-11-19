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
    const diag = await page.evaluate(() => ({
      hasClient: !!window.__voiceClient,
      ws: window.__voiceClient?.ws?.readyState,
      authHidden: document.getElementById('authPage')?.classList.contains('hidden'),
      authError: document.getElementById('authError')?.textContent,
    }));
    throw new Error('WS 未就绪: ' + JSON.stringify(diag));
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
  return page.evaluate(() => {
    const v = document.querySelector('#meetGrid .tile-share[data-sharer] video');
    if (!v || !v.videoWidth) return { w: 0, mn: 0, mx: 0 };
    const c = document.createElement('canvas');
    c.width = 16; c.height = 9;
    const g = c.getContext('2d');
    g.drawImage(v, 0, 0, 16, 9);
    const d = g.getImageData(0, 0, 16, 9).data;
    let mn = 255, mx = 0;
    for (let i = 0; i < d.length; i += 4) {
      const l = (d[i] + d[i + 1] + d[i + 2]) / 3;
      mn = Math.min(mn, l); mx = Math.max(mx, l);
    }
    return { w: v.videoWidth, mn: Math.round(mn), mx: Math.round(mx) };
  });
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
      shareOk = pixels.w > 0 && (pixels.mx - pixels.mn) > 10;
      if (!shareOk) {
        const diag = await b.evaluate(() => {
          const c = window.__voiceClient;
          const m = c?.meeting;
          const conns = [...(m?.connections?.values() || [])].map((cn) => ({
            id: cn.id, polite: cn.polite, pc: cn.pc?.connectionState, sig: cn.pc?.signalingState,
            dir: cn.videoTransceiver?.direction,
            senders: cn.pc?.getSenders().map((s) => ({ kind: s.track?.kind, state: s.track?.readyState })),
            recv: cn.pc?.getReceivers().map((r) => ({ kind: r.track?.kind, muted: r.track?.muted, state: r.track?.readyState })),
            stream: cn.stream?.getTracks().map((t) => ({ kind: t.kind, muted: t.muted, state: t.readyState })),
          }));
          const v = document.querySelector('#meetShareVideo');
          return {
            mode: m?.mode, sharerId: c?.sharerId, conns,
            tile: v ? { src: !!v.srcObject, tracks: v.srcObject?.getTracks().map((t) => ({ kind: t.kind, muted: t.muted, state: t.readyState })) } : null,
          };
        });
        console.log('[P4] B端诊断:', JSON.stringify(diag));
        const diagA = await a.evaluate(() => {
          const m = window.__voiceClient?.meeting;
          return {
            screen: m?.screenStream?.getTracks().map((t) => ({ kind: t.kind, state: t.readyState })),
            conns: [...(m?.connections?.values() || [])].map((cn) => ({
              id: cn.id, dir: cn.videoTransceiver?.direction,
              senders: cn.pc?.getSenders().map((s) => ({ kind: s.track?.kind, state: s.track?.readyState })),
            })),
          };
        });
        console.log('[P4] A端诊断:', JSON.stringify(diagA));
        const traceA = await a.evaluate(() => window.__trace || []);
        console.log('[P4] A端 WebRTC 调用轨迹:', JSON.stringify(traceA));
        const traceB = await b.evaluate(() => window.__trace || []);
        console.log('[P4] B端 WebRTC 调用轨迹:', JSON.stringify(traceB));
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
