'use strict';

/** MCP 浏览器弹窗认证真机验收：PC + 手机两端打开认证页、登录、回调、MCP 侧拿到身份。 */
const { chromium } = require('playwright-core');
const fs = require('node:fs');
const path = require('node:path');
const { createHttpMcpServer } = require('../../integrations/mcp/http-server');

const EDGE = process.env.CHROME_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = process.env.JINGLEI_BASE_URL || 'https://trimdata.cn:2006';
const ACCOUNT = process.env.AGENT_TEST_PHONE || '13900000001';
const PASSWORD = process.env.AGENT_TEST_PASSWORD || '123456';
const OUT = path.resolve(__dirname, '../../test-artifacts/mcp-browser-auth');
fs.mkdirSync(OUT, { recursive: true });

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function rpc(base, headers, msg) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
    body: JSON.stringify(msg),
  });
  return { headers: res.headers, body: await res.json() };
}

async function runCase(browser, viewport, label, mcp) {
  const ctx = await browser.newContext({ viewport, ignoreHTTPSErrors: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  const init = await rpc(mcp.base, {}, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  const sessionHeader = { 'Mcp-Session-Id': init.headers.get('mcp-session-id') };
  const started = await rpc(mcp.base, sessionHeader, {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'jinglei_auth_start', arguments: {} },
  });
  const challenge = JSON.parse(started.body.result.content[0].text);

  await page.goto(challenge.authUrl, { waitUntil: 'domcontentloaded' });
  await page.locator('#account').fill(ACCOUNT);
  await page.locator('#password').fill(PASSWORD);
  await page.locator('#submit').click();
  try {
    await page.waitForSelector('.msg.ok', { timeout: 30000 });
  } catch (err) {
    const detail = await page.locator('#msg').textContent().catch(() => '');
    await page.screenshot({ path: path.join(OUT, `${label}-auth-failed.png`), fullPage: true });
    throw new Error(`${label} 认证页未成功：${detail || err.message}`);
  }
  const successText = await page.locator('.msg.ok').textContent();
  check(`${label} 浏览器页显示认证成功`, /认证成功/.test(successText || ''));
  check(`${label} 认证页无横向溢出`, await page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth + 2,
  ));
  await page.screenshot({ path: path.join(OUT, `${label}-auth-success.png`), fullPage: true });

  const waited = await rpc(mcp.base, sessionHeader, {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'jinglei_auth_wait', arguments: { state: challenge.state } },
  });
  const auth = JSON.parse(waited.body.result.content[0].text);
  check(`${label} MCP 侧拿到已认证用户`, auth.authenticated === true && auth.user?.id > 0,
    JSON.stringify(auth.user || {}));
  check(`${label} 无 JS 报错`, errors.length === 0, errors.join(' | '));
  await ctx.close();
}

(async () => {
  // 固定端口，保证 authUrl 里的地址与实际监听地址一致（随机端口要先启动才能知道）。
  const port = Number(process.env.MCP_TEST_PORT) || 3017;
  const base = `http://127.0.0.1:${port}`;
  const instance = createHttpMcpServer({ port, host: '127.0.0.1', publicBaseUrl: base });
  await instance.start();
  const mcp = { base, instance };
  const browser = await chromium.launch({ executablePath: EDGE, headless: true });
  try {
    await runCase(browser, { width: 1440, height: 900 }, 'pc', mcp);
    await runCase(browser, { width: 390, height: 844 }, 'mobile', mcp);
  } finally {
    await browser.close();
    await instance.close();
  }
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(results, null, 2));
  const failed = results.filter((r) => !r.ok);
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) process.exitCode = 1;
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
