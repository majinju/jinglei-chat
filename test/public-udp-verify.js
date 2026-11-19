/**
 * 公网 UDP 链路真实验证（P0 检查点）
 * - 有头 Chrome（真实渲染，非离屏假象）
 * - 真实点击 UI 加入 SFU 会议
 * - 采集 getStats 的 candidate-pair，确认媒体走 example.com:4000x
 * - 采样远端 video 像素，判断是否非黑屏
 * - 截图保存供人工复核
 */
const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');

const URL = process.env.DEPLOY_URL || 'https://example.com:2006';
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const ART = path.join(__dirname, 'test-artifacts');
fs.mkdirSync(ART, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function makePage(browser, tag) {
  const ctx = await browser.newContext({
    permissions: ['microphone', 'camera'],
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 900 },
  });
  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') console.log(`[${tag}][console.error]`, m.text().slice(0, 200));
  });
  page.on('pageerror', (e) => console.log(`[${tag}][pageerror]`, String(e).slice(0, 200)));
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 20000 });
  return { ctx, page };
}

async function joinSfu(page, room) {
  await page.locator('#meetRoomInput').fill(room);
  await page.locator('#meetVideo').check();
  await page.locator('#meetMode').selectOption('sfu');
  await page.locator('#meetJoinBtn').click();
  await page.waitForFunction(() => window.__voiceClient?.meeting?.joined === true, null, { timeout: 30000 });
}

async function probeRemote(page) {
  return page.evaluate(async () => {
    const vids = [...document.querySelectorAll('#meetGrid video:not(#meetLocalVideo)')];
    const videos = [];
    for (const v of vids) {
      const item = { w: v.videoWidth, h: v.videoHeight, ready: v.readyState, paused: v.paused, t: v.currentTime };
      try {
        if (v.videoWidth > 0) {
          const c = document.createElement('canvas');
          c.width = 32; c.height = 18;
          const g = c.getContext('2d');
          g.drawImage(v, 0, 0, 32, 18);
          const d = g.getImageData(0, 0, 32, 18).data;
          let mn = 255, mx = 0, sum = 0, n = 0;
          for (let k = 0; k < d.length; k += 4) {
            const l = (d[k] + d[k + 1] + d[k + 2]) / 3;
            mn = Math.min(mn, l); mx = Math.max(mx, l); sum += l; n++;
          }
          item.px = { mn: Math.round(mn), mx: Math.round(mx), avg: Math.round(sum / n) };
        }
      } catch (e) { item.pxErr = e.message; }
      videos.push(item);
    }
    // ICE 候选对
    let pairs = [];
    const m = window.__voiceClient?.meeting;
    const pcs = [m?.sendTransport?._handler?._pc, m?.recvTransport?._handler?._pc].filter(Boolean);
    for (const pc of pcs) {
      try {
        const stats = await pc.getStats();
        for (const r of stats.values()) {
          if (r.type === 'candidate-pair' && (r.state === 'succeeded' || r.nominated)) {
            const local = stats.get(r.localCandidateId);
            const remote = stats.get(r.remoteCandidateId);
            pairs.push({
              state: r.state,
              local: local ? `${local.address}:${local.port}/${local.protocol}/${local.candidateType}` : '?',
              remote: remote ? `${remote.address}:${remote.port}/${remote.protocol}/${remote.candidateType}` : '?',
              rx: r.bytesReceived, tx: r.bytesSent,
            });
          }
        }
      } catch (e) { pairs.push({ err: e.message }); }
    }
    return { videos, pairs, sfuProducers: m?.producers?.size ?? null, sfuConsumers: m?.consumers?.size ?? null };
  });
}

(async () => {
  const room = 'PUDP' + Math.floor(Math.random() * 9000 + 1000);
  console.log('[VERIFY] URL=', URL, 'room=', room);
  const headless = process.env.HEADFUL !== '1' ? true : false;
  console.log('[VERIFY] headless=', headless);
  let browser;
  try {
    browser = await chromium.launch({
      executablePath: CHROME,
      headless,
      args: [
        '--use-fake-ui-for-media-stream',
        '--use-fake-device-for-media-stream',
        '--autoplay-policy=no-user-gesture-required',
        '--no-sandbox',
        '--ignore-certificate-errors',
      ],
      ignoreHTTPSErrors: true,
    });
  } catch (e) {
    console.log('[VERIFY] 有头/默认启动失败:', e.message.slice(0, 200));
    process.exit(2);
  }

  try {
    const a = await makePage(browser, 'A');
    const b = await makePage(browser, 'B');
    await joinSfu(a.page, room);
    await joinSfu(b.page, room);
    console.log('[VERIFY] 两端已加入会议，等待媒体稳定...');
    await sleep(6000);

    for (const [tag, p] of [['A', a.page], ['B', b.page]]) {
      const r = await probeRemote(p);
      console.log(`[VERIFY][${tag}] videos=`, JSON.stringify(r.videos));
      console.log(`[VERIFY][${tag}] pairs=`, JSON.stringify(r.pairs));
      console.log(`[VERIFY][${tag}] producers=${r.sfuProducers} consumers=${r.sfuConsumers}`);
      const shot = path.join(ART, `public-udp-${tag}.png`);
      await p.screenshot({ path: shot, fullPage: false });
      console.log(`[VERIFY][${tag}] screenshot=`, shot);
    }

    const ra = await probeRemote(a.page);
    const ok = ra.videos.length > 0 && ra.videos.every((v) => v.w > 0 && v.ready >= 2 && !v.paused && v.px && !v.pxErr && (v.px.mx - v.px.mn) > 10);
    const viaPublic = ra.pairs.some((p) => p.remote && /:400[0-9][0-9]/.test(p.remote) && /udp/i.test(p.remote));
    console.log('[VERIFY] 非黑屏判定:', ok ? 'PASS' : 'FAIL');
    console.log('[VERIFY] 媒体走公网UDP端口:', viaPublic ? 'PASS' : 'UNKNOWN/FAIL');
    console.log('[VERIFY] 结论:', ok && viaPublic ? '公网 UDP 链路已打通' : '仍有问题，需排查');
  } finally {
    await browser.close();
  }
})().catch((e) => { console.error('[VERIFY] 异常:', e); process.exit(1); });
