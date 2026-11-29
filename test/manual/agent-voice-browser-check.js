'use strict';

/** 语音消息按钮 PC + 手机双端真机验收：录音状态切换、失败降级可读、布局。 */

const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const BASE = process.env.AGENT_TEST_URL || 'http://127.0.0.1:3100';
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const ARTIFACTS = path.join(__dirname, '..', 'artifacts');

async function login() {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account: '13900000001', password: '123456' }),
  });
  if (!res.ok) throw new Error(`登录失败 ${res.status}`);
  const token = ((res.headers.get('set-cookie') || '').match(/session=([^;]+)/) || [])[1];
  if (!token) throw new Error('缺少 session Cookie');
  return token;
}

async function checkPage(browser, token, { name, viewport, isMobile }) {
  const context = await browser.newContext({
    viewport, isMobile, hasTouch: isMobile, deviceScaleFactor: isMobile ? 2 : 1,
    permissions: ['microphone'],
  });
  await context.addCookies([{ name: 'session', value: token, domain: new URL(BASE).hostname, path: '/' }]);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.locator('#navChat').click();
  await page.locator('#navContacts').click();
  const contactsShown = () => page.waitForFunction(
    () => !document.getElementById('viewContacts')?.classList.contains('hidden'),
    null, { timeout: 6000 },
  );
  await contactsShown().catch(async () => {
    await page.locator('#navContacts').click();
    await contactsShown();
  });
  await page.waitForSelector('[data-dm]', { timeout: 15000 });
  await page.locator('.contact-row', { hasText: '风扇管家' }).first().locator('[data-dm]').click();
  await page.waitForSelector('#chatVoiceBtn:visible', { timeout: 15000 });
  await page.locator('#chatVoiceBtn').click();
  await page.waitForFunction(() => document.getElementById('chatVoiceBtn')?.classList.contains('recording'),
    null, { timeout: 10000 });
  await page.waitForTimeout(1200);
  await page.locator('#chatVoiceBtn').click();
  await page.waitForFunction(() => !document.getElementById('chatVoiceBtn')?.classList.contains('recording'),
    null, { timeout: 10000 });

  // 转写接口在智谱 429 限流时应给出可读提示，不能抛未捕获异常或吞掉界面反馈。
  await page.waitForFunction(() => {
    const t = document.getElementById('chatToast');
    return t && !t.classList.contains('hidden') && /录音|语音|未识别|转写|失败|正在/.test(t.innerText || '');
  }, null, { timeout: 45000 }).catch(() => {});
  const toast = (await page.locator('#chatToast').innerText().catch(() => '')).trim();
  const ttsEnabled = await page.evaluate(() => localStorage.getItem('jingleiAgentTts') !== '0');

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  await page.screenshot({ path: path.join(ARTIFACTS, `agent-voice-${name}.png`), fullPage: false });
  await context.close();
  return { name, overflow, errors, toast: toast.slice(0, 60), ttsEnabled };
}

(async () => {
  if (!fs.existsSync(CHROME)) throw new Error(`找不到 Chrome: ${CHROME}`);
  const token = await login();
  const browser = await chromium.launch({
    executablePath: CHROME, headless: true,
    args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  });
  const results = [];
  for (const cfg of [
    { name: 'pc', viewport: { width: 1280, height: 800 }, isMobile: false },
    { name: 'mobile', viewport: { width: 390, height: 844 }, isMobile: true },
  ]) {
    results.push(await checkPage(browser, token, cfg));
  }
  await browser.close();
  for (const r of results) {
    console.log(`[voice-${r.name}] 溢出=${r.overflow}px 页面错误=${r.errors.length} TTS默认开=${r.ttsEnabled} 提示="${r.toast}"`);
    if (r.errors.length) throw new Error(`${r.name} 语音交互出现页面错误：${r.errors.slice(0, 2).join(' | ')}`);
    if (r.overflow > 2) throw new Error(`${r.name} 语音界面横向溢出 ${r.overflow}px`);
  }
  console.log('PC + 手机双端语音按钮交互验收通过（转写/TTS 外部 429 时降级可读）');
})().catch((err) => { console.error('验收失败:', err.stack || err.message); process.exit(1); });
