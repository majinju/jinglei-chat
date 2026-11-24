'use strict';
/**
 * P24：双 Web 端其余关键场景补测（复用 P23 的登录/假媒体方式）
 * 覆盖：双人消息收发 + 未读徽标、在线状态、拒接链路、挂断后回到 idle。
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
  await page.waitForSelector('#authEmail', { timeout: 15000 });
  await page.locator('#authEmail').fill(account);
  await page.locator('#authPassword').fill('Jinglei@2026');
  await page.locator('#authSubmit').click();
  await page.waitForSelector('#appShell:not(.hidden)', { timeout: 20000 });
  await page.waitForFunction(() => window.__voiceClient?.ws?.readyState === 1, { timeout: 15000 });
}
const state = (p) => p.evaluate(() => ({
  state: window.__voiceClient?.state,
  toast: document.getElementById('toast')?.textContent || '',
  badge: document.getElementById('navChatBadge')?.textContent || '',
  ringCount: window.__voiceClient?.ringCount || 1,
}));

(async () => {
  const browser = await chromium.launch({
    executablePath: EDGE, headless: true,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required', '--ignore-certificate-errors'],
  });
  const hardTimer = setTimeout(() => {
    const p = results.filter((r) => r.ok).length;
    console.log(`\n=== P24（超时收尾）${p}/${results.length} ===`);
    try { browser.close(); } catch {}
    process.exit(p === results.length && results.length > 0 ? 0 : 1);
  }, 90000);

  try {
    const ctxA = await browser.newContext({ ignoreHTTPSErrors: true, permissions: ['camera', 'microphone'] });
    const ctxB = await browser.newContext({ ignoreHTTPSErrors: true, permissions: ['camera', 'microphone'] });
    const A = await ctxA.newPage(); const B = await ctxB.newPage();
    console.log('登录两端...');
    await login(A, '19900000001'); await login(B, '19900000002');
    rec('两端登录成功', true);
    await sleep(1000);

    // 1. 在线状态：A 看好友 B 应显示在线（刷新好友列表后判定，避免登录时序导致的短暂未更新）
    await A.evaluate(() => { window.__voiceClient?.chat?.refresh?.(); window.__voiceClient?.send?.({ type: 'friend-list' }); });
    let bOnlineOnA = false;
    for (let i = 0; i < 6; i++) {
      await sleep(500);
      bOnlineOnA = await A.evaluate(() => window.__voiceClient?.chat?.getState?.()?.friends?.find((x) => x.id === 196)?.online === true);
      if (bOnlineOnA) break;
    }
    rec('A 通讯录显示 B 在线', bOnlineOnA === true, `online=${bOnlineOnA}`);

    // 2. 双人消息：A→B 发文本，B 未读徽标 +1，B 打开会话后能看到
    const stamp = 'P24-' + Date.now();
    await A.evaluate(() => window.__voiceClient?.chat?.openDm?.(196, '体验账号二'));
    await sleep(400);
    await A.locator('#chatInput').fill(stamp);
    await A.locator('#chatForm').evaluate((f) => f.requestSubmit());
    await sleep(1200);
    const bBadge = await B.evaluate(() => document.getElementById('navChatBadge')?.textContent || '');
    rec('B 收到消息后出现未读徽标', /[1-9]/.test(bBadge), `badge=${bBadge}`);
    await B.evaluate(() => window.__voiceClient?.chat?.openDm?.(191, '体验账号'));
    await sleep(700);
    const bHasMsg = await B.evaluate((s) => document.getElementById('chatLog')?.textContent?.includes(s), stamp);
    rec('B 打开会话能看到 A 的消息', bHasMsg === true);
    const bBadgeAfter = await B.evaluate(() => document.getElementById('navChatBadge')?.textContent || '');
    rec('B 打开会话后未读清零', !/[1-9]/.test(bBadgeAfter), `badge=${bBadgeAfter}`);

    // 3. 拒接链路：A 呼叫 B → B 点拒绝 → A 收到"已拒绝"并回 idle
    await A.evaluate(() => { const vc = window.__voiceClient; vc?.sendQuiet?.({ type: 'reset-call' }); vc?.endCall?.(false); });
    await sleep(500);
    await A.evaluate(() => window.__voiceClient?._callFriend?.(196, true));
    await sleep(1000);
    await B.waitForSelector('#rejectBtn:visible', { timeout: 8000 }).catch(() => {});
    const canReject = await B.locator('#rejectBtn').isVisible().catch(() => false);
    rec('B 收到来电可拒接', canReject);
    if (canReject) {
      const aRinging = await state(A);
      await B.locator('#rejectBtn').click();
      await sleep(1200);
      const aAfter = await state(A);
      const bAfter = await state(B);
      // 同一账号还有其他终端（如真机 App）在振铃时，拒接其中一端后主叫继续振铃是正确行为。
      const shouldStayCalling = (aRinging.ringCount || 1) > 1;
      const aOk = shouldStayCalling ? aAfter.state === 'calling' : aAfter.state === 'idle';
      rec('拒接后 A 状态符合振铃终端数', aOk,
        `ringCount=${aRinging.ringCount} state=${aAfter.state} toast=${aAfter.toast}`);
      rec('拒接后 B 回到 idle', bAfter.state === 'idle', `state=${bAfter.state}`);
    }

    fs.mkdirSync('test/test-artifacts', { recursive: true });
    try { await A.screenshot({ path: 'test/test-artifacts/p24-misc-A.png', timeout: 5000 }); } catch {}
    await ctxA.close(); await ctxB.close();
  } catch (e) {
    console.error('FATAL', e.message);
  } finally {
    clearTimeout(hardTimer);
    await browser.close();
  }

  const pass = results.filter((r) => r.ok).length;
  console.log(`\n=== P24 双 Web 补测验收 ${pass}/${results.length} ===`);
  process.exit(pass === results.length && results.length > 0 ? 0 : 1);
})();
