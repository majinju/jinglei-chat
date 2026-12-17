const { chromium } = require('playwright-core');
const path = require('node:path');
const BASE = process.env.AGENT_TEST_URL || 'https://trimdata.cn:2006';
const OUT = 'F:/workspace/jinglei-chat/test-artifacts/langgraph-approval';
const ROUNDS = 4;
const checks = [];
function check(name, ok) { checks.push({ name, ok }); console.log((ok ? 'PASS ' : 'FAIL ') + name); }
async function login() {
  const res = await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ account: process.env.AGENT_TEST_ACCOUNT || '13900000001', password: process.env.AGENT_TEST_PASSWORD || '123456' }) });
  return (res.headers.get('set-cookie') || '').match(/session=([^;]+)/)[1];
}
(async () => {
  const browser = await chromium.launch({ executablePath: 'C://Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, ignoreHTTPSErrors: true });
  await ctx.addCookies([{ name: 'session', value: await login(), domain: new URL(BASE).hostname, path: '/', secure: true }]);
  const page = await ctx.newPage();
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.locator('#navChat').click();
  for (let i = 0; i < 6; i++) {
    await page.locator('#navContacts').click().catch(() => {});
    if (await page.evaluate(() => !document.getElementById('viewContacts')?.classList.contains('hidden'))) break;
    await page.waitForTimeout(600);
  }
  await page.waitForSelector('.contact-row [data-dm]', { state: 'attached', timeout: 20000 });
  await page.locator('.contact-row', { hasText: '风扇管家' }).first().locator('[data-dm]').click({ force: true });
  await page.waitForSelector('#chatInput:visible', { timeout: 15000 });
  let echoed = 0;
  for (let round = 1; round <= ROUNDS; round++) {
    const seen = await page.evaluate(() => [...document.querySelectorAll('.chat-approval')].map(el => el.dataset.approvalId));
    await page.locator('#chatInput').fill('打开风扇');
    await page.locator('#chatSend').click();
    let id = null;
    try {
      await page.waitForFunction((ids) => [...document.querySelectorAll('.chat-approval')].some(el => !ids.includes(el.dataset.approvalId)), seen, { timeout: 45000 });
      id = await page.evaluate((ids) => [...document.querySelectorAll('.chat-approval')].map(el => el.dataset.approvalId).find(x => !ids.includes(x)), seen);
    } catch {}
    check(`第 ${round} 轮弹出确认卡片`, !!id);
    if (!id) continue;
    const beforeActions = await page.locator('.chat-action', { hasText: '已通过模板' }).count();
    await page.locator(`.chat-approval[data-approval-id="${id}"] [data-approval-decision="approve"]`).click();
    const locked = await page.locator(`.chat-approval[data-approval-id="${id}"] [data-approval-decision]`).count();
    check(`第 ${round} 轮点击后立即锁定按钮`, locked === 0);
    try {
      await page.waitForFunction((n) => [...document.querySelectorAll('.chat-action')].filter(el => el.textContent.includes('已通过模板')).length > n, beforeActions, { timeout: 60000 });
      check(`第 ${round} 轮确认后真实执行`, true);
    } catch { check(`第 ${round} 轮确认后真实执行`, false); }
    await page.waitForTimeout(500);
  }
  const echoedText = await page.locator('.chat-bubble', { hasText: /工具[:：].*待人工确认/ }).count();
  echoed = echoedText;
  check('全程无照抄伪工具文本', echoed === 0);
  await page.screenshot({ path: path.join(OUT, 'echo-multi-round-fixed.png') });
  await browser.close();
  const passed = checks.filter(c => c.ok).length;
  console.log(`RESULT ${passed}/${checks.length}`);
  process.exitCode = passed === checks.length ? 0 : 1;
})().catch(e => { console.error(e); process.exitCode = 1; });
