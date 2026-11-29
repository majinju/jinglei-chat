'use strict';

/** 线上知识库验收：管理员可见性、RAG 接口、文档检索、应用中心路由。 */

const { chromium } = require('playwright-core');

const BASE = process.env.AGENT_TEST_URL || 'https://trimdata.cn:2006';
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const ACCOUNT = process.env.AGENT_TEST_ACCOUNT || '13900000002';
const PASSWORD = process.env.AGENT_TEST_PASSWORD || '123456';
const QUERY = process.env.KNOWLEDGE_TEST_QUERY || '年假有几天？';

async function login() {
  let res;
  for (let i = 0; i < 5; i += 1) {
    try {
      res = await fetch(`${BASE}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account: ACCOUNT, password: PASSWORD }),
      });
      break;
    } catch (e) {
      if (i === 4) throw e;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  if (!res.ok) throw new Error(`登录失败 ${res.status}: ${await res.text()}`);
  const token = (res.headers.get('set-cookie') || '').match(/session=([^;]+)/)?.[1];
  if (!token) throw new Error('登录响应缺少 session Cookie');
  return token;
}

async function api(path, token, body) {
  const res = await fetch(`${BASE}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Cookie: `session=${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${path} 失败 ${res.status}: ${JSON.stringify(data)}`);
  return data;
}

(async () => {
  const token = process.env.AGENT_TEST_SESSION || await login();
  const cfg = await api('/api/duty/config', token);
  if (!cfg.admin) throw new Error(`验收账号 ${ACCOUNT} 不是管理员，无法验证管理页`);
  console.log(process.env.AGENT_TEST_SESSION ? '管理员会话✓' : '管理员登录✓');

  const pageRes = await fetch(`${BASE}/knowledge-admin.html`, { headers: { Cookie: `session=${token}` } });
  const pageHtml = await pageRes.text();
  if (pageRes.status !== 200 || !pageHtml.includes('id="kaStatus"')) {
    throw new Error(`知识库页面不可访问 ${pageRes.status}`);
  }
  console.log('知识库页面 HTTP 200✓');

  const knowledge = await api('/api/admin/knowledge', token);
  if (!knowledge.configured) throw new Error('后端未检测到 RAG 配置');
  console.log(`RAG 已连接✓ 工作区=${knowledge.workspace} 工作区数=${knowledge.workspaces?.length || 0} 文档数=${knowledge.documents?.length || 0}`);

  const answer = await api('/api/admin/knowledge/query', token, { query: QUERY });
  if (!String(answer.answer || '').includes('5')) throw new Error(`检索结果异常：${JSON.stringify(answer)}`);
  console.log(`检索成功✓ Q=${QUERY} A=${String(answer.answer).slice(0, 120)} sources=${answer.sources?.length || 0}`);

  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  await ctx.addCookies([{ name: 'session', value: token, domain: new URL(BASE).hostname, path: '/' }]);
  const page = await ctx.newPage();
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  const browserCfg = await page.evaluate(async () => {
    const r = await fetch('/api/duty/config', { credentials: 'same-origin' });
    return r.ok ? r.json() : { admin: false, status: r.status };
  });
  if (!browserCfg.admin) throw new Error(`浏览器会话不是管理员：${JSON.stringify(browserCfg)}`);
  await page.locator('#navApps').click();
  await page.waitForSelector('#appAgents:not(.hidden)', { timeout: 20000 });
  await page.locator('#appAgents').click();
  await page.waitForFunction(() => document.getElementById('appsViewTitle')?.textContent === '智能体管理', null, { timeout: 10000 });
  const agentSrc = await page.locator('#appsFrame').getAttribute('src');
  if (!agentSrc || !agentSrc.includes('agent-admin.html')) throw new Error(`智能体管理路由错误：${agentSrc}`);
  console.log(`智能体管理路由✓ ${agentSrc}`);

  await page.waitForSelector('#appKnowledge:not(.hidden)', { timeout: 20000 });
  await page.locator('#appKnowledge').click();
  await page.waitForFunction(() => document.getElementById('appsViewTitle')?.textContent === '知识库', null, { timeout: 10000 });
  const frameSrc = await page.locator('#appsFrame').getAttribute('src');
  if (!frameSrc || !frameSrc.includes('knowledge-admin.html')) throw new Error(`应用中心路由错误：${frameSrc}`);
  await page.waitForFunction(() => {
    const doc = document.getElementById('appsFrame')?.contentDocument;
    return /已连接|未配置/.test(doc?.getElementById('kaStatus')?.textContent || '');
  }, null, { timeout: 20000 });
  const frame = page.frameLocator('#appsFrame');
  const status = await frame.locator('#kaStatus').innerText();
  if (!status.includes('已连接')) throw new Error(`知识库 iframe 状态异常：${status}`);
  await frame.locator('#kaQuery').fill(QUERY);
  await frame.locator('#kaAsk').click();
  await page.waitForFunction(() => {
    const doc = document.getElementById('appsFrame')?.contentDocument;
    return doc?.getElementById('kaAnswer')?.textContent.includes('5');
  }, null, { timeout: 30000 });
  console.log(`应用中心路由✓ ${frameSrc} | ${status}`);
  console.log('线上知识库验收全部通过');
  await browser.close();
})().catch((e) => { console.error('线上知识库验收失败:', e.stack || e.message); process.exitCode = 1; });
