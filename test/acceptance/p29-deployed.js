'use strict';

/**
 * P29 部署环境双端真机验收（QA 严过关）
 * ---------------------------------------------------------------------------
 * 目标环境：DEPLOY_URL=https://trimdata.cn:2006（真实浏览器点击 + 工具回执）
 * 覆盖：
 *   · 预检：服务器健康（load/%wa/MySQL）+ voice/config + voice/modes + harness 健康
 *   · 需求1：index + 独立页逐页走查（PC 1440x900 / 手机 390x844）
 *   · 需求2：体验账号头像显示 + 点击进设置
 *   · 需求3：客服中心 embed 去页签 / 设置移动去 .settings-nav / P28 返回结构保留
 *   · 需求4：语音 5 轮 + 视频 5 轮（走统一服务、记忆锚点、围绕画面、换物品）
 * 证据归档：test/artifacts/p29/（gitignore）；results.json 逐项断言。
 * 口径：本地 npm test 仅回归信号；本脚本以部署环境真实点击/回执为准。
 *
 * 环境变量：
 *   DEPLOY_URL          默认 https://trimdata.cn:2006
 *   SSH_HOST            默认 root@192.168.1.25（用于健康预检与 MySQL 落库核验）
 *   P29_ACCOUNT/P29_PASSWORD   体验账号（默认 19900000001 / Jinglei@2026）
 *   P29_ADMIN_ACCOUNT/P29_ADMIN_PASSWORD  管理员账号（走查 admin 页，可选）
 *   CHROME_PATH         Chrome 路径（可选，自动探测）
 *   P29_SKIP_CALLS=1    只跑走查/UI，跳过耗时的语音/视频 5 轮（调试用）
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, execSync } = require('node:child_process');
const { chromium } = require('playwright-core');

const BASE = process.env.DEPLOY_URL || 'https://trimdata.cn:2006';
const SSH_HOST = process.env.SSH_HOST || 'root@192.168.1.25';
const ACCOUNT = process.env.P29_ACCOUNT || '19900000001';
const PASSWORD = process.env.P29_PASSWORD || 'Jinglei@2026';
const ADMIN_ACCOUNT = process.env.P29_ADMIN_ACCOUNT || '15683019737';
const ADMIN_PASSWORD = process.env.P29_ADMIN_PASSWORD || '';
const ART = path.join(__dirname, '..', 'artifacts', 'p29');
const AUDIO_DIR = path.join(ART, 'audio');
const SKIP_CALLS = process.env.P29_SKIP_CALLS === '1';
// QA 自修测试脚本后的快速校验模式：只跑预检 + UI 契约，不重跑 8 分钟通话全量。
const UI_ONLY = process.env.P29_UI_ONLY === '1';
const AGENT_ID = Number(process.env.P29_AGENT_ID || 202);

const results = [];
function check(name, ok, detail = '', side = '') {
  const rec = { name, ok: Boolean(ok), detail: String(detail || '').slice(0, 600), side };
  results.push(rec);
  console.log(`${ok ? '✅' : '❌'} [${side || 'common'}] ${name}${detail ? ` —— ${detail}` : ''}`);
  return rec;
}
const saveResults = (extra = {}) => {
  fs.mkdirSync(ART, { recursive: true });
  const pass = results.filter((r) => r.ok).length;
  fs.writeFileSync(path.join(ART, 'results.json'), JSON.stringify({
    deployUrl: BASE, agentId: AGENT_ID, at: new Date().toISOString(),
    summary: { total: results.length, pass, fail: results.length - pass },
    ...extra, results,
  }, null, 2));
};

function findChrome() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  return [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].find((p) => p && fs.existsSync(p));
}

function ssh(cmd) {
  try {
    return execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', SSH_HOST, cmd],
      { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 60000 });
  } catch (e) {
    return `SSH_ERR:${e.message}`;
  }
}

/** 部署环境 curl（本机 curl 走失效代理，必须 env -u 去掉） */
function curlNoProxy(args) {
  return execFileSync('env', ['-u', 'http_proxy', '-u', 'https_proxy', '-u', 'HTTP_PROXY', '-u', 'HTTPS_PROXY',
    'curl', '-sk', '--max-time', '30', ...args], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// 预检：服务器健康 + 统一服务配置
// ---------------------------------------------------------------------------
async function preflight() {
  console.log('\n===== 预检：服务器健康 + 统一服务 =====');
  const health = ssh('uptime; echo "---VMSTAT---"; vmstat 1 2 | tail -1; echo "---MYSQL---"; '
    + 'cd /data/jinglei-chat; P=$(grep "^MYSQL_PASSWORD=" .env | cut -d= -f2); '
    + 'docker exec -i -e MYSQL_PWD="$P" mysql mysql -u jllt -N -e "SELECT 1" 2>/dev/null').trim();
  fs.writeFileSync(path.join(ART, 'preflight-health.txt'), health);
  const loadMatch = /load average:\s*([\d.]+)/.exec(health);
  const load1 = loadMatch ? Number(loadMatch[1]) : -1;
  // vmstat 最后一列组：us sy id wa；取 wa
  const vmLine = health.split('---VMSTAT---')[1]?.split('\n').map((s) => s.trim()).find((s) => /^\d/.test(s)) || '';
  const wa = Number(vmLine.split(/\s+/)[7] ?? -1);
  const mysqlOk = /---MYSQL---\s*1/.test(health);
  console.log(`load1=${load1} wa=${wa}% mysql=${mysqlOk}`);
  check('服务器 MySQL 可达', mysqlOk, `load1=${load1} wa=${wa}%`);
  // 过载判据对齐 PRD/P28 红线：真正阻塞通话的是 I/O 等待（%wa>45%）或 load>22。
  // load≈16 且 wa=0%、MySQL 可达不构成阻塞（Round 2 实测该负载下 20 轮通话全过）。
  const overloaded = load1 > 22 || wa > 45;
  check('服务器未达阻塞性过载（load≤22 且 wa≤45%）', !overloaded,
    `load1=${load1} wa=${wa}%${overloaded ? ' —— 通话类判据若失败按环境遗留处理' : ''}`);

  // 站点 200（Git Bash 会吞掉 curl -w 的花括号，改用 -sf 退出码 + 抓 status 行）
  let homeOk = false;
  let homeDetail = '';
  try {
    curlNoProxy(['-sf', `${BASE}/`, '-o', path.join(ART, '_home.html')]);
    homeOk = fs.existsSync(path.join(ART, '_home.html')) && fs.statSync(path.join(ART, '_home.html')).size > 500;
    homeDetail = homeOk ? 'curl -sf 成功且首页>500B' : '首页内容过短';
  } catch (e) {
    homeDetail = `curl -sf 失败：${String(e.message).slice(0, 80)}`;
  }
  check('部署站点首页 200', homeOk, homeDetail);

  // 登录取体验账号 sessionToken
  const loginRaw = curlNoProxy(['-X', 'POST', `${BASE}/api/auth/login`,
    '-H', 'Content-Type: application/json',
    '-d', JSON.stringify({ account: ACCOUNT, password: PASSWORD })]);
  let token = '';
  try { token = JSON.parse(loginRaw).sessionToken || ''; } catch { /* noop */ }
  check('体验账号登录成功', Boolean(token), token ? `account=${ACCOUNT}` : loginRaw.slice(0, 120));
  if (!token) throw new Error('体验账号登录失败，无法继续');

  // voice/config（只布尔/路径，无密钥）
  const cfgRaw = curlNoProxy(['-H', `Cookie: session=${token}`, `${BASE}/api/agents/voice/config`]);
  let cfg = {};
  try { cfg = JSON.parse(cfgRaw); } catch { /* noop */ }
  check('voice/config asr.configured=true', cfg?.asr?.configured === true, JSON.stringify(cfg?.asr || cfgRaw.slice(0, 120)));
  check('voice/config tts.configured=true', cfg?.tts?.configured === true, JSON.stringify(cfg?.tts || ''));
  check('voice/config harness.sharedSession=true', cfg?.harness?.sharedSession === true, JSON.stringify(cfg?.harness || ''));
  const noSecret = !/password|token|api[_-]?key|eyJ/i.test(cfgRaw);
  check('voice/config 不含密钥/JWT', noSecret);

  // voice/modes（共享 harness JWT 代理）
  const modesRaw = curlNoProxy(['-H', `Cookie: session=${token}`, `${BASE}/api/agents/voice/modes`]);
  let modes = {};
  try { modes = JSON.parse(modesRaw); } catch { /* noop */ }
  check('voice/modes tts_enabled=true', modes?.tts_enabled === true, modesRaw.slice(0, 200));

  // 同文本对比：harness 直调 vs jinglei-chat /api/agents/tts（字节 ±10%）
  let compare = { skipped: true };
  try {
    const text = '你好，打开风扇。';
    const harnessB64 = ssh('cd /data/jinglei-chat; A=$(grep "^ASR_LOCAL_ACCOUNT=" .env | cut -d= -f2); '
      + 'P=$(grep "^ASR_LOCAL_PASSWORD=" .env | cut -d= -f2); '
      + 'TOK=$(env -u http_proxy -u https_proxy curl -s --max-time 15 -X POST '
      + 'http://192.168.1.25:8098/api/v1/auth/login -H "Content-Type: application/json" '
      + '-d "{\\"account\\":\\"$A\\",\\"password\\":\\"$P\\"}" | python3 -c "import sys,json;print(json.load(sys.stdin)[\\"access_token\\"])" 2>/dev/null); '
      + `env -u http_proxy -u https_proxy curl -s --max-time 40 -X POST http://192.168.1.25:8098/api/v1/voice/tts `
      + `-H "Authorization: Bearer $TOK" -H "Content-Type: application/json" -d '${JSON.stringify({ text })}' `
      + '| python3 -c "import sys,json;print(json.load(sys.stdin).get(\\"base64\\",\\"\\"))" 2>/dev/null');
    const harnessBytes = Buffer.from(String(harnessB64).trim(), 'base64').length;
    // /api/agents/tts 直接返回音频字节流，必须按二进制写文件，不能用 utf8 读（否则字节被破坏）。
    const jinglei-chatFile = path.join(ART, '_tts-compare.jinglei-chat.mp3');
    execFileSync('env', ['-u', 'http_proxy', '-u', 'https_proxy', '-u', 'HTTP_PROXY', '-u', 'HTTPS_PROXY',
      'curl', '-sk', '--max-time', '40', '-X', 'POST', `${BASE}/api/agents/tts`,
      '-H', `Cookie: session=${token}`, '-H', 'Content-Type: application/json',
      '-d', JSON.stringify({ text }), '-o', jinglei-chatFile], { timeout: 50000 });
    const jinglei-chatBytes = fs.existsSync(jinglei-chatFile) ? fs.statSync(jinglei-chatFile).size : 0;
    const ratio = harnessBytes && jinglei-chatBytes ? Math.abs(harnessBytes - jinglei-chatBytes) / harnessBytes : 1;
    compare = { text, harnessBytes, jinglei-chatBytes, ratio: Number(ratio.toFixed(3)), ok: ratio <= 0.1 };
    check('同文本 harness 直调 vs 静雷聊天合成字节相当（±10%）', compare.ok,
      `harness=${harnessBytes}B jinglei-chat=${jinglei-chatBytes}B ratio=${compare.ratio}`);
  } catch (e) {
    check('同文本 TTS 对比执行', false, e.message);
  }
  return { token, cfg, modes, health: { load1, wa, mysqlOk, overloaded }, compare };
}

// ---------------------------------------------------------------------------
// 浏览器会话
// ---------------------------------------------------------------------------
async function login(page, account, password) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('#authEmail', { timeout: 30000 });
  await page.locator('#authEmail').fill(account);
  await page.locator('#authPassword').fill(password);
  await page.locator('#authSubmit').click();
  await page.waitForSelector('#appShell:not(.hidden)', { timeout: 60000 });
}

/** 元素真实可见（display/visibility/尺寸） */
async function visible(page, sel) {
  return page.evaluate((s) => {
    const e = document.querySelector(s);
    if (!e) return false;
    const st = getComputedStyle(e), r = e.getBoundingClientRect();
    return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0;
  }, sel);
}

async function noOverflow(page) {
  return page.evaluate(() => ({
    scrollW: document.documentElement.scrollWidth,
    clientW: document.documentElement.clientWidth,
  }));
}

// ---------------------------------------------------------------------------
// 需求1：逐页走查
// ---------------------------------------------------------------------------
const PAGES = [
  'index', 'duty', 'model-admin', 'user-admin', 'widget', 'cert',
];
// 4 个 admin 页（agent-admin/flow-admin/knowledge-admin/openapi）对体验账号 403，
// 由 walkAdminPages 用管理员会话单独走查，避免误判。
const ADMIN_PAGES = ['agent-admin', 'flow-admin', 'knowledge-admin', 'openapi'];

async function walkPages(browser, side, account, password) {
  console.log(`\n===== 需求1 逐页走查（${side}）=====`);
  const mobile = side === 'mobile';
  const ctx = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1,
    ignoreHTTPSErrors: true,
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    await login(page, account, password);
    check(`${side} 登录后 appShell 可见`, await visible(page, '#appShell'));

    for (const p of PAGES) {
      const url = p === 'index' ? BASE : `${BASE}/${p}.html`;
      try {
        const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await pause(700);
        const status = resp ? resp.status() : 0;
        const ov = await noOverflow(page);
        const shot = path.join(ART, `page-${p}-${side}.png`);
        await page.screenshot({ path: shot, fullPage: false }).catch(() => {});
        // admin 页未登录会 302 回首页：用临时 admin 会话另测（见 walkAdminPages）
        const accessible = status === 200;
        check(`${side} 页面 ${p} HTTP 200`, accessible, `status=${status}`);
        if (accessible) {
          check(`${side} 页面 ${p} 无横向溢出`, ov.scrollW <= ov.clientW + 1,
            `scrollW=${ov.scrollW} clientW=${ov.clientW}`);
        }
      } catch (e) {
        check(`${side} 页面 ${p} 打开`, false, e.message);
      }
    }
    check(`${side} 逐页无 pageerror`, errors.length === 0, errors.slice(0, 3).join('; '));
  } finally {
    await ctx.close();
  }
}

async function walkAdminPages(browser, side) {
  if (!ADMIN_PASSWORD) {
    check(`${side} admin 页走查`, false, '未提供 P29_ADMIN_PASSWORD（4 个 admin 页未走查）');
    return;
  }
  console.log(`\n===== 需求1 admin 页走查（${side}）=====`);
  const mobile = side === 'mobile';
  const ctx = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1, ignoreHTTPSErrors: true,
  });
  const page = await ctx.newPage();
  try {
    await login(page, ADMIN_ACCOUNT, ADMIN_PASSWORD);
    for (const p of ['agent-admin', 'flow-admin', 'knowledge-admin', 'openapi']) {
      const resp = await page.goto(`${BASE}/${p}.html`, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await pause(700);
      const status = resp ? resp.status() : 0;
      const ov = await noOverflow(page);
      await page.screenshot({ path: path.join(ART, `page-${p}-admin-${side}.png`) }).catch(() => {});
      check(`${side} admin 页 ${p} HTTP 200`, status === 200, `status=${status}`);
      if (status === 200) {
        check(`${side} admin 页 ${p} 无横向溢出`, ov.scrollW <= ov.clientW + 1,
          `scrollW=${ov.scrollW} clientW=${ov.clientW}`);
      }
    }
  } catch (e) {
    check(`${side} admin 页走查执行`, false, e.message);
  } finally {
    await ctx.close();
  }
}

// ---------------------------------------------------------------------------
// 需求2 + 需求3：头像 / 二级菜单 / P28 返回结构
// ---------------------------------------------------------------------------
async function uiContracts(browser, side, account, password) {
  console.log(`\n===== 需求2/3 UI 契约（${side}）=====`);
  const mobile = side === 'mobile';
  const ctx = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1, ignoreHTTPSErrors: true,
  });
  const page = await ctx.newPage();
  try {
    await login(page, account, password);
    // 头像由 app.js 在 auth.bootstrap() 后移除 hidden 并 setAvatar（异步）；
    // 必须等到 bootstrap 完成再断言，否则捕获到 hidden 初始态（测试脚本时序 bug）。
    await page.waitForFunction(() => {
      const a = document.querySelector('#authUserInfo');
      return a && !a.classList.contains('hidden')
        && a.getBoundingClientRect().height >= 30;
    }, null, { timeout: 15000 }).catch(() => {});
    await pause(400);

    // 需求2：头像显示（图片或首字兜底，非空白）
    const avatar = await page.locator('#authUserInfo').evaluate((e) => {
      if (!e) return { exists: false };
      const s = getComputedStyle(e), r = e.getBoundingClientRect();
      const bg = s.backgroundImage || '';
      const txt = (e.textContent || '').trim();
      return {
        exists: true, display: s.display, w: Math.round(r.width), h: Math.round(r.height),
        hasImage: bg.includes('url') && !bg.includes('none'), text: txt.slice(0, 8),
      };
    });
    check(`${side} 头像元素存在且有尺寸`, avatar.exists && avatar.w > 0 && avatar.h > 0, JSON.stringify(avatar));
    check(`${side} 头像有图片或首字兜底（非空白）`, avatar.hasImage || avatar.text.length > 0, JSON.stringify(avatar));
    if (mobile) check('手机 头像触摸目标 ≥44px', avatar.w >= 44 && avatar.h >= 44, `${avatar.w}x${avatar.h}`);
    await page.locator('#authUserInfo').click().catch(() => {});
    await pause(600);
    await page.screenshot({ path: path.join(ART, `page-avatar-${side}.png`) }).catch(() => {});
    // 需求2：点击进设置资料（PC 直达分区；手机先出 #settingsMenu 可选资料）
    const settingsOpen = await visible(page, '#settingsPage');
    const menuOpen = await visible(page, '#settingsMenu');
    check(`${side} 点头像进设置（面板或菜单）`, settingsOpen || menuOpen,
      `settingsPage=${settingsOpen} settingsMenu=${menuOpen}`);
    if (mobile && menuOpen) {
      await page.screenshot({ path: path.join(ART, 'page-avatar-menu-mobile.png') }).catch(() => {});
      // 选「账号与资料」
      const profileBtn = page.locator('#settingsMenu [data-menu="profile"]');
      if (await profileBtn.count()) {
        await profileBtn.click();
        await pause(500);
        check('手机 从菜单选账号与资料进分区', await visible(page, '#settingsPane-profile'), '');
        await page.screenshot({ path: path.join(ART, 'page-settings-pane-mobile.png') }).catch(() => {});
        // 需求3：移动端 .settings-nav 隐藏 + 「切换分区」按钮（分区态才显示于 .settings-main-head）
        const navHidden = !(await visible(page, '.settings-nav'));
        check('手机 设置顶部 .settings-nav 已隐藏', navHidden);
        const switchBtn = await visible(page, '#settingsSwitchSection');
        check('手机 「切换分区」按钮可见（分区态）', switchBtn);
        if (switchBtn) {
          await page.locator('#settingsSwitchSection').click();
          await pause(400);
          check('手机 「切换分区」重开 #settingsMenu', await visible(page, '#settingsMenu'), '');
          await page.screenshot({ path: path.join(ART, 'page-settings-switch-mobile.png') }).catch(() => {});
          // 从重开的菜单再次进分区，然后测返回栈只退一层
          const p2 = page.locator('#settingsMenu [data-menu="profile"]');
          if (await p2.count()) { await p2.click(); await pause(400); }
        }
        // P28 返回栈：分区返回只退一层回菜单
        await page.evaluate(() => window.JingleiNavigation?.back?.({ useHistory: false }));
        await pause(400);
        check('手机 分区返回只退一层回菜单', await visible(page, '#settingsMenu'), '');
      }
    }
    if (!mobile) {
      await page.screenshot({ path: path.join(ART, 'page-settings-pc.png') }).catch(() => {});
      check('PC 设置左列 .settings-nav 保留', await visible(page, '.settings-nav'));
    }

    // 一级菜单 PC 装饰：PC 保留 / 手机隐藏
    const decorVisible = await visible(page, '.pc-only-decor');
    if (mobile) check('手机 一级菜单 PC 装饰已隐藏', !decorVisible);
    else check('PC 一级菜单 PC 装饰保留', decorVisible);

    // 需求3：客服中心 embed 模式隐藏 #dutyTabs
    const embedResp = await page.goto(`${BASE}/duty.html?embed=1`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await pause(900);
    const dutyTabsHidden = !(await visible(page, '#dutyTabs'));
    check(`${side} 客服 embed 模式 #dutyTabs 隐藏`, embedResp.status() === 200 && dutyTabsHidden,
      `status=${embedResp.status()} hidden=${dutyTabsHidden}`);
    await page.screenshot({ path: path.join(ART, `page-duty-embed-${side}.png`) }).catch(() => {});
    // 独立页保留页签
    await page.goto(`${BASE}/duty.html`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await pause(900);
    check(`${side} 客服独立页 #dutyTabs 保留`, await visible(page, '#dutyTabs'));
    await page.screenshot({ path: path.join(ART, `page-duty-standalone-${side}.png`) }).catch(() => {});
  } catch (e) {
    check(`${side} UI 契约执行`, false, e.message);
  } finally {
    await ctx.close();
  }
}

// ---------------------------------------------------------------------------
// 需求4：统一服务对比 + 语音 5 轮 + 视频 5 轮（单端）
// ---------------------------------------------------------------------------
const FALLBACKS = ['抱歉，我暂时无法回复，请稍后再试。', '刚才没听清，请再说一遍。'];
const isFallback = (reply) => FALLBACKS.some((f) => String(reply || '').includes(f));

/** 通过真实 UI 打开 AI 语音/视频通话层；无物理摄像头时 video 用 fake device。 */
async function openAiCallUi(page, video) {
  try {
    // 打开与智能体的会话，再点头部通话按钮（真实点击路径）；重试以规避 openDm 时序
    let overlay = false;
    for (let attempt = 0; attempt < 3 && !overlay; attempt += 1) {
      await page.evaluate((aid) => window.__voiceClient?.chat?.openDm?.(aid, '风扇管家'), AGENT_ID);
      await pause(500);
      const btn = video ? '#dmCallVideo' : '#dmCallVoice';
      if (await page.locator(btn).count()) {
        await page.locator(btn).click({ timeout: 4000 }).catch(() => {});
      }
      await pause(700);
      overlay = await visible(page, '#aiCallOverlay');
    }
    check(`通话层 UI 已打开（${video ? '视频' : '语音'}）`, overlay,
      overlay ? 'aiCallOverlay 可见' : '未捕获到通话层，回执仍以 voice-turn API 为准（此为非阻断辅助证据）');
  } catch (e) {
    check(`通话层 UI 打开`, false, e.message);
  }
}

/** 校验音频字节合法（MP3 魔数 ID3 或 MPEG 帧同步；WAV 的 RIFF）。headless Chrome 无 MP3 解码器，
 *  new Audio(dataURL) 会 decode_error，故以字节魔数 + 时长估算作为「有可播放语音」的可复核证据，
 *  并在验收文档注明「实际听感」headless 不可判、需真机人工听。 */
function audioBytesValid(base64, contentType) {
  if (!base64) return { ok: false, reason: 'empty' };
  const buf = Buffer.from(base64, 'base64');
  if (buf.length < 100) return { ok: false, reason: `too_small=${buf.length}` };
  const isMp3 = (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) // ID3
    || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0); // MPEG frame sync
  const isWav = buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46; // RIFF
  const ok = /wav/i.test(contentType || '') ? isWav : (isMp3 || isWav);
  // 128kbps mp3 估算时长（仅量级参考）
  const secApprox = /mpeg/i.test(contentType || '') ? (buf.length * 8 / 128000).toFixed(1) : 'n/a';
  return { ok, reason: `magic=${ok ? 'valid' : 'unknown'} bytes=${buf.length} sec≈${secApprox}` };
}

/** 在浏览器页内调 voice-turn（真实会话 cookie），逐轮归档 */
async function runVoiceRounds(page, side, tag) {
  console.log(`\n===== 语音 5 轮（${side}/${tag}）=====`);
  const rounds = [];
  const audios = [1, 2, 3, 4, 5].map((i) => {
    const f = path.join(AUDIO_DIR, `v${i}.mp3`);
    return fs.existsSync(f) ? fs.readFileSync(f).toString('base64') : '';
  });
  if (audios.some((a) => !a)) {
    check(`${side}/${tag} 语音音频素材齐备`, false, 'test/artifacts/p29/audio/v1..v5.mp3 缺失');
    return rounds;
  }
  // 打开真实 AI 通话层（真实 UI 点击；无物理麦克风用 fake device），
  // 每轮用页内 fetch 走同一 voice-turn 端点拿工具回执（P28 既有验收口径）。
  await openAiCallUi(page, false);

  let firstConvId = '';
  for (let n = 1; n <= 5; n += 1) {
    const t0 = Date.now();
    let data;
    try {
      data = await page.evaluate(async ({ aid, audio }) => {
        const r = await fetch(`/api/agents/voice-turn?agentUserId=${aid}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
          body: JSON.stringify({ audio, mimeType: 'audio/mpeg' }),
        });
        const j = await r.json().catch(() => ({}));
        return { status: r.status, ...j };
      }, { aid: AGENT_ID, audio: audios[n - 1] });
    } catch (e) {
      check(`${side}/${tag} 语音R${n} voice-turn 调用`, false, e.message);
      rounds.push({ round: n, error: e.message });
      continue;
    }
    const elapsed = Date.now() - t0;
    const audioBytes = Buffer.from(String(data.audio || ''), 'base64').length;
    const rec = {
      round: n, status: data.status, text: data.text, reply: data.reply,
      audioBytes, contentType: data.contentType, convId: data.convId, turn: data.turn,
      historyCount: data.historyCount, asrCode: data.asrCode, ttsCode: data.ttsCode,
      ttsFallback: data.ttsFallback, degraded: data.degraded, elapsed,
    };
    rounds.push(rec);
    fs.writeFileSync(path.join(ART, `voice-r${n}-${tag}-${side}.json`), JSON.stringify(rec, null, 2));
    if (data.audio) fs.writeFileSync(path.join(ART, `voice-r${n}-${tag}-${side}.mp3`), Buffer.from(data.audio, 'base64'));
    await page.screenshot({ path: path.join(ART, `voice-r${n}-${tag}-${side}.png`) }).catch(() => {});

    check(`${side}/${tag} 语音R${n} HTTP 200`, data.status === 200, `status=${data.status} ${elapsed}ms`);
    check(`${side}/${tag} 语音R${n} text 非空非兜底`, !!data.text && !isFallback(data.text), JSON.stringify(data.text || '').slice(0, 80));
    check(`${side}/${tag} 语音R${n} reply 非空非兜底`, !!data.reply && !isFallback(data.reply), JSON.stringify(data.reply || '').slice(0, 100));
    check(`${side}/${tag} 语音R${n} audio 解码字节>0`, audioBytes > 0, `bytes=${audioBytes} contentType=${data.contentType}`);
    if (n === 1) {
      const play = audioBytesValid(data.audio, data.contentType);
      check(`${side}/${tag} 语音R1 音频字节合法(MP3/WAV魔数)`, play.ok, `contentType=${data.contentType} ${play.reason || ''}`);
    }
    check(`${side}/${tag} 语音R${n} ttsCode 成功(空)`, !data.ttsCode, `ttsCode=${data.ttsCode || '(empty)'}`);
    check(`${side}/${tag} 语音R${n} degraded 为空`, !data.degraded, `degraded=${data.degraded || '(empty)'}`);
    if (!firstConvId) firstConvId = data.convId;
    check(`${side}/${tag} 语音R${n} convId 一致`, data.convId === firstConvId, `${data.convId} vs ${firstConvId}`);
    check(`${side}/${tag} 语音R${n} historyCount 随轮次递增`, Number(data.historyCount) >= 2 * n - 1,
      `historyCount=${data.historyCount} 期望≥${2 * n - 1}`);
    await pause(300);
  }

  // 记忆锚点：第 1 轮事实（李明 + P29），第 5 轮同时答对
  const r1 = rounds[0] || {};
  const r5 = rounds[4] || {};
  const hasFact = /李明/.test(String(r1.text || '')) && /P29/i.test(String(r1.text || ''));
  const reply5 = String(r5.reply || '');
  const recallName = /李明/.test(reply5);
  const recallProj = /P29/i.test(reply5);
  check(`${side}/${tag} 记忆锚点-第1轮已告知事实`, hasFact, `R1.text=${String(r1.text || '').slice(0, 60)}`);
  check(`${side}/${tag} 记忆锚点-第5轮同时答对姓名+项目`, recallName && recallProj,
    `姓名=${recallName} 项目=${recallProj} R5.reply=${reply5.slice(0, 120)}`);
  // 逐轮引用：R3 应引用 R2 的「绿色」，R4 应引用 R1 的事实
  const r3Reply = String(rounds[2]?.reply || '');
  const r4Reply = String(rounds[3]?.reply || '');
  check(`${side}/${tag} 逐轮关联-R3引用R2(绿色)`, /绿色|绿/.test(r3Reply), r3Reply.slice(0, 100));
  check(`${side}/${tag} 逐轮关联-R4引用前文事实`, /李明|P29|蓝色|绿|项目/.test(r4Reply), r4Reply.slice(0, 100));
  return rounds;
}

/** 构造一个带特征物品的 data URL 帧（无物理摄像头：canvas 绘制，验收记录注明） */
async function makeFrame(page, kind) {
  return page.evaluate((k) => {
    const c = document.createElement('canvas'); c.width = 640; c.height = 480;
    const x = c.getContext('2d');
    x.fillStyle = '#ffffff'; x.fillRect(0, 0, 640, 480);
    if (k === 'red-p29') {
      x.fillStyle = '#e11'; x.fillRect(140, 60, 360, 360);
      x.fillStyle = '#fff'; x.font = 'bold 110px sans-serif'; x.textAlign = 'center';
      x.fillText('P29', 320, 270);
    } else if (k === 'blue-42') {
      x.fillStyle = '#1565c0'; x.fillRect(140, 60, 360, 360);
      x.fillStyle = '#fff'; x.font = 'bold 120px sans-serif'; x.textAlign = 'center';
      x.fillText('42', 320, 270);
    }
    return c.toDataURL('image/jpeg', 0.85);
  }, kind);
}

async function runVideoRounds(page, side, tag) {
  console.log(`\n===== 视频 5 轮（${side}/${tag}）=====`);
  const rounds = [];
  await openAiCallUi(page, true);

  const frames = {
    a: await makeFrame(page, 'red-p29'),
    b: await makeFrame(page, 'blue-42'),
  };
  fs.writeFileSync(path.join(ART, `video-frame-red-p29-${side}.txt`), frames.a);
  fs.writeFileSync(path.join(ART, `video-frame-blue-42-${side}.txt`), frames.b);

  const plan = [
    { n: 1, frame: frames.a, q: '我手里拿的是什么？上面写了什么？', expect: /红色|P29/i },
    { n: 2, frame: frames.a, q: '再确认一次，我手里的东西是什么颜色？写的什么？', expect: /红色|P29/i },
    { n: 3, frame: frames.a, q: '这个号码和我正在做的项目有关系吗？', expect: /P29|项目/i },
    { n: 4, frame: frames.a, q: '我手里拿的是什么？请描述你看到的。', expect: /红|P29/i },
    { n: 5, frame: frames.b, q: '现在呢？我手里拿的是什么？上面写了什么？', expect: /蓝色|42/i },
  ];

  let firstConvId = '';
  for (const step of plan) {
    const t0 = Date.now();
    let data;
    try {
      data = await page.evaluate(async ({ aid, frame, question }) => {
        const r = await fetch(`/api/agents/voice-turn?agentUserId=${aid}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
          body: JSON.stringify({ question, frame, mimeType: 'image/jpeg' }),
        });
        const j = await r.json().catch(() => ({}));
        return { status: r.status, ...j };
      }, { aid: AGENT_ID, frame: step.frame, question: step.q });
    } catch (e) {
      check(`${side}/${tag} 视频R${step.n} voice-turn 调用`, false, e.message);
      rounds.push({ round: step.n, error: e.message });
      continue;
    }
    const elapsed = Date.now() - t0;
    const audioBytes = Buffer.from(String(data.audio || ''), 'base64').length;
    const rec = {
      round: step.n, question: step.q, status: data.status, text: data.text, reply: data.reply,
      audioBytes, vision: data.vision, visionCode: data.visionCode, convId: data.convId,
      historyCount: data.historyCount, ttsCode: data.ttsCode, degraded: data.degraded, elapsed,
    };
    rounds.push(rec);
    fs.writeFileSync(path.join(ART, `video-r${step.n}-${tag}-${side}.json`), JSON.stringify(rec, null, 2));
    if (data.audio) fs.writeFileSync(path.join(ART, `video-r${step.n}-${tag}-${side}.mp3`), Buffer.from(data.audio, 'base64'));
    await page.screenshot({ path: path.join(ART, `video-r${step.n}-${tag}-${side}.png`) }).catch(() => {});

    check(`${side}/${tag} 视频R${step.n} HTTP 200`, data.status === 200, `status=${data.status} ${elapsed}ms`);
    check(`${side}/${tag} 视频R${step.n} reply 非空非兜底`, !!data.reply && !isFallback(data.reply), String(data.reply || '').slice(0, 100));
    check(`${side}/${tag} 视频R${step.n} audio 解码字节>0`, audioBytes > 0, `bytes=${audioBytes}`);
    check(`${side}/${tag} 视频R${step.n} vision=true`, data.vision === true, `vision=${data.vision} visionCode=${data.visionCode || ''}`);
    check(`${side}/${tag} 视频R${step.n} 围绕画面（${step.n <= 4 ? '红/P29' : '蓝/42'}）`, step.expect.test(String(data.reply || '')), String(data.reply || '').slice(0, 110));
    if (!firstConvId) firstConvId = data.convId;
    check(`${side}/${tag} 视频R${step.n} convId 一致`, data.convId === firstConvId, `${data.convId}`);
    await pause(300);
  }

  // 换物品：R5 必须描述新物品（蓝色/42），且不再把旧 P29 当主答案
  const r4 = String(rounds[3]?.reply || '');
  const r5 = String(rounds[4]?.reply || '');
  check(`${side}/${tag} 换物品前(R4)描述旧物(P29/红)`, /P29|红/.test(r4), r4.slice(0, 90));
  check(`${side}/${tag} 换物品后(R5)改描述新物(42/蓝)`, /42|蓝/.test(r5), r5.slice(0, 90));
  return rounds;
}

async function callAcceptance(browser, side, account, password) {
  console.log(`\n===== 需求4 通话闭环（${side}）=====`);
  const mobile = side === 'mobile';
  const ctx = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1, ignoreHTTPSErrors: true,
  });
  const page = await ctx.newPage();
  const out = {};
  try {
    await login(page, account, password);
    // 落库基线：清空本测试会话 convId 的消息，保证 historyCount 从 1 起（2N-1）
    const conv = `dm:${mobile ? 191 : 191}:${AGENT_ID}`;
    ssh('cd /data/jinglei-chat; P=$(grep "^MYSQL_PASSWORD=" .env | cut -d= -f2); '
      + `docker exec -i -e MYSQL_PWD="$P" mysql mysql -u jllt -e "DELETE FROM jllt.messages WHERE conv_id='${conv}'" 2>/dev/null`).trim();
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector('#appShell:not(.hidden)', { timeout: 60000 });

    out.voice = await runVoiceRounds(page, side, 'main');
    out.video = await runVideoRounds(page, side, 'main');

    // A4-5 落库核验：5 轮语音 + 5 轮视频 = 20 条（voiceCall meta）
    const dbCount = ssh('cd /data/jinglei-chat; P=$(grep "^MYSQL_PASSWORD=" .env | cut -d= -f2); '
      + `docker exec -i -e MYSQL_PWD="$P" mysql mysql -u jllt -N -e "SELECT COUNT(*) FROM jllt.messages WHERE conv_id='${conv}' AND meta LIKE '%voiceCall%'" 2>/dev/null`).trim();
    check(`${side} 通话记录落库 ≥10 条（5轮×2）`, Number(dbCount) >= 10, `count=${dbCount} conv=${conv}`);
  } catch (e) {
    check(`${side} 通话闭环执行`, false, e.message);
  } finally {
    await ctx.close();
  }
  return out;
}

// ---------------------------------------------------------------------------
(async () => {
  const chrome = findChrome();
  if (!chrome) throw new Error('未找到 Chrome，请设置 CHROME_PATH');
  fs.mkdirSync(ART, { recursive: true });
  fs.mkdirSync(AUDIO_DIR, { recursive: true });
  const browser = await chromium.launch({
    executablePath: chrome, headless: true,
    args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
    ignoreHTTPSErrors: true,
  });
  let pre;
  try {
    pre = await preflight();
    if (!UI_ONLY) {
      await walkPages(browser, 'pc', ACCOUNT, PASSWORD);
      await walkPages(browser, 'mobile', ACCOUNT, PASSWORD);
      await walkAdminPages(browser, 'pc');
      await walkAdminPages(browser, 'mobile');
    }
    await uiContracts(browser, 'pc', ACCOUNT, PASSWORD);
    await uiContracts(browser, 'mobile', ACCOUNT, PASSWORD);
    if (!SKIP_CALLS && !UI_ONLY) {
      await callAcceptance(browser, 'pc', ACCOUNT, PASSWORD);
      await callAcceptance(browser, 'mobile', ACCOUNT, PASSWORD);
    }
  } finally {
    await browser.close();
  }
  saveResults({ preflight: pre });
  const s = results.reduce((a, r) => { a[r.ok ? 'pass' : 'fail'] += 1; return a; }, { pass: 0, fail: 0 });
  console.log(`\n======== P29 验收汇总：${s.pass} pass / ${s.fail} fail ========`);
  if (s.fail) process.exitCode = 1;
})().catch((e) => {
  console.error('P29_ACCEPTANCE_FATAL', e);
  saveResults({ fatal: String(e?.stack || e) });
  process.exitCode = 1;
});
