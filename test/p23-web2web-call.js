'use strict';
/**
 * P23：两个 Web 端（真实浏览器）互相通话端到端验收。
 * 用系统 Edge + 假媒体设备（--use-fake-device-for-media-stream / --use-fake-ui-for-media-stream），
 * 两个独立 context 分别登录 A(191)/B(196)，A 发起视频呼叫 → B 接听 → 验证双方真实 WebRTC 连通。
 *
 * 前置：线上服务正常；体验账号 A=19900000001 / B=19900000002，密码 Jinglei@2026。
 * 用法：node test/p23-web2web-call.js
 */
const { chromium } = require('playwright-core');
const fs = require('fs');

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const BASE = 'https://trimdata.cn:2006';
const results = [];
const rec = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function login(page, account) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(1200);
  // 登录页由 JS 动态渲染，等待表单出现
  await page.waitForSelector('#authEmail', { timeout: 15000 });
  await page.locator('#authEmail').fill(account);
  await page.locator('#authPassword').fill('Jinglei@2026');
  const submit = page.locator('#authSubmit');
  await submit.click();
  await page.waitForSelector('#appShell:not(.hidden)', { timeout: 20000 });
  await page.waitForFunction(() => window.__voiceClient?.ws?.readyState === 1, { timeout: 15000 });
}

async function getState(page) {
  return page.evaluate(() => ({
    state: window.__voiceClient?.state,
    pcState: window.__voiceClient?.pc?.connectionState || window.__voiceClient?.pc?.iceConnectionState,
    peerId: window.__voiceClient?.peerId,
    timer: document.getElementById('timer')?.textContent || '',
    toast: document.getElementById('toast')?.textContent || '',
    callLayerVisible: !!document.querySelector('#panelCall:not(.hidden)'),
  }));
}

(async () => {
  const browser = await chromium.launch({
    executablePath: EDGE,
    headless: true,
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      '--ignore-certificate-errors',
    ],
  });
  // 全局硬超时
  const hardTimer = setTimeout(() => {
    const p = results.filter((r) => r.ok).length;
    console.log(`\n=== P23 双 Web 通话（超时收尾）${p}/${results.length} ===`);
    try { browser.close(); } catch {}
    process.exit(p === results.length && results.length > 0 ? 0 : 1);
  }, 90000);

  try {
    const ctxA = await browser.newContext({ ignoreHTTPSErrors: true, permissions: ['camera', 'microphone'] });
    const ctxB = await browser.newContext({ ignoreHTTPSErrors: true, permissions: ['camera', 'microphone'] });
    const A = await ctxA.newPage();
    const B = await ctxB.newPage();
    console.log('登录 A...');
    await login(A, '19900000001');
    console.log('登录 B...');
    await login(B, '19900000002');
    rec('两端登录并 WS 在线', true);

    // A 清理残留状态
    await A.evaluate(() => { const vc = window.__voiceClient; vc?.sendQuiet?.({ type: 'reset-call' }); vc?.endCall?.(false); });
    await B.evaluate(() => { const vc = window.__voiceClient; vc?.sendQuiet?.({ type: 'reset-call' }); vc?.endCall?.(false); });
    await sleep(800);

    // A 发起视频呼叫 B(196)
    console.log('A 发起视频呼叫 B...');
    await A.evaluate(() => window.__voiceClient?._callFriend?.(196, true));
    await sleep(1500);

    const aAfterCall = await getState(A);
    rec('A 发起后进入 calling，无误报不在线', aAfterCall.state === 'calling' && !/不在线/.test(aAfterCall.toast), JSON.stringify(aAfterCall));

    // B 应收到来电弹窗，点接听
    await B.waitForSelector('#acceptBtn:visible', { timeout: 10000 }).catch(() => {});
    const bIncomingVisible = await B.locator('#acceptBtn').isVisible().catch(() => false);
    rec('B 收到来电并显示接听按钮', bIncomingVisible);
    if (bIncomingVisible) {
      await B.locator('#acceptBtn').click();
      console.log('B 已接听，等待 WebRTC 连通...');
    }

    // 等待双方真正 connected（最多 25s）
    let aConnected = false, bConnected = false;
    for (let i = 0; i < 25; i++) {
      await sleep(1000);
      const [a, b] = await Promise.all([getState(A), getState(B)]);
      if (a.state === 'connected' || a.pcState === 'connected') aConnected = true;
      if (b.state === 'connected' || b.pcState === 'connected') bConnected = true;
      if (aConnected && bConnected) break;
      if (i === 12) console.log(`  中间态 A=${a.state}/${a.pcState} B=${b.state}/${b.pcState}`);
    }
    const aFinal = await getState(A);
    const bFinal = await getState(B);
    rec('A 端 WebRTC 真正连通', aConnected, `state=${aFinal.state} pc=${aFinal.pcState}`);
    rec('B 端 WebRTC 真正连通', bConnected, `state=${bFinal.state} pc=${bFinal.pcState}`);
    rec('两端未误判离线', !/离线|peer-left/.test(aFinal.toast + bFinal.toast));

    // 截图存证
    fs.mkdirSync('test/test-artifacts', { recursive: true });
    try { await A.screenshot({ path: 'test/test-artifacts/p23-call-A.png', timeout: 5000 }); } catch {}
    try { await B.screenshot({ path: 'test/test-artifacts/p23-call-B.png', timeout: 5000 }); } catch {}

    // 挂断
    try { await A.locator('#hangupBtn').click({ timeout: 2000 }); } catch { await A.evaluate(() => window.__voiceClient?.endCall?.(false)); }
    await sleep(600);
    const afterHangup = await Promise.all([getState(A), getState(B)]);
    rec('挂断后双方回到 idle', afterHangup.every((s) => s.state === 'idle'), `A=${afterHangup[0].state} B=${afterHangup[1].state}`);

    await ctxA.close(); await ctxB.close();
  } catch (e) {
    console.error('FATAL', e.message);
  } finally {
    clearTimeout(hardTimer);
    await browser.close();
  }

  const pass = results.filter((r) => r.ok).length;
  console.log(`\n=== P23 双 Web 通话验收 ${pass}/${results.length} ===`);
  process.exit(pass === results.length && results.length > 0 ? 0 : 1);
})();
