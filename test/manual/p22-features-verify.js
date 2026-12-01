'use strict';

/** P22 真机验收：MCP 样例记录、思考过程折叠、AI 主动记忆维护 + 规则上限。 */
const { chromium } = require('playwright-core');
const fs = require('node:fs');
const path = require('node:path');

const EDGE = process.env.CHROME_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = process.env.VERIFY_URL || 'https://trimdata.cn:2006';
const TOKEN = process.env.VERIFY_SESSION || 'verify_browser_final';
const AGENT = process.env.AGENT_TEST_AGENT || '风扇管家';
const OUT = path.resolve(__dirname, '../../test-artifacts/p22-features');
fs.mkdirSync(OUT, { recursive: true });

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function cookieCtx(browser, viewport) {
  const ctx = await browser.newContext({ viewport, ignoreHTTPSErrors: true });
  await ctx.addCookies([{ name: 'session', value: TOKEN, domain: new URL(BASE).hostname, path: '/', secure: true }]);
  return ctx;
}

(async () => {
  const browser = await chromium.launch({ executablePath: EDGE, headless: true });
  try {
    const ctx = await cookieCtx(browser, { width: 1440, height: 900 });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', (e) => errs.push(String(e.message)));
    await page.goto(`${BASE}/agent-admin.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1500);

    // 1) MCP 管理页有样例记录、安装依赖按钮可见
    await page.locator('[data-tab="mcp"]').click();
    await page.waitForTimeout(800);
    const mcpRows = await page.locator('#aaMcpBody tr').count();
    const mcpText = await page.locator('#aaMcpBody').innerText();
    check('MCP 页不再为空且有样例记录', mcpRows > 0 && mcpText.includes('MQTT MCP'), mcpText.slice(0, 100));
    const installBtns = await page.locator('#aaMcpBody [data-mcp-install]').count();
    check('MCP 列表有在线安装依赖按钮', installBtns > 0, `${installBtns} 个`);
    await page.screenshot({ path: path.join(OUT, '01-mcp-sample.png') });

    // 2) 智能体已勾选 memory.write 且记忆上限可见
    await page.locator('[data-tab="agents"]').click();
    await page.waitForTimeout(800);
    const memMaxVisible = await page.locator('#aaAgentMemMax').isVisible();
    check('智能体表单有记忆上限配置', memMaxVisible);
    const agents = await (await page.request.get(`${BASE}/api/admin/agents`)).json();
    let bot = (agents.agents || []).find((a) => a.name === AGENT) || (agents.agents || [])[0];
    // 现有智能体是旧版本创建的，演示新能力需管理员先配置（写入即用）。
    const tools = Array.from(new Set([...(bot.tools || []), 'memory.write']));
    await page.request.post(`${BASE}/api/admin/agents`, {
      data: {
        id: bot.id, name: bot.name, description: bot.description, avatarUrl: bot.avatarUrl,
        systemPrompt: bot.systemPrompt, model: bot.model, temperature: bot.temperature,
        maxTokens: bot.maxTokens, tools, welcomeMessage: bot.welcomeMessage,
        memoryRules: { maxCount: 3 }, enabled: bot.enabled,
      },
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1200);
    const agents2 = await (await page.request.get(`${BASE}/api/admin/agents`)).json();
    bot = (agents2.agents || []).find((a) => a.id === bot.id) || bot;
    const hasMemoryTool = (bot?.tools || []).includes('memory.write');
    check('智能体工具白名单含 memory.write', hasMemoryTool, `${bot?.name}: ${JSON.stringify(bot?.tools || [])}`);
    check('智能体记忆上限规则存在', Number(bot?.memoryRules?.maxCount) >= 1, JSON.stringify(bot?.memoryRules || {}));

    // 3) 私聊 @智能体：表达偏好 → 主动写记忆 → 思考折叠块可展开
    const dmPage = await ctx.newPage();
    await dmPage.goto(`${BASE}/index.html`, { waitUntil: 'domcontentloaded' });
    await dmPage.waitForFunction(() => !!window.__voiceClient, { timeout: 25000 });
    await dmPage.locator('#navChat').click();
    for (let i = 0; i < 5; i += 1) {
      await dmPage.locator('#navContacts').click().catch(() => {});
      if (await dmPage.evaluate(() => !document.getElementById('viewContacts')?.classList.contains('hidden'))) break;
      await dmPage.waitForTimeout(700);
    }
    await dmPage.waitForSelector('[data-dm]', { state: 'attached', timeout: 15000 });
    await dmPage.locator('.contact-row', { hasText: AGENT }).first().locator('[data-dm]').click({ force: true });
    await dmPage.waitForSelector('#chatInput:visible');

    // 先清理该用户的旧记忆，避免干扰数量断言
    const beforeMem = await (await page.request.get(`${BASE}/api/memory?agentUserId=${bot.userId}`)).json();
    for (const m of (beforeMem.memories || [])) {
      await page.request.post(`${BASE}/api/memory/delete`, { data: { id: m.id } });
    }

    const beforeActions = await dmPage.locator('.chat-action').count();
    await dmPage.locator('#chatInput').fill(`@${AGENT} 请记住：我最喜欢吃的零食是折耳根，请用记忆工具记下来`);
    await dmPage.locator('#chatSend').click();
    await dmPage.waitForFunction((n) => document.querySelectorAll('.chat-action').length > n, beforeActions, { timeout: 90000 });
    const newActions = (await dmPage.locator('.chat-action').allInnerTexts()).slice(beforeActions).join(' | ');
    check('AI 主动调用记忆工具', /memory\.write|已记住|记忆/.test(newActions), newActions.slice(0, 160));
    await dmPage.waitForTimeout(3000);

    const memAfter = await (await page.request.get(`${BASE}/api/memory?agentUserId=${bot.userId}`)).json();
    const hit = (memAfter.memories || []).find((m) => m.content.includes('折耳根'));
    check('偏好已落库到当前用户记忆', !!hit, JSON.stringify((memAfter.memories || []).map((m) => m.content)).slice(0, 200));

    // 思考折叠块：默认收起，点击展开
    const thinkToggles = dmPage.locator('.chat-think-toggle');
    const thinkCount = await thinkToggles.count();
    check('出现思考过程折叠块', thinkCount > 0, `${thinkCount} 个`);
    if (thinkCount > 0) {
      const first = thinkToggles.first();
      const body = first.locator('xpath=following-sibling::div[contains(@class,"chat-think-body")]');
      const hiddenBefore = await body.evaluate((el) => el.classList.contains('hidden'));
      check('思考块默认收起', hiddenBefore);
      await first.click();
      const hiddenAfter = await body.evaluate((el) => el.classList.contains('hidden'));
      check('点击后思考块展开', !hiddenAfter);
      const thinkText = (await body.innerText()).trim();
      check('思考内容非空', thinkText.length > 0, thinkText.slice(0, 80));
    }
    await dmPage.screenshot({ path: path.join(OUT, '02-think-expanded.png') });
    await dmPage.screenshot({ path: path.join(OUT, '03-chat-memory.png'), fullPage: true });

    check('页面无 JS 报错', errs.length === 0, errs.join(' | ').slice(0, 200));

    // 清理本轮测试记忆
    if (hit) await page.request.post(`${BASE}/api/memory/delete`, { data: { id: hit.id } });
  } finally {
    await browser.close();
    const pass = results.filter((r) => r.ok).length;
    fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ results, pass, total: results.length }, null, 2));
    console.log(`RESULT ${pass}/${results.length}`);
    if (pass !== results.length) process.exitCode = 1;
  }
})().catch((e) => { console.error('P22_VERIFY_FAIL', e.stack || e.message); process.exitCode = 1; });
