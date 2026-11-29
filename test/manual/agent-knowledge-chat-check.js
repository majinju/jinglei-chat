'use strict';

/** 线上验收：手打 @智能体 提问知识库，必须出现 knowledge.search 工具回执和引用答案。 */

const { chromium } = require('playwright-core');

const BASE = process.env.AGENT_TEST_URL || 'https://trimdata.cn:2006';
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const ACCOUNT = process.env.AGENT_TEST_ACCOUNT || '13900000001';
const PASSWORD = process.env.AGENT_TEST_PASSWORD || '123456';
const AGENT = process.env.AGENT_TEST_AGENT || '风扇管家';
const QUERY = process.env.AGENT_TEST_QUERY || '年假有几天？';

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
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addCookies([{ name: 'session', value: token, domain: new URL(BASE).hostname, path: '/' }]);
  const page = await ctx.newPage();
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.locator('#navChat').click();
  for (let i = 0; i < 5; i += 1) {
    await page.locator('#navContacts').click().catch(() => {});
    if (await page.evaluate(() => !document.getElementById('viewContacts')?.classList.contains('hidden'))) break;
    await page.waitForTimeout(700);
  }
  await page.waitForSelector('[data-dm]', { state: 'attached', timeout: 15000 });
  await page.locator('.contact-row', { hasText: AGENT }).first().locator('[data-dm]').click({ force: true });
  await page.waitForSelector('#chatInput:visible');
  const before = await page.locator('.chat-action').count();

  // 关键：手打 @名称，不点下拉候选，验证正文兜底路由真实可用。
  await page.locator('#chatInput').fill(`@${AGENT} ${QUERY}`);
  await page.locator('#chatSend').click();
  await page.waitForFunction((n) => document.querySelectorAll('.chat-action').length > n, before, { timeout: 90000 });

  const action = (await page.locator('.chat-action').last().innerText()).trim();
  if (!action.includes('知识库')) throw new Error(`未出现知识库工具回执：${action}`);
  await page.waitForFunction(() => Array.from(document.querySelectorAll('.chat-msg.theirs .chat-bubble'))
    .some((el) => !el.querySelector('.chat-action') && el.textContent.includes('5 天')), null, { timeout: 90000 });
  const reply = await page.evaluate(() => {
    const els = Array.from(document.querySelectorAll('.chat-msg.theirs .chat-bubble'))
      .filter((el) => !el.querySelector('.chat-action') && el.textContent.includes('5 天'));
    return els[els.length - 1]?.textContent.trim() || '';
  });
  console.log(`RAG_TOOL_OK ${action}`);
  console.log(`RAG_REPLY_OK ${reply.slice(0, 200)}`);
  await browser.close();
})().catch((e) => { console.error('RAG_CHAT_FAIL', e.stack || e.message); process.exitCode = 1; });
