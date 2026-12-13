'use strict';

/**
 * P35 生产浏览器验收（PC + 手机，真实点击）：
 *  A. 流程编排「返回」回到上一个完整功能页（智能体管理），不是空白/应用中心。
 *  B. 远程供应商无 API Key 保存被拦截并提示，不静默落库。
 * 凭据只从环境变量注入。产物：test/artifacts/p35-browser-check/。
 */
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const BASE = process.env.DEPLOY_URL || 'https://trimdata.cn:2006';
const ACCOUNT = process.env.P35_ACCOUNT;
const PASSWORD = process.env.P35_PASSWORD;
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const ART = path.join(__dirname, '..', 'artifacts', 'p35-browser-check');
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
fs.mkdirSync(ART, { recursive: true });
if (!ACCOUNT || !PASSWORD) throw new Error('必须注入 P35_ACCOUNT / P35_PASSWORD');

function check(name, ok, detail = '', tag = '') {
  const rec = { name, ok: Boolean(ok), detail: String(detail || '').slice(0, 400), tag };
  results.push(rec);
  console.log(`${ok ? '✅' : '❌'} [${tag}] ${name}${detail ? ` —— ${detail}` : ''}`);
}

async function launch(mobile) {
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
  const ctx = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1, ignoreHTTPSErrors: true,
  });
  const page = await ctx.newPage();
  page.on('dialog', (d) => d.accept().catch(() => {}));
  return { browser, ctx, page };
}

async function login(page) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForSelector('#authEmail', { timeout: 30000 });
  await page.locator('#authEmail').fill(ACCOUNT);
  await page.locator('#authPassword').fill(PASSWORD);
  await page.locator('#authSubmit').click();
  await page.waitForSelector('#appShell:not(.hidden)', { timeout: 60000 });
  await pause(600);
}

async function frameUrl(page) {
  return page.evaluate(() => {
    try { return document.getElementById('appsFrame')?.contentWindow?.location?.href || ''; } catch { return ''; }
  });
}

async function openAgents(page, mobile, tag) {
  await page.locator('#navApps').click();
  await pause(500);
  const grp = page.locator('#appsGroupAdminToggle');
  if (await grp.count() && await grp.isVisible()) { await grp.click(); await pause(400); }
  const agents = page.locator('#appAgents');
  if (await agents.count() && await agents.isVisible()) await agents.click();
  else await page.locator('#appsSwitchAgents:visible').first().click();
  await pause(1800);
  let u = await frameUrl(page);
  check(`${tag}:智能体管理已打开`, /agent-admin\.html/.test(u), u, tag);
  // 手机端 FormHost 把 iframe 搬进子页，需定位到搬移后的 frame
  const frames = page.frames();
  return frames.find((f) => /agent-admin\.html/.test(f.url())) || frames[1];
}

async function checkFlowBack(mobile) {
  const tag = mobile ? 'mobile' : 'pc';
  const s = await launch(mobile);
  try {
    await login(s.page);
    const adminFrame = await openAgents(s.page, mobile, tag);
    if (!adminFrame) throw new Error('未找到智能体管理 iframe');
    // 真实点击流程编排 tab
    await adminFrame.locator('a.aa-tab[href="/flow-admin.html"]').click();
    await pause(1800);
    let u = await frameUrl(s.page);
    check(`${tag}:进入流程编排`, /flow-admin\.html/.test(u), u, tag);

    // 手机端 FormHost 子页覆盖在 appsViewBack 之上，必须点子页返回；PC 点外层返回。
    const subBack = s.page.locator('.form-subpage-back:visible').first();
    if (mobile && await subBack.count()) {
      await subBack.click();
    } else {
      await s.page.locator('#appsViewBack').click();
    }
    await pause(1300);
    u = await frameUrl(s.page);
    check(`${tag}:返回上一个完整功能页(智能体管理)`, /agent-admin\.html/.test(u), `回到 ${u}`, tag);
    check(`${tag}:返回后未落到空白/应用中心`, !/about:blank/.test(u), u, tag);
    await s.page.screenshot({ path: path.join(ART, `${tag}-flow-back.png`) });
  } catch (err) {
    check(`${tag}:fatal`, false, String(err?.message || err).slice(0, 400), tag);
  } finally {
    await s.browser.close();
  }
}

async function checkNoKey(mobile) {
  const tag = mobile ? 'mobile' : 'pc';
  const s = await launch(mobile);
  try {
    // 直接用管理员页（列表与表单都在同一页，真实点击）
    await s.page.goto(`${BASE}/model-admin.html`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await s.page.waitForSelector('#maBody', { timeout: 30000 });
    await pause(800);
    const before = await s.page.locator('#maBody tr[data-id], #maBody tr').count();
    // 选一个需要密钥的预设（智谱），填名称/URL 但密钥留空
    await s.page.locator('#maPreset').selectOption({ index: 1 }).catch(() => {});
    await s.page.locator('#maName').fill(`P35测试无密钥-${mobile ? 'M' : 'P'}-${Date.now()}`);
    await s.page.locator('#maBaseUrl').fill('https://open.bigmodel.cn/api/paas/v4');
    await s.page.locator('#maModels').fill('glm-5.3-flash');
    await s.page.locator('#maApiKey').fill('');
    await s.page.locator('#maSave').click();
    await pause(900);
    const msg = (await s.page.locator('#maMsg').textContent() || '').trim();
    check(`${tag}:无密钥保存被拦截提示`, /必须填写 API Key/.test(msg), msg, tag);
    const after = await s.page.locator('#maBody tr[data-id], #maBody tr').count();
    check(`${tag}:无密钥未静默落库`, after <= before, `before=${before} after=${after}`, tag);
    await s.page.screenshot({ path: path.join(ART, `${tag}-nokey.png`) });
  } catch (err) {
    check(`${tag}:nokey-fatal`, false, String(err?.message || err).slice(0, 400), tag);
  } finally {
    await s.browser.close();
  }
}

(async () => {
  for (const mobile of [false, true]) {
    await checkFlowBack(mobile);
    await checkNoKey(mobile);
  }
  const failed = results.filter((r) => !r.ok);
  fs.writeFileSync(path.join(ART, 'results.json'), JSON.stringify(results, null, 2));
  console.log(`\n合计 ${results.length} 项：通过 ${results.length - failed.length}，失败 ${failed.length}`);
  if (failed.length) process.exitCode = 1;
})().catch((e) => { console.error('FATAL', e); process.exitCode = 1; });
