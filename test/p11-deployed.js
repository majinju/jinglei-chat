'use strict';
/**
 * P11 部署真机验收：
 *  1. 头像上传、落库、图片可访问、全站头像刷新
 *  2. 手机设置二级菜单全宽，不再左侧露出上一页
 *  3. PC 入会默认收起会议二级菜单，可展开/收起
 *  4. 通话控件 5 秒自动隐藏、轻触显示、无遮挡背景
 *  5. PC 通话改为右侧手机宽度面板，聊天区收窄
 * 运行：DEPLOY_MYSQL_PWD=<pwd> node test/p11-deployed.js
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
const OUT = 'test-artifacts/p11-deployed';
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
  const email = `p11${tag}${SFX}@example.cn`;
  const phone = `139${SFX}${tag === 'a' ? '1' : '2'}`;
  const password = 'p11pass123';
  await fetch(`${BASE}/api/auth/send-code`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email }),
  });
  const code = await readEmailCode(email);
  const res = await fetch(`${BASE}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, phone, name: `P11${tag.toUpperCase()}`, password, code }),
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
    // 部署机无物理摄像头，浏览器内注入动态画面；WebRTC/信令/落地仍走真实公网
    const originalGum = navigator.mediaDevices?.getUserMedia?.bind(navigator.mediaDevices);
    if (!originalGum) return;
    navigator.mediaDevices.getUserMedia = async (constraints = {}) => {
      if (!constraints.video) return originalGum(constraints);
      if (!window.__camCanvas) {
        const c = document.createElement('canvas');
        c.width = 640; c.height = 360;
        window.__camCanvas = c;
        const ctx = c.getContext('2d');
        let n = 0;
        const draw = () => {
          n += 1;
          ctx.fillStyle = n % 2 ? '#1677ff' : '#ff7a45';
          ctx.fillRect(0, 0, 640, 360);
          ctx.fillStyle = '#fff'; ctx.font = 'bold 44px sans-serif';
          ctx.fillText(`CAM ${n}`, 36, 170);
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

// 1x1 PNG（合法 PNG 魔数，足够验证上传与落库链路）
const AVATAR_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64',
);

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

    await a.page.evaluate((id) => window.__voiceClient.send({ type: 'friend-request', toUserId: id }), B.id);
    await sleep(800);
    await b.page.evaluate((id) => window.__voiceClient.send({ type: 'friend-accept', fromUserId: id }), A.id);
    await sleep(1000);
    const friendOk = await a.page.evaluate((id) => (window.__voiceClient.chat?.getState?.()?.friends || []).some((f) => f.id === id), B.id);
    check('A/B 好友关系建立', friendOk);
    if (!friendOk) throw new Error('好友关系建立失败');

    console.log('== 1. 头像上传、落库与全站刷新 ==');
    await a.page.locator('#authUserInfo').click();
    await sleep(300);
    await a.page.locator('#avatarFileInput').setInputFiles({
      name: 'avatar.png', mimeType: 'image/png', buffer: AVATAR_PNG,
    });
    await sleep(2200);
    const me = await a.page.evaluate(async () => (await (await fetch('/api/me')).json()).user);
    check('头像 URL 写入用户资料', typeof me?.avatar_url === 'string' && me.avatar_url.startsWith('/api/avatar/'), JSON.stringify(me?.avatar_url));
    await sleep(1200);
    const dbAvatar = mysql(`SELECT avatar_url FROM users WHERE id=${A.id};`);
    check('头像 URL 落库 MySQL', dbAvatar.startsWith('/api/avatar/'), dbAvatar);
    const img = await a.page.evaluate(async (url) => {
      const r = await fetch(url);
      return { status: r.status, type: r.headers.get('content-type'), size: (await r.arrayBuffer()).byteLength };
    }, me.avatar_url);
    check('头像图片可访问且非空', img.status === 200 && img.size > 16 && String(img.type).startsWith('image/'), JSON.stringify(img));
    const avatarUi = await a.page.evaluate(() => ({
      settings: document.getElementById('settingsAvatar')?.classList.contains('avatar-image'),
      rail: document.getElementById('authUserInfo')?.classList.contains('avatar-image'),
      bg: document.getElementById('settingsAvatar')?.style.backgroundImage || '',
    }));
    check('设置页与一级菜单头像均已换成图片', avatarUi.settings && avatarUi.rail && avatarUi.bg.includes('/api/avatar/'), JSON.stringify(avatarUi));
    await a.page.screenshot({ path: `${OUT}/01-avatar-settings.png` });
    await a.page.reload({ waitUntil: 'domcontentloaded' });
    await a.page.waitForFunction(() => !!window.__voiceClient && window.__voiceClient.ws?.readyState === 1, null, { timeout: 25000 });
    const afterReload = await a.page.evaluate(() => Boolean(document.getElementById('authUserInfo')?.classList.contains('avatar-image')));
    check('刷新后头像仍然有效', afterReload);

    console.log('== 2. 手机设置二级菜单全宽 ==');
    await b.page.locator('#authUserInfo').click();
    await sleep(500);
    const menuBox = await b.page.locator('#settingsMenu').boundingBox();
    const pageBox = await b.page.locator('#settingsPage').boundingBox();
    check('手机设置菜单从左边缘开始', Boolean(menuBox && menuBox.x <= 2), JSON.stringify(menuBox));
    check('手机设置菜单铺满视口宽度', Boolean(menuBox && Math.abs(menuBox.width - 390) <= 3), JSON.stringify(menuBox));
    check('手机设置页本身也无 64px 左偏移', Boolean(pageBox && pageBox.x <= 2), JSON.stringify(pageBox));
    await b.page.screenshot({ path: `${OUT}/02-mobile-settings-fullwidth.png` });
    await b.page.evaluate(() => window.SettingsPanel?.close?.());
    await sleep(300);

    console.log('== 3. PC 会议二级菜单收展 ==');
    await a.page.evaluate(() => window.SettingsPanel?.close?.());
    await a.page.locator('#navMeet').click();
    await sleep(300);
    await a.page.locator('[data-mtab="start"]').click();
    await a.page.locator('#meetNewTopic').fill('P11菜单验收');
    await a.page.locator('#meetAudio').check();
    await a.page.locator('#meetStartBtn').click();
    await a.page.waitForFunction(() => window.__voiceClient.meetingActive === true, null, { timeout: 20000 });
    await sleep(1500);
    const menuState = await a.page.evaluate(() => {
      const panel = document.querySelector('.listpanel');
      return {
        collapsed: document.getElementById('viewMeet')?.classList.contains('menu-collapsed'),
        toggleVisible: !document.getElementById('meetMenuToggle')?.classList.contains('hidden'),
        panelHidden: getComputedStyle(panel).display === 'none',
        stageW: Math.round(document.getElementById('meetStage').getBoundingClientRect().width),
        vw: window.innerWidth,
      };
    });
    check('PC 入会默认收起会议菜单（整列隐藏）', menuState.collapsed && menuState.panelHidden && Math.abs(menuState.stageW - (menuState.vw - 64)) <= 3, JSON.stringify(menuState));
    check('收起后显示展开按钮', menuState.toggleVisible);
    await a.page.screenshot({ path: `${OUT}/03-desktop-meeting-menu-collapsed.png` });
    await a.page.locator('#meetMenuToggle').click();
    await sleep(300);
    const expanded = await a.page.evaluate(() => {
      const panel = document.querySelector('.listpanel');
      return { visible: getComputedStyle(panel).display !== 'none', w: Math.round(panel.getBoundingClientRect().width) };
    });
    check('点击可展开会议菜单', expanded.visible && expanded.w >= 290, JSON.stringify(expanded));
    await a.page.locator('#meetMenuToggle').click();
    await sleep(300);
    const collapsedAgain = await a.page.evaluate(() => getComputedStyle(document.querySelector('.listpanel')).display === 'none');
    check('再次点击可收起会议菜单', collapsedAgain);
    await a.page.locator('#meetLeaveBtn2').click();
    await sleep(2000);
    const afterLeave = await a.page.evaluate(() => document.getElementById('viewMeet')?.classList.contains('menu-collapsed'));
    check('离会后恢复会议菜单', !afterLeave);

    console.log('== 4/5. 通话控件自动隐藏与 PC 右侧通话面板 ==');
    await a.page.waitForFunction(() => window.__voiceClient.state === 'idle', null, { timeout: 10000 });
    await b.page.waitForFunction(() => window.__voiceClient.state === 'idle', null, { timeout: 10000 });
    await a.page.evaluate((id) => window.__voiceClient.chat.openDm(id, 'P11B'), B.id);
    await sleep(400);
    const chatBefore = await a.page.locator('#chatWindow').boundingBox();
    check('发起通话前聊天窗口可见', Boolean(chatBefore), JSON.stringify({ w: chatBefore?.width }));
    const appBefore = await a.page.locator('.app').boundingBox();
    await a.page.evaluate((id) => window.__voiceClient._callFriend(id, true), B.id);
    await sleep(1500);
    const incomingB = await b.page.locator('#incoming').isVisible();
    check('手机收到视频来电', incomingB);
    if (incomingB) await b.page.locator('#acceptBtn').click();
    await sleep(7000);
    const states = await a.page.evaluate(() => window.__voiceClient.state)
      + '/' + await b.page.evaluate(() => window.__voiceClient.state);
    check('两端视频通话接通', states === 'connected/connected', states);

    const pcLayout = await a.page.evaluate(() => {
      const panel = document.getElementById('panelCall').getBoundingClientRect();
      const app = document.querySelector('.app').getBoundingClientRect();
      const actions = getComputedStyle(document.querySelector('.call-actions'));
      const ctl = getComputedStyle(document.querySelector('#muteBtn'));
      return {
        panelX: Math.round(panel.x), panelW: Math.round(panel.width), panelH: Math.round(panel.height),
        chatW: Math.round(document.getElementById('chatWindow').getBoundingClientRect().width),
        vw: window.innerWidth, vh: window.innerHeight,
        appRight: Math.round(app.right), bodyActive: document.body.classList.contains('call-active'),
        actionsBg: actions.backgroundColor, ctlBg: ctl.backgroundColor,
        hasIcons: !!document.querySelector('#muteBtn .call-ico'),
      };
    });
    check('PC 通话面板固定在右侧', Math.abs(pcLayout.panelX - (pcLayout.vw - 390)) <= 3 && pcLayout.panelW === 390, JSON.stringify(pcLayout));
    check('PC 通话面板占满高度', Math.abs(pcLayout.panelH - pcLayout.vh) <= 3, `${pcLayout.panelH}/${pcLayout.vh}`);
    check('PC 聊天区随通话收窄', pcLayout.appRight <= pcLayout.panelX + 3 && appBefore.width > pcLayout.vw - 390, JSON.stringify({ before: appBefore.width, panelX: pcLayout.panelX }));
    check('私聊窗口宽度明显缩小', chatBefore && pcLayout.chatW < chatBefore.width - 300, JSON.stringify({ before: chatBefore?.width, after: pcLayout.chatW }));
    check('通话按钮组与按钮无背景块', pcLayout.actionsBg === 'rgba(0, 0, 0, 0)' && pcLayout.ctlBg === 'rgba(0, 0, 0, 0)', `${pcLayout.actionsBg} / ${pcLayout.ctlBg}`);
    check('通话按钮带独立图标圈', pcLayout.hasIcons);
    await a.page.screenshot({ path: `${OUT}/04-desktop-call-panel.png` });

    await sleep(5300);
    const hiddenPc = await a.page.evaluate(() => document.getElementById('panelCall').classList.contains('controls-hidden'));
    check('PC 5 秒无操作自动隐藏控件', hiddenPc);
    await a.page.mouse.click(pcLayout.panelX + 195, Math.round(pcLayout.vh / 2));
    await sleep(300);
    const shownPc = await a.page.evaluate(() => !document.getElementById('panelCall').classList.contains('controls-hidden'));
    check('PC 轻触通话画面重新显示控件', shownPc);

    const mobileCall = await b.page.evaluate(() => {
      const r = document.getElementById('panelCall').getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height), vw: innerWidth, vh: innerHeight };
    });
    check('手机通话仍铺满视口', Math.abs(mobileCall.w - 390) <= 3 && Math.abs(mobileCall.h - 844) <= 3, JSON.stringify(mobileCall));
    await sleep(5300);
    const hiddenMobile = await b.page.evaluate(() => document.getElementById('panelCall').classList.contains('controls-hidden'));
    check('手机 5 秒无操作自动隐藏控件', hiddenMobile);
    await b.page.touchscreen.tap(195, 420);
    await sleep(300);
    const shownMobile = await b.page.evaluate(() => !document.getElementById('panelCall').classList.contains('controls-hidden'));
    check('手机轻触通话画面重新显示控件', shownMobile);
    await b.page.screenshot({ path: `${OUT}/05-mobile-call-controls.png` });

    await a.page.evaluate(() => window.__voiceClient.endCall(true));
    await sleep(1500);
    const bodyCleared = await a.page.evaluate(() => !document.body.classList.contains('call-active'));
    check('挂断后 PC 聊天区恢复正常宽度', bodyCleared);
    check('三端无运行时错误', errors.length === 0, errors.join(' | '));
  } catch (err) {
    fail += 1;
    console.log('FAIL 脚本异常', err.stack || err);
  } finally {
    await browser.close();
  }
  console.log(`\n== P11 结果：${pass} pass / ${fail} fail ==`);
  process.exit(fail ? 1 : 0);
})();
