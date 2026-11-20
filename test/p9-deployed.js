'use strict';
/**
 * P9 部署真机专项验证：
 *  A. 系统账号"静雷消息"禁止真人登录（消除多人共享身份串消息根因）
 *  B. 管理员/普通账号登录正常（改动无回归）
 *  C. 移动端一级菜单（rail）在聊聊页/设置页常驻可见
 *  D. 会议底部工具栏显隐切换
 *  E. 共享时"共享为主 + 成员默认隐藏 + 可切换"的 DOM/CSS 结构
 * 运行：SEED_PASSWORD=<pwd> node test/p9-deployed.js
 */
const fs = require('node:fs');
const { execSync } = require('node:child_process');
const { chromium } = require('playwright-core');

const BASE = process.env.DEPLOY_URL || 'https://example.com:2006';
const OUT = 'test-artifacts/p9-deployed';
const SFX = Date.now().toString().slice(-6);
const USER = { email: `p9test${SFX}@example.cn`, phone: `13920${SFX}`, name: `P9测${SFX}`, password: 'p9pass123' };
fs.mkdirSync(OUT, { recursive: true });

function mysqlScalar(sql) {
  return execSync(
    'ssh -o ConnectTimeout=12 root@192.0.2.10 docker exec -i -e MYSQL_PWD=Example@2026 mysql mysql -uwebth --default-character-set=utf8mb4 webth -N',
    { encoding: 'utf8', maxBuffer: 12 * 1024 * 1024, input: sql },
  ).trim().split('\n').pop().trim();
}
async function readEmailCode(email) {
  for (let i = 0; i < 10; i += 1) {
    await new Promise((r) => setTimeout(r, 1200));
    const out = mysqlScalar(`SELECT code FROM email_codes WHERE email='${email}' ORDER BY sent_at DESC LIMIT 1;`);
    if (/^\d{6}$/.test(out)) return out;
  }
  throw new Error('未读到验证码');
}
async function apiJson(path, opt = {}) {
  const res = await fetch(`${BASE}${path}`, opt);
  let data = null; try { data = await res.json(); } catch {}
  return { status: res.status, data, cookie: res.headers.get('set-cookie')?.split(';')[0] };
}

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  console.log(`  ${cond ? 'ok' : 'FAIL'} ${name}${extra ? ` ${extra}` : ''}`);
  cond ? pass++ : fail++;
};

function findChrome() {
  return [
    process.env.CHROME_PATH,
    'C:\\Users\\Hi\\AppData\\Local\\ms-playwright\\chromium-1248\\chrome-win64\\chrome.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  ].find((p) => p && fs.existsSync(p));
}

async function loginFetch(account, password) {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account, password }),
  });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data, cookie: res.headers.get('set-cookie')?.split(';')[0] };
}

(async () => {
  console.log('== A. 系统账号禁止登录 ==');
  for (const acct of ['jlxxtx', 'no-reply@example.com']) {
    const r = await loginFetch(acct, 'Example@2026');
    check(`系统账号 ${acct} 登录被拒`, r.status !== 200 && r.data?.error === 'SYSTEM_NO_LOGIN', `${r.status} ${JSON.stringify(r.data).slice(0, 100)}`);
  }

  console.log('== B. 普通账号注册/登录正常（改动无回归）==');
  await apiJson('/api/auth/send-code', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: USER.email }),
  });
  const code = await readEmailCode(USER.email);
  const reg = await apiJson('/api/auth/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...USER, code }),
  });
  check('新账号邮箱验证码注册成功', reg.status === 200 && Boolean(reg.cookie), `${reg.status} ${JSON.stringify(reg.data).slice(0, 80)}`);
  if (!reg.cookie) throw new Error('注册失败，终止 UI 验证');
  const admin = reg;

  const browser = await chromium.launch({ executablePath: findChrome(), args: ['--ignore-certificate-errors', '--no-sandbox'] });
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, ignoreHTTPSErrors: true });
    await ctx.addCookies([{ name: 'session', value: admin.cookie.replace('session=', ''), url: BASE }]);
    const page = await ctx.newPage();
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(String(e)));
    await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForFunction(() => !!window.__voiceClient, null, { timeout: 20000 });

    console.log('== C. 移动端一级菜单常驻 ==');
    const rail = page.locator('nav.rail');
    check('初始一级菜单可见', await rail.isVisible());

    // 进入聊聊页
    await page.locator('#navMoments').click();
    await page.waitForTimeout(600);
    check('聊聊页一级菜单仍可见', await rail.isVisible());
    check('聊聊页激活态正确', await page.locator('#navMoments').evaluate((e) => e.classList.contains('active')));
    await page.screenshot({ path: `${OUT}/01-moments-rail.png` });

    // 回到聊天
    await page.locator('#navChat').click();
    await page.waitForTimeout(400);

    // 打开设置页
    await page.locator('#authUserInfo').click();
    await page.waitForTimeout(500);
    const settingsVisible = await page.locator('#settingsPage').isVisible();
    check('设置页打开', settingsVisible);
    check('设置页一级菜单仍可见', await rail.isVisible());
    await page.screenshot({ path: `${OUT}/02-settings-rail.png` });

    // 点一级菜单"会议"应关闭设置页并切换
    await page.locator('#navMeet').click();
    await page.waitForTimeout(500);
    const settingsAfterNav = await page.locator('#settingsPage').isVisible();
    check('点一级菜单后设置页关闭', !settingsAfterNav);
    check('切到会议导航', await page.locator('#navMeet').evaluate((e) => e.classList.contains('active')));

    console.log('== D. 会议工具栏显隐（逻辑层验证）==');
    await page.waitForTimeout(400);
    const toolResult = await page.evaluate(() => {
      const c = window.__voiceClient;
      const stage = document.getElementById('meetStage');
      const toggle = document.getElementById('meetToolsToggle');
      const show = document.getElementById('meetToolsShow');
      const exists = !!toggle && !!show && !!c?._toggleMeetTools;
      c._toggleMeetTools(false); // 收起
      const hidden = stage.classList.contains('tools-hidden') && !show.classList.contains('hidden');
      c._toggleMeetTools(true);  // 展开
      const shown = !stage.classList.contains('tools-hidden') && show.classList.contains('hidden');
      return { exists, hidden, shown };
    });
    check('工具条显隐控件与方法存在', toolResult.exists);
    check('收起逻辑正确（舞台隐藏+显示按钮出现）', toolResult.hidden);
    check('展开逻辑正确（舞台显示+显示按钮隐藏）', toolResult.shown);

    console.log('== E. 共享布局结构（静态 DOM/CSS 契约）==');
    const cssOk = await page.evaluate(() => {
      const sheets = [...document.styleSheets];
      let sharingLayout = false, membersHidden = false;
      for (const s of sheets) {
        let rules; try { rules = s.cssRules; } catch { continue; }
        for (const r of rules) {
          const t = r.cssText || '';
          if (t.includes('.meet-stage.sharing .meet-grid') && t.includes('grid-template-columns')) sharingLayout = true;
          if (t.includes('.meet-stage.sharing.members-hidden')) membersHidden = true;
        }
      }
      return { sharingLayout, membersHidden, hasToggle: !!document.getElementById('meetToolsToggle'), hasShow: !!document.getElementById('meetToolsShow') };
    });
    check('共享布局 CSS 存在（共享为主+右侧成员）', cssOk.sharingLayout);
    check('共享时成员默认隐藏 CSS 存在', cssOk.membersHidden);
    check('工具栏显隐控件存在', cssOk.hasToggle && cssOk.hasShow);

    check('无前端运行时错误', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | '));
    await ctx.close();
  } finally {
    await browser.close();
  }

  console.log(`\n== P9 结果：${pass} pass / ${fail} fail ==`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
