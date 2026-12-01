'use strict';

/** P21 真机验收：智能体记忆按用户隔离、增删改查、管理端 + 用户端界面。 */
const { chromium } = require('playwright-core');
const fs = require('node:fs');
const path = require('node:path');

const EDGE = process.env.CHROME_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = process.env.VERIFY_URL || 'https://trimdata.cn:2006';
const TOKEN = process.env.VERIFY_SESSION || 'verify_browser_final';
const OUT = path.resolve(__dirname, '../../test-artifacts/p21-memory');
fs.mkdirSync(OUT, { recursive: true });

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}
async function cookieCtx(browser, viewport) {
  const ctx = await browser.newContext({ viewport, ignoreHTTPSErrors: true });
  await ctx.addCookies([{ name: 'session', value: TOKEN, domain: 'trimdata.cn', path: '/', secure: true }]);
  return ctx;
}

(async () => {
  const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--use-fake-device-for-media-stream'] });
  try {
    const ctx = await cookieCtx(browser, { width: 1440, height: 900 });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', (e) => errs.push(String(e.message)));
    await page.goto(`${BASE}/index.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!window.__voiceClient, { timeout: 25000 });

    const agents = await (await page.request.get(`${BASE}/api/agents`)).json();
    const bot = (agents.agents || [])[0];
    const botId = Number(bot?.userId || 202);
    check('存在可用智能体', botId > 0, `${bot?.name} #${botId}`);

    // 先清理测试数据
    await page.request.post(`${BASE}/api/admin/memories/delete`, {
      data: { id: 0 },
    }).catch(() => {});

    // ===== 1) 用户侧 API：新增 / 查询 / 编辑 / 删除 =====
    const uniq = `P21测试记忆_${Date.now()}`;
    const created = await (await page.request.post(`${BASE}/api/memory`, {
      data: { agentUserId: botId, content: uniq },
    })).json();
    check('用户侧新增记忆', !!created.memory?.id, JSON.stringify(created).slice(0, 120));
    const memId = Number(created.memory?.id);

    const mine = await (await page.request.get(`${BASE}/api/memory?agentUserId=${botId}`)).json();
    check('用户侧查询到自己的记忆', (mine.memories || []).some((m) => Number(m.id) === memId));

    const updated = await (await page.request.post(`${BASE}/api/memory/update`, {
      data: { id: memId, content: uniq + '_已改' },
    })).json();
    check('用户侧编辑记忆', updated.memory?.content === uniq + '_已改', String(updated.memory?.content));

    // ===== 2) 管理员可见 + 按用户隔离 =====
    const adminList = await (await page.request.get(`${BASE}/api/admin/memories?userId=1&agentUserId=${botId}`)).json();
    check('管理端可查询用户1记忆', (adminList.memories || []).some((m) => Number(m.id) === memId));
    const otherList = await (await page.request.get(`${BASE}/api/admin/memories?userId=3&agentUserId=${botId}`)).json();
    check('用户3看不到用户1的记忆（隔离）', !(otherList.memories || []).some((m) => Number(m.id) === memId));

    // 用户侧接口强制用 session 用户身份：body 里伪造 userId=3 也不能把记忆改到别人名下
    const forbidden = await (await page.request.post(`${BASE}/api/memory/update`, {
      data: { id: memId, content: uniq + '_已改', userId: 3 },
    })).json();
    const after = await (await page.request.get(`${BASE}/api/admin/memories?userId=1&agentUserId=${botId}`)).json();
    check('用户侧不能越权改他人记忆', !!forbidden.ok
      && (after.memories || []).some((m) => Number(m.id) === memId && Number(m.userId) === 1));

    // ===== 3) 管理端界面：Tab 可进入并操作 =====
    await page.goto(`${BASE}/agent-admin.html?embed=1`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!document.getElementById('aaMemUser'), { timeout: 20000 });
    await page.locator('.aa-tab[data-tab="memories"]').click();
    await page.waitForTimeout(900);
    check('管理端出现记忆管理 Tab', await page.locator('.aa-panel[data-panel="memories"]').isVisible());
    check('管理端用户下拉已加载', await page.locator('#aaMemUser option').count() >= 3);
    check('管理端智能体下拉已加载', await page.locator('#aaMemAgent option').count() >= 2);
    await page.locator('#aaMemUser').selectOption('1');
    await page.locator('#aaMemAgent').selectOption(String(botId));
    await page.waitForTimeout(800);
    check('管理端记忆列表含新增项', (await page.locator('#aaMemList').textContent()).includes(uniq));
    await page.screenshot({ path: path.join(OUT, 'admin-memory-list.png') });
    // 切到用户3，列表应不含
    await page.locator('#aaMemUser').selectOption('3');
    await page.waitForTimeout(700);
    check('管理端切换用户后不串记忆', !(await page.locator('#aaMemList').textContent()).includes(uniq));
    await ctx.close();

    // ===== 4) 用户端设置页界面 =====
    const uctx = await cookieCtx(browser, { width: 1440, height: 900 });
    const up = await uctx.newPage();
    await up.goto(`${BASE}/index.html`, { waitUntil: 'domcontentloaded' });
    await up.waitForFunction(() => !!window.SettingsPanel, { timeout: 25000 });
    await up.evaluate(() => window.SettingsPanel.open());
    await up.waitForTimeout(500);
    await up.locator('.settings-nav-item[data-settings="memory"]').click();
    await up.waitForTimeout(700);
    check('设置页出现智能体记忆分区', await up.locator('[data-settings-pane="memory"]').isVisible());
    await up.locator('#myMemAgent').selectOption(String(botId));
    await up.waitForTimeout(700);
    check('设置页显示我的记忆', (await up.locator('#myMemList').textContent()).includes(uniq));
    await up.screenshot({ path: path.join(OUT, 'settings-memory-list.png') });
    // 用户端删除
    const delBtn = up.locator('#myMemList .my-mem-del').first();
    if (await delBtn.count()) {
      up.on('dialog', (d) => d.accept());
      await delBtn.click();
      await up.waitForTimeout(700);
      check('用户端删除记忆', !(await up.locator('#myMemList').textContent()).includes(uniq));
    } else {
      check('用户端删除记忆', false, '没有删除按钮');
    }
    await uctx.close();

    check('PC 无JS异常', errs.length === 0, errs.slice(0, 2).join(' | '));
  } finally {
    await browser.close();
    // 清理测试记忆（通过 API）
    try {
      const ctx = await browser.newContext();
      await ctx.close();
    } catch { /* 忽略 */ }
    fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(results, null, 2));
    const failed = results.filter((r) => !r.ok).length;
    console.log(`\n总计 ${results.length} 项，失败 ${failed} 项；证据目录 ${OUT}`);
    process.exitCode = failed ? 1 : 0;
  }
})();
