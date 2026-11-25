#!/usr/bin/env node
/** 消息通知前后台诊断：单 CDP 连接，前台/后台各发一条，探针记录 dm 到达与通知调用。 */
const { chromium } = require('playwright-core');
const WebSocket = require('ws');
const { execFileSync } = require('child_process');
const ADB = 'D:/android-sdk/platform-tools/adb.exe';
const SERIAL = '10AEA425450027Z';
const BASE = 'https://trimdata.cn:2006';
const TO_UID = 191;
const FROM = '19900000002';
const PW = 'Jinglei@2026';

function adb(...args) {
  try { return execFileSync(ADB, ['-s', SERIAL, ...args], { encoding: 'utf8', stdio: ['ignore','pipe','ignore'] }); }
  catch { return ''; }
}
async function sendDm(text) {
  const r = await fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: {'content-type':'application/json'},
    body: JSON.stringify({ account: FROM, password: PW }),
  });
  const cookies = r.headers.getSetCookie?.() || [];
  const cookie = cookies.map(c => c.split(';')[0]).join('; ') || (r.headers.get('set-cookie')||'').split(';')[0];
  const ws = new WebSocket('wss://trimdata.cn:2006/ws', { rejectUnauthorized: false, headers: { Cookie: cookie } });
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  ws.send(JSON.stringify({ type:'dm-send', toUserId: TO_UID, kind:'text', content:text, clientMid:'p19-'+Date.now() }));
  await new Promise(r => setTimeout(r, 600));
  ws.close();
}

(async () => {
  const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
  const page = browser.contexts()[0].pages().find(p => p.url().includes('trimdata'));

  // 布探针
  await page.evaluate(() => {
    window.__diag = { fg: { dm:0, notify:[] }, bg: { dm:0, notify:[] }, phase: 'fg' };
    const b = window.JingleiNativeBridge;
    if (!b.__diagW) { const o = b.notify.bind(b); b.notify = function(x){ window.__diag[window.__diag.phase].notify.push({title:x.title,body:x.body,at:Date.now()}); return o(x); }; b.__diagW = true; }
    const vc = window.__voiceClient;
    if (vc && vc.ws) {
      const orig = vc.ws.onmessage;
      vc.ws.onmessage = function(e){ try{ const d=JSON.parse(e.data); if(d.type==='dm-message') window.__diag[window.__diag.phase].dm++; }catch{} return orig?orig.apply(this,arguments):null; };
    }
    document.querySelector('#navContacts')?.click();
  });
  const armed = await page.evaluate(() => ({ ws: window.__voiceClient?.ws?.readyState, notify: window.JingleiChatNotify?.enabled?.() }));
  console.log('ARMED', JSON.stringify(armed));

  // ---- 前台测试 ----
  await sendDm('【P19前台】应实时收到并弹通知');
  await new Promise(r => setTimeout(r, 2500));
  // 立即收起通知栏，避免干扰
  adb('shell', 'input', 'keyevent', '4');
  await new Promise(r => setTimeout(r, 500));
  const fg = await page.evaluate(() => window.__diag.fg);
  console.log('FG', JSON.stringify(fg));

  // ---- 后台测试 ----
  await page.evaluate(() => { window.__diag.phase = 'bg'; });
  adb('shell', 'input', 'keyevent', '3'); // HOME -> 后台
  await new Promise(r => setTimeout(r, 1500));
  const bgFocus = adb('shell', 'dumpsys window');
  console.log('BG focus home:', /launcher|Launcher/.test(bgFocus));
  await sendDm('【P19后台】App后台时发，看能否收到并弹通知');
  await new Promise(r => setTimeout(r, 3500));
  // 不切回前台，先看系统通知栏 dump
  const notifDump = adb('shell', 'dumpsys notification');
  const hasBgNotif = /P19后台|后台时发/.test(notifDump);
  console.log('BG system notification present:', hasBgNotif);

  // 切回前台读探针
  adb('shell', 'monkey', '-p', 'com.jinglei.chat.web', '-c', 'android.intent.category.LAUNCHER', '1');
  await new Promise(r => setTimeout(r, 2000));
  const bg = await page.evaluate(() => ({ diag: window.__diag.bg, wsState: window.__voiceClient?.ws?.readyState }));
  console.log('BG', JSON.stringify(bg));
  await browser.close();
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
