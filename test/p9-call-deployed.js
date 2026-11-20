'use strict';
/**
 * P9 呼叫/通话记录部署真机验证（双浏览器）：
 *  1. 注册 A/B 两账号并写入好友关系
 *  2. A 呼叫 B：B 收到来电弹窗（即便 B 停留在设置页，验证来电置顶）
 *  3. 通话建立后挂断：双方私聊出现通话记录（时间/时长）
 *  4. 状态自愈：呼叫超时/残留后能再次发起，不再卡"你当前正在通话中"
 * 运行：node test/p9-call-deployed.js
 */
const fs = require('node:fs');
const { execSync } = require('node:child_process');
const { chromium } = require('playwright-core');

const BASE = process.env.DEPLOY_URL || 'https://example.com:2006';
const OUT = 'test-artifacts/p9-call';
const SFX = Date.now().toString().slice(-6);
fs.mkdirSync(OUT, { recursive: true });

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  console.log(`  ${cond ? 'ok' : 'FAIL'} ${name}${extra ? ` ${extra}` : ''}`);
  cond ? pass++ : fail++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChrome() {
  return [
    process.env.CHROME_PATH,
    'C:\\Users\\Hi\\AppData\\Local\\ms-playwright\\chromium-1248\\chrome-win64\\chrome.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  ].find((p) => p && fs.existsSync(p));
}
function mysql(sql) {
  return execSync(
    'ssh -o ConnectTimeout=12 root@192.0.2.10 docker exec -i -e MYSQL_PWD=Example@2026 mysql mysql -uwebth --default-character-set=utf8mb4 webth -N',
    { encoding: 'utf8', maxBuffer: 12 * 1024 * 1024, input: sql },
  ).trim();
}
async function readEmailCode(email) {
  for (let i = 0; i < 10; i += 1) {
    await sleep(1200);
    const out = mysql(`SELECT code FROM email_codes WHERE email='${email}' ORDER BY sent_at DESC LIMIT 1;`).split('\n').pop().trim();
    if (/^\d{6}$/.test(out)) return out;
  }
  throw new Error('未读到验证码: ' + email);
}
async function register(name) {
  const email = `p9c${name}${SFX}@example.cn`;
  const phone = `137${SFX}${name === 'a' ? '1' : '2'}`;
  const password = 'p9call123';
  await fetch(`${BASE}/api/auth/send-code`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email }) });
  const code = await readEmailCode(email);
  const res = await fetch(`${BASE}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, phone, name: `P9${name.toUpperCase()}`, password, code }) });
  const data = await res.json();
  const cookie = res.headers.get('set-cookie')?.split(';')[0];
  if (!cookie) throw new Error('注册失败 ' + JSON.stringify(data));
  return { id: data.user.id, email, phone, cookie: cookie.replace('session=', '') };
}
async function newLoggedPage(browser, user, viewport) {
  const ctx = await browser.newContext({
    viewport: viewport || { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    ignoreHTTPSErrors: true, permissions: ['microphone', 'camera'],
  });
  await ctx.addCookies([{ name: 'session', value: user.cookie, url: BASE }]);
  const page = await ctx.newPage();
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction(() => !!window.__voiceClient && window.__voiceClient.ws?.readyState === 1, null, { timeout: 25000 });
  return { ctx, page };
}

(async () => {
  console.log('== 0. 准备账号与好友关系 ==');
  const A = await register('a');
  const B = await register('b');
  const a = Math.min(A.id, B.id), b = Math.max(A.id, B.id);
  check('测试账号就绪', true, `A=${A.id} B=${B.id}`);

  const browser = await chromium.launch({ executablePath: findChrome(), args: ['--ignore-certificate-errors', '--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
  try {
    const pa = await newLoggedPage(browser, A);
    const pb = await newLoggedPage(browser, B);
    // 通过产品 WS 建立好友关系（保证服务端内存镜像与 MySQL 同步，直接插 MySQL 不会被运行中进程感知）
    await pa.page.evaluate((peerId) => window.__voiceClient.send({ type: 'friend-request', toUserId: peerId }), B.id);
    await sleep(800);
    await pb.page.evaluate((peerId) => window.__voiceClient.send({ type: 'friend-accept', fromUserId: peerId }), A.id);
    await sleep(800);
    const friendOk = await pa.page.evaluate((peerId) => {
      const fs = window.__voiceClient.chat?.getState?.()?.friends || [];
      return fs.some((f) => Number(f.id) === peerId);
    }, B.id);
    check('两账号通过产品流程成为好友', friendOk, `A好友列表含B=${friendOk}`);

    const errorsA = [], errorsB = [], logsA = [], logsB = [];
    pa.page.on('pageerror', (e) => errorsA.push(String(e)));
    pb.page.on('pageerror', (e) => errorsB.push(String(e)));
    pa.page.on('console', (m) => { if (/fail|error|ICE|offer|answer|connect|呼叫|接通/i.test(m.text())) logsA.push(m.text().slice(0, 160)); });
    pb.page.on('console', (m) => { if (/fail|error|ICE|offer|answer|connect|呼叫|接通/i.test(m.text())) logsB.push(m.text().slice(0, 160)); });

    console.log('== 1. A 呼叫 B，B 收来电（B 停留在设置页，验证来电置顶）==');
    // B 先打开设置页
    await pb.page.locator('#authUserInfo').click();
    await sleep(400);
    check('B 处于设置页', await pb.page.locator('#settingsPage').isVisible());
    // A 打开与 B 的私聊并发起语音呼叫（走产品 UI：通讯录→点联系人→语音，或直接调用 _callFriend）
    const callState = await pa.page.evaluate(async (peerId) => {
      const c = window.__voiceClient;
      c._callFriend(peerId, false);
      await new Promise((r) => setTimeout(r, 1500));
      return { state: c.state, peerUserId: c.peerUserId };
    }, B.id);
    check('A 进入呼叫中状态', callState.state === 'calling' || callState.state === 'connecting', JSON.stringify(callState));

    // B 端来电弹窗应可见（即使在设置页之上）
    let incomingVisible = false;
    try { incomingVisible = await pb.page.locator('#incoming').waitFor({ state: 'visible', timeout: 8000 }).then(() => true); } catch {}
    check('B 收到来电弹窗（设置页之上）', incomingVisible);
    await pb.page.screenshot({ path: `${OUT}/01-incoming-over-settings.png` });

    console.log('== 2. B 接听 → 通话建立 → 挂断 → 通话记录 ==');
    if (incomingVisible) {
      // 在两端注入状态变化追踪 + toast 追踪
      for (const pg of [pa.page, pb.page]) {
        await pg.evaluate(() => {
          window.__stateTrace = [];
          window.__toasts = [];
          const c = window.__voiceClient;
          const orig = c.setStatus.bind(c);
          c.setStatus = function (s, p) { window.__stateTrace.push({ t: Date.now(), s, pc: this.pc?.connectionState || null }); return orig(s, p); };
          const ot = c.showToast.bind(c);
          c.showToast = function (msg, ms) { window.__toasts.push(String(msg)); return ot(msg, ms); };
        });
      }
      await pb.page.locator('#acceptBtn').click();
      await sleep(9000);
      const trace = await pa.page.evaluate(() => (window.__stateTrace || []).map((x) => x.s + ':' + x.pc));
      const toasts = await pa.page.evaluate(() => window.__toasts || []);
      const traceB = await pb.page.evaluate(() => (window.__stateTrace || []).map((x) => x.s + ':' + x.pc));
      const toastsB = await pb.page.evaluate(() => window.__toasts || []);
      console.log('    [A状态轨迹]', JSON.stringify(trace));
      console.log('    [A端toast]', JSON.stringify(toasts));
      console.log('    [B状态轨迹]', JSON.stringify(traceB));
      console.log('    [B端toast]', JSON.stringify(toastsB));
      const diagA = await pa.page.evaluate(() => {
        const c = window.__voiceClient;
        return { state: c.state, pc: c.pc?.connectionState || null, sig: c.pc?.signalingState || null, ice: c.iceStats, hidden: c.hidden, localStream: !!c.localStream, initiator: c._initiator, wantVideo: c.wantVideo };
      });
      const diagB = await pb.page.evaluate(() => {
        const c = window.__voiceClient;
        return { state: c.state, pc: c.pc?.connectionState, sig: c.pc?.signalingState, ice: c.iceStats, hidden: c.hidden };
      });
      console.log('    [诊断A]', JSON.stringify(diagA));
      console.log('    [诊断B]', JSON.stringify(diagB));
      console.log('    [日志A]', JSON.stringify(logsA.slice(-6)));
      console.log('    [日志B]', JSON.stringify(logsB.slice(-6)));
      const aConnected = diagA.state;
      const bConnected = diagB.state;
      check('A 端通话接通', aConnected === 'connected', aConnected);
      check('B 端通话接通', bConnected === 'connected', bConnected);
      await pa.page.screenshot({ path: `${OUT}/02-connected.png` });

      // A 挂断（触发 call-end 上报）
      await pa.page.evaluate(() => window.__voiceClient.endCall(true));
      await sleep(2500);
      // 查询 A 的私聊会话里是否有 call 消息
      const convId = `dm:${a}:${b}`;
      const callMsgs = mysql(`SELECT content FROM messages WHERE conv_id='${convId}' AND kind='call' ORDER BY seq DESC LIMIT 3;`).split('\n').filter(Boolean);
      check('私聊出现通话记录', callMsgs.length > 0, JSON.stringify(callMsgs));
      check('通话记录含时间/时长格式', callMsgs.some((m) => /通话|未接通/.test(m) && /\d+:\d{2}/.test(m)), JSON.stringify(callMsgs));
    }

    console.log('== 3. 状态自愈：挂断后能再次呼叫（不再卡"通话中"）==');
    await sleep(500);
    const reCall = await pa.page.evaluate(async (peerId) => {
      const c = window.__voiceClient;
      c._callFriend(peerId, false);
      await new Promise((r) => setTimeout(r, 1200));
      return { state: c.state };
    }, B.id);
    check('挂断后可再次发起呼叫', ['calling', 'connecting', 'incoming'].includes(reCall.state), JSON.stringify(reCall));
    // 清理：挂断
    await pa.page.evaluate(() => window.__voiceClient.endCall(true));

    check('A 端无运行时错误', errorsA.length === 0, errorsA.slice(0, 2).join(' | '));
    check('B 端无运行时错误', errorsB.length === 0, errorsB.slice(0, 2).join(' | '));
    await pa.ctx.close(); await pb.ctx.close();
  } finally {
    await browser.close();
  }
  console.log(`\n== P9 呼叫专项：${pass} pass / ${fail} fail ==`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
