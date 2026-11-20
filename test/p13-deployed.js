'use strict';
/**
 * P13 部署真机验收：会议中途离会不得结束整场会议
 *  - 两人在会，A 离会后会议状态必须仍是 live，B 继续在会中
 *  - A 可用同一会议号重新加入
 *  - 只有最后一人离会才把会议置为 ended，此后才拒绝加入
 *  - 数据库状态被误置 ended 但房间仍有人时，入会校验必须放行（自愈）
 * 运行：DEPLOY_MYSQL_PWD=<pwd> node test/p13-deployed.js
 */
const fs = require('node:fs');
const { execSync } = require('node:child_process');
const { chromium } = require('playwright-core');

const BASE = process.env.DEPLOY_URL || 'https://example.com:2006';
const SSH_HOST = process.env.DEPLOY_SSH_HOST || 'root@192.0.2.10';
const MYSQL_PWD = process.env.DEPLOY_MYSQL_PWD;
if (!MYSQL_PWD) {
  console.error('缺少 DEPLOY_MYSQL_PWD');
  process.exit(3);
}
const OUT = 'test-artifacts/p13-deployed';
const SFX = Date.now().toString().slice(-6);
fs.mkdirSync(OUT, { recursive: true });

let pass = 0;
let fail = 0;
const check = (name, cond, extra = '') => {
  console.log(`  ${cond ? 'ok' : 'FAIL'} ${name}${extra ? ` ${extra}` : ''}`);
  cond ? pass++ : fail++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChrome() {
  const pwRoot = 'C:\\Users\\Hi\\AppData\\Local\\ms-playwright';
  const candidates = [process.env.CHROME_PATH];
  if (fs.existsSync(pwRoot)) {
    for (const dir of fs.readdirSync(pwRoot).filter((d) => d.startsWith('chromium-'))) {
      for (const bin of ['chrome-win64/chrome.exe', 'chrome-linux/chrome', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium']) {
        candidates.push(`${pwRoot}/${dir}/${bin}`);
      }
    }
  }
  candidates.push('/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  return candidates.find((p) => p && fs.existsSync(p));
}

function mysql(sql) {
  return execSync(
    `ssh -o BatchMode=yes -o ConnectTimeout=12 ${SSH_HOST} docker exec -i -e MYSQL_PWD='${MYSQL_PWD}' mysql mysql -uwebth --default-character-set=utf8mb4 webth -N`,
    { encoding: 'utf8', maxBuffer: 12 * 1024 * 1024, input: sql },
  ).trim();
}

/** 会议在库里的状态：scheduled / live / ended */
const meetingStatus = (roomId) => mysql(`SELECT status FROM meetings WHERE room_id='${roomId}';`).split('\n').pop().trim();

async function readEmailCode(email) {
  for (let i = 0; i < 12; i += 1) {
    await sleep(1200);
    const out = mysql(`SELECT code FROM email_codes WHERE email='${email}' ORDER BY sent_at DESC LIMIT 1;`)
      .split('\n').pop().trim();
    if (/^\d{6}$/.test(out)) return out;
  }
  throw new Error(`未读到验证码：${email}`);
}

async function register(tag) {
  const email = `p13${tag}${SFX}@example.cn`;
  const phone = `139${SFX}${tag === 'a' ? '1' : '2'}`;
  const password = 'p13pass123';
  await fetch(`${BASE}/api/auth/send-code`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email }),
  });
  const code = await readEmailCode(email);
  const res = await fetch(`${BASE}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, phone, name: `P13${tag.toUpperCase()}`, password, code }),
  });
  const data = await res.json();
  const raw = res.headers.get('set-cookie')?.split(';')[0];
  if (!raw) throw new Error(`注册失败：${JSON.stringify(data)}`);
  return { id: data.user.id, email, phone, cookie: raw.replace('session=', '') };
}

async function newLoggedPage(browser, user, { mobile = false } = {}) {
  const ctx = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 },
    isMobile: mobile, hasTouch: mobile, ignoreHTTPSErrors: true,
    permissions: ['microphone', 'camera', 'notifications'],
  });
  await ctx.addCookies([{ name: 'session', value: user.cookie, url: BASE }]);
  await ctx.addInitScript(() => {
    // 部署机无物理摄像头：注入动态画面，其余仍走真实 WebRTC/公网链路
    const originalGum = navigator.mediaDevices?.getUserMedia?.bind(navigator.mediaDevices);
    if (!originalGum) return;
    navigator.mediaDevices.getUserMedia = async (constraints = {}) => {
      if (!constraints.video) return originalGum(constraints);
      if (!window.__camCanvas) {
        const c = document.createElement('canvas');
        c.width = 640; c.height = 360;
        window.__camCanvas = c;
        const ctx2 = c.getContext('2d');
        let n = 0;
        const draw = () => {
          n += 1;
          ctx2.fillStyle = n % 2 ? '#1677ff' : '#ff7a45';
          ctx2.fillRect(0, 0, 640, 360);
          ctx2.fillStyle = '#fff'; ctx2.font = 'bold 44px sans-serif';
          ctx2.fillText(`CAM ${n}`, 36, 170);
        };
        draw();
        clearInterval(window.__camTimer);
        window.__camTimer = setInterval(draw, 80);
      }
      const videoTrack = window.__camCanvas.captureStream(15).getVideoTracks()[0];
      const tracks = [videoTrack];
      if (constraints.audio) {
        const s = await originalGum({ ...constraints, video: false });
        tracks.push(...s.getAudioTracks());
      }
      return new MediaStream(tracks);
    };
  });
  const page = await ctx.newPage();
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction(() => !!window.__voiceClient && window.__voiceClient.ws?.readyState === 1, null, { timeout: 25000 });
  return { ctx, page };
}

/** 页面侧会议运行态 */
const probeMeeting = (page) => page.evaluate(() => {
  const c = window.__voiceClient;
  const m = c.meeting;
  return {
    active: Boolean(c.meetingActive),
    roomId: m?.roomId || null,
    joined: Boolean(m?.joined),
    mode: m?.mode || null,
    peers: m?.connections ? m.connections.size : (typeof m?.peerCount === 'function' ? m.peerCount() : 0),
    stageVisible: !document.getElementById('meetStage')?.classList.contains('hidden'),
    emptyVisible: !document.getElementById('meetEmpty')?.classList.contains('hidden'),
    roomLabel: document.getElementById('meetRoomLabel')?.textContent || '',
    toast: (() => {
      const t = document.getElementById('toast');
      return t && !t.classList.contains('hidden') ? t.textContent : '';
    })(),
    state: c.state,
  };
});

/** 走真实入会流程：填会议号 → 点加入（内部会先做 meeting-check） */
async function joinViaUi(page, roomId, { mobile = false } = {}) {
  // 已在会中时 _joinMeeting 会直接 return，避免把"本来就在会"误判成"加入成功"
  const before = await probeMeeting(page);
  if (before.active) return { ok: false, reason: 'already-in-meeting', ...before };
  await page.evaluate((id) => {
    const input = document.getElementById('meetRoomInput');
    if (input) input.value = id;
    // 清掉上一次的提示，避免用旧 toast 误判本次结果
    const t = document.getElementById('toast');
    if (t) { t.textContent = ''; t.classList.add('hidden'); }
  }, roomId);
  if (mobile) {
    // 移动端需要先切到会议页，输入框才可交互
    await page.evaluate(() => window.__voiceClient._switchNav('meet'));
    await sleep(400);
  }
  await page.evaluate(() => window.__voiceClient._joinMeeting());
  for (let i = 0; i < 30; i += 1) {
    await sleep(400);
    const st = await probeMeeting(page);
    if (st.active && st.joined) return { ok: true, ...st };
    if (st.toast && /不存在|已结束|错误|无法加入|密码/.test(st.toast)) return { ok: false, ...st };
  }
  return { ok: false, ...(await probeMeeting(page)) };
}

(async () => {
  console.log('== 0. 准备账号与浏览器 ==');
  const A = await register('a');
  const B = await register('b');
  const browser = await chromium.launch({
    executablePath: findChrome(),
    args: ['--ignore-certificate-errors', '--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  });
  try {
    const a = await newLoggedPage(browser, A);
    const b = await newLoggedPage(browser, B, { mobile: true });
    const errors = [];
    for (const p of [a.page, b.page]) p.on('pageerror', (e) => errors.push(String(e)));

    console.log('== 1. A 发起会议，B 加入 ==');
    await a.page.evaluate(() => window.__voiceClient._switchNav('meet'));
    await sleep(300);
    const roomId = await a.page.evaluate(async () => {
      await window.__voiceClient._startNewMeeting();
      for (let i = 0; i < 30; i += 1) {
        if (window.__voiceClient.meetingActive && window.__voiceClient.meeting?.joined) break;
        await new Promise((r) => setTimeout(r, 300));
      }
      return window.__voiceClient.meeting?.roomId || null;
    });
    check('A 发起会议并进入', Boolean(roomId), `roomId=${roomId}`);
    if (!roomId) throw new Error('会议号创建失败，后续用例无法继续');
    check('A 入会后会议状态为 live', meetingStatus(roomId) === 'live', meetingStatus(roomId));

    const bJoin = await joinViaUi(b.page, roomId, { mobile: true });
    check('B 用同一会议号加入成功', bJoin.ok, JSON.stringify({ active: bJoin.active, joined: bJoin.joined, toast: bJoin.toast }));
    await sleep(1500);
    const bothIn = await Promise.all([probeMeeting(a.page), probeMeeting(b.page)]);
    check('两端同时在会中', bothIn[0].active && bothIn[1].active, `${bothIn[0].active}/${bothIn[1].active}`);
    check('双方都能看到对方', bothIn[0].peers >= 1 && bothIn[1].peers >= 1, `A=${bothIn[0].peers} B=${bothIn[1].peers}`);
    await b.page.screenshot({ path: `${OUT}/01-before-leave.png` });

    console.log('== 2. A 中途离会：会议不得结束 ==');
    await a.page.evaluate(() => window.__voiceClient._leaveMeeting());
    await sleep(2500);
    const aLeft = await probeMeeting(a.page);
    const bAfter = await probeMeeting(b.page);
    check('A 自己已离会', aLeft.active === false, JSON.stringify({ active: aLeft.active, state: aLeft.state }));
    check('A 离会后会议状态仍为 live', meetingStatus(roomId) === 'live', meetingStatus(roomId));
    check('B 仍在会议中且舞台可见', bAfter.active === true && bAfter.stageVisible === true, JSON.stringify({ active: bAfter.active, stage: bAfter.stageVisible }));
    check('B 的会议号未被清空', bAfter.roomId === roomId, String(bAfter.roomId));
    check('B 不再看到已离会者', bAfter.peers === 0, `peers=${bAfter.peers}`);
    await b.page.screenshot({ path: `${OUT}/02-after-a-left.png` });

    console.log('== 3. A 用同一会议号重新加入 ==');
    const reJoin = await joinViaUi(a.page, roomId);
    check('A 重新加入同一会议成功', reJoin.ok, JSON.stringify({ ok: reJoin.ok, toast: reJoin.toast }));
    await sleep(1500);
    const backBoth = await Promise.all([probeMeeting(a.page), probeMeeting(b.page)]);
    check('重新入会后会议仍为 live', meetingStatus(roomId) === 'live', meetingStatus(roomId));
    check('两端重新互见', backBoth[0].peers >= 1 && backBoth[1].peers >= 1, `A=${backBoth[0].peers} B=${backBoth[1].peers}`);
    await a.page.screenshot({ path: `${OUT}/03-a-rejoined.png` });

    console.log('== 4. 库状态被误置 ended 但房间仍有人：入会校验要放行（自愈） ==');
    // 先让 A 真正离会（B 仍在场），再把库状态人为改成 ended
    await a.page.evaluate(() => window.__voiceClient._leaveMeeting());
    await sleep(2000);
    check('A 再次离会后会议仍 live（B 在场）', meetingStatus(roomId) === 'live', meetingStatus(roomId));
    mysql(`UPDATE meetings SET status='ended', ended_at=${Date.now()} WHERE room_id='${roomId}';`);
    check('已人为把会议置为 ended', meetingStatus(roomId) === 'ended', meetingStatus(roomId));
    const checkResp = await a.page.evaluate(async (id) => {
      const r = await fetch(`/api/meetings/check?room=${id}`);
      return r.json();
    }, roomId);
    check('房间仍有人时 /api/meetings/check 判定可加入', checkResp.active === true, JSON.stringify(checkResp));
    const selfHeal = await joinViaUi(a.page, roomId);
    await sleep(1200);
    check('自愈：A 重新入会成功并把会议恢复为 live', selfHeal.ok && meetingStatus(roomId) === 'live', JSON.stringify({ ok: selfHeal.ok, status: meetingStatus(roomId) }));
    await a.page.screenshot({ path: `${OUT}/04-self-healed.png` });

    console.log('== 5. 最后一人离会才结束会议 ==');
    await b.page.evaluate(() => window.__voiceClient._leaveMeeting());
    await sleep(2000);
    check('B 离会后 A 仍在会，会议仍 live', meetingStatus(roomId) === 'live', meetingStatus(roomId));
    await a.page.evaluate(() => window.__voiceClient._leaveMeeting());
    await sleep(2000);
    check('最后一人离会后会议置为 ended', meetingStatus(roomId) === 'ended', meetingStatus(roomId));
    const endedCheck = await a.page.evaluate(async (id) => {
      const r = await fetch(`/api/meetings/check?room=${id}`);
      return r.json();
    }, roomId);
    check('会议确实结束后才拒绝加入', endedCheck.active === false, JSON.stringify(endedCheck));
    const rejected = await joinViaUi(a.page, roomId);
    check('已结束的会议无法再加入', rejected.ok === false, JSON.stringify({ ok: rejected.ok, toast: rejected.toast }));

    console.log('== 6. 运行时错误 ==');
    check('两端无运行时错误', errors.length === 0, errors.slice(0, 3).join(' | '));

    // 清理测试会议记录
    try { mysql(`DELETE FROM meetings WHERE room_id='${roomId}';`); } catch { /* 忽略 */ }

    console.log(`\n== P13 结果：${pass} pass / ${fail} fail ==`);
    process.exitCode = fail ? 1 : 0;
  } finally {
    await browser.close().catch(() => {});
  }
})().catch((err) => {
  console.error('P13 执行失败：', err);
  process.exit(1);
});
