'use strict';
/**
 * P26 验收：安卓退到后台时，Web 呼叫不误报「对方不在线」；
 * 原生后台信使弹来电提醒，回到前台后 WebView 接回振铃并可正常接听。
 *
 * 前置：线上已部署 P26；安卓真机已安装新 APK；外部已建好 WebView CDP forward。
 * 用法：CDP_PORT=9226 node test/p26-background-call.js
 */
const { chromium } = require('playwright-core');
const { execFileSync } = require('child_process');
const fs = require('fs');

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const ADB = process.env.ADB || 'D:/android-sdk/platform-tools/adb.exe';
const BASE = 'https://trimdata.cn:2006';
const results = [];
const rec = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const adb = (...args) => execFileSync(ADB, args, { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'] });
const state = (p) => p.evaluate(() => ({
  state: window.__voiceClient?.state,
  pc: window.__voiceClient?.pc?.connectionState || window.__voiceClient?.pc?.iceConnectionState,
  toast: document.getElementById('toast')?.textContent || '',
  acceptVisible: !!document.querySelector('#acceptBtn:not(.hidden)'),
}));

(async () => {
  let webBrowser, andBrowser;
  const hardTimer = setTimeout(() => {
    console.log(`\n=== P26（超时收尾）${results.filter((r) => r.ok).length}/${results.length} ===`);
    process.exit(1);
  }, 120000);
  try {
    // ---------- Web B 登录 ----------
    webBrowser = await chromium.launch({ executablePath: EDGE, headless: true, args: [
      '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required', '--ignore-certificate-errors',
    ] });
    const webCtx = await webBrowser.newContext({ ignoreHTTPSErrors: true, permissions: ['camera', 'microphone'] });
    const WEB = await webCtx.newPage();
    await WEB.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await WEB.waitForSelector('#authEmail', { timeout: 15000 });
    await WEB.locator('#authEmail').fill('19900000002');
    await WEB.locator('#authPassword').fill('Jinglei@2026');
    await WEB.locator('#authSubmit').click();
    await WEB.waitForSelector('#appShell:not(.hidden)', { timeout: 20000 });
    await WEB.waitForFunction(() => window.__voiceClient?.ws?.readyState === 1, { timeout: 15000 });
    rec('Web 端登录并 WS 在线', true);

    // ---------- 安卓 A（CDP）----------
    adb('shell', 'am', 'start', '-n', 'com.jinglei.chat.web/.MainActivity');
    await sleep(1500);
    andBrowser = await chromium.connectOverCDP(`http://127.0.0.1:${process.env.CDP_PORT || 9222}`, { timeout: 12000 });
    const AND = andBrowser.contexts()[0].pages().find((p) => p.url().includes('trimdata')) || andBrowser.contexts()[0].pages()[0];
    const info = await AND.evaluate(() => ({
      id: window.__voiceClient?.id,
      ws: window.__voiceClient?.ws?.readyState,
      key: sessionStorage.getItem('voice-call-client-key'),
      native: window.JingleiNativeBridge?.isNative,
    }));
    rec('安卓端登录/WS/原生/key 正常', info.ws === 1 && info.native === true && !!info.key, JSON.stringify(info));

    // 清理残留通话
    await WEB.evaluate(() => { const v = window.__voiceClient; v?.sendQuiet?.({ type: 'reset-call' }); v?.endCall?.(false); });
    await AND.evaluate(() => { const v = window.__voiceClient; v?.sendQuiet?.({ type: 'reset-call' }); v?.endCall?.(false); });
    await sleep(800);

    // 按 HOME 退到后台；JS 可能冻结，CDP 连接保持
    adb('shell', 'input', 'keyevent', '3');
    await sleep(3500);

    // ---------- Web 呼叫 ----------
    await WEB.evaluate(() => window.__voiceClient?._callFriend?.(191, true));
    await sleep(2500);
    const calling = await state(WEB);
    rec('安卓后台时 Web 呼叫不报「对方不在线」',
      calling.state === 'calling' && !/不在线/.test(calling.toast), JSON.stringify(calling));
    // 文案在 P27 改为「已唤起对方来电提醒，请稍候接听」，核心是明确告知对方在后台已收到提醒
    rec('主叫收到后台来电提醒提示', /后台|来电提醒/.test(calling.toast), calling.toast);

    let notif = '';
    try { notif = adb('shell', 'dumpsys', 'notification', '--noredact'); } catch { /* ignore */ }
    rec('原生后台信使弹出来电通知', /jinglei-call-|视频通话/.test(notif),
      notif.split('\n').filter((l) => /jinglei-call-|视频通话/.test(l)).slice(0, 2).join(' | '));

    // ---------- 回前台，WebView 接回来电 ----------
    adb('shell', 'am', 'start', '-n', 'com.jinglei.chat.web/.MainActivity');
    let incoming = false;
    for (let i = 0; i < 20 && !incoming; i++) {
      await sleep(500);
      incoming = await AND.evaluate(() => window.__voiceClient?.state === 'incoming').catch(() => false);
    }
    rec('回前台后 WebView 收到转交来电', incoming, JSON.stringify(await state(AND).catch(() => ({}))));
    if (incoming) {
      await AND.evaluate(() => document.getElementById('acceptBtn')?.click());
      console.log('  (CDP 派发接听)');
    }

    let wOk = false, aOk = false;
    for (let i = 0; i < 30; i++) {
      await sleep(1000);
      const [w, a] = await Promise.all([state(WEB), state(AND)]);
      if (w.pc === 'connected') wOk = true;
      if (a.pc === 'connected') aOk = true;
      if (wOk && aOk) break;
    }
    rec('转交后 Web 端 WebRTC 连通', wOk, JSON.stringify(await state(WEB)));
    rec('转交后安卓端 WebRTC 连通', aOk, JSON.stringify(await state(AND)));
    try { fs.mkdirSync('test/test-artifacts', { recursive: true }); await WEB.screenshot({ path: 'test/test-artifacts/p26-web.png', timeout: 4000 }); } catch {}
    try { await AND.screenshot({ path: 'test/test-artifacts/p26-android.png', timeout: 4000 }); } catch {}

    // notify=true 才会向对端发 hangup（false 仅本地清理）
    await WEB.evaluate(() => window.__voiceClient?.endCall?.(true));
    await sleep(1000);
    const [wf, af] = await Promise.all([state(WEB), state(AND)]);
    rec('挂断后双方回到 idle', wf.state === 'idle' && af.state === 'idle', `Web=${wf.state} Android=${af.state}`);
  } catch (e) {
    console.error('FATAL', e.stack || e.message);
  } finally {
    clearTimeout(hardTimer);
    try { webBrowser?.close(); } catch {}
    try { andBrowser?.close(); } catch {}
  }

  const pass = results.filter((r) => r.ok).length;
  console.log(`\n=== P26 安卓后台来电验收 ${pass}/${results.length} ===`);
  process.exit(pass === results.length && results.length > 0 ? 0 : 1);
})();
