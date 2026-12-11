'use strict';

/**
 * Phase 0 验收脚本：群聊 @ 智能体文字参与 + 虚拟身份骨架（不碰媒体/推流）。
 *
 * 用法：AGENT_TEST_URL=http://127.0.0.1:3100 node test/manual/agent-participation-p0.js
 * 可选：AGENT_TEST_SESSION（复用已有 session Cookie）、AGENT_TEST_ACCOUNT/AGENT_TEST_PASSWORD、
 *       CHROME_PATH（默认系统 Chrome）、AGENT_TEST_SKIP_DB=1（部署在远端时跳过直连库校验）。
 *
 * 断言覆盖 §7 Phase 0：同 grp:<gid> 回复、虚拟身份不进 WS peers、不写 sessions、
 * agent_participations/agent_speech_events 有轨迹、PC 1440×900 + 手机 390×844 无 JS 报错。
 */

const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const BASE = process.env.AGENT_TEST_URL || 'http://127.0.0.1:3100';
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const ACCOUNT = process.env.AGENT_TEST_ACCOUNT || '13900000001';
const PASSWORD = process.env.AGENT_TEST_PASSWORD || '123456';
const OUT = path.join(__dirname, '..', 'artifacts');
const results = [];

function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function login() {
  if (process.env.AGENT_TEST_SESSION) return process.env.AGENT_TEST_SESSION;
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account: ACCOUNT, password: PASSWORD }),
  });
  if (!res.ok) throw new Error(`登录失败 ${res.status} ${await res.text()}`);
  const token = ((res.headers.get('set-cookie') || '').match(/session=([^;]+)/) || [])[1];
  if (!token) throw new Error('缺少 session Cookie');
  return token;
}

async function contextWithCookie(browser, token, viewport, isMobile) {
  const ctx = await browser.newContext({ viewport, isMobile, hasTouch: isMobile });
  await ctx.addCookies([{ name: 'session', value: token, domain: new URL(BASE).hostname, path: '/' }]);
  // 捕获 welcome.peers —— 虚拟智能体绝不能出现在 WS 在线终端列表里。
  await ctx.addInitScript(() => {
    window.__p0Welcome = [];
    const BaseWS = window.WebSocket;
    window.WebSocket = class extends BaseWS {
      set onmessage(fn) {
        super.onmessage = (event) => {
          try {
            const msg = JSON.parse(event.data);
            if (msg && msg.type === 'welcome') window.__p0Welcome.push(msg);
          } catch { /* ignore */ }
          if (typeof fn === 'function') fn(event);
        };
      }
    };
  });
  return ctx;
}

async function openGroupDetail(page) {
  // 手机端可能已打开群详情 modal（同一会话），先关掉再点，避免被拦截。
  const alreadyOpen = await page.locator('#groupModal:not(.hidden)').count();
  if (alreadyOpen) {
    await page.locator('#groupModalClose').click();
    await page.locator('#groupModal.hidden').waitFor({ timeout: 4000 }).catch(() => {});
  }
  await page.locator('#groupInfoBtn').click();
  await page.locator('#groupModal:not(.hidden)').waitFor({ timeout: 8000 });
  await page.waitForFunction(() => window.__voiceClient?.chat?.getState()?.groupDetail?.members?.length > 0,
    null, { timeout: 8000 });
}

async function verifyAiBadge(page, botId) {
  return page.evaluate((id) => {
    const rows = [...document.querySelectorAll('#gdMembers .gd-member-row')];
    const row = rows.find((r) => r.querySelector(`[data-kick="${id}"]`))
      || rows.find((r) => r.textContent.includes('智能体'));
    return { rows: rows.length, badge: !!row?.querySelector('.gd-ai-tag'), text: row?.textContent?.trim().slice(0, 60) };
  }, botId);
}

async function verifyDb(gid, botId) {
  if (process.env.AGENT_TEST_SKIP_DB === '1') return { skipped: true };
  const { loadConfig } = require('../../lib/config');
  const { createDb, closeDb } = require('../../lib/db');
  const cfg = loadConfig();
  // 红线：整份 config 透传，只传 dataDir/filename 会丢 MySQL 配置并静默退回 SQLite。
  const db = await createDb({
    dataDir: cfg.data.dir,
    filename: cfg.data.filename,
    codeIntervalMs: cfg.auth?.codeIntervalMs,
    mysql: cfg.mysql.enabled ? cfg.mysql : null,
  });
  try {
    let participation = null;
    for (let i = 0; i < 15; i += 1) {
      participation = await db.prepare(`
        SELECT * FROM agent_participations
        WHERE agent_user_id=? AND scope='grp' AND scope_id=? AND ended_at IS NULL
        ORDER BY id DESC LIMIT 1
      `).get(botId, String(gid));
      if (participation) break;
      await new Promise((r) => setTimeout(r, 600));
    }
    const events = participation ? await db.prepare(`
      SELECT direction,transcript,reply FROM agent_speech_events
      WHERE participation_id=? AND direction='out' ORDER BY id DESC LIMIT 5
    `).all(participation.id) : [];
    const sessions = await db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id=?').get(botId);
    return { participation, events, agentSessions: Number(sessions?.n) || 0 };
  } finally {
    await closeDb(db);
  }
}

(async () => {
  if (!fs.existsSync(CHROME)) throw new Error(`找不到 Chrome: ${CHROME}`);
  const token = await login();
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
  let pcCtx;
  try {
    // ---------- PC：建群 → @智能体 → 同群回复 → 徽标 → WS peers 隔离 ----------
    pcCtx = await contextWithCookie(browser, token, { width: 1440, height: 900 }, false);
    const pc = await pcCtx.newPage();
    const pcErrors = [];
    pc.on('pageerror', (e) => pcErrors.push(String(e.message)));
    pc.on('dialog', (d) => d.accept());
    await pc.goto(`${BASE}/index.html`, { waitUntil: 'domcontentloaded' });
    await pc.waitForFunction(() => !!window.__voiceClient?.chat, null, { timeout: 25000 });

    const agents = await (await pc.request.get(`${BASE}/api/agents`)).json();
    const bot = (agents.agents || []).find((a) => String(a.name).includes('风扇')) || (agents.agents || [])[0];
    if (!bot) throw new Error('服务端没有可用智能体');
    const botId = Number(bot.userId);
    const botName = bot.name || '智能体';

    await pc.locator('#groupCreateBtn').click();
    await pc.locator('#groupNameInput').fill(`P0参会验收-${Date.now()}`);
    await pc.evaluate((name) => {
      const label = [...document.querySelectorAll('#groupMemberPicker label')]
        .find((l) => !l.textContent.includes(name));
      label?.querySelector('input')?.click();
    }, botName);
    await pc.locator('#groupCreateSubmit').click();
    await pc.waitForFunction(() => Number(window.__voiceClient.chat.getState().currentGroupId) > 0, null, { timeout: 15000 });
    const gid = await pc.evaluate(() => Number(window.__voiceClient.chat.getState().currentGroupId));
    check('建群成功', gid > 0, `gid=${gid}`);

    await pc.locator('#chatInput').fill('@');
    await pc.locator('#agentMention [data-agent-id]').first().waitFor({ state: 'visible', timeout: 8000 });
    await pc.locator(`#agentMention [data-agent-id="${botId}"]`).first().click();
    await pc.locator('#chatInput').type(' 开风扇');
    await pc.locator('#chatForm').evaluate((f) => f.requestSubmit());

    let replied = false;
    for (let i = 0; i < 25; i += 1) {
      await pc.waitForTimeout(900);
      replied = await pc.evaluate((id) => (window.__voiceClient.chat.getState().groupMessages || [])
        .some((m) => Number(m.senderId) === id && m.kind === 'text'), botId);
      if (replied) break;
    }
    check('群 @ 后同 grp 会话收到智能体文字回复', replied);
    const conv = await pc.evaluate((id) => (window.__voiceClient.chat.getState().groupMessages || [])
      .find((m) => Number(m.senderId) === id)?.convId, botId);
    check('回复落在 grp:<gid> 语义会话', !conv || conv === `grp:${gid}`, String(conv));

    await openGroupDetail(pc);
    const badge = await verifyAiBadge(pc, botId);
    check('群成员列表 AI 徽标来自参与状态', badge.badge, `${badge.rows} 行 ${badge.text}`);
    await pc.screenshot({ path: path.join(OUT, `agent-p0-pc-${gid}.png`).replace(/\\/g, '/') });

    const welcomes = await pc.evaluate(() => window.__p0Welcome || []);
    const peers = welcomes.flatMap((w) => w.peers || []);
    const virtualInPeers = peers.filter((p) => String(p.id).startsWith('agent:') || !/^\d{6}$/.test(String(p.id)));
    check('WS peers 在线终端列表不含虚拟智能体', virtualInPeers.length === 0,
      `${peers.length} 个终端，异常 ${virtualInPeers.length}`);

    const db = await verifyDb(gid, botId);
    if (!db.skipped) {
      check('agent_participations 有活跃记录', !!db.participation,
        db.participation ? `state=${db.participation.state}` : '未找到');
      check('agent_speech_events 有文本轨迹（direction=out）', db.events.some((e) => e.transcript && e.reply),
        `${db.events.length} 条`);
      check('智能体无 sessions 登录凭证', db.agentSessions === 0, `${db.agentSessions} 条`);
    }

    // ---------- 手机：同一群可见回复与 AI 徽标，无 JS 报错/横向溢出 ----------
    const mobileCtx = await contextWithCookie(browser, token, { width: 390, height: 844 }, true);
    const mobile = await mobileCtx.newPage();
    const mobileErrors = [];
    mobile.on('pageerror', (e) => mobileErrors.push(String(e.message)));
    await mobile.goto(`${BASE}/index.html`, { waitUntil: 'domcontentloaded' });
    await mobile.waitForFunction(() => !!window.__voiceClient?.chat, null, { timeout: 25000 });
    await mobile.waitForSelector(`[data-group="${gid}"]`, { timeout: 15000 });
    await mobile.locator(`[data-group="${gid}"]`).first().click();
    await mobile.waitForFunction((id) => (window.__voiceClient.chat.getState().groupMessages || [])
      .some((m) => Number(m.senderId) === id), botId, { timeout: 15000 });
    await openGroupDetail(mobile);
    const mobileBadge = await verifyAiBadge(mobile, botId);
    const overflow = await mobile.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    fs.mkdirSync(OUT, { recursive: true });
    await mobile.screenshot({ path: path.join(OUT, `agent-p0-mobile-${gid}.png`).replace(/\\/g, '/') });
    check('手机 390×844 可见 AI 徽标', mobileBadge.badge);
    check('手机无横向溢出', overflow <= 2, `${overflow}px`);
    check('PC 无 JS 报错', pcErrors.length === 0, pcErrors.slice(0, 2).join(' | '));
    check('手机无 JS 报错', mobileErrors.length === 0, mobileErrors.slice(0, 2).join(' | '));
    await mobileCtx.close();

    // 清理测试群
    await openGroupDetail(pc);
    await pc.locator('#gdDissolveBtn').click();
    await pc.waitForFunction(() => !window.__voiceClient.chat.getState().currentGroupId, null, { timeout: 10000 });
  } finally {
    await pcCtx?.close().catch(() => {});
    await browser.close();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nPhase 0 验收：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) process.exitCode = 1;
})().catch((err) => {
  console.error('Phase 0 验收脚本异常:', err?.stack || err);
  process.exitCode = 1;
});
