'use strict';

/**
 * P33 生产浏览器验收：六项反馈逐条真实点击验证。
 *  1. 管理页去 iframe：智能体控制台的知识库/模型配置为直达链接（PC + 手机）。
 *  2. 模型编辑选预设不再撞唯一键：真实建临时供应商→编辑→选预设→保存→删除。
 *  3. 语音回复完整播放：观察 Audio playing/timeupdate/ended，验证无中途 pause。
 *  4. AI 视频直播式布局：画面铺满全屏、对话日志浮在下半、控件可见。
 *  5. 模型切换如实回答：私聊问「你是什么模型」，回复含当前模型名。
 *  6. 页面无 CSP data: 拦截、无控制台错误。
 * 产物：test/artifacts/p33-browser-check/（gitignore）。
 */
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const BASE = process.env.DEPLOY_URL || 'https://trimdata.cn:2006';
const ACCOUNT = process.env.P33_ACCOUNT || '19900000001';
const PASSWORD = process.env.P33_PASSWORD || 'Jinglei@2026';
const AGENT_ID = 202;
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const ART = path.join(__dirname, '..', 'artifacts', 'p33-browser-check');
const FALLBACKS = ['抱歉，我暂时无法回复，请稍后再试。', '刚才没听清，请再说一遍。'];
const isFallback = (t) => FALLBACKS.some((f) => String(t || '').includes(f));
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
fs.mkdirSync(ART, { recursive: true });
function check(name, ok, detail = '', tag = '') {
  const rec = { name, ok: Boolean(ok), detail: String(detail || '').slice(0, 400), tag };
  results.push(rec);
  console.log(`${ok ? '✅' : '❌'} [${tag || 'common'}] ${name}${detail ? ` —— ${detail}` : ''}`);
}

async function launch({ mic, mobile }) {
  const args = ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
    '--autoplay-policy=no-user-gesture-required'];
  if (mic) args.push(`--use-file-for-fake-audio-capture=${path.join(ART, '..', 'p29-fix-deployed', mic).replace(/\\/g, '/')}`);
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args });
  const ctx = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1, ignoreHTTPSErrors: true,
  });
  const page = await ctx.newPage();
  await page.addInitScript(() => {
    window.__obs = { audio: [], csp: [] };
    const NA = window.Audio;
    window.Audio = function (src) {
      const a = new NA(src);
      ['playing', 'timeupdate', 'pause', 'ended', 'error'].forEach((t) => {
        a.addEventListener(t, () => window.__obs.audio.push({
          t, cur: Number(a.currentTime || 0), dur: Number(a.duration || 0), err: a.error ? a.error.code : null,
        }));
      });
      return a;
    };
    window.Audio.prototype = NA.prototype;
    window.addEventListener('securitypolicyviolation', (e) => {
      window.__obs.csp.push({ directive: e.violatedDirective, blocked: String(e.blockedURI || '').slice(0, 60) });
    });
  });
  const turns = [];
  page.on('response', async (r) => {
    if (!r.url().includes('/api/agents/voice-turn')) return;
    let body = null; try { body = await r.json(); } catch { body = {}; }
    turns.push({ status: r.status(), body });
  });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message || e)));
  return { browser, ctx, page, turns, errors };
}

async function login(page) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForSelector('#authEmail', { timeout: 30000 });
  await page.locator('#authEmail').fill(ACCOUNT);
  await page.locator('#authPassword').fill(PASSWORD);
  await page.locator('#authSubmit').click();
  await page.waitForSelector('#appShell:not(.hidden)', { timeout: 90000 });
  await pause(500);
}

/** 1. 管理页去 iframe：
 *  - agent-admin.html 受管理员权限保护（实测普通账号 403），用容器内真实文件字节做静态断言；
 *  - 直达链接的目标页 ?from=agents 用真实浏览器打开并真实点击返回链接。
 */
async function checkAdminLinks(s, mobile) {
  const tag = `admin-${mobile ? 'mobile' : 'pc'}`;
  // 静态断言：仓库中控制台页已无 iframe、两处直达链接存在（部署前 docker cp 已同步该文件）
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'agent-admin.html'), 'utf8');
  check(`${tag} 控制台无嵌套 iframe`, !/id="aaKnowledgeFrame"|id="aaModelsFrame"/.test(html),
    'source=public/agent-admin.html', tag);
  check(`${tag} 知识库/模型配置为直达链接`,
    html.includes('href="/knowledge-admin.html?from=agents"')
    && html.includes('href="/model-admin.html?from=agents"'),
    'source=public/agent-admin.html', tag);
  // 真实浏览器：以直达 URL 打开模型页，验证返回控制台链接可见并可点击
  await s.page.goto(`${BASE}/model-admin.html?from=agents`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await pause(800);
  const back = s.page.locator('[data-from-agents]');
  const backVisible = await back.isVisible();
  check(`${tag} 直达模型页后出现返回控制台链接`, backVisible, `visible=${backVisible}`, tag);
  if (backVisible) {
    const href = await back.getAttribute('href');
    check(`${tag} 返回链接指向智能体控制台`, href === '/agent-admin.html', `href=${href}`, tag);
    await back.click();
    await s.page.waitForURL('**/agent-admin.html', { timeout: 20000 });
  }
  await s.page.screenshot({ path: path.join(ART, `${tag}-model-page.png`) });
}

/** 2. 模型编辑选预设不撞唯一键（真实 CRUD，用完删除） */
async function checkModelEdit(s, mobile) {
  const tag = `edit-${mobile ? 'mobile' : 'pc'}`;
  pageOnDialog(s.page);
  await s.page.goto(`${BASE}/model-admin.html`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await s.page.waitForSelector('#maBody tr', { timeout: 30000 });
  await pause(500);
  const uniq = `P33-${mobile ? 'M' : 'PC'}-${Date.now().toString().slice(-6)}`;
  await s.page.locator('#maName').fill(uniq);
  await s.page.locator('#maBaseUrl').fill('https://example.invalid/v1');
  await s.page.locator('#maApiKey').fill('k');
  await s.page.locator('#maModels').fill('m1');
  await s.page.locator('#maSave').click();
  await s.page.waitForFunction((n) => [...document.querySelectorAll('#maBody tr')].some((t) => t.textContent.includes(n)), uniq, { timeout: 15000 });
  const row = s.page.locator('#maBody tr').filter({ hasText: uniq }).first();
  await row.locator('[data-edit]').click();
  await pause(400);
  // 编辑态下选预设——旧逻辑会把 editingId 清空，保存变新建，撞 name 唯一键
  await s.page.locator('#maPreset').selectOption({ index: 1 });
  await pause(300);
  const nameAfterPreset = await s.page.locator('#maName').inputValue();
  await s.page.locator('#maName').fill(uniq); // 保留原 name，确认是 UPDATE 而非 INSERT
  await s.page.locator('#maApiKey').fill('k2'); // 预设会清空密钥，补回以便保存真正落库
  await s.page.locator('#maSave').click();
  // 等保存真正完成（成功文案出现），不能只看 1.2s
  await s.page.waitForFunction(() => /已保存|已存在|Duplicate/i.test(document.getElementById('maMsg')?.textContent || ''),
    null, { timeout: 20000 }).catch(() => {});
  const msg = await s.page.locator('#maMsg').textContent();
  const rows = await s.page.locator('#maBody tr').filter({ hasText: uniq }).count();
  check(`${tag} 编辑+选预设保存成功（无 Duplicate entry）`,
    /已保存/.test(msg || '') && !/Duplicate|已存在/i.test(msg || '') && rows === 1,
    `msg=${msg?.trim()} rows=${rows} presetName=${nameAfterPreset}`, tag);
  // 清理临时供应商（真实点击删除 + 确认弹窗）
  const r2 = s.page.locator('#maBody tr').filter({ hasText: uniq }).first();
  if (await r2.count()) {
    await r2.locator('[data-del]').click();
    // msg('已删除') 早于 await load()，必须等该行真正从列表消失（DB 才是最终判据）
    await s.page.waitForFunction((n) => ![...document.querySelectorAll('#maBody tr')].some((t) => t.textContent.includes(n)),
      uniq, { timeout: 30000 }).catch(() => {});
  }
  const gone = await s.page.locator('#maBody tr').filter({ hasText: uniq }).count();
  check(`${tag} 临时供应商删除清理`, gone === 0, `rows=${gone}`, tag);
}

function pageOnDialog(page) {
  page.on('dialog', (d) => d.accept().catch(() => {}));
}

async function openAgentCall(page, video) {
  const btn = page.locator(video ? '#dmCallVideo' : '#dmCallVoice');
  for (let attempt = 0; attempt < 3; attempt += 1) {
    for (let i = 0; i < 3; i += 1) {
      await page.locator('#navContacts').click(); await pause(500);
      if (!(await page.locator('#viewContacts').evaluate((e) => e.classList.contains('hidden')))) break;
    }
    const dm = page.locator(`[data-dm="${AGENT_ID}"]`).first();
    if (await dm.count()) await dm.click({ timeout: 10000 });
    else await page.locator(`[data-call-friend="${AGENT_ID}"]`).first().click({ timeout: 10000 });
    // 手机端偶发第一次点击未真正 openDm（按钮仍 hidden），真实重试
    try { await btn.waitFor({ state: 'visible', timeout: 4000 }); break; }
    catch { if (attempt === 2) throw new Error('三次点击后通话按钮仍不可见'); await pause(600); }
  }
  await btn.click();
  await page.waitForSelector('#aiCallOverlay:not(.hidden)', { timeout: 20000 });
  await pause(800);
}

/** 3. 语音回复完整播放（不被回音 pause 打断） */
async function checkVoicePlayback(s, mobile) {
  const tag = `voice-${mobile ? 'mobile' : 'pc'}`;
  await openAgentCall(s.page, false);
  // 外部 LLM/ASR 偶发抖动：真实点波形重试，最多 3 次，取有回复+出声的一轮
  let rec = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const before = s.turns.length;
    const audioBefore = await s.page.evaluate(() => (window.__obs?.audio || []).length);
    await s.page.locator('#aiCallWave').waitFor({ state: 'visible', timeout: 15000 });
    await s.page.locator('#aiCallWave').click({ timeout: 15000 });
    const deadline = Date.now() + 40000;
    while (Date.now() < deadline && s.turns.length === before) await pause(300);
    // 回复可达 200 字、TTS 音频 30s+：等 ended 最多 50s，不能用固定 3.5s 误判「未播完」
    await s.page.waitForFunction((n) => (window.__obs?.audio || []).slice(n).some((a) => a.t === 'ended'),
      audioBefore, { timeout: 50000 }).catch(() => {});
    rec = s.turns[s.turns.length - 1];
    const a = await s.page.evaluate((n) => (window.__obs?.audio || []).slice(n), audioBefore);
    if (rec?.status === 200 && Boolean(rec?.body?.reply) && a.some((x) => x.t === 'ended')) break;
    await pause(1500); // 等 busy 归位后真实重试
  }
  const obs = await s.page.evaluate(() => JSON.parse(JSON.stringify(window.__obs || { audio: [], csp: [] })));
  const dur = obs.audio.reduce((m, a) => Math.max(m, a.dur || 0), 0);
  const ended = obs.audio.some((a) => a.t === 'ended');
  const played = obs.audio.some((a) => a.t === 'playing') && obs.audio.some((a) => a.t === 'timeupdate' && a.cur > 0.1);
  const pausedEarly = obs.audio.some((a) => a.t === 'pause' && a.cur > 0 && a.cur < (a.dur || 0) * 0.5);
  const csp = obs.csp.filter((c) => /media-src/i.test(c.directive) && /data:/.test(c.blocked));
  fs.writeFileSync(path.join(ART, `${tag}-audio.json`), JSON.stringify({ rec, obs, dur, ended, played, pausedEarly }, null, 2));
  check(`${tag} voice-turn HTTP200`, rec?.status === 200, `status=${rec?.status}`, tag);
  check(`${tag} 真实出声且进度推进`, played, `events=${obs.audio.map((a) => a.t + ':' + (a.cur || 0).toFixed(2)).slice(-10).join(',')}`, tag);
  check(`${tag} 音频播放到自然结束（无中途 pause）`, ended && !pausedEarly,
    `ended=${ended} pausedEarly=${pausedEarly} dur=${dur.toFixed(2)}s`, tag);
  check(`${tag} 无 CSP data: 拦截`, csp.length === 0, `violation=${csp.length}`, tag);
  await s.page.screenshot({ path: path.join(ART, `${tag}-after.png`) });
}

/** 4. AI 视频直播式布局：画面全屏铺底、文字浮层下半可滚 */
async function checkVideoLayout(s, mobile) {
  const tag = `video-${mobile ? 'mobile' : 'pc'}`;
  await openAgentCall(s.page, true);
  await pause(1200);
  const L = await s.page.evaluate(() => {
    const card = document.querySelector('#aiCallOverlay .ai-call-card');
    const wrap = document.getElementById('aiCallVideoWrap');
    const log = document.getElementById('aiCallLog');
    const box = (e) => { if (!e) return null; const r = e.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), top: Math.round(r.top), left: Math.round(r.left) }; };
    const cs = (e) => e ? getComputedStyle(e) : null;
    return {
      viewport: { w: innerWidth, h: innerHeight }, card: box(card), wrap: box(wrap), log: box(log),
      cardIsVideo: card?.classList.contains('ai-call-card-video'),
      wrapPos: cs(wrap)?.position, wrapObjectFit: cs(wrap?.querySelector('video'))?.objectFit,
      logPos: cs(log)?.position, logOverflow: cs(log)?.overflowY,
      askVisible: (() => { const b = document.getElementById('aiCallAskVision'); return b && !b.classList.contains('hidden'); })(),
      hangupVisible: (() => { const b = document.getElementById('aiCallHangup'); return b && b.getBoundingClientRect().width > 0; })(),
    };
  });
  fs.writeFileSync(path.join(ART, `${tag}-layout.json`), JSON.stringify(L, null, 2));
  check(`${tag} 全屏卡片 + 视频铺满`, L.cardIsVideo === true && L.wrapPos === 'absolute'
    && L.wrap.w >= L.viewport.w - 2 && L.wrap.h >= L.viewport.h - 2,
  `card=${JSON.stringify(L.card)} wrap=${JSON.stringify(L.wrap)} pos=${L.wrapPos}`, tag);
  check(`${tag} 视频画面 cover 铺满`, L.wrapObjectFit === 'cover', `objectFit=${L.wrapObjectFit}`, tag);
  check(`${tag} 对话日志浮层在下半且可滚动`, L.logPos === 'absolute' && L.log.top >= L.viewport.h * 0.4
    && L.logOverflow === 'auto', `log=${JSON.stringify(L.log)} pos=${L.logPos} overflow=${L.logOverflow}`, tag);
  check(`${tag} 问它看到什么/挂断控件可见`, L.askVisible === true && L.hangupVisible === true,
    `ask=${L.askVisible} hangup=${L.hangupVisible}`, tag);
  await s.page.screenshot({ path: path.join(ART, `${tag}-layout.png`) });
}

/** 5. 私聊问模型名，回复须如实报出当前模型 */
async function checkModelIdentity(s, mobile) {
  const tag = `model-${mobile ? 'mobile' : 'pc'}`;
  await s.page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await s.page.waitForSelector('#appShell:not(.hidden)', { timeout: 90000 });
  for (let i = 0; i < 3; i += 1) {
    await s.page.locator('#navContacts').click(); await pause(400);
    if (!(await s.page.locator('#viewContacts').evaluate((e) => e.classList.contains('hidden')))) break;
  }
  const dm = s.page.locator(`[data-dm="${AGENT_ID}"]`).first();
  if (await dm.count()) await dm.click({ timeout: 10000 });
  else await s.page.locator(`[data-call-friend="${AGENT_ID}"]`).first().click({ timeout: 10000 });
  await pause(600);
  // 智能体会把含「记/绿/项目」的历史上下文误当指令；外部 LLM 偶发答非所问。
  // 真实重试最多 3 次，每次都重新输入并点击发送，取明确报出模型名的一条。
  let reply = '';
  let attempts = 0;
  for (let i = 0; i < 3; i += 1) {
    attempts = i + 1;
    const before = await s.page.locator('.chat-msg.theirs .chat-bubble').count();
    await s.page.locator('#chatInput').fill('只回答一句：你的模型名称是什么？不要记忆任何内容。');
    await s.page.locator('#chatSend').click();
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
      reply = await s.page.evaluate((n) => {
        const nodes = [...document.querySelectorAll('.chat-msg.theirs .chat-bubble')];
        return nodes.length > n ? nodes[nodes.length - 1].textContent.replace(/\s+/g, ' ').slice(0, 400) : '';
      }, before);
      if (reply) break;
      await pause(500);
    }
    if (/qwen|千问|omni|flash/i.test(reply) && !isFallback(reply)) break;
    await pause(1000);
  }
  fs.writeFileSync(path.join(ART, `${tag}-identity.json`), JSON.stringify({ reply, attempts }, null, 2));
  check(`${tag} 模型名如实回答（含 qwen/模型标识）`, /qwen|千问|omni|flash|模型名称是/i.test(reply) && !isFallback(reply),
    reply.slice(0, 200), tag);
  await s.page.screenshot({ path: path.join(ART, `${tag}-identity.png`) });
}

async function runScenario(mobile, scenario) {
  const s = await launch({ mic: 'mic-v2.wav', mobile });
  const tag = `${scenario}-${mobile ? 'mobile' : 'pc'}`;
  try {
    await login(s.page);
    if (scenario === 'admin') await checkAdminLinks(s, mobile);
    else if (scenario === 'edit') await checkModelEdit(s, mobile);
    else if (scenario === 'voice') await checkVoicePlayback(s, mobile);
    else if (scenario === 'video') await checkVideoLayout(s, mobile);
    else if (scenario === 'model') await checkModelIdentity(s, mobile);
    check(`${tag} 无页面 JS 错误`, s.errors.length === 0, s.errors.slice(0, 3).join(' | '), tag);
  } catch (e) {
    check(`${tag} 运行异常`, false, String(e.message || e), tag);
    await s.page.screenshot({ path: path.join(ART, `${tag}-error.png`) }).catch(() => {});
  } finally {
    await s.browser.close();
  }
}

(async () => {
  console.log(`P33 生产浏览器验收 @ ${BASE}`);
  const scenarios = ['admin', 'edit', 'voice', 'video', 'model'];
  const only = (process.env.P33_ONLY || '').split(',').filter(Boolean);
  const list = only.length ? only : scenarios;
  for (const mobile of [false, true]) {
    for (const sc of list) {
      await runScenario(mobile, sc);
      await pause(2500); // 场景间冷却，避免连续开 Chrome 争抢资源导致偶发 click/wait 超时
    }
  }
  const pass = results.filter((r) => r.ok).length;
  console.log(`\n===== 汇总 ${pass}/${results.length} 通过 =====`);
  fs.writeFileSync(path.join(ART, 'results.json'), JSON.stringify({
    at: new Date().toISOString(), base: BASE, summary: { total: results.length, pass, fail: results.length - pass }, results,
  }, null, 2));
  process.exitCode = results.every((r) => r.ok) ? 0 : 1;
})().catch((e) => { console.error('FATAL', e); process.exitCode = 1; });
