'use strict';

/**
 * 线上验收：LangGraph 敏感工具（fan.set）必须人工确认后才执行。
 * PC 1440×900 与手机 390×844 双端各跑一次“确认执行”和“取消”。
 * 运行前用 seed-online-agent.js 创建测试账号，结束后 cleanup-online-agent.js 清理。
 */

const { chromium } = require('playwright-core');
const fs = require('node:fs');
const path = require('node:path');

const BASE = process.env.VERIFY_URL || 'https://trimdata.cn:2006';
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const ACCOUNT = process.env.AGENT_TEST_ACCOUNT || '13900000001';
const PASSWORD = process.env.AGENT_TEST_PASSWORD || '123456';
const AGENT = process.env.AGENT_TEST_AGENT || '风扇管家';
const OUT = path.resolve(__dirname, '../../test-artifacts/langgraph-approval');
fs.mkdirSync(OUT, { recursive: true });

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function login() {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account: ACCOUNT, password: PASSWORD }),
  });
  if (!res.ok) throw new Error(`登录失败 ${res.status}: ${await res.text()}`);
  return (res.headers.get('set-cookie') || '').match(/session=([^;]+)/)[1];
}

async function openAgentChat(page) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.locator('#navChat').click();
  for (let i = 0; i < 6; i += 1) {
    await page.locator('#navContacts').click().catch(() => {});
    if (await page.evaluate(() => !document.getElementById('viewContacts')?.classList.contains('hidden'))) break;
    await page.waitForTimeout(600);
  }
  await page.waitForSelector('.contact-row [data-dm]', { state: 'attached', timeout: 20000 });
  await page.locator('.contact-row', { hasText: AGENT }).first().locator('[data-dm]').click({ force: true });
  await page.waitForSelector('#chatInput:visible', { timeout: 15000 });
}

async function waitForApproval(page, previous) {
  await page.waitForFunction(
    (n) => document.querySelectorAll('[data-approval-decision]').length > n,
    previous, { timeout: 90000 },
  );
}

async function sendFanRequest(page, text = '打开风扇') {
  await page.locator('#chatInput').fill(text);
  await page.locator('#chatSend').click();
}

/** 模型偶尔会直接回答“已经开了”，换几种说法重试，确保真的走到敏感工具。 */
async function sendUntilApproval(page, previous) {
  const prompts = ['打开风扇', '风扇好像没反应，请重新启动风扇', '请调用工具把风扇打开'];
  for (const text of prompts) {
    await sendFanRequest(page, text);
    try {
      await page.waitForFunction(
        (n) => document.querySelectorAll('[data-approval-decision]').length > n,
        previous, { timeout: 60000 },
      );
      return text;
    } catch { /* 换一种说法继续 */ }
  }
  throw new Error(`连续 ${prompts.length} 次提问都没有触发风扇工具`);
}

async function runCase(browser, viewport, label) {
  const ctx = await browser.newContext({ viewport, ignoreHTTPSErrors: true });
  await ctx.addCookies([{ name: 'session', value: await login(), domain: new URL(BASE).hostname, path: '/', secure: true }]);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  if (process.env.VERIFY_DEBUG) {
    page.on('response', async (r) => {
      if (r.url().includes('/approvals/') && r.url().includes('/decide')) {
        console.log('DECIDE_RESPONSE', r.status(), (await r.text().catch(() => '')).slice(0, 200));
      }
    });
  }
  await openAgentChat(page);
  await page.waitForTimeout(500);

  // 1) 确认路径：未确认前不得执行风扇工具
  let beforeButtons = await page.locator('[data-approval-decision]').count();
  let beforeExecuted = await page.locator('.chat-action', { hasText: '已通过模板' }).count();
  await sendUntilApproval(page, beforeButtons);
  check(`${label} 出现人工确认卡片`, true);
  check(
    `${label} 未确认前无工具执行回执`,
    await page.locator('.chat-action', { hasText: '已通过模板' }).count() === beforeExecuted,
  );
  const pendingText = await page.locator('.chat-action.pending').last().innerText();
  check(`${label} 卡片状态为等待确认`, /等待人工确认/.test(pendingText), pendingText.slice(0, 80));
  await page.screenshot({ path: path.join(OUT, `${label}-01-pending.png`), fullPage: false });

  await page.locator('.chat-approval [data-approval-decision="approve"]').last().click();
  const locked = await page.evaluate(() => {
    const box = [...document.querySelectorAll('.chat-approval')].find((el) => el.dataset.approvalState);
    return {
      state: box?.dataset.approvalState || '',
      buttons: box?.querySelectorAll('[data-approval-decision]').length ?? -1,
      text: box?.textContent || '',
    };
  });
  check(`${label} 点击确认后立即锁定卡片`, locked.state === 'deciding'
    && locked.buttons === 0 && /正在执行/.test(locked.text), JSON.stringify(locked).slice(0, 120));
  await page.waitForFunction(
    () => [...document.querySelectorAll('.chat-action')].some((el) => el.textContent.includes('已通过模板')),
    null, { timeout: 90000 },
  );
  check(`${label} 确认后出现真实工具回执`, true);
  await page.screenshot({ path: path.join(OUT, `${label}-02-approved.png`), fullPage: false });

  // 刷新后确认卡片不再可点（meta 已回写）
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1800);
  check(`${label} 刷新后无残留待审批按钮`, await page.locator('[data-approval-decision]').count() === 0);

  // 2) 拒绝路径：不得执行风扇工具
  await openAgentChat(page);
  beforeButtons = await page.locator('[data-approval-decision]').count();
  beforeExecuted = await page.locator('.chat-action', { hasText: '已通过模板' }).count();
  await sendUntilApproval(page, beforeButtons);
  await page.locator('.chat-approval [data-approval-decision="reject"]').last().click();
  await page.waitForFunction(
    () => [...document.querySelectorAll('.chat-action')].some((el) => el.textContent.includes('已取消')),
    null, { timeout: 90000 },
  );
  const latest = await page.locator('.chat-action').last().innerText();
  check(`${label} 拒绝后不会执行设备操作`, !/已通过模板/.test(latest), latest.slice(0, 100));
  await page.screenshot({ path: path.join(OUT, `${label}-03-rejected.png`), fullPage: false });
  check(`${label} 无 JS 报错`, errors.length === 0, errors.slice(0, 2).join('; '));
  await ctx.close();
}

(async () => {
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  try {
    if (!process.env.VERIFY_ONLY_MOBILE) await runCase(browser, { width: 1440, height: 900 }, 'pc');
    if (!process.env.VERIFY_ONLY_PC) await runCase(browser, { width: 390, height: 844 }, 'mobile');
  } finally {
    await browser.close();
    fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(results, null, 2));
  }
  const failed = results.filter((r) => !r.ok);
  if (failed.length) throw new Error(`${failed.length} 项失败：${failed.map((f) => f.name).join(', ')}`);
  console.log(`APPROVAL_VERIFY_OK ${results.length}/${results.length}`);
})().catch((err) => { console.error('APPROVAL_VERIFY_FAIL', err.stack || err.message); process.exitCode = 1; });
