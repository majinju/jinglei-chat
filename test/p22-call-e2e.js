'use strict';
/**
 * P22 通话端到端真机验收
 * 真机 A(191) 通过 CDP 驱动；B(196) 用模拟 WS 客户端（在线终端，非 notifyOnly）。
 * 验证：① 发起呼叫不报"对方不在线" ② 收到 calling ③ B 接听后 A 收到 accepted
 *       ④ A 不误判"对方已离线" ⑤ 进入通话态（connecting/connected）
 */
const WebSocket = require('ws');
const { chromium } = require('playwright-core');
const { execSync } = require('child_process');

const ADB = process.env.ADB || 'D:/android-sdk/platform-tools/adb.exe';
const SERIAL = process.env.ADB_SERIAL || '10AEA425450027Z';
const BASE = 'https://trimdata.cn:2006';

async function login(account) {
  const r = await fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ account, password: 'Jinglei@2026' }),
  });
  return (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
}
function openWs(cookie, key, notify = false) {
  return new Promise((resolve, reject) => {
    const url = `wss://trimdata.cn:2006/ws?k=${key}` + (notify ? '&notify=1' : '');
    const ws = new WebSocket(url, { rejectUnauthorized: false, headers: { Cookie: cookie } });
    const msgs = [];
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
    ws.on('open', () => resolve({ ws, msgs }));
    ws.on('error', reject);
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const results = [];
  const rec = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`); };
  const log = (s) => console.log(`[step] ${s}`);

  // 全局硬超时：无论哪一步挂起，都输出已有断言后收尾
  const hardTimer = setTimeout(() => {
    const pass = results.filter((r) => r.ok).length;
    console.log(`\n=== P22 通话验收（超时收尾）${pass}/${results.length} ===`);
    process.exit(pass === results.length && results.length > 0 ? 0 : 1);
  }, 45000);

  // 1. 准备真机 CDP 连接（forward 由外部建立，避免 execSync 触发 daemon 重启卡住）
  log('连接 CDP');
  const browser = await chromium.connectOverCDP('http://127.0.0.1:9222', { timeout: 12000 });
  const page = browser.contexts()[0].pages().find((x) => x.url().includes('trimdata')) || browser.contexts()[0].pages()[0];

  // 2. 模拟 B：一条普通在线 WS（可处理通话信令）+ 一条 notifyOnly 信使 WS
  log('模拟 B 上线');
  const cookieB = await login('19900000002');
  const bWeb = await openWs(cookieB, 'p22-b-web', false);
  const bNotify = await openWs(cookieB, 'p22-b-notify', true);
  await sleep(700);
  const bId = bWeb.msgs.find((m) => m.type === 'welcome')?.id;
  rec('模拟 B 在线终端就绪', !!bId, `B终端编号=${bId}`);

  // 3. 真机 A 发起视频呼叫（先清掉可能的残留状态）
  await page.evaluate(() => {
    const vc = window.__voiceClient;
    if (vc) { vc.sendQuiet?.({ type: 'reset-call' }); vc.endCall?.(false); }
  });
  await sleep(400);
  await page.evaluate(() => window.__voiceClient?._callFriend?.(196, true));
  await sleep(1200);

  // 4. A 应收到 calling，且不报"对方不在线"
  const aAfterCall = await page.evaluate(() => ({
    state: window.__voiceClient?.state,
    toast: document.querySelector('#toast')?.textContent || '',
  }));
  rec('发起呼叫不报"对方不在线"', !/不在线/.test(aAfterCall.toast), `toast="${aAfterCall.toast}"`);
  const bIncoming = bWeb.msgs.find((m) => m.type === 'incoming');
  const bNotifyIncoming = bNotify.msgs.find((m) => m.type === 'incoming');
  rec('B 的 WebView 终端收到来电', !!bIncoming, `incoming=${!!bIncoming}`);
  rec('B 的后台信使终端不收来电', !bNotifyIncoming, `notifyIncoming=${!!bNotifyIncoming}`);
  rec('A 进入 calling 态', aAfterCall.state === 'calling', `state=${aAfterCall.state}`);

  // 5. B 接听
  if (bIncoming) {
    const callerId = bIncoming.from;
    bWeb.ws.send(JSON.stringify({ type: 'accept', to: callerId, callId: bIncoming.callId }));
    await sleep(1200);
    const aAfterAccept = await page.evaluate(() => ({
      state: window.__voiceClient?.state,
      toast: document.querySelector('#toast')?.textContent || '',
    }));
    rec('B 接听后 A 收到 accepted 并进入通话态',
      ['connecting', 'connected', 'in-call'].includes(aAfterAccept.state),
      `state=${aAfterAccept.state}`);
    rec('A 不误判"对方已离线"', !/离线|peer-left/.test(aAfterAccept.toast + aAfterCall.toast), `toast="${aAfterAccept.toast}"`);
  }

  // 清理（截图在锁屏下可能挂起，设为可选且捕获）
  try { await page.evaluate(() => window.__voiceClient?.sendQuiet?.({ type: 'reset-call' })); } catch {}
  bWeb.ws.close(); bNotify.ws.close();
  try { await page.screenshot({ path: 'test/test-artifacts/p22-call.png', timeout: 3000 }); } catch (e) { log('截图跳过（锁屏或超时）'); }
  clearTimeout(hardTimer);
  await browser.close();

  const pass = results.filter((r) => r.ok).length;
  console.log(`\n=== P22 通话验收 ${pass}/${results.length} ===`);
  process.exit(pass === results.length ? 0 : 1);
})().catch((e) => { console.error('FATAL', e.message); process.exit(2); });
