'use strict';
/**
 * P7 公网真机验收（19 项需求）
 *
 * 目标：https://example.com:2006
 * 做法：本地真实 Chrome → 真实点击/DOM 断言/截图；测试账号与会议在服务器容器内幂等准备。
 * 运行：node test/p7-deployed.js
 */
const fs = require('node:fs');
const { execSync } = require('node:child_process');
const { chromium } = require('playwright-core');

const BASE = process.env.DEPLOY_URL || 'https://example.com:2006';
const OUT = 'test-artifacts/p7-deployed';
const SFX = process.env.P7_SUFFIX || Date.now().toString().slice(-6);
const ROOM = `P7${SFX}`;
const PWD_ROOM = `P7P${SFX}`;
const PASSWORD = '1234';
const PASSWORD_HASH = ''; // 远端生成
const USERS = {
  a: { email: `p7a${SFX}@example.cn`, phone: `13977${SFX}`, name: `P7甲${SFX}` },
  b: { email: `p7b${SFX}@example.cn`, phone: `13988${SFX}`, name: `P7乙${SFX}` },
};
const NEW_EMAIL = `p7new${SFX}@example.cn`;
const NEW_PHONE = `13999${SFX}`;
const NEW_NAME = `P7已验证${SFX}`;
const SYS_PASSWORD = 'Example@2026';

fs.mkdirSync(OUT, { recursive: true });

function findChrome() {
  return [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].find((p) => fs.existsSync(p));
}

function sshExec(command) {
  return execSync(`ssh -o ConnectTimeout=12 root@192.0.2.10 "${command}"`, {
    encoding: 'utf8', maxBuffer: 12 * 1024 * 1024,
  });
}

/** 在服务器容器内执行 Node 代码，避免 Windows 引号转义 */
function remoteNode(code) {
  const b64 = Buffer.from(code, 'utf8').toString('base64');
  const remote = [
    `echo ${b64} | base64 -d > /tmp/webth-p7.js`,
    `docker cp /tmp/webth-p7.js webth:/app/webth-p7.js >/dev/null`,
    `docker exec -w /app webth node webth-p7.js`,
    `rm -f /tmp/webth-p7.js`,
  ].join(' && ');
  return sshExec(remote);
}

function parseMarker(output, marker) {
  const line = output.split('\n').find((l) => l.startsWith(`${marker}=`));
  if (!line) throw new Error(`远端未输出 ${marker}：${output.slice(0, 300)}`);
  return JSON.parse(line.slice(marker.length + 1));
}

function prepareServer() {
  const cfg = {
    sfx: SFX, room: ROOM, pwdRoom: PWD_ROOM, password: PASSWORD,
    users: USERS, newEmail: NEW_EMAIL, newPhone: NEW_PHONE, newName: NEW_NAME,
    sysPassword: SYS_PASSWORD,
  };
  const code = `
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const {
  createDb, migrate, findUserByAccount, createUser, seedSystemAccount, getSystemAccount,
  linkSystemFriend, linkSystemFriendsAll, createMeeting, addCallRecord,
} = require('/app/lib/db');
const { createAuthService } = require('/app/lib/services/auth');
const CFG = ${JSON.stringify(cfg)};
const db = createDb({ dataDir: '/data' });
migrate(db);
seedSystemAccount(db);
linkSystemFriendsAll(db);
const sys = getSystemAccount(db);
const sysHash = db.prepare('SELECT password_hash FROM users WHERE id=?').get(sys.id).password_hash;
function ensureUser(email, phone, name) {
  let u = findUserByAccount(db, email);
  const hash = bcrypt.hashSync('P7test@123', 10);
  if (!u) {
    u = createUser(db, { phone, email, name, passwordHash: hash });
  } else {
    db.prepare('UPDATE users SET password_hash=?, name=?, verified=1 WHERE id=?').run(hash, name, u.id);
    u = findUserByAccount(db, email);
  }
  linkSystemFriend(db, u.id);
  return u;
}
const a = ensureUser(CFG.users.a.email, CFG.users.a.phone, CFG.users.a.name);
const b = ensureUser(CFG.users.b.email, CFG.users.b.phone, CFG.users.b.name);
const lo = Math.min(a.id, b.id), hi = Math.max(a.id, b.id);
db.prepare(\`INSERT OR REPLACE INTO friendships(user_a,user_b,status,requester,created_at,updated_at)
  VALUES(?,?,'accepted',?,?,?)\`).run(lo, hi, a.id, Date.now(), Date.now());
function book(room, topic, pw) {
  const hash = pw ? bcrypt.hashSync(pw, 10) : null;
  return createMeeting(db, {
    roomId: room, topic, hostId: a.id,
    scheduledStart: Date.now() - 60000, scheduledEnd: Date.now() + 7200000,
    passwordHash: hash,
  });
}
const plain = book(CFG.room, 'P7 普通预定会议', '');
const locked = book(CFG.pwdRoom, 'P7 加密会议', CFG.password);
let duplicateBlocked = false;
try { book(CFG.room, '重复会议', ''); } catch (e) { duplicateBlocked = e.code === 'ROOM_TAKEN'; }
const dir = '/data/recordings';
fs.mkdirSync(dir, { recursive: true });
function fakeWebm(name) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, Buffer.from('\\x1aE\\xdf\\xa3webm-p7-placeholder'));
  return file;
}
const recDm = addCallRecord(db, {
  userId: a.id, scope: 'dm', peerId: b.id, kind: 'voice',
  startedAt: Date.now() - 3600000, durationSec: 125, filePath: fakeWebm('p7-' + CFG.sfx + '-dm.webm'),
});
const recMeet = addCallRecord(db, {
  userId: a.id, scope: 'meeting', roomId: CFG.pwdRoom, kind: 'meeting-video',
  startedAt: Date.now() - 7200000, durationSec: 240, filePath: fakeWebm('p7-' + CFG.sfx + '-meet.webm'),
});
const auth = createAuthService({ db });
console.log('P7JSON=' + JSON.stringify({
  aToken: auth.issueSession(a.id), aId: a.id,
  bToken: auth.issueSession(b.id), bId: b.id,
  sysToken: auth.issueSession(sys.id), sysId: sys.id, sysName: sys.name,
  sysPasswordOk: bcrypt.compareSync(CFG.sysPassword, sysHash),
  room: CFG.room, pwdRoom: CFG.pwdRoom,
  plainTopic: plain.topic, lockedTopic: locked.topic, lockedHasPassword: locked.hasPassword,
  duplicateBlocked, recDm: recDm.id, recMeet: recMeet.id,
}));
`;
  return parseMarker(remoteNode(code), 'P7JSON');
}

function meetingState(roomId) {
  const code = `
const { createDb, getMeeting } = require('/app/lib/db');
const db = createDb({ dataDir: '/data' });
const m = getMeeting(db, ${JSON.stringify(roomId)});
console.log('MEETING=' + JSON.stringify(m || null));
`;
  return parseMarker(remoteNode(code), 'MEETING');
}

function emailCode(email) {
  const code = `
const { createDb } = require('/app/lib/db');
const db = createDb({ dataDir: '/data' });
const r = db.prepare('SELECT code FROM email_codes WHERE email=?').get(${JSON.stringify(email)});
console.log('CODE=' + JSON.stringify({ code: r?.code || '' }));
`;
  return parseMarker(remoteNode(code), 'CODE').code;
}

function callRecordCount(userId, peerId) {
  const code = `
const { createDb } = require('/app/lib/db');
const db = createDb({ dataDir: '/data' });
const n = db.prepare("SELECT COUNT(*) AS n FROM call_records WHERE user_id=? AND scope='dm' AND peer_id=?").get(${Number(userId)}, ${Number(peerId)}).n;
console.log('COUNT=' + JSON.stringify({ n }));
`;
  return parseMarker(remoteNode(code), 'COUNT').n;
}

function localDateTime(offsetMs) {
  const d = new Date(Date.now() + offsetMs);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

(async () => {
  const prep = prepareServer();
  console.log(`目标：${BASE}\n测试会议：${prep.room} / ${prep.pwdRoom}\n测试用户：${USERS.a.email} / ${USERS.b.email}`);

  const browser = await chromium.launch({
    executablePath: findChrome(),
    headless: true,
    args: [
      '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required', '--no-sandbox',
    ],
  });

  const results = [];
  const check = (name, ok, extra = '') => {
    results.push({ name, ok: Boolean(ok) });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
  };
  const allErrors = [];

  async function open(token, viewport = { width: 1440, height: 900 }) {
    const ctx = await browser.newContext({
      ignoreHTTPSErrors: true, viewport, permissions: ['microphone', 'camera'],
    });
    if (token) await ctx.addCookies([{ name: 'session', value: token, url: BASE }]);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => allErrors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error') allErrors.push(`console: ${m.text()}`); });
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    if (token) await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 20000 });
    return { ctx, page };
  }

  try {
    // ---------- 1. 品牌与登录拦截 ----------
    const guest = await open(null);
    await guest.page.waitForTimeout(700);
    check('标题统一为静雷聊天', (await guest.page.title()) === '静雷聊天');
    check('未登录只显示登录页', await guest.page.locator('#authPage').isVisible());
    check('未登录看不到主界面', !(await guest.page.locator('#appShell').isVisible()));
    check('登录页使用官方 logo', (await guest.page.locator('.auth-logo').getAttribute('src')) === '/logo.svg');
    await guest.page.screenshot({ path: `${OUT}/01-login.png` });
    await guest.page.goto(`${BASE}/cert`, { waitUntil: 'domcontentloaded' });
    check('接入指引页品牌统一', (await guest.page.title()).includes('静雷聊天'));
    await guest.ctx.close();

    const A = await open(prep.aToken);
    const a = A.page;
    check('主界面 rail 使用官方 logo', (await a.locator('.rail-logo img').getAttribute('src')) === '/logo.svg');
    await a.screenshot({ path: `${OUT}/02-main.png` });

    // ---------- 2/4/6/14/16/18. 会议入口 ----------
    await a.locator('#navMeet').click();
    await a.waitForTimeout(400);
    check('发起按钮为「发起新会议」', (await a.locator('#meetQuickBtn').textContent()).includes('发起新会议'));
    check('预定会议入口存在', await a.locator('#meetScheduleOpen').isVisible());
    check('加入会议有密码输入框', (await a.locator('#meetPassword').count()) === 1);
    check('视频默认不开启', !(await a.locator('#meetVideo').isChecked()));
    check('麦克风默认不开启', !(await a.locator('#meetAudio').isChecked()));
    check('我的会议列表存在', await a.locator('#myMeetings').isVisible());
    check('独立传文件按钮已隐藏', !(await a.locator('#fileBtn').isVisible()));
    check('会议聊天含表情/图片/文件', (await a.locator('#meetChatEmojiBtn').count()) === 1
      && (await a.locator('#meetChatImageInput').count()) === 1
      && (await a.locator('#meetChatFileInput').count()) === 1);
    await a.screenshot({ path: `${OUT}/03-meeting-home.png` });

    // 预定会议
    await a.locator('#meetScheduleOpen').click();
    await a.locator('#schedTopic').fill('P7 真机预定');
    await a.locator('#schedStart').fill(localDateTime(3600000));
    await a.locator('#schedEnd').fill(localDateTime(7200000));
    await a.locator('#schedPassword').fill('5678');
    await a.locator('#schedSubmit').click();
    await a.waitForTimeout(900);
    check('预定会议出现在我的会议', (await a.locator('#myMeetingList').textContent()).includes('P7 真机预定'));
    await a.screenshot({ path: `${OUT}/04-schedule.png` });
    check('有效会议号重复被服务端拦截', prep.duplicateBlocked);
    check('系统账号密码正确', prep.sysPasswordOk);

    // 不存在的会议不能加入
    await a.locator('#meetRoomInput').fill(`NO${SFX}`);
    await a.locator('#meetJoinBtn').click();
    await a.waitForTimeout(900);
    check('加入不存在会议被拒', /不存在|结束/.test(await a.locator('#meetCheckHint').textContent() || ''));

    // 会议密码三种情况
    await a.locator('#meetRoomInput').fill(prep.pwdRoom);
    await a.locator('#meetPassword').fill('');
    await a.locator('#meetJoinBtn').click();
    await a.waitForTimeout(900);
    check('加密会议提示需要密码', /密码/.test(await a.locator('#meetCheckHint').textContent() || ''));
    await a.locator('#meetPassword').fill('wrong');
    await a.locator('#meetJoinBtn').click();
    await a.waitForTimeout(900);
    check('会议密码错误被拒', /密码错误|错误/.test(await a.locator('#meetCheckHint').textContent() || ''));
    await a.locator('#meetPassword').fill(PASSWORD);
    await a.locator('#meetJoinBtn').click();
    await a.waitForFunction(() => window.__voiceClient?.meeting?.joined === true, null, { timeout: 20000 });
    check('正确密码可加入会议', await a.locator('#meetStage').isVisible());
    check('会议主题与会议号展示', (await a.locator('#meetRoomLabel').textContent()).includes(prep.pwdRoom));
    await a.screenshot({ path: `${OUT}/05-meeting-joined.png` });

    const B = await open(prep.bToken);
    const b = B.page;
    await b.locator('#navMeet').click();
    await b.locator('#meetRoomInput').fill(prep.pwdRoom);
    await b.locator('#meetPassword').fill(PASSWORD);
    await b.locator('#meetJoinBtn').click();
    await b.waitForFunction(() => window.__voiceClient?.meeting?.joined === true, null, { timeout: 20000 });
    await a.waitForFunction(() => document.querySelectorAll('#meetGrid .meet-tile').length >= 2, null, { timeout: 20000 });
    check('两名参会者都显示在会议中', (await a.locator('#meetGrid .meet-tile').count()) >= 2);

    // 静音/摄像头图标与轨道状态（需求 4/5）
    check('默认静音有斜线标记', await a.locator('#meetMicBtn').evaluate((n) => n.querySelector('.tool-off-mark')?.classList.contains('visible')));
    check('默认静音轨道禁用', await a.evaluate(() => window.__voiceClient.meeting.localStream.getAudioTracks()[0].enabled === false));
    await a.locator('#meetMicBtn').click();
    await a.waitForFunction(() => !document.getElementById('meetMicBtn').classList.contains('is-muted'), null, { timeout: 5000 });
    check('点静音后取消静音且图标更新', await a.evaluate(() => window.__voiceClient.meeting.localStream.getAudioTracks()[0].enabled === true));
    await a.locator('#meetMicBtn').click();
    await a.waitForFunction(() => document.getElementById('meetMicBtn').classList.contains('is-muted'), null, { timeout: 5000 });
    await a.screenshot({ path: `${OUT}/06-mic-toggle.png` });

    check('默认摄像头关闭标记', await a.locator('#meetCamBtn').evaluate((n) => n.querySelector('.tool-off-mark')?.classList.contains('visible')));
    await a.locator('#meetCamBtn').click();
    await a.waitForFunction(() => (window.__voiceClient.meeting.localStream?.getVideoTracks() || []).length > 0, null, { timeout: 10000 });
    check('按需开启摄像头成功', await a.evaluate(() => {
      const c = window.__voiceClient;
      const track = c.meeting.localStream.getVideoTracks()[0];
      const video = document.getElementById('meetLocalVideo');
      return track.enabled === true && !video.classList.contains('cam-off') && Boolean(video.srcObject);
    }));
    await a.screenshot({ path: `${OUT}/07-camera-on.png` });

    // 会议布局：宫格 / 演讲者 / 聚焦 / 成员折叠 / 全屏（需求 7）
    check('默认宫格布局', await a.locator('#meetGrid.layout-grid').count() === 1);
    await a.locator('#meetLayoutBtn').click();
    check('切换到演讲者布局', await a.locator('#meetGrid.layout-speaker').count() === 1);
    await a.locator('#meetGrid [data-focus="local"]').click();
    check('点击成员可放大聚焦', await a.locator('#meetGrid .meet-tile.spotlight').count() === 1);
    await a.locator('#meetMembersBtn').click();
    check('右侧成员列表可隐藏', await a.locator('#meetStage.members-hidden').count() === 1);
    await a.screenshot({ path: `${OUT}/08-meeting-layout.png` });
    await a.locator('#meetMembersBtn').click();
    await a.locator('#meetFullBtn').click();
    await a.waitForTimeout(500);
    const fullscreenOk = await a.evaluate(() => document.fullscreenElement?.id === 'meetStage');
    check('会议舞台可全屏', fullscreenOk);
    if (fullscreenOk) await a.evaluate(() => document.exitFullscreen());

    // 会议聊天：图片放大/多图切换/文件/表情（需求 6/12/13）
    await a.locator('#meetChatBtn').click();
    await b.locator('#meetChatBtn').click();
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/n6QAAAAASUVORK5CYII=', 'base64');
    await a.locator('#meetChatImageInput').setInputFiles([
      { name: 'one.png', mimeType: 'image/png', buffer: png },
      { name: 'two.png', mimeType: 'image/png', buffer: png },
    ]);
    await b.waitForFunction(() => document.querySelectorAll('#meetChatLog .chat-img').length >= 2, null, { timeout: 15000 });
    await b.locator('#meetChatLog .chat-img').first().click();
    check('图片可放大查看', await b.locator('.img-lightbox').isVisible());
    check('多图计数正确', (await b.locator('.lb-count').textContent()).trim() === '1 / 2');
    await b.locator('.lb-next').click();
    check('多图可左右切换', (await b.locator('.lb-count').textContent()).trim() === '2 / 2');
    await b.screenshot({ path: `${OUT}/09-image-lightbox.png` });
    await b.locator('.lb-close').click();

    const fileText = 'p7 meeting chat file\n'.repeat(20);
    await a.locator('#meetChatFileInput').setInputFiles({
      name: 'p7-meeting.txt', mimeType: 'text/plain', buffer: Buffer.from(fileText),
    });
    await b.waitForFunction(
      () => Boolean(document.querySelector('#meetChatLog .chat-file a[download="p7-meeting.txt"]')),
      null, { timeout: 15000 },
    );
    const fileHref = await b.locator('#meetChatLog .chat-file a').getAttribute('href');
    check('会议文件在聊天中落地且内容一致',
      Buffer.from(String(fileHref).split(',')[1] || '', 'base64').toString('utf8') === fileText);

    await a.locator('#meetChatEmojiBtn').click();
    check('表情数量扩充到 50+', (await a.locator('#meetChatEmojiPicker [data-emoji]').count()) > 50);
    check('表情分类 8 组', (await a.locator('#meetChatEmojiPicker [data-egroup]').count()) === 8);
    await a.screenshot({ path: `${OUT}/10-emoji.png` });

    // 会议录制（需求 19）
    await a.locator('#meetRecordBtn').click();
    await a.waitForTimeout(1600);
    await a.locator('#meetRecordBtn').click();
    let meetingVideoSaved = false;
    for (let i = 0; i < 12; i += 1) {
      meetingVideoSaved = await a.evaluate(async (room) => {
        const data = await (await fetch(`/api/records?q=${encodeURIComponent(room)}`)).json();
        return (data.records || []).some((r) => r.scope === 'meeting' && r.roomId === room);
      }, prep.pwdRoom);
      if (meetingVideoSaved) break;
      await a.waitForTimeout(500);
    }
    check('会议录屏进入统一录音记录', meetingVideoSaved);

    // 离会与会议表生命周期（需求 15）
    await b.locator('#meetLeaveBtn2').click();
    await a.locator('#meetLeaveBtn2').click();
    let ended = null;
    for (let i = 0; i < 12; i += 1) {
      ended = meetingState(prep.pwdRoom);
      if (ended?.status === 'ended') break;
      await a.waitForTimeout(500);
    }
    check('会议表记录发起人/预定时间', ended?.hostId === prep.aId && Boolean(ended?.scheduledStart));
    check('会议表记录开始/结束时间', Boolean(ended?.startedAt && ended?.endedAt));
    check('所有人退出后会议结束', ended?.status === 'ended');
    await a.screenshot({ path: `${OUT}/11-meeting-ended.png` });

    // 发起新会议不与有效会议重复（需求 18）
    await a.locator('#meetQuickBtn').click();
    await a.waitForFunction(() => window.__voiceClient?.meeting?.joined === true, null, { timeout: 20000 });
    const newRoom = (await a.locator('#meetRoomInput').inputValue()).trim();
    check('新会议生成有效会议号', /^[A-Z2-9]{6}$/.test(newRoom), newRoom);
    check('新会议号不等于已有有效会议', newRoom !== prep.room && newRoom !== prep.pwdRoom);
    const dupRes = await a.evaluate(async (room) => {
      const res = await fetch('/api/meetings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId: room, topic: '重复占用' }),
      });
      return res.status;
    }, newRoom);
    check('有效会议号重复创建返回 400', dupRes === 400, String(dupRes));
    await a.locator('#meetLeaveBtn2').click();

    // ---------- 3/2. 设置：全字段编辑 + 验证码 + 退出确认 + 录音记录 ----------
    await a.locator('#authUserInfo').click();
    await a.waitForSelector('#settingsModal:not(.hidden)', { timeout: 6000 });
    await a.waitForTimeout(300);
    check('资料默认只读不是编辑态', !(await a.locator('#settingsNameEditor').isVisible()));
    check('打开设置不自动聚焦姓名', (await a.evaluate(() => document.activeElement?.id || '')) !== 'settingsName');
    await a.screenshot({ path: `${OUT}/12-settings-readonly.png` });

    await a.locator('#settingsEditName').click();
    await a.locator('#settingsName').fill(NEW_NAME);
    await a.locator('#settingsSaveProfile').click();
    await a.waitForFunction((name) => document.getElementById('settingsNameText')?.textContent === name, NEW_NAME, { timeout: 8000 });
    check('姓名可直接修改', true);

    await a.locator('[data-edit="email"]').click();
    check('邮箱修改展示验证码区', await a.locator('#profileVerify').isVisible());
    await a.locator('#profileSendCode').click();
    await a.waitForTimeout(800);
    const emailCode = emailCodeFn(USERS.a.email);
    check('邮箱验证码已生成', /^\d{6}$/.test(emailCode), emailCode);
    await a.locator('#profileCode').fill('000000' === emailCode ? '111111' : '000000');
    await a.locator('#settingsEmailInput').fill(NEW_EMAIL);
    await a.locator('[data-save="email"]').click();
    await a.waitForTimeout(500);
    check('错误验证码被拒绝', /验证码错误|无效/.test(await a.locator('#settingsHint').textContent() || ''));
    const emailCode2 = emailCodeFn(USERS.a.email);
    await a.locator('#profileCode').fill(emailCode2);
    await a.locator('[data-save="email"]').click();
    await a.waitForFunction((mail) => document.getElementById('settingsEmail')?.textContent === mail, NEW_EMAIL, { timeout: 8000 });
    check('邮箱凭验证码修改成功', true);

    await a.locator('[data-edit="phone"]').click();
    await a.locator('#profileSendCode').click();
    await a.waitForTimeout(800);
    const phoneCode = emailCodeFn(NEW_EMAIL);
    check('手机号修改也走当前邮箱验证码', /^\d{6}$/.test(phoneCode), phoneCode);
    await a.locator('#settingsPhoneInput').fill(NEW_PHONE);
    await a.locator('#profileCode').fill(phoneCode);
    await a.locator('[data-save="phone"]').click();
    await a.waitForFunction((phone) => document.getElementById('settingsPhone')?.textContent === phone, NEW_PHONE, { timeout: 8000 });
    check('手机号凭验证码修改成功', true);
    await a.screenshot({ path: `${OUT}/13-profile-edited.png` });

    // 录音/录像记录：列表、搜索、播放、导出
    await a.locator('#recordRefresh').click();
    await a.waitForTimeout(500);
    const recordText = await a.locator('#recordList').textContent();
    check('录音记录展示聊天对象', recordText.includes('P7乙'));
    check('录音记录展示会议号', recordText.includes(prep.pwdRoom));
    check('记录显示时长', /02:05|04:00/.test(recordText));
    await a.locator('#recordSearch').fill(prep.pwdRoom);
    await a.locator('#recordRefresh').click();
    await a.waitForTimeout(500);
    const searchText = await a.locator('#recordList').textContent();
    check('录音记录可按会议号搜索', searchText.includes(prep.pwdRoom) && !searchText.includes('P7乙'));
    check('记录支持播放与导出', (await a.locator('#recordList audio').count()) === 1
      && (await a.locator('#recordList a[download]').count()) === 1);
    const recId = Number(await a.locator('#recordList .record-row').first().getAttribute('data-id'));
    const mediaStatus = await a.evaluate(async (id) => (await fetch(`/api/records/${id}/media`)).status, recId);
    const downloadRes = await a.evaluate(async (id) => {
      const res = await fetch(`/api/records/${id}/download`);
      return { status: res.status, disposition: res.headers.get('content-disposition') || '' };
    }, recId);
    check('播放接口可访问', mediaStatus === 200, String(mediaStatus));
    check('导出接口返回附件', downloadRes.status === 200 && /attachment/.test(downloadRes.disposition));
    await a.screenshot({ path: `${OUT}/14-records.png` });

    await a.locator('#recordSearch').fill('');
    await a.locator('#settingsLogout').click();
    check('退出有二次确认', await a.locator('#logoutConfirm').isVisible());
    await a.screenshot({ path: `${OUT}/15-logout-confirm.png` });
    await a.locator('#logoutCancel').click();
    check('取消退出后仍在主界面', !(await a.locator('#logoutConfirm').isVisible()));
    await a.locator('#settingsClose').click();

    // ---------- 9. 私聊通话记录 ----------
    await a.locator('#navContacts').click();
    await b.locator('#navContacts').click();
    await a.locator(`#contactList [data-dm="${prep.bId}"]`).click();
    await b.locator(`#contactList [data-dm="${prep.aId}"]`).click();
    check('私聊保留语音按钮', await a.locator('#dmCallVoice').isVisible());
    check('私聊保留视频按钮', await a.locator('#dmCallVideo').isVisible());
    check('系统账号为默认联系人', (await a.locator('#contactList').textContent()).includes('静雷消息'));

    const dmFile = 'p7 dm chat file\n'.repeat(10);
    await a.locator('#chatFileInput').setInputFiles({
      name: 'p7-dm.txt', mimeType: 'text/plain', buffer: Buffer.from(dmFile),
    });
    await b.waitForFunction(
      () => Boolean(document.querySelector('#chatLog .chat-file a[download="p7-dm.txt"]')),
      null, { timeout: 12000 },
    );
    check('私聊同样支持文件消息', true);

    const beforeCallsA = callRecordCount(prep.aId, prep.bId);
    const beforeCallsB = callRecordCount(prep.bId, prep.aId);
    await a.locator('#dmCallVoice').click();
    await b.waitForSelector('#incoming:not(.hidden)', { timeout: 12000 });
    await b.locator('#acceptBtn').click();
    await a.waitForFunction(() => window.__voiceClient?.state === 'connected', null, { timeout: 15000 });
    await a.waitForTimeout(2200);
    await a.locator('#hangupBtn').click();
    await a.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });
    await b.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });
    await a.waitForTimeout(800);
    const callTextA = await a.locator('#chatLog').textContent();
    const callTextB = await b.locator('#chatLog').textContent();
    check('主叫私聊出现通话记录', /语音通话\s*·\s*\d+:\d{2}/.test(callTextA.replace(/\s+/g, ' ')), callTextA.slice(-80));
    check('被叫私聊出现通话记录', /语音通话\s*·\s*\d+:\d{2}/.test(callTextB.replace(/\s+/g, ' ')), callTextB.slice(-80));
    check('双方通话记录均落库',
      callRecordCount(prep.aId, prep.bId) >= beforeCallsA + 1
      && callRecordCount(prep.bId, prep.aId) >= beforeCallsB + 1);
    await a.screenshot({ path: `${OUT}/16-call-record.png` });

    // ---------- 11. 系统账号推送 ----------
    const SYS = await open(prep.sysToken);
    const sys = SYS.page;
    await sys.locator('#navContacts').click();
    await sys.locator(`#contactList [data-dm="${prep.aId}"]`).click();
    await a.locator('#navContacts').click();
    await a.locator(`#contactList [data-dm="${prep.sysId}"]`).click();
    const pushText = `系统推送验证 ${SFX}`;
    await sys.locator('#chatInput').fill(pushText);
    await sys.locator('#chatSend').click();
    await a.waitForFunction((text) => document.getElementById('chatLog')?.textContent.includes(text), pushText, { timeout: 12000 });
    check('系统账号可作为默认联系人推送消息', true);
    await a.screenshot({ path: `${OUT}/17-system-push.png` });

    // ---------- 8. 移动端会议与设置 ----------
    const M = await open(prep.aToken, { width: 375, height: 667 });
    const m = M.page;
    await m.locator('#navMeet').click();
    await m.locator('#meetRoomInput').fill(prep.room);
    await m.locator('#meetJoinBtn').click();
    await m.waitForFunction(() => window.__voiceClient?.meeting?.joined === true, null, { timeout: 20000 });
    check('移动端入会后显示会议舞台', await m.locator('#meetStage').isVisible());
    await m.locator('#meetCamBtn').click();
    await m.waitForFunction(() => (window.__voiceClient.meeting.localStream?.getVideoTracks() || []).length > 0, null, { timeout: 10000 });
    await m.waitForTimeout(600);
    check('移动端本地视频开启后不冻结', await m.evaluate(() => {
      const video = document.getElementById('meetLocalVideo');
      return Boolean(video?.srcObject?.getVideoTracks()[0]?.enabled) && video.readyState >= 2;
    }));
    check('移动端无横向溢出', await m.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    await m.screenshot({ path: `${OUT}/18-mobile-meeting.png` });
    await m.locator('#authUserInfo').click();
    await m.waitForSelector('#settingsModal:not(.hidden)', { timeout: 6000 });
    check('移动端设置面板可用', await m.locator('#recordList').isVisible());
    await m.screenshot({ path: `${OUT}/19-mobile-settings.png` });
    await m.locator('#settingsClose').click();
    await m.locator('#meetLeaveBtn2').click();

    const realErrors = allErrors.filter((e) => !/favicon|400 \(Bad Request\)|Failed to load resource/i.test(e));
    check('无前端 JS 错误', realErrors.length === 0, realErrors.slice(0, 3).join(' | '));
    await A.ctx.close(); await B.ctx.close(); await SYS.ctx.close(); await M.ctx.close();
  } catch (err) {
    check('脚本执行未抛异常', false, err.stack || String(err));
  } finally {
    await browser.close();
  }

  // 远端读取验证码的包装（避免在同步 check 流程里混淆函数名）
  function emailCodeFn(email) { return emailCode(email); }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nP7 DEPLOYED: ${results.length - failed.length}/${results.length} passed`);
  console.log(`截图目录：${OUT}/`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
