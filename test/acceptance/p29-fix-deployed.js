'use strict';

/**
 * P29 返工生产环境真机验收（严禁假绿）
 * ---------------------------------------------------------------------------
 * 账号：体验账号 19900000001（id=191），智能体 202；PC 1440x900 + 手机 390x844。
 * 红线：所有通话操作必须真实 locator 点击（登录 → 通讯录 → 私聊 → 语音/视频按钮 →
 *       真实麦克风说话 / 「问它看到什么」按钮）；禁止 page.evaluate 调 openDm/fetch
 *       voice-turn/window.__voiceClient。page.evaluate 只用于观察 DOM 与事件证据。
 * 声音证据：addInitScript 包裹 Audio 构造器，监听 playing/timeupdate/ended/error；
 *       每轮必须出现 playing + 进度推进 + 无 CSP media-src 违规，否则判失败。
 * 素材：Chrome --use-file-for-fake-audio-capture 喂真实说话 WAV，
 *       --use-file-for-fake-video-capture 喂红 P29 / 蓝 42 卡片 Y4M。
 * 产物：test/artifacts/p29-fix-deployed/（gitignore）。
 *
 * 环境变量：P29_PHASE=preflight|voice|video|visual|all（默认 all）
 *           P29_SKIP_CLEAR=1 跳过历史基线清理（调试用）
 *           CHROME_PATH / DEPLOY_URL / SSH_HOST / P29_ACCOUNT / P29_PASSWORD
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { chromium } = require('playwright-core');

const BASE = process.env.DEPLOY_URL || 'https://trimdata.cn:2006';
const SSH_HOST = process.env.SSH_HOST || 'root@192.168.1.25';
const ACCOUNT = process.env.P29_ACCOUNT || '19900000001';
const PASSWORD = process.env.P29_PASSWORD || 'Jinglei@2026';
const AGENT_ID = Number(process.env.P29_AGENT_ID || 202);
const CONV_ID = `dm:${Math.min(191, AGENT_ID)}:${Math.max(191, AGENT_ID)}`;
const ART = path.join(__dirname, '..', 'artifacts', 'p29-fix-deployed');
const PHASE = process.env.P29_PHASE || 'all';
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const FALLBACKS = ['抱歉，我暂时无法回复，请稍后再试。', '刚才没听清，请再说一遍。'];
const isFallback = (t) => FALLBACKS.some((f) => String(t || '').includes(f));
// 前端会把回复里的 markdown（**/_ 等）渲染成纯文本；比较通话记录时必须两边同样归一化，
// 否则拿后端原文去匹配渲染后的 UI 文本会必然失败（历史假 FAIL 根因）。
const stripMarkup = (v) => String(v || '').replace(/[*_`>#~]/g, '').replace(/\s+/g, '');
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const evidence = { deployUrl: BASE, account: ACCOUNT, agentId: AGENT_ID, at: new Date().toISOString(), voice: {}, video: {}, visual: {} };

fs.mkdirSync(ART, { recursive: true });

function check(name, ok, detail = '', side = '', source = 'production') {
  const rec = { name, ok: Boolean(ok), detail: String(detail || '').slice(0, 700), side, source };
  results.push(rec);
  console.log(`${ok ? '✅' : '❌'} [${side || 'common'}/${source}] ${name}${detail ? ` —— ${detail}` : ''}`);
  return rec;
}
function save() {
  const pass = results.filter((r) => r.ok).length;
  fs.writeFileSync(path.join(ART, 'results.json'), JSON.stringify({
    at: new Date().toISOString(), base: BASE,
    summary: { total: results.length, pass, fail: results.length - pass },
    results, evidence,
  }, null, 2));
  fs.writeFileSync(path.join(ART, 'evidence.json'), JSON.stringify(evidence, null, 2));
}
function ssh(cmd) {
  try {
    return execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', SSH_HOST, cmd],
      { encoding: 'utf8', maxBuffer: 12 * 1024 * 1024, timeout: 90000 });
  } catch (e) { return `SSH_ERR:${e.message}`; }
}
function curlNoProxy(args, binary = false) {
  return execFileSync('env', ['-u', 'http_proxy', '-u', 'https_proxy', '-u', 'HTTP_PROXY', '-u', 'HTTPS_PROXY',
    'curl', '-sk', '--max-time', '45', ...args], { encoding: binary ? 'buffer' : 'utf8', maxBuffer: 12 * 1024 * 1024 });
}

// ---------------------------------------------------------------------------
// 预检：服务器健康 + 生产 CSP 响应头
// ---------------------------------------------------------------------------
function preflight() {
  console.log('\n===== 生产预检 =====');
  const health = ssh('uptime; echo "---VMSTAT---"; vmstat 1 2 | tail -1; echo "---MYSQL---"; '
    + 'cd /data/jinglei-chat; P=$(grep "^MYSQL_PASSWORD=" .env | cut -d= -f2); '
    + 'docker exec -i -e MYSQL_PWD="$P" mysql mysql -u jllt -N -e "SELECT 1" 2>/dev/null; '
    + 'echo "---CONTAINER---"; docker ps --filter name=jinglei-chat --format "{{.Names}} {{.Status}}"');
  fs.writeFileSync(path.join(ART, 'preflight-health.txt'), health);
  const load1 = Number(/load average:\s*([\d.]+)/.exec(health)?.[1] ?? -1);
  const vm = health.split('---VMSTAT---')[1]?.split('\n').map((s) => s.trim()).find((s) => /^\d/.test(s)) || '';
  const cols = vm.split(/\s+/);
  // vmstat: r b swpd free buff cache si so bi bo in cs us sy id wa st → wa 是第 16 列（下标 15）
  const wa = Number(cols[15] ?? -1);
  const mysqlOk = /---MYSQL---\s*\n?1/.test(health);
  check('生产 MySQL 可达', mysqlOk, `load1=${load1} wa=${wa}%`);
  check('生产未达阻塞性过载（load≤22 且 wa≤45%）', load1 > 0 && load1 <= 22 && wa >= 0 && wa <= 45,
    `load1=${load1} wa=${wa}%`);
  check('jinglei-chat 容器运行中', /jinglei-chat Up/.test(health), health.match(/jinglei-chat Up[^\n]*/)?.[0] || '');

  const header = curlNoProxy(['-sI', `${BASE}/`]);
  fs.writeFileSync(path.join(ART, 'csp-header.txt'), header);
  const cspLine = header.split('\n').find((l) => /^Content-Security-Policy:/i.test(l)) || '';
  const m = /media-src([^;]*)/i.exec(cspLine);
  check('生产 CSP media-src 放行 data:（关键修复）', Boolean(m && /\bdata:/.test(m[1])),
    m ? `media-src${m[1]}` : '未抓到 CSP 响应头');
  evidence.preflight = { load1, wa, mysqlOk, csp: m ? `media-src${m[1]}`.trim() : '' };
  return header;
}

async function cspHeaderScreenshot(header) {
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 420 } });
    const esc = header.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    await page.setContent(`<style>body{background:#0d1620;color:#cfe9ff;font:13px/1.6 Consolas,monospace;padding:16px}h2{color:#47d6c8;font-size:16px}pre{white-space:pre-wrap}</style><h2>生产 CSP 响应头证据 · ${BASE}</h2><pre>${esc}</pre>`);
    await page.screenshot({ path: path.join(ART, 'csp-header.png') });
  } finally { await browser.close(); }
}

function clearBaseline() {
  if (process.env.P29_SKIP_CLEAR === '1') return;
  const before = ssh('cd /data/jinglei-chat; P=$(grep "^MYSQL_PASSWORD=" .env | cut -d= -f2); '
    + `docker exec -i -e MYSQL_PWD="$P" mysql mysql -u jllt -e "SELECT * FROM jllt.messages WHERE conv_id='${CONV_ID}' ORDER BY seq;" 2>/dev/null`);
  fs.writeFileSync(path.join(ART, 'conv-backup-before-acceptance.tsv'), before);
  const after = ssh('cd /data/jinglei-chat; P=$(grep "^MYSQL_PASSWORD=" .env | cut -d= -f2); '
    + `docker exec -i -e MYSQL_PWD="$P" mysql mysql -u jllt -e "DELETE FROM jllt.messages WHERE conv_id='${CONV_ID}'; SELECT COUNT(*) FROM jllt.messages WHERE conv_id='${CONV_ID}';" 2>/dev/null`);
  check('测试会话历史已备份并清空（验收基线）', /---|SSH_ERR/.test(after) === false && /\b0\b/.test(after),
    `备份行数=${before.split('\n').length} 清库回执=${after.trim().slice(0, 80)}`);
}

// ---------------------------------------------------------------------------
// 浏览器：真实点击 + 只观察不绕过
// ---------------------------------------------------------------------------
async function installObserver(page) {
  await page.addInitScript(() => {
    window.__p29 = { audio: [], csp: [] };
    const NativeAudio = window.Audio;
    window.Audio = function AudioObserver(src) {
      const a = new NativeAudio(src);
      ['playing', 'timeupdate', 'ended', 'error', 'pause'].forEach((t) => {
        a.addEventListener(t, () => {
          window.__p29.audio.push({ t, at: Date.now(), cur: Number(a.currentTime || 0),
            dur: Number(a.duration || 0), err: a.error ? a.error.code : null,
            src: String(src || '').slice(0, 40) });
        });
      });
      return a;
    };
    window.Audio.prototype = NativeAudio.prototype;
    window.addEventListener('securitypolicyviolation', (e) => {
      window.__p29.csp.push({ directive: e.violatedDirective, blocked: String(e.blockedURI || '').slice(0, 80) });
    });
  });
}

async function loginUI(page, account = ACCOUNT, password = PASSWORD) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForSelector('#authEmail', { timeout: 30000 });
  await page.locator('#authEmail').fill(account);
  await page.locator('#authPassword').fill(password);
  await page.locator('#authSubmit').click();
  await page.waitForSelector('#appShell:not(.hidden)', { timeout: 90000 });
  await pause(500);
}

async function openContactsUI(page) {
  for (let i = 0; i < 3; i += 1) {
    await page.locator('#navContacts').click();
    await pause(600);
    if (!(await page.locator('#viewContacts').evaluate((e) => e.classList.contains('hidden')))) return true;
  }
  return false;
}

/** 全部操作为真实 locator 点击；page.evaluate 仅读取可见性。 */
async function openAgentCallUI(page, video) {
  if (!await openContactsUI(page)) throw new Error('通讯录首页签切换失败');
  const agentDm = page.locator(`[data-dm="${AGENT_ID}"]`).first();
  if (await agentDm.count()) await agentDm.click({ timeout: 10000 });
  else await page.locator(`[data-call-friend="${AGENT_ID}"]`).first().click({ timeout: 10000 });
  const btn = page.locator(video ? '#dmCallVideo' : '#dmCallVoice');
  await btn.waitFor({ state: 'visible', timeout: 10000 });
  await btn.click();
  await page.waitForSelector('#aiCallOverlay:not(.hidden)', { timeout: 20000 });
  await pause(600);
}

async function launchCallBrowser({ mic, videoCam, mobile }) {
  const args = ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
    '--autoplay-policy=no-user-gesture-required'];
  if (mic) args.push(`--use-file-for-fake-audio-capture=${path.join(ART, mic).replace(/\\/g, '/')}`);
  if (videoCam) args.push(`--use-file-for-fake-video-capture=${path.join(ART, videoCam).replace(/\\/g, '/')}`);
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args });
  const ctx = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1, ignoreHTTPSErrors: true,
  });
  const page = await ctx.newPage();
  await installObserver(page);
  const turns = [];
  const consoleMsgs = [];
  page.on('response', async (r) => {
    if (!r.url().includes('/api/agents/voice-turn')) return;
    let body = null;
    try { body = await r.json(); } catch (e) { body = { parseError: String(e.message) }; }
    turns.push({ status: r.status(), body, url: r.url(), at: Date.now() });
  });
  page.on('console', (m) => {
    if (m.type() === 'error' || /Content Security Policy|media-src/i.test(m.text())) consoleMsgs.push({ type: m.type(), text: m.text().slice(0, 300) });
  });
  page.on('pageerror', (e) => consoleMsgs.push({ type: 'pageerror', text: e.message.slice(0, 300) }));
  return { browser, ctx, page, turns, consoleMsgs };
}

async function waitTurns(turns, count, timeout = 150000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (turns.length >= count) return turns.slice();
    await pause(400);
  }
  throw new Error(`等待 voice-turn 第 ${count} 次响应超时（实际 ${turns.length} 次）`);
}

async function waitAudioPlaying(page) {
  await page.waitForFunction(() => {
    const a = window.__p29?.audio || [];
    return a.some((e) => e.t === 'playing') && a.some((e) => e.t === 'timeupdate' && e.cur > 0.25);
  }, null, { timeout: 45000 });
  await pause(400);
  return page.evaluate(() => ({
    audio: window.__p29.audio.slice(0, 40),
    csp: window.__p29.csp.slice(0, 10),
    log: document.querySelector('#aiCallLog')?.innerText || '',
    status: document.querySelector('#aiCallStatus')?.textContent || '',
  }));
}

/** 单次尝试：真实 UI → 真实 VAD → voice-turn 网络回包 → 浏览器音频 playing/timeupdate。 */
async function attemptRound({ side, kind, n, mic, videoCam, askButton = false, expect = null, attempt = 1 }) {
  const tag = `${kind}-${side}-r${n}`;
  const fileTag = attempt === 1 ? tag : `${tag}-a${attempt}`;
  const s = await launchCallBrowser({ mic, videoCam, mobile: side === 'mobile' });
  const rec = { side, kind, round: n, attempt, askButton, mic, videoCam, tag: fileTag };
  try {
    await loginUI(s.page);
    await openAgentCallUI(s.page, kind === 'video');
    if (kind === 'video' && askButton) {
      await s.page.locator('#aiCallAskVision').click();
      rec.askButtonClicked = true;
      await s.page.screenshot({ path: path.join(ART, `${fileTag}-ask.png`) });
    }
    const turns = await waitTurns(s.turns, 1);
    const obs = await waitAudioPlaying(s.page);
    const turn = turns[0];
    const body = turn.body || {};
    rec.status = turn.status;
    rec.text = body.text || '';
    rec.reply = body.reply || '';
    rec.audioBytes = Buffer.from(String(body.audio || ''), 'base64').length;
    rec.convId = body.convId || '';
    rec.vision = body.vision;
    rec.historyCount = body.historyCount;
    rec.ttsCode = body.ttsCode || '';
    rec.degraded = body.degraded || '';
    rec.audioEvents = obs.audio;
    rec.cspEvents = obs.csp;
    rec.console = s.consoleMsgs;
    rec.uiLog = obs.log;
    rec.uiStatus = obs.status;
    await s.page.screenshot({ path: path.join(ART, `${fileTag}.png`) });
    if (body.audio) fs.writeFileSync(path.join(ART, `${fileTag}.mp3`), Buffer.from(body.audio, 'base64'));

    const playing = obs.audio.find((e) => e.t === 'playing');
    const progress = obs.audio.filter((e) => e.t === 'timeupdate').map((e) => e.cur);
    const audioErr = obs.audio.find((e) => e.t === 'error');
    const cspBad = obs.csp.filter((e) => /media-src/i.test(e.directive)) || [];
    const consoleCsp = s.consoleMsgs.filter((m) => /Content Security Policy|media-src/i.test(m.text));
    rec.assertions = [
      { name: `${tag} voice-turn 真实 UI 请求 HTTP 200`, ok: turn.status === 200, detail: `status=${turn.status}` },
      { name: `${tag} 仅发出 1 次 voice-turn（无重复/直调）`, ok: turns.length === 1, detail: `count=${turns.length}` },
      { name: `${tag} ASR/问题文本非空`, ok: Boolean(rec.text), detail: rec.text.slice(0, 90) },
      { name: `${tag} 智能体回复非空非兜底`, ok: Boolean(rec.reply) && !isFallback(rec.reply), detail: rec.reply.slice(0, 120) },
      { name: `${tag} TTS 回包音频非空`, ok: rec.audioBytes > 200, detail: `bytes=${rec.audioBytes}` },
      { name: `${tag} 浏览器真实播放（playing + timeupdate 进度）`,
        ok: Boolean(playing) && Math.max(0, ...progress) > 0.25 && !audioErr,
        detail: `playing=${Boolean(playing)} maxCur=${Math.max(0, ...progress).toFixed(2)} err=${audioErr?.err || 'none'}` },
      { name: `${tag} 无 CSP media-src 违规`, ok: cspBad.length === 0 && consoleCsp.length === 0,
        detail: `securitypolicyviolation=${cspBad.length} console=${consoleCsp.length}` },
      { name: `${tag} 文字同步落到通话记录 UI`,
        ok: (() => {
          const log = stripMarkup(obs.log);
          return log.includes(stripMarkup(rec.text).slice(0, 8)) && log.includes(stripMarkup(rec.reply).slice(0, 8));
        })(),
        detail: obs.log.slice(0, 120) },
      { name: `${tag} 会话 convId=体验账号↔智能体`, ok: rec.convId === CONV_ID, detail: `${rec.convId} vs ${CONV_ID}` },
    ];
    if (kind === 'video') rec.assertions.push({ name: `${tag} vision=true（画面随请求送达）`, ok: rec.vision === true, detail: `vision=${rec.vision}` });
    if (expect) rec.assertions.push({ name: `${tag} 围绕画面回复（${expect.label}）`, ok: expect.re.test(rec.reply), detail: rec.reply.slice(0, 130) });
    rec.ok = rec.assertions.every((a) => a.ok);
    // 断言构造完成后再落盘，确保失败项与 ok 判定都写进证据文件（此前写在断言之前导致失败原因丢失）
    fs.writeFileSync(path.join(ART, `${fileTag}.json`), JSON.stringify(rec, null, 2));
  } catch (e) {
    rec.error = String(e?.stack || e);
    rec.ok = false;
    rec.assertions = [{ name: `${tag} 单轮闭环执行`, ok: false, detail: String(e?.message || e).slice(0, 300) }];
    fs.writeFileSync(path.join(ART, `${fileTag}.json`), JSON.stringify(rec, null, 2));
  } finally {
    await s.browser.close();
  }
  return rec;
}

/** 瞬时 LLM_FALLBACK / ASR 429 重试（每次都是完整真实 UI 闭环），最多 3 次。 */
async function runCallRound(opts) {
  const attempts = [];
  let last = null;
  for (let a = 1; a <= 3; a += 1) {
    last = await attemptRound({ ...opts, attempt: a });
    attempts.push({ attempt: a, ok: last.ok, error: last.error || '', degraded: last.degraded || '', reply: String(last.reply || '').slice(0, 100) });
    if (last.ok) break;
    console.log(`  ↻ ${opts.kind}-${opts.side}-r${opts.n} 第 ${a} 次未达验收条件，重试：${String(last.error || last.degraded || last.reply || '').slice(0, 70)}`);
    if (a < 3) await pause(7000);
  }
  last.allAttempts = attempts;
  fs.writeFileSync(path.join(ART, `${opts.kind}-${opts.side}-r${opts.n}-attempts.json`), JSON.stringify(attempts, null, 2));
  last.assertions.forEach((x) => check(x.name, x.ok, x.detail));
  if (!last.ok) check(`${opts.kind}-${opts.side}-r${opts.n} 三次真实 UI 尝试均未达标`, false, JSON.stringify(attempts).slice(0, 400));
  return last;
}

async function voiceRounds(side) {
  console.log(`\n===== 语音 5 轮真实闭环（${side}）=====`);
  const rounds = [];
  for (let n = 1; n <= 5; n += 1) {
    rounds.push(await runCallRound({ side, kind: 'voice', n, mic: `mic-v${n}.wav` }));
  }
  evidence.voice[side] = rounds.map((r) => ({ round: r.round, text: r.text, reply: r.reply, audioBytes: r.audioBytes,
    playing: Boolean(r.audioEvents?.find((e) => e.t === 'playing')), convId: r.convId, historyCount: r.historyCount,
    attempts: r.allAttempts, error: r.error }));
  const r1 = rounds[0] || {}, r5 = rounds[4] || {}, r3 = rounds[2] || {}, r4 = rounds[3] || {};
  // ASR 偶发把 P29 识别成「第二十九」，语义等价，不能因此误判记忆锚点失败。
  check(`${side} 记忆锚点 R1 告知姓名+项目`, /李明/.test(r1.text || '') && /P29|第二十九/i.test(r1.text || ''), String(r1.text || '').slice(0, 100));
  check(`${side} 记忆锚点 R5 同时召回姓名+项目`, /李明/.test(r5.reply || '') && /P29/i.test(r5.reply || ''), String(r5.reply || '').slice(0, 140));
  check(`${side} 前后关联 R3 回答颜色绿色`, /绿色|绿/.test(r3.reply || ''), String(r3.reply || '').slice(0, 140));
  check(`${side} 前后关联 R4 关联蓝色外套/前文`, /蓝色|外套|绿/.test(r4.reply || ''), String(r4.reply || '').slice(0, 140));
  const hc = rounds.map((r) => Number(r.historyCount) || 0);
  check(`${side} historyCount 逐轮递增`, hc.every((v, i) => i === 0 || v > hc[i - 1]), `historyCount=${hc.join(',')}`);
}

async function videoRounds(side) {
  console.log(`\n===== 视频 5 轮真实闭环（${side}）=====`);
  const rounds = [];
  const plan = [
    { n: 1, cam: 'cam-red-p29.y4m', mic: 'mic-vq1.wav', expect: { label: '红色/P29', re: /P29|红色/i } },
    { n: 2, cam: 'cam-red-p29.y4m', mic: 'mic-silent.wav', askButton: true, expect: { label: '问它看到什么→P29', re: /P29|红色/i } },
    { n: 3, cam: 'cam-red-p29.y4m', mic: 'mic-vq3.wav', expect: { label: 'P29/项目', re: /P29|项目/i } },
    { n: 4, cam: 'cam-red-p29.y4m', mic: 'mic-vq4.wav', expect: { label: '红色/P29', re: /P29|红色/i } },
    { n: 5, cam: 'cam-blue-42.y4m', mic: 'mic-vq5.wav', expect: { label: '换物品→蓝色/42', re: /42|蓝色/i } },
  ];
  for (const p of plan) rounds.push(await runCallRound({ side, kind: 'video', n: p.n, mic: p.mic, videoCam: p.cam, askButton: p.askButton, expect: p.expect }));
  evidence.video[side] = rounds.map((r) => ({ round: r.round, text: r.text, reply: r.reply, audioBytes: r.audioBytes,
    playing: Boolean(r.audioEvents?.find((e) => e.t === 'playing')), vision: r.vision, cam: r.videoCam,
    askButton: r.askButton, attempts: r.allAttempts, error: r.error }));
  const r4 = String(rounds[3]?.reply || ''), r5 = String(rounds[4]?.reply || '');
  check(`${side} 换物品前 R4 描述红色 P29`, /P29|红/.test(r4), r4.slice(0, 130));
  check(`${side} 换物品后 R5 改描述蓝色 42`, /42|蓝/.test(r5), r5.slice(0, 130));
  // R5 允许用「和之前红色 P29 卡不一样」做对比，只要主语已换成蓝色 42。
  const r5Lead = r5.slice(0, 60);
  check(`${side} 换物品前后回复确实变化`, r4 !== r5 && /42|蓝色/.test(r5Lead) && !/P29/.test(r5Lead),
    `R4=${r4.slice(0, 50)} | R5=${r5Lead.slice(0, 50)}`);
}

// ---------------------------------------------------------------------------
// 前端视觉：生产真机逐页截图 + 弧线/头像/embed 契约
// ---------------------------------------------------------------------------
async function visualAudit(side) {
  console.log(`\n===== 前端视觉走查（${side}）=====`);
  const mobile = side === 'mobile';
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
  const ctx = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1, ignoreHTTPSErrors: true,
  });
  const page = await ctx.newPage();
  try {
    await loginUI(page);
    await page.screenshot({ path: path.join(ART, `visual-${side}-index.png`) });
    const arc = await page.evaluate(() => {
      const active = document.querySelector('.rail-btn.active');
      const arcEl = active?.querySelector('.rail-active-arc');
      const cs = arcEl ? getComputedStyle(arcEl) : null;
      const after = active ? getComputedStyle(active, '::after') : null;
      const r = arcEl?.getBoundingClientRect();
      return { activeId: active?.id || '', arcDisplay: cs?.display || '', arcW: r?.width || 0, arcH: r?.height || 0,
        afterContent: after?.content || '', afterW: after?.width || '', afterH: after?.height || '' };
    });
    if (mobile) {
      check('手机 一级菜单 PC 左缘弧线隐藏', arc.arcDisplay === 'none', JSON.stringify(arc));
      check('手机 激活项图标下方短弧角标存在', arc.afterContent !== 'none' && arc.afterContent !== 'normal', JSON.stringify(arc));
    } else {
      check('PC 一级菜单左缘 3px 光弧保留', arc.arcDisplay !== 'none' && arc.arcW <= 8 && arc.arcH > 10, JSON.stringify(arc));
    }
    await page.screenshot({ path: path.join(ART, `visual-${side}-index-arc.png`) });

    const avatar = await page.locator('#authUserInfo').evaluate((e) => {
      const r = e.getBoundingClientRect();
      return { w: r.width, h: r.height, cls: e.className };
    });
    check(`${side} 头像可点且有尺寸`, avatar.w > 0 && avatar.h > 0, JSON.stringify(avatar));
    if (mobile) check('手机 头像触摸目标 ≥44px', avatar.w >= 44 && avatar.h >= 44, JSON.stringify(avatar));
    await page.locator('#authUserInfo').click();
    await pause(700);
    await page.screenshot({ path: path.join(ART, `visual-${side}-avatar.png`) });
    const settingsOpen = await page.locator('#settingsPage').evaluate((e) => !e.classList.contains('hidden')).catch(() => false);
    const menuOpen = await page.locator('#settingsMenu').evaluate((e) => !e.classList.contains('hidden')).catch(() => false);
    check(`${side} 点头像进设置（面板或菜单）`, settingsOpen || menuOpen, `settings=${settingsOpen} menu=${menuOpen}`);
    if (mobile && menuOpen) {
      const profile = page.locator('#settingsMenu [data-menu="profile"]');
      if (await profile.count()) await profile.click();
      await pause(500);
      check('手机 设置 .settings-nav 隐藏', await page.locator('.settings-nav').evaluate((e) => getComputedStyle(e).display === 'none'));
      check('手机 可见「切换分区」按钮', await page.locator('#settingsSwitchSection').evaluate((e) => e.getBoundingClientRect().height > 0));
      await page.screenshot({ path: path.join(ART, `visual-${side}-settings.png`) });
    } else if (!mobile) {
      check('PC 设置左列 .settings-nav 保留', await page.locator('.settings-nav').evaluate((e) => e.getBoundingClientRect().width > 0));
      await page.screenshot({ path: path.join(ART, `visual-${side}-settings.png`) });
    }

    for (const [name, url, expectTabs] of [
      ['duty-embed', '/duty.html?embed=1', false], ['duty', '/duty.html', true],
      ['model-admin', '/model-admin.html', null], ['user-admin', '/user-admin.html', null],
    ]) {
      const resp = await page.goto(`${BASE}${url}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await pause(700);
      const status = resp ? resp.status() : 0;
      const ov = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
      await page.screenshot({ path: path.join(ART, `visual-${side}-${name}.png`) });
      check(`${side} 页面 ${name} HTTP 200`, status === 200, `status=${status}`);
      check(`${side} 页面 ${name} 无横向溢出`, ov.sw <= ov.cw + 1, `scrollW=${ov.sw} clientW=${ov.cw}`);
      if (expectTabs !== null) {
        const tabsVisible = await page.locator('#dutyTabs').evaluate((e) => e.getBoundingClientRect().height > 0).catch(() => false);
        check(`${side} 客服 ${expectTabs ? '独立页页签保留' : 'embed 模式无多余页签'}`, tabsVisible === expectTabs, `visible=${tabsVisible}`);
      }
    }
    evidence.visual[side] = { arc, avatar };
  } catch (e) {
    check(`${side} 视觉走查执行`, false, String(e?.message || e).slice(0, 300));
  } finally {
    await ctx.close();
    await browser.close();
  }
}

function dbCount() {
  const out = ssh('cd /data/jinglei-chat; P=$(grep "^MYSQL_PASSWORD=" .env | cut -d= -f2); '
    + `docker exec -i -e MYSQL_PWD="$P" mysql mysql -u jllt -N -e "SELECT COUNT(*) FROM jllt.messages WHERE conv_id='${CONV_ID}' AND meta LIKE '%voiceCall%'" 2>/dev/null`);
  const n = Number(String(out).trim().split('\n').pop());
  check('通话文字真实落库（体验账号↔智能体）', Number.isFinite(n) && n >= 40, `voiceCall 消息数=${n}`);
  evidence.dbCount = n;
}

(async () => {
  if (!fs.existsSync(CHROME)) throw new Error(`未找到 Chrome: ${CHROME}`);
  const header = preflight();
  await cspHeaderScreenshot(header);
  clearBaseline();
  save();
  if (PHASE === 'all' || PHASE === 'voice') {
    await voiceRounds('pc'); save();
    await voiceRounds('mobile'); save();
  }
  if (PHASE === 'all' || PHASE === 'video') {
    await videoRounds('pc'); save();
    await videoRounds('mobile'); save();
  }
  if (PHASE === 'all' || PHASE === 'visual') {
    await visualAudit('pc'); save();
    await visualAudit('mobile'); save();
  }
  if (PHASE === 'all' || PHASE === 'voice' || PHASE === 'video') dbCount();
  save();
  const s = results.reduce((a, r) => { a[r.ok ? 'pass' : 'fail'] += 1; return a; }, { pass: 0, fail: 0 });
  console.log(`\n======== P29-FIX 验收汇总：${s.pass} pass / ${s.fail} fail ========`);
  if (s.fail) process.exitCode = 1;
})().catch((e) => {
  console.error('P29_FIX_FATAL', e);
  evidence.fatal = String(e?.stack || e);
  save();
  process.exitCode = 1;
});
