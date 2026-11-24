'use strict';
/**
 * P25：Web 浏览器端 ↔ 安卓真机 WebView 端 跨端真实通话对测。
 * Web 端（Edge 假媒体设备）登录 B(196)；安卓真机（CDP 控制，真实摄像头/麦克风权限）登录 A(191)。
 * 测两个方向：Web→Android、Android→Web，验证真实 WebRTC 连通与双端互操作。
 *
 * 前置：线上正常；真机 USB 接入并授权调试；真机已登录 A(191)。
 * 用法：node test/p25-web-android-call.js
 */
const { chromium } = require('playwright-core');
const { execSync } = require('child_process');
const fs = require('fs');

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const ADB = process.env.ADB || 'D:/android-sdk/platform-tools/adb.exe';
const SERIAL = process.env.ADB_SERIAL || '10AEA425450027Z';
const BASE = 'https://trimdata.cn:2006';
const results = [];
const rec = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function connectAndroid() {
  // forward 由外部在同命令内预先建好（避免 execSync 触发 adb daemon 重启卡住）；
  // 仅当 9222 不可用时用带超时的异步方式补建。
  const b = await chromium.connectOverCDP('http://127.0.0.1:9222', { timeout: 12000 });
  const p = b.contexts()[0].pages().find((x) => x.url().includes('trimdata')) || b.contexts()[0].pages()[0];
  return { browser: b, page: p };
}
async function loginWeb(page, account) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForSelector('#authEmail', { timeout: 15000 });
  await page.locator('#authEmail').fill(account);
  await page.locator('#authPassword').fill('Jinglei@2026');
  await page.locator('#authSubmit').click();
  await page.waitForSelector('#appShell:not(.hidden)', { timeout: 20000 });
  await page.waitForFunction(() => window.__voiceClient?.ws?.readyState === 1, { timeout: 15000 });
}
const state = (p) => p.evaluate(() => ({
  state: window.__voiceClient?.state,
  pc: window.__voiceClient?.pc?.connectionState || window.__voiceClient?.pc?.iceConnectionState,
  toast: document.getElementById('toast')?.textContent || '',
  acceptVisible: !!document.querySelector('#acceptBtn:not(.hidden)'),
}));

(async () => {
  let webBrowser, androidBrowser;
  const hardTimer = setTimeout(() => {
    const p = results.filter((r) => r.ok).length;
    console.log(`\n=== P25（超时收尾）${p}/${results.length} ===`);
    try { webBrowser?.close(); } catch {}
    try { androidBrowser?.close(); } catch {}
    process.exit(p === results.length && results.length > 0 ? 0 : 1);
  }, 120000);

  try {
    // 1. Web 端（B）登录
    console.log('启动 Web 浏览器登录 B...');
    webBrowser = await chromium.launch({
      executablePath: EDGE, headless: true,
      args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
        '--autoplay-policy=no-user-gesture-required', '--ignore-certificate-errors'],
    });
    const webCtx = await webBrowser.newContext({ ignoreHTTPSErrors: true, permissions: ['camera', 'microphone'] });
    const WEB = await webCtx.newPage();
    await loginWeb(WEB, '19900000002');
    rec('Web 端(B)登录并 WS 在线', true);

    // 2. 安卓真机（A）连接
    console.log('连接安卓真机(A)...');
    const and = await connectAndroid();
    androidBrowser = and.browser;
    const AND = and.page;
    const andInfo = await AND.evaluate(async () => {
      const t = localStorage.getItem('jinglei-session-token');
      const res = await fetch('/api/me', { headers: { Cookie: 'session=' + t } });
      const j = await res.json();
      return { id: j.user?.id, ws: window.__voiceClient?.ws?.readyState, native: window.JingleiNativeBridge?.isNative };
    });
    rec('安卓端(A)登录/WS/原生环境正常', andInfo.id === 191 && andInfo.ws === 1 && andInfo.native === true, JSON.stringify(andInfo));

    // 清理残留
    await WEB.evaluate(() => { const v = window.__voiceClient; v?.sendQuiet?.({ type: 'reset-call' }); v?.endCall?.(false); });
    await AND.evaluate(() => { const v = window.__voiceClient; v?.sendQuiet?.({ type: 'reset-call' }); v?.endCall?.(false); });
    await sleep(800);

    // ========== 方向1：Web(B) 呼叫 安卓(A) ==========
    console.log('\n--- 方向1：Web B 呼叫 安卓 A ---');
    await WEB.evaluate(() => window.__voiceClient?._callFriend?.(191, true));
    await sleep(1500);
    const webCalling = await state(WEB);
    rec('方向1：Web 发起不报不在线', webCalling.state === 'calling' && !/不在线/.test(webCalling.toast), JSON.stringify(webCalling));

    // 安卓端接听：CDP 检查来电状态并派发 click（绕过锁屏/后台可见性问题）
    await AND.waitForSelector('#acceptBtn', { state: 'attached', timeout: 8000 }).catch(() => {});
    let andIncoming = await AND.evaluate(() => window.__voiceClient?.state === 'incoming');
    if (!andIncoming) {
      // 再等一会，WebRTC 来电推送可能稍慢
      for (let i = 0; i < 8 && !andIncoming; i++) { await sleep(500); andIncoming = await AND.evaluate(() => window.__voiceClient?.state === 'incoming'); }
    }
    rec('方向1：安卓端收到来电(incoming态)', andIncoming);
    if (andIncoming) {
      await AND.evaluate(() => document.getElementById('acceptBtn')?.click());
      console.log('  (已通过 CDP 派发接听点击)');
    }

    // 等待连通
    let w1 = false, a1 = false;
    for (let i = 0; i < 25; i++) {
      await sleep(1000);
      const [w, a] = await Promise.all([state(WEB), state(AND)]);
      if (w.state === 'connected' || w.pc === 'connected') w1 = true;
      if (a.state === 'connected' || a.pc === 'connected') a1 = true;
      if (w1 && a1) break;
      if (i === 12) console.log(`  中间态 Web=${w.state}/${w.pc} Android=${a.state}/${a.pc} toast=${a.toast}`);
    }
    rec('方向1：Web 端 WebRTC 连通', w1, JSON.stringify(await state(WEB)));
    rec('方向1：安卓端 WebRTC 连通', a1, JSON.stringify(await state(AND)));
    try { fs.mkdirSync('test/test-artifacts', { recursive: true }); await WEB.screenshot({ path: 'test/test-artifacts/p25-dir1-web.png', timeout: 4000 }); } catch {}
    try { await AND.screenshot({ path: 'test/test-artifacts/p25-dir1-android.png', timeout: 4000 }); } catch {}

    // 挂断
    await WEB.evaluate(() => window.__voiceClient?.endCall?.(false));
    await sleep(800);

    // ========== 方向2：安卓(A) 呼叫 Web(B) ==========
    console.log('\n--- 方向2：安卓 A 呼叫 Web B ---');
    await AND.evaluate(() => { const v = window.__voiceClient; v?.sendQuiet?.({ type: 'reset-call' }); v?.endCall?.(false); });
    await WEB.evaluate(() => { const v = window.__voiceClient; v?.sendQuiet?.({ type: 'reset-call' }); v?.endCall?.(false); });
    await sleep(800);
    await AND.evaluate(() => window.__voiceClient?._callFriend?.(196, true));
    await sleep(1500);
    const andCalling = await state(AND);
    rec('方向2：安卓发起不报不在线', andCalling.state === 'calling' && !/不在线/.test(andCalling.toast), JSON.stringify(andCalling));

    // Web 端接听
    await WEB.waitForSelector('#acceptBtn:visible', { timeout: 8000 }).catch(() => {});
    const webAccept = await WEB.locator('#acceptBtn').isVisible().catch(() => false);
    rec('方向2：Web 端收到来电', webAccept);
    if (webAccept) await WEB.locator('#acceptBtn').click();

    let w2 = false, a2 = false;
    for (let i = 0; i < 25; i++) {
      await sleep(1000);
      const [w, a] = await Promise.all([state(WEB), state(AND)]);
      if (w.state === 'connected' || w.pc === 'connected') w2 = true;
      if (a.state === 'connected' || a.pc === 'connected') a2 = true;
      if (w2 && a2) break;
      if (i === 12) console.log(`  中间态 Web=${w.state}/${w.pc} Android=${a.state}/${a.pc}`);
    }
    rec('方向2：Web 端 WebRTC 连通', w2, JSON.stringify(await state(WEB)));
    rec('方向2：安卓端 WebRTC 连通', a2, JSON.stringify(await state(AND)));
    try { await WEB.screenshot({ path: 'test/test-artifacts/p25-dir2-web.png', timeout: 4000 }); } catch {}
    try { await AND.screenshot({ path: 'test/test-artifacts/p25-dir2-android.png', timeout: 4000 }); } catch {}

    // 挂断清理
    await WEB.evaluate(() => window.__voiceClient?.endCall?.(false));
    await AND.evaluate(() => window.__voiceClient?.endCall?.(false));
    await sleep(800);
    const [wf, af] = await Promise.all([state(WEB), state(AND)]);
    rec('挂断后双方回到 idle', wf.state === 'idle' && af.state === 'idle', `Web=${wf.state} Android=${af.state}`);

    await webCtx.close();
  } catch (e) {
    console.error('FATAL', e.message);
  } finally {
    clearTimeout(hardTimer);
    try { webBrowser?.close(); } catch {}
    try { androidBrowser?.close(); } catch {}
  }

  const pass = results.filter((r) => r.ok).length;
  console.log(`\n=== P25 Web↔Android 跨端通话验收 ${pass}/${results.length} ===`);
  process.exit(pass === results.length && results.length > 0 ? 0 : 1);
})();
