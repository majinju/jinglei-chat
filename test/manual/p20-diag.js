#!/usr/bin/env node
/** P20 现场诊断：连入 WebView 读取登录/WS/好友状态，并抓一条实时 dm 验证收发链路。 */
const { chromium } = require('playwright-core');
const WebSocket = require('ws');
const ADB = process.env.ADB_PATH || 'D:/android-sdk/platform-tools/adb.exe';
const SERIAL = process.env.ADB_SERIAL || '10AEA425450027Z';
const BASE = 'https://trimdata.cn:2006';
const TO_UID = Number(process.env.TO_UID || '191');
const FROM = process.env.FROM_ACCOUNT || '19900000002';
const PW = process.env.FROM_PASSWORD || 'Jinglei@2026';

async function sendDm(text) {
  const r = await fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ account: FROM, password: PW }),
  });
  const cookies = r.headers.getSetCookie?.() || [];
  const cookie = cookies.map(c => c.split(';')[0]).join('; ') || (r.headers.get('set-cookie') || '').split(';')[0];
  const ws = new WebSocket('wss://trimdata.cn:2006/ws', { rejectUnauthorized: false, headers: { Cookie: cookie } });
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  ws.send(JSON.stringify({ type: 'dm-send', toUserId: TO_UID, kind: 'text', content: text, clientMid: 'diag-' + Date.now() }));
  const login = await r.json();
  console.log('sendDm from uid', login.user?.id, '-> to', TO_UID);
  await new Promise(r => setTimeout(r, 800));
  ws.close();
}

(async () => {
  const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
  const ctx = browser.contexts()[0];
  const page = ctx.pages().find(p => p.url().includes('trimdata')) || ctx.pages()[0];

  let st = await page.evaluate(() => ({
    url: location.href,
    authVisible: !document.querySelector('#authPage')?.classList.contains('hidden'),
    appVisible: !document.querySelector('#appShell')?.classList.contains('hidden'),
    vcExists: !!window.__voiceClient,
    wsState: window.__voiceClient?.ws?.readyState,
    me: window.__voiceClient?.state?.user?.id || window.__voiceClient?.user?.id || window.__voiceClient?.me?.id,
    token: (() => { const t = localStorage.getItem('jinglei-session-token'); return t ? t.slice(0, 10) + '...' : null; })(),
    connBadge: document.querySelector('#connBadge')?.className,
    friendsCount: window.__voiceClient?.chat?.getState?.()?.friends?.length,
  }));
  console.log('STATE', JSON.stringify(st));

  // 若未登录则登录
  if (st.authVisible) {
    await page.locator('#authEmail').fill('19900000001');
    await page.locator('#authPassword').fill('Jinglei@2026');
    await page.locator('#authForm button[type="submit"]').click();
    await page.waitForSelector('#appShell:not(.hidden)', { timeout: 25000 });
    await new Promise(r => setTimeout(r, 2500));
  }

  // 布探针：同时监听 onmessage 与 addEventListener，全覆盖
  await page.evaluate(() => {
    window.__diag2 = { dm: 0, raw: [] };
    const vc = window.__voiceClient;
    if (vc?.ws) {
      const orig = vc.ws.onmessage;
      vc.ws.onmessage = function (e) {
        try { const d = JSON.parse(e.data); if (d.type === 'dm-message') window.__diag2.dm++; window.__diag2.raw.push(d.type); } catch {}
        return orig ? orig.apply(this, arguments) : null;
      };
      vc.ws.addEventListener('message', (e) => { try { const d = JSON.parse(e.data); if (d.type === 'dm-message' && !window.__diag2._addW) window.__diag2.dm++; } catch {} });
      window.__diag2._addW = true;
    }
  });
  st = await page.evaluate(() => ({ wsState: window.__voiceClient?.ws?.readyState, me: window.__voiceClient?.state?.user?.id || window.__voiceClient?.user?.id, friends: window.__voiceClient?.chat?.getState?.()?.friends?.length }));
  console.log('ARMED', JSON.stringify(st));

  await sendDm('【P20诊断】实时收消息测试');
  await new Promise(r => setTimeout(r, 3000));
  const diag = await page.evaluate(() => ({ dm: window.__diag2.dm, raw: window.__diag2.raw.slice(0, 10), wsState: window.__voiceClient?.ws?.readyState }));
  console.log('AFTER_SEND', JSON.stringify(diag));

  await browser.close();
})().catch(e => { console.error('FATAL', e.message); process.exit(2); });
