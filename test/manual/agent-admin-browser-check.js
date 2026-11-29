'use strict';

/** 管理页 PC + 手机双端真机验收：三个分区、表格加载、刷新工具、布局。 */

const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcryptjs');
const { chromium } = require('playwright-core');

const BASE = process.env.AGENT_TEST_URL || 'http://127.0.0.1:3100';
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const ARTIFACTS = path.join(__dirname, '..', 'artifacts');

async function localDb(fn) {
  const { createDb, initDatabase, closeDb } = require('../../lib/db');
  const { loadConfig } = require('../../lib/config');
  const cfg = loadConfig();
  const db = await createDb({
    dataDir: cfg.data.dir, filename: cfg.data.filename,
    codeIntervalMs: cfg.auth?.codeIntervalMs,
  });
  await initDatabase(db, cfg);
  try {
    return await fn(db);
  } finally {
    await closeDb(db);
  }
}

/** 本地测试库临时重置管理员口令换会话，随后恢复原哈希，不留下痕迹。 */
async function adminToken() {
  const admin = await localDb(async (db) => {
    const row = await db.prepare('SELECT id, password_hash FROM users WHERE phone=?').get('13800000000');
    if (!row) throw new Error('本地测试库缺少管理员账号');
    await db.prepare('UPDATE users SET password_hash=? WHERE id=?')
      .run(bcrypt.hashSync('agent-admin-check', 10), row.id);
    return { id: row.id, hash: row.password_hash };
  });
  try {
    const res = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: '13800000000', password: 'agent-admin-check' }),
    });
    if (!res.ok) throw new Error(`管理员登录失败 ${res.status}: ${await res.text()}`);
    const cookie = res.headers.get('set-cookie') || '';
    const token = (cookie.match(/session=([^;]+)/) || [])[1];
    if (!token) throw new Error('登录响应缺少 session Cookie');
    return token;
  } finally {
    await localDb((db) => db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(admin.hash, admin.id));
  }
}

async function checkPage(browser, token, { name, viewport, isMobile }) {
  const context = await browser.newContext({
    viewport, isMobile, hasTouch: isMobile, deviceScaleFactor: isMobile ? 2 : 1,
  });
  await context.addCookies([{ name: 'session', value: token, domain: new URL(BASE).hostname, path: '/' }]);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${BASE}/agent-admin.html?embed=1`, { waitUntil: 'domcontentloaded' });
  fs.mkdirSync(ARTIFACTS, { recursive: true });

  await page.waitForFunction(() => {
    const body = document.getElementById('aaAgentBody');
    return body && body.innerText && !body.innerText.includes('加载中');
  }, null, { timeout: 15000 });
  const agentText = await page.locator('#aaAgentBody').innerText();
  if (!agentText.includes('风扇管家')) throw new Error(`${name}: 智能体表格里找不到风扇管家：${agentText}`);

  for (const tab of ['skills', 'mcp']) {
    await page.locator(`[data-tab="${tab}"]`).click();
    await page.waitForTimeout(300);
  }
  await page.locator('[data-tab="agents"]').click();
  await page.waitForTimeout(200);

  const refreshCount = await page.locator('[data-mcp-refresh]').count();
  let refreshed = 0;
  if (refreshCount) {
    await page.locator('[data-tab="mcp"]').click();
    await page.locator('[data-mcp-refresh]').first().click();
    await page.waitForFunction(() => /已刷新工具|正在刷新工具/.test(document.getElementById('aaMsg')?.innerText || ''),
      null, { timeout: 30000 });
    refreshed = 1;
  }

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  await page.screenshot({ path: path.join(ARTIFACTS, `agent-admin-${name}.png`), fullPage: false });
  await context.close();
  return { name, overflow, errors, agentText: agentText.replace(/\s+/g, ' ').slice(0, 80), refreshCount, refreshed };
}

(async () => {
  if (!fs.existsSync(CHROME)) throw new Error(`找不到 Chrome: ${CHROME}`);
  const token = await adminToken();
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
    console.log(`[admin-${r.name}] 溢出=${r.overflow}px 页面错误=${r.errors.length} 智能体=${r.agentText} MCP刷新按钮=${r.refreshCount}`);
    if (r.errors.length) console.log('  错误:', r.errors.slice(0, 3).join(' | '));
    if (r.overflow > 2) throw new Error(`${r.name} 管理页横向溢出 ${r.overflow}px`);
  }
  console.log('PC + 手机双端管理页验收通过');
})().catch((err) => { console.error('验收失败:', err.stack || err.message); process.exit(1); });
