'use strict';

/** 线上验收：用假麦克风真实走一遍录音按钮 -> 上传 -> voice 消息落库 -> 语音气泡播放。 */

const { chromium } = require('playwright-core');

const BASE = process.env.AGENT_TEST_URL || 'https://trimdata.cn:2006';
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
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
    } catch (e) {
      if (i === 4) throw e;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  if (!res.ok) throw new Error(`登录失败 ${res.status}: ${await res.text()}`);
  return (res.headers.get('set-cookie') || '').match(/session=([^;]+)/)[1];
}

(async () => {
  const token = await login();
  const browser = await chromium.launch({
    executablePath: CHROME, headless: true,
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.grantPermissions(['microphone'], { origin: BASE });
  await ctx.addCookies([{ name: 'session', value: token, domain: new URL(BASE).hostname, path: '/' }]);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.locator('#navChat').click();
  for (let i = 0; i < 5; i += 1) {
    await page.locator('#navContacts').click().catch(() => {});
    if (await page.evaluate(() => !document.getElementById('viewContacts')?.classList.contains('hidden'))) break;
    await page.waitForTimeout(700);
  }
  await page.waitForSelector('[data-dm]', { state: 'attached', timeout: 15000 });
  await page.locator('[data-dm]').first().click({ force: true });
  await page.waitForSelector('#chatVoiceBtn:visible');
  const before = await page.locator('.chat-voice-bubble').count();

  await page.locator('#chatVoiceBtn').click();
  await page.waitForTimeout(1300);
  await page.locator('#chatVoiceBtn').click();
  await page.waitForFunction((n) => document.querySelectorAll('.chat-voice-bubble').length > n, before, { timeout: 30000 });

  const bubble = page.locator('.chat-voice-bubble').last();
  const url = await bubble.getAttribute('data-voice-url');
  const dur = await bubble.getAttribute('data-voice-dur');
  if (!url || !/\.wav/i.test(url)) throw new Error(`语音消息 URL 异常：${url}`);
  const check = await page.evaluate(async (u) => {
    const r = await fetch(u);
    return { status: r.status, type: r.headers.get('content-type'), bytes: (await r.arrayBuffer()).byteLength };
  }, url);
  if (check.status !== 200 || check.bytes < 1000) throw new Error(`语音文件不可读：${JSON.stringify(check)}`);
  if (errors.length) throw new Error(`页面错误：${errors.join('；')}`);
  console.log(`VOICE_SEND_OK url=${url} duration=${dur}ms audio=${check.type}/${check.bytes}B`);
  await browser.close();
})().catch((e) => { console.error('VOICE_SEND_FAIL', e.stack || e.message); process.exitCode = 1; });
