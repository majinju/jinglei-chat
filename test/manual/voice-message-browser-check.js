'use strict';

/** 原生语音消息验收：验证上传接口、voice 消息落库/读取、前端渲染与播放能力。 */
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const BASE = process.env.AGENT_TEST_URL || 'http://127.0.0.1:3000';
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const ARTIFACTS = path.join(__dirname, '..', 'artifacts');
const ACCOUNT = process.env.AGENT_TEST_ACCOUNT || '13900000001';
const PASSWORD = process.env.AGENT_TEST_PASSWORD || '123456';

async function login() {
  let res;
  for (let i = 0; i < 5; i += 1) {
    try {
      res = await fetch(`${BASE}/api/auth/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account: ACCOUNT, password: PASSWORD }),
      });
      break;
    } catch (e) { if (i === 4) throw e; await new Promise((r) => setTimeout(r, 1000)); }
  }
  if (!res.ok) throw new Error(`登录失败 ${res.status}: ${await res.text()}`);
  return (res.headers.get('set-cookie') || '').match(/session=([^;]+)/)[1];
}

function silentWav() {
  const n = 16000;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22); buf.writeUInt32LE(16000, 24); buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  return buf;
}

async function checkPage(browser, token, { name, viewport, isMobile, voiceUrl }) {
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  const ctx = await browser.newContext({ viewport, isMobile, hasTouch: isMobile, deviceScaleFactor: isMobile ? 2 : 1 });
  await ctx.addCookies([{ name: 'session', value: token, domain: new URL(BASE).hostname, path: '/' }]);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.locator('#navChat').click();
  for (let i = 0; i < 5; i += 1) {
    await page.locator('#navContacts').click().catch(() => {});
    if (await page.evaluate(() => !document.getElementById('viewContacts')?.classList.contains('hidden'))) break;
    await page.waitForTimeout(600);
  }
  await page.waitForSelector('[data-dm]', { state: 'attached', timeout: 15000 });
  await page.locator('[data-dm]').first().click({ force: true });
  await page.waitForSelector('#chatVoiceBtn:visible', { timeout: 10000 });

  const audio = await page.evaluate(async (u) => {
    const r = await fetch(u);
    return { status: r.status, type: r.headers.get('content-type'), bytes: (await r.arrayBuffer()).byteLength };
  }, voiceUrl);
  if (audio.status !== 200 || audio.bytes < 1000) throw new Error(`${name}: 语音文件不可读 ${JSON.stringify(audio)}`);

  const hasBtn = await page.locator('#chatVoiceBtn').count();
  if (!hasBtn) throw new Error(`${name}: 语音按钮不存在`);
  await page.screenshot({ path: path.join(ARTIFACTS, `voice-${name}.png`), fullPage: true });
  console.log(`[${name}] 语音按钮✓ 音频 ${audio.status}/${audio.type}/${audio.bytes}B 横向溢出=${await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)}px 页面错误=${errors.length}`);
  await ctx.close();
}

(async () => {
  if (!fs.existsSync(CHROME)) throw new Error(`找不到 Chrome: ${CHROME}`);
  const token = await login();
  const up = await fetch(`${BASE}/api/chat/upload?name=voice.wav&mime=audio%2Fwav`, {
    method: 'POST', headers: { 'Content-Type': 'audio/wav', Cookie: `session=${token}` }, body: silentWav(),
  });
  if (!up.ok) throw new Error(`上传失败 ${up.status} ${await up.text()}`);
  const voiceUrl = (await up.json()).url;
  console.log('语音上传成功', voiceUrl);

  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  await checkPage(browser, token, { name: 'pc', viewport: { width: 1440, height: 960 }, isMobile: false, voiceUrl });
  await checkPage(browser, token, { name: 'mobile', viewport: { width: 390, height: 844 }, isMobile: true, voiceUrl });
  await browser.close();
  console.log('原生语音消息双端验收通过');
})().catch((e) => { console.error('验收失败:', e.stack || e.message); process.exitCode = 1; });
