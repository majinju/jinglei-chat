'use strict';
const { chromium } = require('playwright-core');
const BASE = 'https://trimdata.cn:2006';
const CHROME = 'C://Program Files\\Google\\Chrome\\Application\\chrome.exe';
(async () => {
  let login;
  for (let i = 0; i < 5; i += 1) {
    try {
      login = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ account: '13900000002', password: '123456' }) });
      break;
    } catch (e) {
      if (i === 4) throw e;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  const token = (login.headers.get('set-cookie') || '').match(/session=([^;]+)/)[1];
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addCookies([{ name: 'session', value: token, domain: 'trimdata.cn', path: '/' }]);
  const page = await ctx.newPage();
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.locator('#navChat').click();
  for (let i = 0; i < 5; i += 1) {
    await page.locator('#navContacts').click().catch(() => {});
    const shown = await page.evaluate(() => !document.getElementById('viewContacts')?.classList.contains('hidden'));
    if (shown) break;
    await page.waitForTimeout(800);
  }
  await page.waitForFunction(() => !document.getElementById('viewContacts')?.classList.contains('hidden'), null, { timeout: 10000 });
  await page.waitForSelector('[data-dm]', { state: 'attached', timeout: 15000 });
  await page.waitForTimeout(500);
  await page.locator('.contact-row', { hasText: '风扇管家' }).first().locator('[data-dm]').click({ force: true });
  await page.waitForSelector('#chatInput:visible');
  const before = await page.locator('.chat-action').count();
  // 关键：手打 @名称，完全不点下拉候选
  await page.locator('#chatInput').fill('@风扇管家 打开风扇');
  await page.locator('#chatSend').click();
  await page.waitForFunction((n) => document.querySelectorAll('.chat-action').length > n, before, { timeout: 90000 });
  console.log('TYPE_MENTION_OK', (await page.locator('.chat-action').last().innerText()).trim());
  await browser.close();
})().catch((e) => { console.error('TYPE_MENTION_FAIL', e.message); process.exit(1); });
