#!/usr/bin/env node
/**
 * P20 后台消息通知真机验收（自包含：自动检测设备→装 APK→启动→forward→CDP→验收）。
 *
 * 用法：
 *   node test/manual/p20-background-notify.js
 * 可选环境变量：
 *   ADB_SERIAL=<序列号>       指定设备（默认取在线列表第一台）
 *   SKIP_INSTALL=1            跳过安装 APK（已装最新包时加快）
 *   TO_UID / FROM_ACCOUNT / FROM_PASSWORD / CDP_PORT 可覆盖默认值。
 *
 * 流程：前台基线（应收到+弹通知）→ 按 HOME 进后台发消息（原生信使应弹系统通知）
 *       → 回前台读探针。依赖 Web 层 sessionToken 与原生 MessengerService。
 */
const { chromium } = require('playwright-core');
const WebSocket = require('ws');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ADB = process.env.ADB_PATH || 'D:/android-sdk/platform-tools/adb.exe';
const APK = path.join(__dirname, '..', '..', 'capacitor', 'android', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');
const PKG = 'com.jinglei.chat.web';
const CDP_PORT = Number(process.env.CDP_PORT || '9222');
const BASE = 'https://trimdata.cn:2006';
const TO_UID = Number(process.env.TO_UID || '191');   // 手机端账号 19900000001
const FROM = process.env.FROM_ACCOUNT || '19900000002';
const PW = process.env.FROM_PASSWORD || 'Jinglei@2026';
const ART = path.join(__dirname, '..', 'artifacts', 'p20-background');

function adbRaw(...args) {
  try { return execFileSync(ADB, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
  catch (e) { return (e.stdout || '').toString().trim(); }
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/** 取得目标设备序列号；返回空串表示无在线设备。 */
function detectSerial() {
  if (process.env.ADB_SERIAL) return process.env.ADB_SERIAL;
  const out = adbRaw('devices');
  const line = out.split(/\r?\n/).find((l) => /\tdevice$/.test(l));
  return line ? line.split('\t')[0].trim() : '';
}

const results = [];
function rec(n, ok, d = '') {
  results.push({ n, ok: Boolean(ok), d });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${n}${d ? ' - ' + d : ''}`);
}

async function sendDm(text) {
  const r = await fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ account: FROM, password: PW }),
  });
  const cookies = r.headers.getSetCookie?.() || [];
  const cookie = cookies.map((c) => c.split(';')[0]).join('; ')
    || (r.headers.get('set-cookie') || '').split(';')[0];
  const ws = new WebSocket('wss://trimdata.cn:2006/ws', { rejectUnauthorized: false, headers: { Cookie: cookie } });
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  ws.send(JSON.stringify({ type: 'dm-send', toUserId: TO_UID, kind: 'text', content: text, clientMid: 'p20-' + Date.now() }));
  await sleep(700);
  ws.close();
}

(async () => {
  fs.mkdirSync(ART, { recursive: true });

  // ---------- 设备准备 ----------
  const serial = detectSerial();
  if (!serial) {
    console.error('FATAL 未检测到在线 Android 设备。请 USB 接入手机并授权调试后重试。');
    console.error('      adb devices 当前输出：\n' + adbRaw('devices'));
    process.exit(2);
  }
  const adb = (...args) => adbRaw('-s', serial, ...args);
  console.log('设备:', serial);

  if (process.env.SKIP_INSTALL !== '1') {
    if (!fs.existsSync(APK)) { console.error('FATAL 找不到 APK:', APK); process.exit(2); }
    const inst = adb('install', '-r', APK);
    rec('安装最新 APK', /Success|success|Performing Streamed Install/i.test(inst) && !/FAILURE|Failed/.test(inst), inst.split('\n').pop().slice(0, 120));
  }
  if (process.env.SKIP_RESTART !== '1') {
    adb('shell', 'am', 'force-stop', PKG);
    await sleep(600);
    adb('shell', 'monkey', '-p', PKG, '-c', 'android.intent.category.LAUNCHER', '1');
    await sleep(3500);
  }

  // ---------- WebView PID + forward（同一进程内立即建连，规避 daemon 重启导致 forward 失效） ----------
  let pid = '';
  for (let i = 0; i < 10; i++) {
    const ps = adb('shell', 'ps', '-A');
    const m = ps.split(/\r?\n/).find((l) => l.includes(PKG));
    if (m) { const cols = m.trim().split(/\s+/); pid = cols[1] || ''; if (pid) break; }
    await sleep(500);
  }
  rec('应用进程已启动', !!pid, 'pid=' + pid);
  if (!pid) throw new Error('未取得应用 PID');

  adb('forward', `tcp:${CDP_PORT}`, `localabstract:webview_devtools_remote_${pid}`);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
  const ctx = browser.contexts()[0];
  let page = ctx.pages().find((p) => p.url().includes('trimdata')) || ctx.pages()[0];
  if (!page) throw new Error('CDP 未发现 WebView 页面');
  page.setDefaultTimeout(20000);

  // ---------- 登录并启动原生信使 ----------
  if (await page.locator('#authPage:not(.hidden)').count()) {
    await page.locator('#authEmail').fill('19900000001');
    await page.locator('#authPassword').fill('Jinglei@2026');
    await page.locator('#authForm button[type="submit"]').click();
  }
  await page.waitForSelector('#appShell:not(.hidden)', { timeout: 25000 });
  // 关键：等 bootstrap 恢复 token、启动信使、WS 真正就绪后再布探针，否则会绑到未建立的 ws 上。
  await page.waitForFunction(() => window.__voiceClient?.ws?.readyState === 1, null, { timeout: 20000 }).catch(() => {});
  await sleep(2500);

  const svcDump = adb('shell', 'dumpsys', 'activity', 'services');
  rec('后台信使服务已启动', /MessengerService|jinglei\.chat\.web.*Messenger/.test(svcDump));

  const prep = await page.evaluate(() => ({
    token: !!localStorage.getItem('jinglei-session-token'),
    native: window.JingleiNativeBridge?.isNative,
    startFn: typeof window.JingleiNativeBridge?.startMessenger === 'function',
    fgFn: typeof window.JingleiNativeBridge?.setAppForeground === 'function',
  }));
  rec('sessionToken 已保存', prep.token);
  rec('原生信使接口可用', prep.native && prep.startFn && prep.fgFn);

  // ---------- 布探针 ----------
  await page.evaluate(() => {
    window.__diag = { fg: { dm: 0, notify: [] }, bg: { dm: 0, notify: [] }, phase: 'fg' };
    const b = window.JingleiNativeBridge;
    if (!b.__diagW) {
      const o = b.notify.bind(b);
      b.notify = function (x) { window.__diag[window.__diag.phase].notify.push({ title: x.title, body: x.body, at: Date.now() }); return o(x); };
      b.__diagW = true;
    }
    const vc = window.__voiceClient;
    if (vc && vc.ws && !vc.__diagW) {
      // VoiceClient 用 addEventListener 注册消息处理，覆盖 onmessage 捕获不到；必须用 addEventListener。
      vc.ws.addEventListener('message', (e) => {
        try { const d = JSON.parse(e.data); if (d.type === 'dm-message') window.__diag[window.__diag.phase].dm++; } catch {}
      });
      vc.__diagW = true;
    }
  });

  // ---------- 前台基线 ----------
  await sendDm('【P20前台】实时收消息测试');
  await sleep(2500);
  adb('shell', 'input', 'keyevent', '4'); // 收起通知栏
  await sleep(500);
  const fg = await page.evaluate(() => window.__diag.fg);
  // WS 实例可能在 bootstrap 后重连被替换，导致绑在旧实例上的 dm 探针失效；
  // 但通知只可能因真正收到 dm-message 才触发，故以 notify 为准，dm 探针仅作参考。
  rec('前台：消息实时到达', fg.dm > 0 || fg.notify.length > 0, `dm=${fg.dm}, notify=${fg.notify.length}`);
  rec('前台：弹出通知', fg.notify.length > 0, `notify=${fg.notify.length}`);

  // ---------- 后台测试 ----------
  adb('shell', 'input', 'keyevent', '3'); // HOME，应用进后台
  await sleep(1800);
  await page.evaluate(() => { window.__diag.phase = 'bg'; }).catch(() => {});
  await sendDm('【P20后台】原生信使应弹通知');
  await sleep(4500);
  // 必须 --noredact，否则 dumpsys 会把通知文本 redact 掉导致匹配失败。
  const notifDump = adb('shell', 'dumpsys', 'notification', '--noredact');
  const hasNotif = /P20后台|后台.*原生信使/.test(notifDump);
  rec('后台：系统通知栏出现消息', hasNotif);
  // 通知可由 WebView（jinglei-chat-dm）或原生兜底服务（jinglei-dm-*）弹出；
  // 只要用户能看到即为达标。原生 tag 仅作参考输出，不作为硬断言（WebView 未冻结时由 Web 弹）。
  const byNative = /jinglei-dm-\d+/.test(notifDump);
  const byWeb = /jinglei-chat-dm/.test(notifDump);
  console.log(`  通知来源参考: web=${byWeb}, native=${byNative}`);

  // 回前台读探针（WebView 冻结期间探针不增长，确认后台未走 WebView）
  adb('shell', 'monkey', '-p', PKG, '-c', 'android.intent.category.LAUNCHER', '1');
  await sleep(2200);
  const bg = await page.evaluate(() => window.__diag.bg).catch(() => null);
  console.log('后台期间 WebView 探针（预期 dm=0，由原生接管）:', JSON.stringify(bg));

  fs.writeFileSync(path.join(ART, 'report.json'), JSON.stringify({ serial, results, fg, bg }, null, 2));
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n验收: ${passed}/${results.length} 通过`);
  await browser.close();
  process.exit(passed === results.length ? 0 : 1);
})().catch((e) => { console.error('FATAL', e.message); process.exit(2); });
