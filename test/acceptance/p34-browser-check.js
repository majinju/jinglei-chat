'use strict';

/**
 * P34 生产浏览器验收（PC + 手机，真实点击）：
 *  1. 智能体控制台知识库/模型配置在当前页分区切换：URL 不变、无 iframe、无返回跳转链接。
 *  2. 编辑供应商字段/预设回显：编辑态选预设不得覆盖已保存字段与密钥掩码；预设下拉自动命中。
 *  3. 从接口拉取模型：真实点击后返回官方模型并渲染标签。
 *  4. AI 语音通话：voice-turn 无 LLM_FALLBACK、回复不是兜底文案。
 * 凭据只从环境变量注入，脚本内不得写口令。产物：test/artifacts/p34-browser-check/。
 */
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const BASE = process.env.DEPLOY_URL || 'https://trimdata.cn:2006';
const ACCOUNT = process.env.P34_ACCOUNT;
const PASSWORD = process.env.P34_PASSWORD;
const VOICE_ACCOUNT = process.env.P34_VOICE_ACCOUNT || ACCOUNT;
const VOICE_PASSWORD = process.env.P34_VOICE_PASSWORD || PASSWORD;
const AGENT_ID = Number(process.env.P34_AGENT_ID || 202);
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const ART = path.join(__dirname, '..', 'artifacts', 'p34-browser-check');
const MIC = path.join(__dirname, '..', 'artifacts', 'p29-fix-deployed', process.env.P34_MIC || 'mic-v5.wav');
const FALLBACKS = ['抱歉，我暂时无法回复，请稍后再试。', '智能体暂时无法回复', '刚才没听清，请再说一遍。'];
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
fs.mkdirSync(ART, { recursive: true });
if (!VOICE_ACCOUNT || !VOICE_PASSWORD || (process.env.P34_ONLY !== 'voice' && (!ACCOUNT || !PASSWORD))) {
  throw new Error('必须注入验收账号口令环境变量（管理端用 P34_ACCOUNT/P34_PASSWORD，语音用 P34_VOICE_*）');
}

function check(name, ok, detail = '', tag = '') {
  const rec = { name, ok: Boolean(ok), detail: String(detail || '').slice(0, 500), tag };
  results.push(rec);
  console.log(`${ok ? '✅' : '❌'} [${tag || 'common'}] ${name}${detail ? ` —— ${detail}` : ''}`);
}

async function launch(mobile) {
  const args = ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
    '--autoplay-policy=no-user-gesture-required', `--use-file-for-fake-audio-capture=${MIC.replace(/\\/g, '/')}`];
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args });
  const ctx = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1, ignoreHTTPSErrors: true,
  });
  const page = await ctx.newPage();
  const turns = [];
  page.on('response', async (r) => {
    if (!r.url().includes('/api/agents/voice-turn')) return;
    let body = null; try { body = await r.json(); } catch { body = {}; }
    turns.push({ status: r.status(), body });
  });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message || e)));
  page.on('dialog', (d) => d.accept().catch(() => {}));
  return { browser, ctx, page, turns, errors };
}

async function login(page, account = ACCOUNT, password = PASSWORD) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForSelector('#authEmail', { timeout: 30000 });
  await page.locator('#authEmail').fill(account);
  await page.locator('#authPassword').fill(password);
  await page.locator('#authSubmit').click();
  await page.waitForSelector('#appShell:not(.hidden)', { timeout: 90000 });
  await pause(500);
}

async function checkConsoleTabs(s, mobile) {
  const tag = `console-${mobile ? 'mobile' : 'pc'}`;
  await s.page.goto(`${BASE}/agent-admin.html`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await s.page.waitForSelector('#appShell:not(.hidden)', { timeout: 30000 });

  await s.page.locator('.aa-tab[data-tab="models"]').click();
  await s.page.waitForSelector('#aaModelsHost .ma-wrap #maBody tr', { timeout: 30000 });
  const before = s.page.url();
  check(`${tag} 模型配置在当前页打开`,
    !s.page.url().includes('model-admin.html') && await s.page.locator('#aaModelsHost .ma-wrap').isVisible(),
    `url=${s.page.url()}`, tag);
  check(`${tag} 控制台无 iframe / 无跳转链接`,
    (await s.page.locator('iframe').count()) === 0
    && (await s.page.locator('a.aa-tab[href*="model-admin"], a.aa-tab[href*="knowledge-admin"]').count()) === 0,
    '', tag);
  check(`${tag} 页面无「返回智能体管理」`,
    !(await s.page.locator('body').innerText()).includes('返回智能体管理'), '', tag);

  await s.page.locator('.aa-tab[data-tab="knowledge"]').click();
  await s.page.waitForSelector('#aaKnowledgeHost .ka-wrap #kaDocs', { timeout: 30000 });
  check(`${tag} 知识库在当前页切换、URL 不变`,
    s.page.url() === before && await s.page.locator('#aaKnowledgeHost .ka-wrap').isVisible(),
    `url=${s.page.url()}`, tag);

  await s.page.locator('.aa-tab[data-tab="models"]').click();
  await s.page.waitForSelector('#aaModelsHost .ma-wrap #maBody tr', { timeout: 15000 });
  check(`${tag} 回到模型分区不重新跳页`, s.page.url() === before, `url=${s.page.url()}`, tag);
  await s.page.screenshot({ path: path.join(ART, `${tag}-inpage.png`), fullPage: true });
}

async function checkEditAndFetch(s, mobile) {
  const tag = `model-${mobile ? 'mobile' : 'pc'}`;
  await s.page.waitForSelector('#maBody tr[data-edit-present], #maBody [data-edit]', { timeout: 30000 });
  // 找有密钥的供应商（表格里显示已保存掩码），点击真实「编辑」
  const row = s.page.locator('#maBody tr').filter({ has: s.page.locator('[data-edit]') }).first();
  const rowText = await row.innerText();
  await row.locator('[data-edit]').click();
  await pause(400);
  const before = {
    name: await s.page.locator('#maName').inputValue(),
    baseUrl: await s.page.locator('#maBaseUrl').inputValue(),
    models: await s.page.locator('#maModels').inputValue(),
    placeholder: await s.page.locator('#maApiKey').getAttribute('placeholder'),
    preset: await s.page.locator('#maPreset').inputValue(),
  };
  check(`${tag} 编辑回显名称/BaseURL/模型`,
    Boolean(before.name && before.baseUrl && before.models), JSON.stringify(before), tag);
  check(`${tag} 编辑回显密钥掩码`, /已保存|无需 API Key/.test(before.placeholder || ''),
    `placeholder=${before.placeholder}`, tag);
  check(`${tag} 编辑自动命中供应商预设`, Boolean(before.preset), `preset=${before.preset}`, tag);

  // 选另一个预设，已保存字段不得被覆盖
  const other = await s.page.locator('#maPreset option').evaluateAll((opts, cur) =>
    opts.map((o) => o.value).find((v) => v && v !== cur), before.preset);
  if (other) {
    await s.page.locator('#maPreset').selectOption(other);
    await pause(250);
  }
  const after = {
    name: await s.page.locator('#maName').inputValue(),
    baseUrl: await s.page.locator('#maBaseUrl').inputValue(),
    models: await s.page.locator('#maModels').inputValue(),
    placeholder: await s.page.locator('#maApiKey').getAttribute('placeholder'),
  };
  check(`${tag} 编辑态选预设不覆盖已保存字段`,
    after.name === before.name && after.baseUrl === before.baseUrl && after.models === before.models
      && after.placeholder === before.placeholder,
    `before=${JSON.stringify(before)} after=${JSON.stringify(after)}`, tag);

  // 真实点击「从接口拉取模型」
  await s.page.locator('#maRefresh').click();
  await s.page.waitForFunction(() => /已拉取|失败|必填/.test(document.getElementById('maMsg')?.textContent || ''),
    null, { timeout: 30000 }).catch(() => {});
  const message = (await s.page.locator('#maMsg').textContent() || '').trim();
  const chips = await s.page.locator('#maFetched [data-model]').count();
  check(`${tag} 从接口拉取模型成功`, /已拉取\s*[1-9]\d*/.test(message) && chips > 0,
    `msg=${message} chips=${chips} row=${rowText.slice(0, 80)}`, tag);
  await s.page.screenshot({ path: path.join(ART, `${tag}-fetched.png`), fullPage: true });
}

async function openAgentCall(page, video) {
  const btn = page.locator(video ? '#dmCallVideo' : '#dmCallVoice');
  for (let attempt = 0; attempt < 3; attempt += 1) {
    for (let i = 0; i < 3; i += 1) {
      await page.locator('#navContacts').click(); await pause(600);
      if (!(await page.locator('#viewContacts').evaluate((e) => e.classList.contains('hidden')))) break;
    }
    const dm = page.locator(`[data-dm="${AGENT_ID}"]:visible`).first();
    const callBtn = page.locator(`[data-call-friend="${AGENT_ID}"]:visible`).first();
    if (await dm.count()) await dm.click({ timeout: 10000 });
    else if (await callBtn.count()) await callBtn.click({ timeout: 10000 });
    else {
      await page.screenshot({ path: path.join(ART, `voice-entry-missing-${AGENT_ID}.png`) });
      throw new Error(`未找到可见的智能体入口 ${AGENT_ID}`);
    }
    try { await btn.waitFor({ state: 'visible', timeout: 5000 }); break; }
    catch { if (attempt === 2) throw new Error('通话按钮不可见'); await pause(600); }
  }
  await btn.click();
  await page.waitForSelector('#aiCallOverlay:not(.hidden)', { timeout: 20000 });
  await pause(800);
}

async function checkVoice(s, mobile) {
  const tag = `voice-${mobile ? 'mobile' : 'pc'}`;
  await s.page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await s.page.waitForSelector('#appShell:not(.hidden)', { timeout: 30000 });
  await openAgentCall(s.page, false);
  let rec = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const before = s.turns.length;
    await s.page.locator('#aiCallWave').waitFor({ state: 'visible', timeout: 15000 });
    await s.page.locator('#aiCallWave').click({ timeout: 15000 });
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline && s.turns.length === before) await pause(300);
    rec = s.turns[s.turns.length - 1];
    if (rec?.status === 200 && rec?.body?.reply && !FALLBACKS.some((f) => rec.body.reply.includes(f))) break;
    await pause(1500);
  }
  const degraded = String(rec?.body?.degraded || '');
  check(`${tag} voice-turn 非兜底回复`,
    rec?.status === 200 && Boolean(rec?.body?.reply)
      && !FALLBACKS.some((f) => rec.body.reply.includes(f)) && !/LLM_FALLBACK|RESUME_FAILED/.test(degraded),
    `status=${rec?.status} model=${rec?.body?.model || ''} degraded=${degraded} reply=${String(rec?.body?.reply || '').slice(0, 120)}`, tag);
  await s.page.screenshot({ path: path.join(ART, `${tag}-after.png`) });
}

(async () => {
  for (const mobile of [false, true]) {
    if (process.env.P34_ONLY !== 'voice') {
      const s = await launch(mobile);
      try {
        await login(s.page);
        await checkConsoleTabs(s, mobile);
        await checkEditAndFetch(s, mobile);
      } catch (err) {
        check(`fatal-${mobile ? 'mobile' : 'pc'}`, false, String(err?.stack || err).slice(0, 500));
      } finally {
        await s.browser.close();
      }
    }
    // 语音与控制台使用不同账号：体验账号才是智能体的好友，管理员账号没有该好友关系。
    const v = await launch(mobile);
    try {
      await login(v.page, VOICE_ACCOUNT, VOICE_PASSWORD);
      await checkVoice(v, mobile);
    } catch (err) {
      check(`voice-fatal-${mobile ? 'mobile' : 'pc'}`, false, String(err?.stack || err).slice(0, 500));
    } finally {
      await v.browser.close();
    }
  }
  const failed = results.filter((r) => !r.ok);
  fs.writeFileSync(path.join(ART, 'results.json'), JSON.stringify({
    at: new Date().toISOString(), total: results.length, passed: results.length - failed.length, results,
  }, null, 2));
  console.log(`\n结果 ${results.length - failed.length}/${results.length}，产物 ${ART}`);
  process.exitCode = failed.length ? 1 : 0;
})();
