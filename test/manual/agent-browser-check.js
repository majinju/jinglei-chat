'use strict';

/** 手动真机验收：PC + 手机浏览器验证 @智能体、聊天回复、布局。 */

const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const BASE = process.env.AGENT_TEST_URL || 'http://127.0.0.1:3100';
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const ARTIFACTS = path.join(__dirname, '..', 'artifacts');

async function login() {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account: process.env.AGENT_TEST_ACCOUNT || '13900000001', password: process.env.AGENT_TEST_PASSWORD || '123456' }),
  });
  if (!res.ok) throw new Error(`登录失败 ${res.status}: ${await res.text()}`);
  const cookie = res.headers.get('set-cookie') || '';
  const token = (cookie.match(/session=([^;]+)/) || [])[1];
  if (!token) throw new Error('登录响应缺少 session Cookie');
  return token;
}

async function checkPage(browser, token, { name, viewport, isMobile }) {
  fs.mkdirSync(ARTIFACTS, { recursive: true });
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
  // 线上页面加载较慢，导航绑定可能晚于首次点击；等视图真正切过去，必要时重试。
  const contactsShown = () => page.waitForFunction(
    () => !document.getElementById('viewContacts')?.classList.contains('hidden'),
    null, { timeout: 6000 },
  );
  await contactsShown().catch(async () => {
    await page.locator('#navContacts').click();
    await contactsShown();
  });
  await page.waitForTimeout(300);
  const diag = await page.evaluate(() => ({
    view: document.getElementById('viewContacts')?.className,
    visible: [...document.querySelectorAll('.listpage')].filter((e) => !e.classList.contains('hidden')).map((e) => e.id),
    rows: document.querySelectorAll('.contact-row').length,
    dm: document.querySelectorAll('[data-dm]').length,
  }));
  console.log(`[diag-${name}]`, JSON.stringify(diag), 'errors=', JSON.stringify(errors.slice(0, 3)));
  await page.waitForSelector('[data-dm]', { state: 'attached', timeout: 15000 });
  const agentRow = page.locator('.contact-row', { hasText: '风扇管家' }).first();
  if (await agentRow.count() !== 1) throw new Error(`${name}: 通讯录里找不到风扇管家`);
  await agentRow.locator('[data-dm]').click({ force: true });
  await page.waitForSelector('#chatInput:visible', { timeout: 10000 });

  const input = page.locator('#chatInput');
  await input.fill('@风');
  await input.dispatchEvent('input');
  await page.waitForSelector('#agentMention:not(.hidden)', { timeout: 5000 });
  const mentionText = await page.locator('#agentMention').innerText();
  if (!mentionText.includes('风扇管家')) throw new Error(`${name}: @ 候选里没有风扇管家：${mentionText}`);
  await page.locator('#agentMention [data-agent-id]').first().click();
  const filled = await input.inputValue();
  if (!filled.includes('@风扇管家')) throw new Error(`${name}: 选中后输入框没有 @名称：${filled}`);

  await input.fill(`${filled}打开风扇`);
  // 只认本轮新增的消息，避免历史会话里的旧回执造成假绿。
  const actionsBefore = await page.locator('.chat-action').count();
  const bubblesBefore = await page.locator('#chatLog .chat-msg').count();
  await page.locator('#chatSend').click();
  let actionText = '';
  try {
    // 真正的成功证据是工具执行回执消息，不能用模型自由文本里的“已打开”蒙混过关。
    await page.waitForFunction(
      (before) => document.querySelectorAll('.chat-action').length > before,
      actionsBefore,
      { timeout: 90000 },
    );
    actionText = (await page.locator('.chat-action').last().innerText()).trim();
    if (!/启动指令|启动风扇|工具已执行/.test(actionText)) {
      throw new Error(`${name}: 工具回执内容异常：${actionText}`);
    }
    const fresh = await page.locator('#chatLog .chat-msg').evaluateAll(
      (nodes, before) => nodes.slice(before).map((n) => n.innerText || ''),
      bubblesBefore,
    );
    const freshText = fresh.join('\n');
    if (freshText.includes('<tool_call>')) throw new Error(`${name}: 本轮回复暴露了内部工具协议`);
    if (/暂时无法回复/.test(freshText)) throw new Error(`${name}: 本轮回复是兜底文案，模型调用可能失败`);
  } catch (err) {
    const text = await page.locator('#chatLog').innerText().catch(() => '');
    console.error(`[${name}] 等待回复超时，聊天内容：`, text.slice(-800));
    console.error(`[${name}] 页面错误：`, errors.slice(0, 5));
    await page.screenshot({ path: path.join(ARTIFACTS, `agent-${name}-timeout.png`) }).catch(() => {});
    throw err;
  }

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  await page.screenshot({ path: path.join(ARTIFACTS, `agent-${name}.png`), fullPage: false });
  await context.close();
  return { name, overflow, errors, actionText, logTail: (await page.locator('#chatLog').innerText().catch(() => '')).slice(-200) };
}

(async () => {
  if (!fs.existsSync(CHROME)) throw new Error(`找不到 Chrome: ${CHROME}`);
  // 本地测试库可清空历史，避免模型模仿旧消息里的“已打开”文本而不调用工具。
  // 仅在显式开启时执行，线上验收绝不能删用户数据。
  if (process.env.AGENT_TEST_CLEAN === '1') {
    const { createDb, initDatabase, closeDb } = require('../../lib/db');
    const { loadConfig } = require('../../lib/config');
    const cfg = loadConfig();
    const db = await createDb({ dataDir: cfg.data.dir, filename: cfg.data.filename, codeIntervalMs: cfg.auth?.codeIntervalMs });
    await initDatabase(db, cfg);
    await db.prepare('DELETE FROM messages WHERE conv_id LIKE ?').run('dm:%:4');
    await closeDb(db);
    console.log('[cleanup] 已清理本地智能体会话历史');
  }
  const token = await login();
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
  const results = [];
  for (const cfg of [
    { name: 'pc', viewport: { width: 1280, height: 800 }, isMobile: false },
    { name: 'mobile', viewport: { width: 390, height: 844 }, isMobile: true },
  ]) {
    results.push(await checkPage(browser, token, cfg));
  }
  await browser.close();
  for (const r of results) {
    console.log(`[${r.name}] 横向溢出=${r.overflow}px 页面错误=${r.errors.length} 工具回执=${r.actionText.replace(/\s+/g, ' ').slice(0, 90)}`);
    if (r.errors.length) console.log('  错误:', r.errors.slice(0, 3).join(' | '));
    if (r.overflow > 2) throw new Error(`${r.name} 端布局溢出 ${r.overflow}px`);
  }
  console.log('PC + 手机双端智能体验收通过');
})().catch((err) => { console.error('验收失败:', err.stack || err.message); process.exit(1); });
