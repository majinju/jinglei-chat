#!/usr/bin/env node
/**
 * P20 后台消息通知真机验收。
 * 前置：Capacitor APK（含 MessengerService）已安装、设备 USB 调试在线。
 * 用法：
 *   adb -s <serial> forward tcp:9222 localabstract:webview_devtools_remote_<pid>
 *   node test/p20-background-notify.js
 * 流程：前台基线（应收到+弹通知）→ 后台发消息（原生服务应收到并弹系统通知）→ 回前台读探针。
 */
const { chromium } = require('playwright-core');
const WebSocket = require('ws');
const { execFileSync } = require('child_process');
const ADB = 'D:/android-sdk/platform-tools/adb.exe';
const SERIAL = process.env.ADB_SERIAL || '10AEA425450027Z';
const BASE = 'https://trimdata.cn:2006';
const TO_UID = Number(process.env.TO_UID || '191');   // 手机端账号 19900000001
const FROM = process.env.FROM_ACCOUNT || '19900000002';
const PW = process.env.FROM_PASSWORD || 'Jinglei@2026';

function adb(...args) {
  try { return execFileSync(ADB, ['-s', SERIAL, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch { return ''; }
}
async function sendDm(text) {
  const r = await fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ account: FROM, password: PW }),
  });
  const cookies = r.headers.getSetCookie?.() || [];
  const cookie = cookies.map(c => c.split(';')[0]).join('; ') || (r.headers.get('set-cookie') || '').split(';')[0];
  const ws = new WebSocket('wss://trimdata.cn:2006/ws', { rejectUnauthorized: false, headers: { Cookie: cookie } });
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  ws.send(JSON.stringify({ type: 'dm-send', toUserId: TO_UID, kind: 'text', content: text, clientMid: 'p20-' + Date.now() }));
  await new Promise(r => setTimeout(r, 600));
  ws.close();
}

(async () => {
  const results = [];
  const rec = (n, ok, d = '') => { results.push({ n, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${n}${d ? ' - ' + d : ''}`); };

  // 检查原生服务是否运行
  const svcDump = adb('shell', 'dumpsys activity services');
  rec('后台信使服务已启动', /MessengerService|jinglei\.chat\.web.*Messenger/.test(svcDump));

  const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
  const page = browser.contexts()[0].pages().find(p => p.url().includes('trimdata'));

  // 检查 token 与原生接入
  const prep = await page.evaluate(() => ({
    token: !!localStorage.getItem('jinglei-session-token'),
    native: window.JingleiNativeBridge?.isNative,
    startFn: typeof window.JingleiNativeBridge?.startMessenger === 'function',
    fgFn: typeof window.JingleiNativeBridge?.setAppForeground === 'function',
  }));
  rec('sessionToken 已保存', prep.token);
  rec('原生信使接口可用', prep.native && prep.startFn && prep.fgFn);

  // 布探针
  await page.evaluate(() => {
    window.__diag = { fg: { dm: 0, notify: [] }, bg: { dm: 0, notify: [] }, phase: 'fg' };
    const b = window.JingleiNativeBridge;
    if (!b.__diagW) { const o = b.notify.bind(b); b.notify = function (x) { window.__diag[window.__diag.phase].notify.push({ title: x.title, body: x.body, at: Date.now() }); return o(x); }; b.__diagW = true; }
    const vc = window.__voiceClient;
    if (vc && vc.ws) {
      const orig = vc.ws.onmessage;
      vc.ws.onmessage = function (e) { try { const d = JSON.parse(e.data); if (d.type === 'dm-message') window.__diag[window.__diag.phase].dm++; } catch {} return orig ? orig.apply(this, arguments) : null; };
    }
    document.querySelector('#navContacts')?.click();
  });

  // 前台基线
  await sendDm('【P20前台】实时收消息测试');
  await new Promise(r => setTimeout(r, 2500));
  adb('shell', 'input', 'keyevent', '4'); // 收起通知栏
  await new Promise(r => setTimeout(r, 500));
  const fg = await page.evaluate(() => window.__diag.fg);
  rec('前台：消息实时到达', fg.dm > 0, `dm=${fg.dm}`);
  rec('前台：弹出通知', fg.notify.length > 0, `notify=${fg.notify.length}`);

  // 后台测试
  await page.evaluate(() => { window.__diag.phase = 'bg'; });
  adb('shell', 'input', 'keyevent', '3'); // HOME
  await new Promise(r => setTimeout(r, 1500));
  await sendDm('【P20后台】原生信使应弹通知');
  await new Promise(r => setTimeout(r, 4000));
  const notifDump = adb('shell', 'dumpsys notification');
  rec('后台：系统通知栏出现消息', /P20后台|后台.*原生信使/.test(notifDump));

  // 回前台读探针（WebView 冻结期间探针不会增长，主要确认消息在后台未走 WebView）
  adb('shell', 'monkey', '-p', 'com.jinglei.chat.web', '-c', 'android.intent.category.LAUNCHER', '1');
  await new Promise(r => setTimeout(r, 2000));
  const bg = await page.evaluate(() => window.__diag.bg);
  console.log('后台期间 WebView 探针（预期 dm=0，由原生接管）:', JSON.stringify(bg));

  fsWrite();
  function fsWrite() {
    const fs = require('fs');
    fs.mkdirSync('test/test-artifacts/p20-background', { recursive: true });
    fs.writeFileSync('test/test-artifacts/p20-background/report.json', JSON.stringify(results, null, 2));
  }
  const passed = results.filter(r => r.ok).length;
  console.log(`\n验收: ${passed}/${results.length} 通过`);
  await browser.close();
  process.exit(passed === results.length ? 0 : 1);
})().catch(e => { console.error('FATAL', e.message); process.exit(2); });
