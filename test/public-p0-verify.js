/**
 * 公网 P0 综合验证（针对用户真机反馈的失效点）
 * - 有头 Chrome + 真实 UI 点击
 * - 覆盖：tab 切换、SFU 视频、SFU 白板同步、SFU 文件传输、SFU 共享屏幕对端可见
 */
const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');

const URL = process.env.DEPLOY_URL || 'https://example.com:2006';
const CHROME = process.env.CHROME_PATH || [
  'C:\\Users\\Hi\\AppData\\Local\\ms-playwright\\chromium-1248\\chrome-win64\\chrome.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium',
].find((p) => fs.existsSync(p));
const ART = path.join(__dirname, 'test-artifacts');
fs.mkdirSync(ART, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** P2 之后部署环境开启鉴权：未登录先走真实登录页（凭据只从环境变量读取） */
async function loginIfNeeded(page) {
  await page.waitForFunction(() => {
    if (window.__voiceClient) return true;
    const el = document.getElementById('authPage');
    return !!(el && !el.classList.contains('hidden'));
  }, null, { timeout: 20000 });
  const needLogin = await page.evaluate(() => {
    const el = document.getElementById('authPage');
    return !!(el && !el.classList.contains('hidden'));
  });
  if (!needLogin) return;
  const account = process.env.SEED_ACCOUNT || '13800000000';
  const pwd = process.env.SEED_PASSWORD;
  if (!pwd) throw new Error('部署环境已开启鉴权，需设置 SEED_PASSWORD 环境变量');
  await page.locator('#authEmail').fill(account);
  await page.locator('#authPassword').fill(pwd);
  await page.locator('#authSubmit').click();
  await page.locator('#authPage').waitFor({ state: 'hidden', timeout: 20000 });
  await page.waitForFunction(() => window.__voiceClient?.ws?.readyState === 1, null, { timeout: 15000 });
}

async function newPage(browser) {
  const ctx = await browser.newContext({
    permissions: ['microphone', 'camera'], ignoreHTTPSErrors: true, acceptDownloads: true,
    viewport: { width: 1280, height: 900 },
  });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 120)));
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await loginIfNeeded(page);
  await page.waitForFunction(() => window.__voiceClient?.ws?.readyState === 1, null, { timeout: 20000 });
  return { ctx, page };
}

async function joinSfu(page, room) {
  await page.locator('#tabMeeting').click();
  await page.locator('#meetRoomInput').fill(room);
  await page.locator('#meetVideo').check();
  await page.locator('#meetMode').selectOption('sfu');
  await page.locator('#meetJoinBtn').click();
  await page.waitForSelector('#meetStage:not(.hidden)', { timeout: 30000 });
}

(async () => {
  const room = 'P0FINAL' + Math.floor(Math.random() * 900 + 100);
  console.log('[P0] URL=', URL, 'room=', room);
  const browser = await chromium.launch({
    executablePath: CHROME, headless: process.env.HEADFUL === '1' ? false : true,
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required', '--no-sandbox', '--ignore-certificate-errors'],
    ignoreHTTPSErrors: true,
  });
  const results = [];
  try {
    const a = await newPage(browser), b = await newPage(browser);

    // 1. tab 切换
    await a.page.locator('#tabCall').click();
    const callVisible = await a.page.locator('#panelCall').isVisible();
    await a.page.locator('#tabMeeting').click();
    const meetVisible = await a.page.locator('#panelMeeting').isVisible();
    results.push(['tab 切换', callVisible && meetVisible]);
    console.log('[P0] ① tab切换:', callVisible && meetVisible ? 'PASS' : 'FAIL');

    await joinSfu(a.page, room);
    await joinSfu(b.page, room);
    await sleep(4000);

    // 2. SFU 视频非黑屏
    const vid = await a.page.evaluate(() => {
      const v = document.querySelector('#meetGrid .meet-tile[data-peer] video');
      if (!v || !v.videoWidth) return { w: 0 };
      const c = document.createElement('canvas'); c.width = 16; c.height = 9;
      const g = c.getContext('2d'); g.drawImage(v, 0, 0, 16, 9);
      const d = g.getImageData(0, 0, 16, 9).data;
      let mn = 255, mx = 0;
      for (let i = 0; i < d.length; i += 4) { const l = (d[i] + d[i + 1] + d[i + 2]) / 3; mn = Math.min(mn, l); mx = Math.max(mx, l); }
      return { w: v.videoWidth, mn: Math.round(mn), mx: Math.round(mx) };
    });
    const videoOk = vid.w > 0 && (vid.mx - vid.mn) > 10;
    results.push(['SFU视频', videoOk]);
    console.log('[P0] ② SFU视频:', videoOk ? 'PASS' : 'FAIL', JSON.stringify(vid));

    // 3. SFU 白板同步
    for (const p of [a.page, b.page]) {
      await p.locator('#boardBtn').click();
      await p.locator('#boardCanvas').scrollIntoViewIfNeeded();
    }
    const box = await a.page.locator('#boardCanvas').boundingBox();
    await a.page.mouse.move(box.x + 30, box.y + 30);
    await a.page.mouse.down();
    await a.page.mouse.move(box.x + 180, box.y + 140, { steps: 12 });
    await a.page.mouse.up();
    let boardOk = false;
    try { await b.page.waitForFunction(() => window.__voiceClient.board?.strokes.length > 0, null, { timeout: 10000 }); boardOk = true; } catch (e) {}
    results.push(['SFU白板', boardOk]);
    console.log('[P0] ③ SFU白板同步:', boardOk ? 'PASS' : 'FAIL');

    // 4. SFU 文件传输
    const content = 'p0 final verify\n'.repeat(150);
    await a.page.locator('#fileBtn').click();
    await a.page.locator('#filePick').click();
    await a.page.locator('#fileInput').setInputFiles({ name: 'p0.txt', mimeType: 'text/plain', buffer: Buffer.from(content) });
    await a.page.locator('[data-send]').first().click();
    let fileOk = false;
    try {
      await b.page.locator('#fileIncoming [data-accept]').first().waitFor({ state: 'visible', timeout: 10000 });
      const dl = b.page.waitForEvent('download', { timeout: 15000 });
      await b.page.locator('#fileIncoming [data-accept]').first().click();
      const d = await dl;
      fileOk = fs.readFileSync(await d.path(), 'utf8') === content;
    } catch (e) { console.log('  文件失败:', String(e).slice(0, 120)); }
    results.push(['SFU文件', fileOk]);
    console.log('[P0] ④ SFU文件传输:', fileOk ? 'PASS' : 'FAIL');

    // 5. SFU 共享屏幕对端可见（mock getDisplayMedia 为 canvas stream）
    for (const p of [a.page, b.page]) {
      await p.addInitScript(() => {
        const orig = navigator.mediaDevices.getDisplayMedia;
        navigator.mediaDevices.getDisplayMedia = async () => {
          const c = document.createElement('canvas'); c.width = 640; c.height = 360;
          const g = c.getContext('2d'); let n = 0;
          setInterval(() => { g.fillStyle = `hsl(${(n++ * 10) % 360},80%,50%)`; g.fillRect(0, 0, 640, 360); }, 100);
          return c.captureStream(15);
        };
      });
    }
    await a.page.reload({ waitUntil: 'domcontentloaded' });
    await b.page.reload({ waitUntil: 'domcontentloaded' });
    await a.page.waitForFunction(() => window.__voiceClient?.ws?.readyState === 1, null, { timeout: 20000 });
    await b.page.waitForFunction(() => window.__voiceClient?.ws?.readyState === 1, null, { timeout: 20000 });
    await joinSfu(a.page, room + 'S');
    await joinSfu(b.page, room + 'S');
    await sleep(2000);
    await a.page.locator('#shareBtn').click();
    let shareOk = false;
    try {
      await b.page.waitForFunction(() => {
        const tile = document.querySelector('#meetGrid .tile-share[data-sharer]');
        return Boolean(tile);
      }, null, { timeout: 12000 });
      const sharer = await b.page.evaluate(() => document.querySelector('#meetGrid .tile-share')?.dataset.sharer);
      shareOk = Boolean(sharer);
      console.log('  共享者 tile:', sharer);
    } catch (e) { console.log('  共享失败:', String(e).slice(0, 120)); }
    results.push(['SFU共享', shareOk]);
    console.log('[P0] ⑤ SFU共享屏幕对端可见:', shareOk ? 'PASS' : 'FAIL');

    const shot = path.join(ART, 'public-p0-final.png');
    await b.page.screenshot({ path: shot, fullPage: true });
    console.log('[P0] 截图:', shot);

    const passed = results.filter((r) => r[1]).length;
    console.log(`[P0] 总计: ${passed}/${results.length} 通过`);
    console.log('[P0] 结论:', passed === results.length ? '✅ 全部通过' : '❌ 存在失败项');
    await a.ctx.close(); await b.ctx.close();
  } finally {
    await browser.close();
  }
})().catch((e) => { console.error('[P0] 异常:', e); process.exit(1); });
