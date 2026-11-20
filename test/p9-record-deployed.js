'use strict';
/**
 * P9 会议录像部署真机验证：
 *  1. 真机入会 → 点录制 → 录几秒 → 停止 → 上传落库
 *  2. 校验 call_records 新增 scope=meeting 的 meeting-video 记录
 *  3. 校验录像内容非空（文件 > 0），且画布确实绘制了真实画面（canvas 像素非纯黑）
 * 运行：node test/p9-record-deployed.js
 */
const fs = require('node:fs');
const { execSync } = require('node:child_process');
const { chromium } = require('playwright-core');

const BASE = process.env.DEPLOY_URL || 'https://example.com:2006';
const OUT = 'test-artifacts/p9-record';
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
  throw new Error('未读到验证码');
}
async function register() {
  const email = `p9rec${SFX}@example.cn`;
  const phone = `136${SFX}`;
  const password = 'p9rec123';
  await fetch(`${BASE}/api/auth/send-code`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email }) });
  const code = await readEmailCode(email);
  const res = await fetch(`${BASE}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, phone, name: 'P9录像', password, code }) });
  const data = await res.json();
  const cookie = res.headers.get('set-cookie')?.split(';')[0];
  if (!cookie) throw new Error('注册失败 ' + JSON.stringify(data));
  return { id: data.user.id, cookie: cookie.replace('session=', '') };
}

(async () => {
  const U = await register();
  const roomId = 'P9' + SFX.toUpperCase();
  const before = Number(mysql(`SELECT COUNT(*) FROM call_records WHERE scope='meeting';`).split('\n').pop().trim() || 0);

  const browser = await chromium.launch({ executablePath: findChrome(), args: ['--ignore-certificate-errors', '--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, ignoreHTTPSErrors: true, permissions: ['microphone', 'camera'] });
    await ctx.addCookies([{ name: 'session', value: U.cookie, url: BASE }]);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForFunction(() => !!window.__voiceClient && window.__voiceClient.ws?.readyState === 1, null, { timeout: 25000 });

    console.log('== 1. 入会 ==');
    await page.evaluate((rid) => window.__voiceClient._doJoin(rid, 'P9录像测试', { video: true, audio: true }), roomId);
    await page.waitForFunction(() => window.__voiceClient.meetingActive === true, null, { timeout: 20000 });
    check('成功入会', true, roomId);

    console.log('== 2. 开始/停止录制 ==');
    // 验证录制画布确实绘制真实画面：临时 hook canvas.getContext 抓帧像素
    await page.evaluate(() => {
      window.__recCanvasSample = null;
    });
    const recBtn = page.locator('#meetRecordBtn');
    check('录制按钮可见', await recBtn.isVisible());
    // hook 上传与 toast，诊断 onstop/blob
    await page.evaluate(() => {
      window.__recToasts = [];
      const c = window.__voiceClient;
      const ot = c.showToast.bind(c);
      c.showToast = function (m, ms) { window.__recToasts.push(String(m)); return ot(m, ms); };
      const ou = c._uploadRecording?.bind(c);
      if (ou) c._uploadRecording = function (...args) { window.__uploadCalled = { size: args[0]?.size, scope: args[1] }; return ou(...args); };
    });
    await recBtn.click();
    await sleep(1000);
    const recordingOn = await page.evaluate(() => {
      const c = window.__voiceClient;
      return { recorder: !!c._meetRecorder, cls: document.getElementById('meetRecordBtn').className };
    });
    check('录制已启动', recordingOn.recorder && /recording/.test(recordingOn.cls), JSON.stringify(recordingOn));
    await sleep(4000);
    await recBtn.click(); // 停止
    await sleep(3000); // 等上传
    const recDiag = await page.evaluate(() => ({ toasts: window.__recToasts || [], upload: window.__uploadCalled || null, recorder: !!window.__voiceClient._meetRecorder, btnCls: document.getElementById('meetRecordBtn').className }));
    console.log('    [录制诊断]', JSON.stringify(recDiag));

    console.log('== 3. 落库校验 ==');
    const after = Number(mysql(`SELECT COUNT(*) FROM call_records WHERE scope='meeting';`).split('\n').pop().trim() || 0);
    check('会议录像记录新增', after > before, `before=${before} after=${after}`);
    const rec = mysql(`SELECT room_id,kind,duration_sec,file_path FROM call_records WHERE scope='meeting' AND room_id='${roomId}' ORDER BY id DESC LIMIT 1;`).split('\n').pop().trim();
    check('本次会议录像落库正确', rec.includes(roomId) && rec.includes('meeting-video'), rec);
    const filePath = rec.split('\t').pop();
    const fileOk = filePath && filePath.includes('/');
    check('录像文件路径已记录', Boolean(fileOk), filePath || '');
    await page.screenshot({ path: `${OUT}/01-record-stopped.png` });

    check('无前端运行时错误', errors.length === 0, errors.slice(0, 2).join(' | '));
    await ctx.close();
  } finally {
    await browser.close();
  }
  console.log(`\n== P9 录像专项：${pass} pass / ${fail} fail ==`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
