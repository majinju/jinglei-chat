'use strict';

/** 线上验收：手打 @智能体 提问知识库，必须出现 knowledge.search 工具回执和引用答案。 */

const { chromium } = require('playwright-core');

const BASE = process.env.AGENT_TEST_URL || process.env.VERIFY_URL || 'https://trimdata.cn:2006';
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const TOKEN = process.env.VERIFY_SESSION || '';
const ACCOUNT = process.env.AGENT_TEST_ACCOUNT || '13900000001';
const PASSWORD = process.env.AGENT_TEST_PASSWORD || '123456';
const AGENT = process.env.AGENT_TEST_AGENT || '风扇管家';
const QUERY = process.env.AGENT_TEST_QUERY || '年假有几天？';

async function login() {
  if (TOKEN) return TOKEN;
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
  // 会话里可能残留历史失败回执（如旧版 "No OpenAI API key was set."），
  // 只认本次新出现的工具回执，避免误把旧消息当成本次证据。
  const beforeActions = await page.locator('.chat-action').allInnerTexts();
  const beforeReplyCount = await page.locator('.chat-msg.theirs .chat-bubble').count();

  // 关键：手打 @名称，不点下拉候选，验证正文兜底路由真实可用。
  await page.locator('#chatInput').fill(`@${AGENT} ${QUERY}`);
  await page.locator('#chatSend').click();
  await page.waitForFunction((n) => document.querySelectorAll('.chat-action').length > n, beforeActions.length, { timeout: 90000 });

  const allActions = await page.locator('.chat-action').allInnerTexts();
  const newAction = allActions.slice(beforeActions.length).map((s) => s.trim())
    .find((s) => s.includes('知识库')) || '';
  if (!newAction) throw new Error(`未出现新的知识库工具回执：${JSON.stringify(allActions.slice(beforeActions.length))}`);
  if (/失败|知识库请求失败|BAD_STATUS/.test(newAction)) throw new Error(`知识库工具回执为失败：${newAction}`);
  const action = newAction;
  await page.waitForFunction((n) => document.querySelectorAll('.chat-msg.theirs .chat-bubble').length > n, beforeReplyCount, { timeout: 90000 });
  const reply = await page.evaluate((n) => {
    const els = Array.from(document.querySelectorAll('.chat-msg.theirs .chat-bubble'))
      .slice(n)
      .filter((el) => !el.querySelector('.chat-action'));
    return (els.map((el) => el.textContent.trim()).find((t) => t.includes('5 天')) || '');
  }, beforeReplyCount);
  if (!reply) throw new Error('本次回复未命中知识库答案（5 天）');
  console.log(`RAG_TOOL_OK ${action}`);
  console.log(`RAG_REPLY_OK ${reply.slice(0, 200)}`);
  await browser.close();
})().catch((e) => { console.error('RAG_CHAT_FAIL', e.stack || e.message); process.exitCode = 1; });
