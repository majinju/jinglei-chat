'use strict';
/**
 * P36 验收：安卓退后台后「等一段时间」再从 Web 拨打，来电必须始终可达。
 * 覆盖用户反馈的「刚退后台能通、多等几秒就不通」。
 *
 * 前置：线上已部署 P36；安卓真机已安装含 P36 原生修复的 APK；外部已建好 WebView CDP forward。
 * 用法：WAIT_MS=3000  CDP_PORT=9226 node test/manual/p36-long-interval-call.js
 *      WAIT_MS=30000 CDP_PORT=9226 node test/manual/p36-long-interval-call.js
 *      WAIT_MS=180000 CDP_PORT=9226 node test/manual/p36-long-interval-call.js
 * 判定：呼叫不报离线 + 原生通知弹出 + 回前台 WebView 接回来电并可接听（WebRTC 连通）。
 */
const { chromium } = require('playwright-core');
const { execFileSync } = require('child_process');

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const ADB = process.env.ADB || 'D:/android-sdk/platform-tools/adb.exe';
const BASE = 'https://trimdata.cn:2006';
const WAIT_MS = Number(process.env.WAIT_MS || 3000);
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
    console.log(`\n=== P36 长间隔 ${WAIT_MS}ms（超时收尾）${results.filter((r) => r.ok).length}/${results.length} ===`);
    process.exit(1);
  }, WAIT_MS + 150000);
  console.log(`\n### P36 长间隔后台拨打测试：退后台后等待 ${WAIT_MS}ms 再呼叫\n`);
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
    await sleep(1800);
    andBrowser = await chromium.connectOverCDP(`http://127.0.0.1:${process.env.CDP_PORT || 9222}`, { timeout: 12000 });
    let AND = andBrowser.contexts()[0].pages().find((p) => p.url().includes('trimdata')) || andBrowser.contexts()[0].pages()[0];
    const info = await AND.evaluate(() => ({
      ws: window.__voiceClient?.ws?.readyState,
      key: sessionStorage.getItem('voice-call-client-key'),
      native: window.JingleiNativeBridge?.isNative,
    }));
    rec('安卓端原生/WS/key 正常', info.ws === 1 && info.native === true && !!info.key, JSON.stringify(info));

    // 清理残留通话
    await WEB.evaluate(() => { const v = window.__voiceClient; v?.sendQuiet?.({ type: 'reset-call' }); v?.endCall?.(false); });
    await AND.evaluate(() => { const v = window.__voiceClient; v?.sendQuiet?.({ type: 'reset-call' }); v?.endCall?.(false); });
    await sleep(800);

    // 按 HOME 退到后台，然后按指定时长等待（这是本次的核心差异）
    adb('shell', 'input', 'keyevent', '3');
    console.log(`  ...已退后台，等待 ${WAIT_MS}ms ...`);
    await sleep(WAIT_MS);

    // ---------- Web 呼叫 ----------
    await WEB.evaluate(() => window.__voiceClient?._callFriend?.(191, true));
    await sleep(2500);
    const calling = await state(WEB);
    rec(`等待 ${WAIT_MS}ms 后呼叫不报「对方不在线」`,
      calling.state === 'calling' && !/不在线/.test(calling.toast), JSON.stringify(calling));
    rec('主叫收到后台来电提醒提示', /后台|来电提醒/.test(calling.toast), calling.toast);

    let notif = '';
    try { notif = adb('shell', 'dumpsys', 'notification', '--noredact'); } catch { /* ignore */ }
    rec('原生后台信使弹出来电通知', /jinglei-call-|视频通话/.test(notif),
      notif.split('\n').filter((l) => /jinglei-call-|视频通话/.test(l)).slice(0, 2).join(' | '));

    // ---------- 回前台，WebView 接回来电 ----------
    // 回前台会触发 WebView Activity 重建，旧的 CDP 页面对象失效——必须重新连接并找新页面。
    adb('shell', 'am', 'start', '-n', 'com.jinglei.chat.web/.MainActivity');
    let AND2 = AND;
    let incoming = false;
    for (let i = 0; i < 40 && !incoming; i++) {
      await sleep(500);
      try {
        // 每 3 次尝试重连一次 CDP，拿到重建后的新页面对象
        if (i % 3 === 0) {
          try { await andBrowser.close(); } catch { /* ignore */ }
          andBrowser = await chromium.connectOverCDP(`http://127.0.0.1:${process.env.CDP_PORT || 9222}`, { timeout: 8000 });
          const ctx = andBrowser.contexts()[0];
          AND2 = ctx.pages().find((p) => p.url().includes('trimdata')) || ctx.pages()[0];
        }
        incoming = await AND2.evaluate(() => window.__voiceClient?.state === 'incoming');
      } catch { incoming = false; }
    }
    rec('回前台后 WebView 收到转交来电', incoming, JSON.stringify(await state(AND2).catch(() => ({}))));
    if (incoming) {
      await AND2.evaluate(() => document.getElementById('acceptBtn')?.click()).catch(() => {});
      console.log('  (CDP 派发接听)');
      // 接听后 AND2 是后续检测用的活跃页面
      AND = AND2;
    }

    let wOk = false, aOk = false;
    for (let i = 0; i < 30; i++) {
      await sleep(1000);
      const [w, a] = await Promise.all([state(WEB), state(AND)]);
      if (w.pc === 'connected') wOk = true;
      if (a.pc === 'connected') aOk = true;
      if (wOk && aOk) break;
    }
    rec('Web 端 WebRTC 连通', wOk, JSON.stringify(await state(WEB)));
    rec('安卓端 WebRTC 连通', aOk, JSON.stringify(await state(AND)));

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
  console.log(`\n=== P36 长间隔 ${WAIT_MS}ms：${pass}/${results.length} ===`);
  process.exit(pass === results.length && results.length > 0 ? 0 : 1);
})();
