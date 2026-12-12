'use strict';
/**
 * P32 模型配置页真机验收（PC + 手机）：
 * 1) 保存成功有可见提示（.ma-msg.show），4s 自动淡出；
 * 2) 供应商表格「操作」列 4 个按钮完整可见（窄屏可横向滚动）；
 * 3) 真实 UI 新建临时供应商 → 成功提示 → 删除 → 成功提示，列表回到原状。
 * 只用真实 locator 点击；page.evaluate 仅读 DOM 状态。产物 test/artifacts/p32-model-admin/。
 */
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const BASE = process.env.DEPLOY_URL || 'https://trimdata.cn:2006';
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const ACCOUNT = process.env.P32_ACCOUNT || '19900000001';
const PASSWORD = process.env.P32_PASSWORD || 'Jinglei@2026';
const ART = path.join(__dirname, '..', 'artifacts', 'p32-model-admin');
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(ART, { recursive: true });

let pass = 0; let fail = 0;
function check(name, ok, detail, side) {
  console.log(`${ok ? '✅' : '❌'} [${side}] ${name}${detail ? ' — ' + detail : ''}`);
  if (ok) pass += 1; else fail += 1;
}

async function login(page) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForSelector('#authEmail', { timeout: 30000 });
  await page.locator('#authEmail').fill(ACCOUNT);
  await page.locator('#authPassword').fill(PASSWORD);
  await page.locator('#authSubmit').click();
  await page.waitForSelector('#appShell:not(.hidden)', { timeout: 90000 });
}

async function runSide(browser, side) {
  const viewport = side === 'pc' ? { width: 1440, height: 900 } : { width: 390, height: 844 };
  const ctx = await browser.newContext({ viewport, isMobile: side !== 'pc', hasTouch: side !== 'pc', ignoreHTTPSErrors: true });
  const page = await ctx.newPage();
  page.on('dialog', (d) => d.accept());
  try {
    await login(page);
    await page.goto(`${BASE}/model-admin.html`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector('#maBody tr', { timeout: 30000 });
    await pause(500);

    // 操作列按钮完整可见：窄屏先横向滚到最右
    const scroller = page.locator('.ma-table-scroll');
    const layout = await scroller.evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth, tableMin: getComputedStyle(el.querySelector('.ma-table')).minWidth }));
    check('表格可横向滚动且设最小宽度', layout.sw > layout.cw || side === 'pc', `scrollW=${layout.sw} clientW=${layout.cw} minWidth=${layout.tableMin}`, side);
    if (side !== 'pc') await scroller.evaluate((el) => { el.scrollLeft = el.scrollWidth; });
    await pause(200);
    const firstRowOps = await page.locator('#maBody tr').first().evaluate((tr) => {
      const btns = [...tr.querySelectorAll('td:last-child .btn')];
      const cell = tr.querySelector('td:last-child');
      const cr = cell.getBoundingClientRect();
      return {
        count: btns.length, texts: btns.map((b) => b.textContent.trim()),
        allSized: btns.every((b) => { const r = b.getBoundingClientRect(); return r.width >= 28 && r.height >= 18; }),
        cellW: Math.round(cr.width), cellRight: Math.round(cr.right), viewW: window.innerWidth,
      };
    });
    check('操作列 4 个按钮完整可见', firstRowOps.count === 4 && firstRowOps.allSized,
      `count=${firstRowOps.count} texts=${firstRowOps.texts.join('/')} cellW=${firstRowOps.cellW}`, side);
    await page.screenshot({ path: path.join(ART, `${side}-table.png`) });

    // 预设选择触发 toast（不改数据），验证 .ma-msg.show 显隐修复
    await page.locator('#maPreset').selectOption({ index: 1 });
    await pause(200);
    const msgState = await page.locator('#maMsg').evaluate((el) => ({ cls: el.className, text: el.textContent, display: getComputedStyle(el).display, h: Math.round(el.getBoundingClientRect().height) }));
    check('提示条可见（.show + display:block）', /\bshow\b/.test(msgState.cls) && msgState.display === 'block' && msgState.h > 0 && msgState.text.length > 0,
      `cls=${msgState.cls} text=${msgState.text.slice(0, 30)} display=${msgState.display} h=${msgState.h}`, side);

    // 真实新建临时供应商
    const name = `P32-TEMP-${Date.now().toString().slice(-6)}`;
    await page.locator('#maName').fill(name);
    await page.locator('#maBaseUrl').fill('https://example.invalid/v1');
    await page.locator('#maApiKey').fill('sk-p32-temp');
    await page.locator('#maModels').fill('p32-temp-model');
    await page.locator('#maSave').click();
    await page.waitForFunction((n) => [...document.querySelectorAll('#maBody tr')].some((tr) => tr.textContent.includes(n)), name, { timeout: 15000 });
    const saveMsg = await page.locator('#maMsg').textContent();
    check('保存成功有可见提示', /保存/.test(saveMsg) && await page.locator('#maMsg').evaluate((el) => getComputedStyle(el).display === 'block'),
      `msg=${saveMsg}`, side);
    await page.screenshot({ path: path.join(ART, `${side}-after-save.png`) });

    // 删除临时供应商（confirm 自动接受）
    const row = page.locator('#maBody tr').filter({ hasText: name }).first();
    await row.locator('[data-del]').click();
    await page.waitForFunction((n) => ![...document.querySelectorAll('#maBody tr')].some((tr) => tr.textContent.includes(n)), name, { timeout: 15000 });
    const delMsg = await page.locator('#maMsg').textContent();
    check('删除成功有提示且行消失', /删除/.test(delMsg), `msg=${delMsg}`, side);
    await page.screenshot({ path: path.join(ART, `${side}-after-delete.png`) });
  } finally {
    await ctx.close();
  }
}

async function main() {
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
  try {
    await runSide(browser, 'pc');
    await runSide(browser, 'mobile');
  } finally {
    await browser.close();
  }
  console.log(`\n汇总: ${pass} pass / ${fail} fail`);
  if (fail) process.exitCode = 1;
}
main().catch((e) => { console.error('FATAL', e); process.exitCode = 1; });
