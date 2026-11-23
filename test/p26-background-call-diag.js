'use strict';
/**
 * P26 诊断：安卓端退到后台后，Web 端呼叫是否被判“对方离线”。
 * 前置：线上正常；真机 USB 接入；真机已登录 A；外部已建好 9222 forward。
 * 用法：node test/p26-background-call-diag.js
 */
const { chromium } = require('playwright-core');
const { execFileSync } = require('child_process');

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const ADB = process.env.ADB || 'D:/android-sdk/platform-tools/adb.exe';
const BASE = 'https://trimdata.cn:2006';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const adb = (...args) => execFileSync(ADB, args, { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'] });

(async () => {
  let webBrowser, andBrowser;
  const hardTimer = setTimeout(() => { console.log('HARD TIMEOUT'); process.exit(2); }, 90000);
  try {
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
    console.log('Web B 已登录');

    adb('shell', 'am', 'start', '-n', 'com.jinglei.chat.web/.MainActivity');
    await sleep(1200);
    andBrowser = await chromium.connectOverCDP(`http://127.0.0.1:${process.env.CDP_PORT || 9222}`, { timeout: 12000 });
    const AND = andBrowser.contexts()[0].pages().find((p) => p.url().includes('trimdata')) || andBrowser.contexts()[0].pages()[0];
    const before = await AND.evaluate(() => ({
      id: window.__voiceClient?.id,
      ws: window.__voiceClient?.ws?.readyState,
      hidden: document.visibilityState,
      native: window.JingleiNativeBridge?.isNative,
    }));
    console.log('Android 前台状态', JSON.stringify(before));

    // 清残留
    await WEB.evaluate(() => { const v = window.__voiceClient; v?.sendQuiet?.({ type: 'reset-call' }); v?.endCall?.(false); });
    await AND.evaluate(() => { const v = window.__voiceClient; v?.sendQuiet?.({ type: 'reset-call' }); v?.endCall?.(false); });
    await sleep(600);

    console.log('按 HOME 让安卓退到后台...');
    adb('shell', 'input', 'keyevent', '3');
    await sleep(4000);

    const bg = await AND.evaluate(() => ({
      ws: window.__voiceClient?.ws?.readyState,
      hidden: document.visibilityState,
      state: window.__voiceClient?.state,
    })).catch((e) => ({ error: e.message }));
    console.log('Android 后台状态', JSON.stringify(bg));

    await WEB.evaluate(() => window.__voiceClient?._callFriend?.(191, true));
    await sleep(2500);
    const call = await WEB.evaluate(() => ({
      state: window.__voiceClient?.state,
      toast: document.getElementById('toast')?.textContent || '',
    }));
    console.log('Web 呼叫结果', JSON.stringify(call));

    let notif = '';
    try { notif = adb('shell', 'dumpsys', 'notification', '--noredact'); } catch {}
    console.log('通知栏含来电关键词:', /通话|来电|视频|语音|jinglei-call/i.test(notif));
    console.log('通知栏片段:', notif.split('\n').filter((l) => /jinglei|通话|来电|视频|语音/i.test(l)).slice(0, 12).join(' | '));

    console.log('把安卓带回前台...');
    adb('shell', 'am', 'start', '-n', 'com.jinglei.chat.web/.MainActivity');
    await sleep(2500);
    const fg = await AND.evaluate(() => ({
      ws: window.__voiceClient?.ws?.readyState,
      hidden: document.visibilityState,
      state: window.__voiceClient?.state,
      toast: document.getElementById('toast')?.textContent || '',
      acceptVisible: !!document.querySelector('#acceptBtn:not(.hidden)'),
    })).catch((e) => ({ error: e.message }));
    console.log('Android 回前台状态', JSON.stringify(fg));
  } catch (e) {
    console.error('FATAL', e.stack || e.message);
  } finally {
    clearTimeout(hardTimer);
    try { webBrowser?.close(); } catch {}
    try { andBrowser?.close(); } catch {}
  }
  process.exit(0);
})();
