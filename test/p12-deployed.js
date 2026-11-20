'use strict';
/**
 * P12 部署真机验收：
 *  1. 通话页不再显示录音文件列表（录音仍落库，可在设置里查看）
 *  2. 通话按钮有明确状态（静音/关摄像头/录音中变红 + 反向文案），两端图标一致
 *  3. 会议「收起菜单」= 整个列表列收起，画面真正铺满剩余宽度
 * 运行：DEPLOY_MYSQL_PWD=<pwd> node test/p12-deployed.js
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
const OUT = 'test-artifacts/p12-deployed';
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

const countDm = () => Number(mysql("SELECT COUNT(*) FROM call_records WHERE scope='dm';").split('\n').pop().trim() || 0);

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
  const email = `p12${tag}${SFX}@example.cn`;
  const phone = `138${SFX}${tag === 'a' ? '1' : '2'}`;
  const password = 'p12pass123';
  await fetch(`${BASE}/api/auth/send-code`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email }),
  });
  const code = await readEmailCode(email);
  const res = await fetch(`${BASE}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, phone, name: `P12${tag.toUpperCase()}`, password, code }),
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

/** 读取通话按钮的真实 DOM 状态（图标可见性/文案/aria/本地轨） */
const probeControls = (page) => page.evaluate(() => {
  const read = (id) => {
    const btn = document.getElementById(id);
    if (!btn) return null;
    const a = btn.querySelector('.ico-a');
    const b = btn.querySelector('.ico-b');
    const vis = (el) => Boolean(el) && getComputedStyle(el).display !== 'none';
    return {
      cls: btn.className,
      label: btn.querySelector('.call-label')?.textContent || '',
      pressed: btn.getAttribute('aria-pressed'),
      icons: btn.querySelectorAll('.call-ico svg').length,
      icoA: vis(a), icoB: vis(b),
      icoBg: getComputedStyle(btn.querySelector('.call-ico')).backgroundColor,
      btnBg: getComputedStyle(btn).backgroundColor,
    };
  };
  return {
    mute: read('muteBtn'), cam: read('camBtn'), rec: read('recordBtn'), hangup: read('hangupBtn'),
    localAudio: (window.__voiceClient.localStream?.getAudioTracks() || []).map((t) => t.enabled),
    localVideo: (window.__voiceClient.localStream?.getVideoTracks() || []).map((t) => t.enabled),
    recBadge: !document.getElementById('recBadge')?.classList.contains('hidden'),
  };
});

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

    console.log('== 1. 通话页不再显示录音文件列表 ==');
    await a.page.evaluate((id) => window.__voiceClient.chat.openDm(id), B.id);
    await sleep(600);
    const dmBefore = countDm();
    await a.page.evaluate((id) => window.__voiceClient._callFriend(id, true), B.id);
    await sleep(1500);
    if (await b.page.locator('#incoming').isVisible()) await b.page.locator('#acceptBtn').click();
    await sleep(7000);
    const states = `${await a.page.evaluate(() => window.__voiceClient.state)}/${await b.page.evaluate(() => window.__voiceClient.state)}`;
    check('两端视频通话接通', states === 'connected/connected', states);
    const noRecordList = await a.page.evaluate(() => ({
      card: document.getElementById('recordCard'),
      list: document.getElementById('recordings'),
      anyCallRecord: document.querySelectorAll('.call-record').length,
    }));
    check('通话页无录音卡片与文件列表', !noRecordList.card && !noRecordList.list && noRecordList.anyCallRecord === 0, JSON.stringify(noRecordList));

    console.log('== 2. 通话按钮状态与图标 ==');
    const idleCtl = await probeControls(a.page);
    check('默认静音按钮未静音态', idleCtl.mute?.pressed === 'false' && idleCtl.mute?.label === '静音' && !idleCtl.mute?.cls.includes('is-off'), JSON.stringify(idleCtl.mute));
    check('静音/摄像头按钮各含两套图标', idleCtl.mute?.icons === 2 && idleCtl.cam?.icons === 2, `${idleCtl.mute?.icons}/${idleCtl.cam?.icons}`);
    check('默认图标为线性主图标而非红圈', idleCtl.mute?.icoA === true && idleCtl.mute?.icoB === false, JSON.stringify({ a: idleCtl.mute?.icoA, b: idleCtl.mute?.icoB }));

    await a.page.locator('#muteBtn').click();
    await sleep(400);
    const mutedCtl = await probeControls(a.page);
    check('点静音后立即切换为取消静音', mutedCtl.mute?.pressed === 'true' && mutedCtl.mute?.label === '取消静音' && mutedCtl.mute?.cls.includes('is-off'), JSON.stringify(mutedCtl.mute));
    check('静音后图标换成带斜杠图标并变红', mutedCtl.mute?.icoB === true && mutedCtl.mute?.icoA === false
      && /rgb\(230,\s*67,\s*64\)/.test(mutedCtl.mute?.icoBg || ''), JSON.stringify({ bg: mutedCtl.mute?.icoBg }));
    check('静音后本地音轨关闭', mutedCtl.localAudio.every((v) => v === false), JSON.stringify(mutedCtl.localAudio));
    await a.page.locator('#muteBtn').click();
    await sleep(300);
    const unmuted = await probeControls(a.page);
    check('再点恢复静音前状态', unmuted.mute?.pressed === 'false' && unmuted.mute?.label === '静音' && unmuted.mute?.icoA === true, JSON.stringify(unmuted.mute));

    await a.page.locator('#camBtn').click();
    await sleep(500);
    const camOff = await probeControls(a.page);
    check('关摄像头后按钮变红并提示开启', camOff.cam?.label === '开启摄像头' && camOff.cam?.cls.includes('is-off') && camOff.cam?.icoB === true, JSON.stringify(camOff.cam));
    check('关摄像头后本地视频轨停止采集', camOff.localVideo.every((v) => v === false), JSON.stringify(camOff.localVideo));
    await a.page.locator('#camBtn').click();
    await sleep(500);
    const camOn = await probeControls(a.page);
    check('再点恢复摄像头按钮', camOn.cam?.label === '摄像头' && !camOn.cam?.cls.includes('is-off') && camOn.localVideo.every((v) => v === true), JSON.stringify(camOn.cam));

    await a.page.locator('#recordBtn').click();
    await sleep(800);
    const recOn = await probeControls(a.page);
    check('开始录音后按钮进入录音态', recOn.rec?.cls.includes('is-recording') && recOn.rec?.label === '停止录音' && recOn.recBadge === true, JSON.stringify({ rec: recOn.rec, badge: recOn.recBadge }));
    await sleep(2200);
    await a.page.screenshot({ path: `${OUT}/01-call-controls-desktop.png` });
    await a.page.locator('#recordBtn').click();
    await sleep(5000);
    const recOff = await probeControls(a.page);
    check('停止录音后按钮恢复', !recOff.rec?.cls.includes('is-recording') && recOff.rec?.label === '录音' && recOff.recBadge === false, JSON.stringify(recOff.rec));
    const dmAfter = countDm();
    check('录音仍正常上传落库（只是不在通话页展示）', dmAfter > dmBefore, `${dmBefore}→${dmAfter}`);

    const mobileCtl = await probeControls(b.page);
    check('手机端按钮结构与 PC 完全一致', mobileCtl.mute?.icons === 2 && mobileCtl.cam?.icons === 2 && mobileCtl.rec?.icons === 2
      && mobileCtl.mute?.label === '静音' && mobileCtl.hangup?.label === '挂断', JSON.stringify({ mute: mobileCtl.mute, cam: mobileCtl.cam, rec: mobileCtl.rec }));
    check('通话按钮本身无背景块（只有图标圈有底色）', mobileCtl.mute?.btnBg === 'rgba(0, 0, 0, 0)', mobileCtl.mute?.btnBg);
    // 手机控件 5 秒会自动隐藏，截图前先轻触画面让它显示出来，便于核对排版
    await b.page.touchscreen.tap(195, 400);
    await sleep(400);
    const mobileFill = await b.page.evaluate(() => {
      const v = document.getElementById('remoteVideo');
      const r = v.getBoundingClientRect();
      return {
        vw: innerWidth, vh: innerHeight,
        w: Math.round(r.width), h: Math.round(r.height),
        fit: getComputedStyle(v).objectFit,
      };
    });
    check('手机远端画面铺满整屏（不再留黑边）', mobileFill.w === mobileFill.vw && mobileFill.h === mobileFill.vh && mobileFill.fit === 'cover', JSON.stringify(mobileFill));
    await b.page.screenshot({ path: `${OUT}/02-call-controls-mobile.png` });

    await a.page.evaluate(() => window.__voiceClient.endCall(true));
    await sleep(1800);
    await a.page.waitForFunction(() => window.__voiceClient.state === 'idle', null, { timeout: 10000 });
    await b.page.waitForFunction(() => window.__voiceClient.state === 'idle', null, { timeout: 10000 });

    console.log('== 3. 会议收起菜单释放整列空间 ==');
    await a.page.evaluate(() => window.SettingsPanel?.close?.());
    await a.page.locator('#navMeet').click();
    await sleep(400);
    await a.page.locator('[data-mtab="start"]').click();
    await a.page.locator('#meetNewTopic').fill('P12菜单验收');
    await a.page.locator('#meetAudio').check();
    await a.page.locator('#meetStartBtn').click();
    await a.page.waitForFunction(() => window.__voiceClient.meetingActive === true, null, { timeout: 20000 });
    await sleep(1500);

    const shot = () => a.page.evaluate(() => {
      const stage = document.getElementById('meetStage').getBoundingClientRect();
      const panel = document.querySelector('.listpanel');
      const panelBox = panel.getBoundingClientRect();
      const btn = document.getElementById('meetMenuToggle');
      return {
        vw: innerWidth,
        focus: document.querySelector('.app').classList.contains('meet-focus'),
        panelDisplay: getComputedStyle(panel).display,
        panelW: Math.round(panelBox.width),
        stageX: Math.round(stage.x), stageW: Math.round(stage.width),
        toggle: btn?.querySelector('span')?.textContent || btn?.textContent,
        toggleVisible: !btn?.classList.contains('hidden'),
      };
    });

    const collapsed = await shot();
    check('入会后默认收起，列表列整体隐藏', collapsed.focus && collapsed.panelDisplay === 'none' && collapsed.panelW === 0, JSON.stringify(collapsed));
    check('收起后会议画面铺满 rail 以外全部宽度', Math.abs(collapsed.stageW - (collapsed.vw - 64)) <= 3, `${collapsed.stageW}/${collapsed.vw - 64}`);
    check('收起后仍显示展开按钮', collapsed.toggleVisible && collapsed.toggle === '展开菜单', JSON.stringify({ t: collapsed.toggle, v: collapsed.toggleVisible }));
    await a.page.screenshot({ path: `${OUT}/03-meeting-menu-collapsed.png` });

    await a.page.locator('#meetMenuToggle').click();
    await sleep(500);
    const expanded = await shot();
    check('展开后列表列恢复且不遮挡会议', expanded.panelDisplay !== 'none' && expanded.panelW >= 290 && Math.abs(expanded.stageW - (expanded.vw - 64 - expanded.panelW)) <= 3, JSON.stringify(expanded));
    check('展开后按钮变为收起菜单', expanded.toggle === '收起菜单', expanded.toggle);
    await a.page.screenshot({ path: `${OUT}/04-meeting-menu-expanded.png` });

    await a.page.locator('#meetMenuToggle').click();
    await sleep(500);
    const collapsedAgain = await shot();
    check('再次收起后画面重新铺满', collapsedAgain.panelW === 0 && Math.abs(collapsedAgain.stageW - (collapsedAgain.vw - 64)) <= 3, JSON.stringify(collapsedAgain));

    // 切到聊天再回来：列表列必须恢复，不能把聊天列表一起吞掉
    await a.page.locator('#navChat').click();
    await sleep(400);
    const chatNav = await a.page.evaluate(() => ({
      focus: document.querySelector('.app').classList.contains('meet-focus'),
      panelW: Math.round(document.querySelector('.listpanel').getBoundingClientRect().width),
    }));
    check('会议中切到聊聊自动恢复列表列', !chatNav.focus && chatNav.panelW > 200, JSON.stringify(chatNav));
    await a.page.locator('#navMeet').click();
    await sleep(400);
    const backMeet = await a.page.evaluate(() => Math.round(document.getElementById('meetStage').getBoundingClientRect().width));
    check('切回会议继续全宽', Math.abs(backMeet - (collapsed.vw - 64)) <= 3, `${backMeet}`);

    await a.page.locator('#meetLeaveBtn2').click();
    await sleep(2000);
    const afterLeave = await a.page.evaluate(() => ({
      focus: document.querySelector('.app').classList.contains('meet-focus'),
      panelW: Math.round(document.querySelector('.listpanel').getBoundingClientRect().width),
    }));
    check('离会后列表列与菜单状态复位', !afterLeave.focus && afterLeave.panelW > 200, JSON.stringify(afterLeave));

    check('两端无运行时错误', errors.length === 0, errors.join(' | '));
  } catch (err) {
    fail += 1;
    console.log('FAIL 脚本异常', err.stack || err);
  } finally {
    await browser.close();
  }
  console.log(`\n== P12 结果：${pass} pass / ${fail} fail ==`);
  process.exit(fail ? 1 : 0);
})();
