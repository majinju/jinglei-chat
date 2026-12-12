'use strict';

/**
 * P32 浏览器校验：语音 / 视频两种通话模式的布局 + 真实通话链路。
 * - 语音模式：AI 通话卡片应为居中小卡片（非全屏）。
 * - 视频模式：AI 通话卡片全屏，画面占上半，对话日志在下半且可滚动。
 * - 两种模式都真实发起通话（fake audio/video 注入），走 voice-turn，
 *   校验 ASR 识别文本、回复非兜底、Audio playing + 进度推进。
 * 账号：体验账号 19900000001 ↔ 智能体 202。两端：PC 1440x900 + 手机 390x844。
 * 产物：test/artifacts/p32-browser-check/（gitignore）。
 */
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const BASE = process.env.DEPLOY_URL || 'https://trimdata.cn:2006';
const ACCOUNT = '19900000001', PASSWORD = 'Jinglei@2026', AGENT_ID = 202;
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const ART = path.join(__dirname, '..', 'artifacts', 'p32-browser-check');
const FALLBACKS = ['抱歉，我暂时无法回复，请稍后再试。', '刚才没听清，请再说一遍。'];
const isFallback = (t) => FALLBACKS.some((f) => String(t || '').includes(f));
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
fs.mkdirSync(ART, { recursive: true });
function check(name, ok, detail = '', tag = '') {
  const rec = { name, ok: Boolean(ok), detail: String(detail || '').slice(0, 300), tag };
  results.push(rec);
  console.log(`${ok ? '✅' : '❌'} [${tag || 'common'}] ${name}${detail ? ` —— ${detail}` : ''}`);
}

function installObserver(page) {
  return page.addInitScript(() => {
    window.__obs = { audio: [], csp: [] };
    const NA = window.Audio;
    window.Audio = function (src) {
      const a = new NA(src);
      ['playing', 'timeupdate', 'ended', 'error'].forEach((t) => {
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
}

async function launch({ mic, cam, mobile }) {
  const args = ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
    '--autoplay-policy=no-user-gesture-required'];
  if (mic) args.push(`--use-file-for-fake-audio-capture=${path.join(ART, '..', 'p29-fix-deployed', mic).replace(/\\/g, '/')}`);
  if (cam) args.push(`--use-file-for-fake-video-capture=${path.join(ART, '..', 'p29-fix-deployed', cam).replace(/\\/g, '/')}`);
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args });
  const ctx = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1, ignoreHTTPSErrors: true,
  });
  const page = await ctx.newPage();
  await installObserver(page);
  const turns = [];
  page.on('response', async (r) => {
    if (!r.url().includes('/api/agents/voice-turn')) return;
    let body = null; try { body = await r.json(); } catch { body = {}; }
    turns.push({ status: r.status(), body });
  });
  return { browser, ctx, page, turns };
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

async function openAgentCall(page, video) {
  for (let i = 0; i < 3; i += 1) {
    await page.locator('#navContacts').click(); await pause(500);
    if (!(await page.locator('#viewContacts').evaluate((e) => e.classList.contains('hidden')))) break;
  }
  const agentDm = page.locator(`[data-dm="${AGENT_ID}"]`).first();
  if (await agentDm.count()) await agentDm.click({ timeout: 10000 });
  else await page.locator(`[data-call-friend="${AGENT_ID}"]`).first().click({ timeout: 10000 });
  const btn = page.locator(video ? '#dmCallVideo' : '#dmCallVoice');
  await btn.waitFor({ state: 'visible', timeout: 10000 });
  await btn.click();
  await page.waitForSelector('#aiCallOverlay:not(.hidden)', { timeout: 20000 });
  await pause(600);
}

/** 读取通话卡片布局几何 */
async function layout(page) {
  return page.evaluate(() => {
    const card = document.querySelector('#aiCallOverlay .ai-call-card');
    const videoWrap = document.getElementById('aiCallVideoWrap');
    const log = document.getElementById('aiCallLog');
    const ov = document.getElementById('aiCallOverlay');
    const box = (e) => { if (!e) return null; const r = e.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), top: Math.round(r.top) }; };
    const cs = (e) => e ? getComputedStyle(e) : null;
    return {
      viewport: { w: innerWidth, h: innerHeight },
      card: box(card), overlay: box(ov), videoWrap: box(videoWrap), log: box(log),
      videoHidden: videoWrap ? videoWrap.classList.contains('hidden') : null,
      cardIsVideo: card ? card.classList.contains('ai-call-card-video') : null,
      logOverflowY: log ? cs(log).overflowY : null,
      logScrollable: log ? (log.scrollHeight > log.clientHeight + 2) : null,
      askVisible: (() => { const b = document.getElementById('aiCallAskVision'); return b && !b.classList.contains('hidden'); })(),
    };
  });
}

/**
 * 一轮真实通话：注入 fake 音频里说的一句话；等 voice-turn 回包；校验出声。
 * 语音/视频素材不同：mic-v* 是语音素材；视频模式也用语音素材说话（画面用 cam）。
 */
async function oneTurn(page, turns, label) {
  const before = turns.length;
  // 点波形立即成句（绕过 1100ms 等待，加速校验）；视频模式也支持。
  await page.locator('#aiCallWave').click();
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && turns.length === before) await pause(300);
  await pause(2500); // 等 TTS 下载+播放
  const rec = turns[turns.length - 1];
  const obs = await page.evaluate(() => JSON.parse(JSON.stringify(window.__obs || { audio: [], csp: [] })));
  const played = obs.audio.some((a) => a.t === 'playing') && obs.audio.some((a) => a.t === 'timeupdate' && a.cur > 0.1);
  const cspViolation = obs.csp.filter((c) => /media-src/i.test(c.directive) && /data:/.test(c.blocked));
  return {
    rec, played, cspViolation: cspViolation.length,
    text: rec?.body?.text || '', reply: rec?.body?.reply || '',
    asrCode: rec?.body?.asrCode || '', ttsCode: rec?.body?.ttsCode || '',
    audioEvents: obs.audio.slice(-8), label,
  };
}

async function runMode(mode, mobile) {
  const tag = `${mode}-${mobile ? 'mobile' : 'pc'}`;
  const cam = mode === 'video' ? 'cam-red-p29.y4m' : null;
  const s = await launch({ mic: 'mic-v2.wav', cam, mobile });
  try {
    await login(s.page);
    await openAgentCall(s.page, mode === 'video');
    // 视频首轮视觉模型冷启动较慢；通话建立后多等 1.5s 让 aiCall.busy 归位、视频帧稳定。
    if (mode === 'video') await pause(1500);
    const L = await layout(s.page);
    await s.page.screenshot({ path: path.join(ART, `${tag}-layout.png`) });
    fs.writeFileSync(path.join(ART, `${tag}-layout.json`), JSON.stringify(L, null, 2));

    if (mode === 'voice') {
      // 语音：PC 居中小卡片（宽度明显小于视口）；手机端沿用既有全宽设计（CSS ≤600px width:100vw），不算失败。
      const widthOk = mobile
        ? (L.card && L.card.w <= L.viewport.w + 2)
        : (L.card && L.card.w < L.viewport.w * 0.7);
      check(`${tag} 语音=${mobile ? '手机全宽' : 'PC居中小卡片'}布局`, widthOk,
        `card.w=${L.card?.w} viewport.w=${L.viewport.w}`, tag);
      check(`${tag} 语音无视频画面`, L.videoHidden === true, `videoHidden=${L.videoHidden}`, tag);
    } else {
      // 视频：全屏卡片，画面在上半，对话日志在下半且可滚动
      check(`${tag} 视频=全屏卡片`, L.cardIsVideo === true && L.card && L.card.w >= L.viewport.w - 2
        && L.card.h >= L.viewport.h - 2, `card=${JSON.stringify(L.card)} isVideo=${L.cardIsVideo}`, tag);
      check(`${tag} 视频画面在上半屏`, L.videoWrap && L.videoWrap.h >= L.viewport.h * 0.35
        && L.videoWrap.top <= 40, `videoWrap=${JSON.stringify(L.videoWrap)}`, tag);
      check(`${tag} 对话日志在下半且可滚动`, L.log && L.log.top >= L.viewport.h * 0.45
        && L.logOverflowY === 'auto', `log=${JSON.stringify(L.log)} overflowY=${L.logOverflowY} scrollable=${L.logScrollable}`, tag);
      check(`${tag} 「问它看到什么」可见`, L.askVisible === true, `askVisible=${L.askVisible}`, tag);
    }

    // 视频：一次真实「问它看到什么」点击 + 等回包 + 观察出声（全部真实点击/观察，不绕过）
    const doVideoTurn = async () => {
      let before = s.turns.length;
      await s.page.locator('#aiCallAskVision').click();
      let deadline = Date.now() + 50000;
      while (Date.now() < deadline && s.turns.length === before) await pause(300);
      if (s.turns.length === before) { // busy 吞掉点击时真实重试
        await pause(1200); before = s.turns.length;
        await s.page.locator('#aiCallAskVision').click();
        deadline = Date.now() + 50000;
        while (Date.now() < deadline && s.turns.length === before) await pause(300);
      }
      await pause(2500);
      const rec = s.turns[s.turns.length - 1];
      const obs = await s.page.evaluate(() => JSON.parse(JSON.stringify(window.__obs || { audio: [], csp: [] })));
      return {
        rec, played: obs.audio.some((a) => a.t === 'playing') && obs.audio.some((a) => a.t === 'timeupdate' && a.cur > 0.1),
        text: rec?.body?.text || '', reply: rec?.body?.reply || '', asrCode: rec?.body?.asrCode || '',
        cspViolation: (obs.csp || []).filter((c) => /media-src/i.test(c.directive) && /data:/.test(c.blocked)).length,
        audioEvents: obs.audio.slice(-6), label: 'video-q',
      };
    };
    // 两轮真实通话（视频模式用「问它看到什么」按钮问画面，语音模式点波形说话）
    // 外部 LLM 偶发 fetch failed 会走兜底文案；遇到兜底真实重试（最多 3 次），如实记录重试次数。
    for (let i = 1; i <= 2; i += 1) {
      let turn, attempts = 0;
      for (let a = 0; a < 3; a += 1) {
        attempts = a + 1;
        turn = mode === 'video' ? await doVideoTurn() : await oneTurn(s.page, s.turns, `voice-r${i}`);
        if (turn.rec?.status === 200 && Boolean(turn.reply) && !isFallback(turn.reply)) break;
        await pause(1500); // 兜底/失败后稍等再真实重试
      }
      turn.attempts = attempts;
      fs.writeFileSync(path.join(ART, `${tag}-turn${i}.json`), JSON.stringify(turn, null, 2));
      check(`${tag} 第${i}轮 voice-turn HTTP200`, turn.rec?.status === 200, `status=${turn.rec?.status}`, tag);
      check(`${tag} 第${i}轮回复非空非兜底（${turn.attempts}次尝试）`, Boolean(turn.reply) && !isFallback(turn.reply), turn.reply.slice(0, 60), tag);
      check(`${tag} 第${i}轮真实出声`, turn.played === true,
        `events=${(turn.audioEvents || []).map((a) => a.t + ':' + a.cur.toFixed?.(2)).join(',')}`, tag);
      check(`${tag} 第${i}轮无 CSP media-src 拦截`, (turn.cspViolation ?? 0) === 0, `violation=${turn.cspViolation ?? '-'}`, tag);
      // 模型切换生效：回复不应是旧的兜底/空
      check(`${tag} 第${i}轮 qwen 模型正常回词`, Boolean(turn.reply) && turn.reply.length > 4, turn.reply.slice(0, 40), tag);
    }
    await s.page.screenshot({ path: path.join(ART, `${tag}-after.png`) });
  } finally {
    await s.browser.close();
  }
}

(async () => {
  console.log(`P32 浏览器校验 @ ${BASE}`);
  const allModes = [
    ['voice', false], ['voice', true],
    ['video', false], ['video', true],
  ];
  const only = process.env.P32_ONLY || '';
  const onlySet = new Set(only.split(',').filter(Boolean));
  const modes = only ? allModes.filter(([m, mb]) => onlySet.has(`${m}-${mb ? 'mobile' : 'pc'}`)) : allModes;
  for (const [mode, mobile] of modes) {
    try { await runMode(mode, mobile); }
    catch (e) { check(`${mode}-${mobile ? 'mobile' : 'pc'} 运行异常`, false, String(e.message || e), mode); }
  }
  const pass = results.filter((r) => r.ok).length;
  console.log(`\n===== 汇总 ${pass}/${results.length} 通过 =====`);
  fs.writeFileSync(path.join(ART, 'results.json'), JSON.stringify({
    at: new Date().toISOString(), base: BASE, summary: { total: results.length, pass, fail: results.length - pass }, results,
  }, null, 2));
  process.exitCode = results.every((r) => r.ok) ? 0 : 1;
})().catch((e) => { console.error('FATAL', e); process.exitCode = 1; });
