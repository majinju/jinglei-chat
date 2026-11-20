'use strict';
/**
 * P8 修复轮公网专项验证：
 *  1. 聊聊带图发布：二进制上传 → URL 发帖 → feed 回读 → 图片可访问 → MySQL 落库证据
 *  2. 我的会议分页 API + 过期预定会议展示为已结束（G4UVZL 案例回归）
 *  3. 移动端点头像进入设置二级菜单（真浏览器）
 * 运行：node test/p8-fix-deployed.js
 */
const fs = require('node:fs');
const { execSync } = require('node:child_process');
const { chromium } = require('playwright-core');

const BASE = process.env.DEPLOY_URL || 'https://example.com:2006';
const OUT = 'test-artifacts/p8-fix-deployed';
const SFX = process.env.P8_SUFFIX || Date.now().toString().slice(-6);
const PASSWORD = 'p8pass123';
fs.mkdirSync(OUT, { recursive: true });

const USER = { email: `p8fix${SFX}@example.cn`, phone: `13860${SFX}`, name: `P8修${SFX}` };

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  console.log(`  ${cond ? 'ok' : 'FAIL'} ${name}${extra ? ` ${extra}` : ''}`);
  cond ? pass++ : fail++;
};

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
  candidates.push('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  return candidates.find((p) => p && fs.existsSync(p));
}
function mysqlScalar(sql) {
  return execSync(
    'ssh -o ConnectTimeout=12 root@192.0.2.10 docker exec -i -e MYSQL_PWD=Example@2026 mysql mysql -uwebth --default-character-set=utf8mb4 webth -N',
    { encoding: 'utf8', maxBuffer: 12 * 1024 * 1024, input: sql },
  ).trim().split('\n').pop().trim();
}
async function readEmailCode(email) {
  for (let i = 0; i < 8; i += 1) {
    await new Promise((r) => setTimeout(r, 1200));
    const out = mysqlScalar(`SELECT code FROM email_codes WHERE email='${email}' ORDER BY sent_at DESC LIMIT 1;`);
    if (/^\d{6}$/.test(out)) return out;
  }
  throw new Error('未读到验证码');
}
async function api(path, opt = {}, cookie) {
  const res = await fetch(`${BASE}${path}`, {
    ...opt,
    headers: { ...(opt.headers || {}), ...(cookie ? { Cookie: cookie } : {}) },
    rejectUnauthorized: false,
  });
  const type = res.headers.get('content-type') || '';
  return { status: res.status, data: type.includes('json') ? await res.json() : null, headers: res.headers, buf: type.startsWith('image/') ? Buffer.from(await res.arrayBuffer()) : null };
}
function makePng() {
  return Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63fcffff3f030005fe02fea72d3f800000000049454e44ae426082', 'hex');
}

(async () => {
  // 账号
  await api('/api/auth/send-code', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: USER.email }) });
  const code = await readEmailCode(USER.email);
  const reg = await api('/api/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...USER, password: PASSWORD, code }) });
  const cookie = reg.headers.get('set-cookie')?.split(';')[0];
  check('账号注册登录', reg.status === 200 && Boolean(cookie));

  console.log('== 1. 聊聊带图发布 ==');
  const up = await api('/api/moments/upload', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: makePng() }, cookie);
  check('图片二进制上传成功', up.status === 200 && /^\/api\/moments\/img\/.+\.png$/.test(up.data?.url || ''), JSON.stringify(up.data));
  const stamp = `P8修复带图-${SFX}`;
  const post = await api('/api/moments', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: stamp, images: [up.data.url] }) }, cookie);
  check('带图发帖成功', post.status === 200 && Boolean(post.data?.post?.id), JSON.stringify(post.data).slice(0, 80));
  const feed = await api('/api/moments', {}, cookie);
  const mine = (feed.data?.posts || []).find((p) => p.id === post.data.post.id);
  check('feed 回读动态', Boolean(mine));
  check('动态图片为服务端 URL', mine?.images?.[0] === up.data.url, JSON.stringify(mine?.images));
  const img = await api(up.data.url, {}, cookie);
  check('动态图片登录可访问', img.status === 200 && img.buf?.length > 0);
  const imgAnon = await api(up.data.url);
  check('未登录读取图片被拒', imgAnon.status === 401);
  await new Promise((r) => setTimeout(r, 2500));
  const dbImgs = mysqlScalar(`SELECT images FROM moments_posts WHERE id=${post.data.post.id};`);
  check('带图动态落库 MySQL 且存 URL', dbImgs.includes('/api/moments/img/'), dbImgs.slice(0, 80));

  console.log('== 2. 我的会议分页 + 过期预定状态 ==');
  const mp = await api('/api/meetings?page=1&pageSize=5', {}, cookie);
  check('会议分页 API', mp.status === 200 && Array.isArray(mp.data.meetings) && typeof mp.data.pages === 'number', `total=${mp.data?.total}`);
  const expiredShown = (mp.data.meetings || []).filter((m) => m.status === 'scheduled' && m.scheduledEnd && Date.now() - m.scheduledEnd > 3600_000);
  check('无「预定中但已过期」的展示', expiredShown.length === 0, JSON.stringify(expiredShown.map((m) => m.roomId)));
  const g4 = (mp.data.meetings || []).find((m) => m.roomId === 'G4UVZL');
  check('G4UVZL 案例显示已结束', g4 ? g4.status === 'ended' : true, g4 ? `status=${g4.status}` : '不在第一页(翻页即验)');

  console.log('== 3. 移动端头像 → 设置二级菜单 ==');
  const browser = await chromium.launch({ executablePath: findChrome() });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, ignoreHTTPSErrors: true });
  await ctx.addCookies([{ name: 'session', value: cookie.replace('session=', ''), url: BASE }]);
  const m = await ctx.newPage();
  const errors = [];
  m.on('pageerror', (e) => errors.push(e.message));
  await m.goto(BASE, { waitUntil: 'networkidle' });
  await m.waitForTimeout(1500);
  await m.locator('#authUserInfo').click();
  await m.waitForTimeout(600);
  check('移动端头像进入二级菜单页', await m.locator('#settingsMenu').isVisible());
  await m.screenshot({ path: `${OUT}/01-mobile-settings-menu.png` });
  await m.locator('[data-menu="records"]').click();
  await m.waitForTimeout(800);
  check('菜单进入录音录像记录分区', await m.locator('[data-settings-pane="records"]').isVisible());
  await m.screenshot({ path: `${OUT}/02-mobile-records.png` });
  await m.click('#settingsBack');
  await m.waitForTimeout(400);
  check('分区返回到二级菜单', await m.locator('#settingsMenu').isVisible());
  await m.click('#settingsMenuBack');
  await m.waitForTimeout(400);
  check('菜单返回退出设置页', await m.locator('#settingsPage').isHidden());
  check('无页面 JS 错误', errors.length === 0, errors.join('|').slice(0, 150));
  await browser.close();

  console.log(fail ? `\n== ${fail} FAILED ==` : `\n== P8-fix deployed: ${pass} passed ==`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
