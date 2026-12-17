'use strict';

/**
 * #12 精确复现：忠实镜像 test/acceptance/p34-duty-back-check.js 的路径
 * （手机视口 → 应用中心 → 业务支撑组 → 客服中心 → 浏览器原生 history.back()），
 * 但在本地内存库跑，便于深度插桩。每轮记录：进入前后 history.length/state、
 * popstate 次数与 state、JingleiNavigation 栈、appsView 可见态、是否整页导航。
 *
 * 用法：node test/manual/issue12-duty-repro.js
 */
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { loadConfig } = require('../../lib/config');
const { createApp } = require('../../server');
const { createDb, migrate, closeDb, createUser } = require('../../lib/db');

const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const ART = path.join(__dirname, '..', 'artifacts', 'issue12-duty-repro');
const ROUNDS = Number(process.env.ROUNDS || 4);
const GAP = Number(process.env.GAP || 700);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(ART, { recursive: true });

async function main() {
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
  const config = loadConfig({ NODE_ENV: 'development', AUTH_ENABLED: '1', DEMO_SHOW_CODE: 'true' });
  const db = createDb({ dataDir: ':memory:' });
  migrate(db);
  config.__db = db;
  config.__mailer = { sendCode: async () => ({ skipped: true }) };
  const app = createApp({ config, onLog: () => {} });
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  const user = await createUser(db, {
    phone: `13913${String(Date.now()).slice(-6)}`,
    email: `issue12duty-${Date.now()}@example.com`, name: '客服探针', passwordHash: 'H',
  });

  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  let navs = 0;
  page.on('framenavigated', (f) => {
    if (f === page.mainFrame()) {
      navs += 1;
      console.log(`   [FRAMENAV main #${navs}] ${f.url().replace(/^https?:\/\/[^/]+/, '')}`);
    } else {
      console.log(`   [FRAMENAV sub] ${f.url().replace(/^https?:\/\/[^/]+/, '').slice(0, 60)}`);
    }
  });

  const snap = () => page.evaluate(() => {
    const v = document.getElementById('appsView');
    const sh = document.getElementById('appShell');
    return {
      len: history.length,
      state: (() => { try { return history.state; } catch { return 'ERR'; } })(),
      pops: (window.__pops || []).length,
      lastPops: (window.__pops || []).slice(-4),
      hist: (window.__hist || []).slice(-8),
      stack: (window.JingleiNavigation?.stack || []).map((e) => e.key),
      lastBackAt: window.JingleiNavigation ? undefined : undefined,
      viewHidden: v ? v.classList.contains('hidden') : null,
      viewHome: v ? v.classList.contains('apps-home') : null,
      subOpen: sh ? sh.classList.contains('apps-sub-open') : null,
      loggedIn: (() => { const a = document.getElementById('appShell'); return Boolean(a && !a.classList.contains('hidden')); })(),
    };
  });

  try {
    await page.goto(baseUrl);
    await page.context().addCookies([{ name: 'session', value: await app.auth.issueSession(user.id), url: baseUrl }]);
    await page.reload();
    await page.waitForFunction(() => window.__voiceClient?.state === 'idle', null, { timeout: 10000 });
    await page.evaluate(() => {
      window.__pops = [];
      window.__hist = [];
      window.addEventListener('popstate', (e) => window.__pops.push({ at: Date.now(), state: e.state }));
      const op = history.pushState.bind(history);
      const or = history.replaceState.bind(history);
      history.pushState = (...a) => {
        window.__hist.push({ op: 'push', state: a[0], at: Date.now(), trace: String(new Error().stack || '').split('\n').slice(1, 4).join(' | ') });
        return op(...a);
      };
      history.replaceState = (...a) => {
        window.__hist.push({ op: 'replace', state: a[0], at: Date.now(), trace: String(new Error().stack || '').split('\n').slice(1, 4).join(' | ') });
        return or(...a);
      };
    });
    navs = 0;
    console.log('\n=== duty-repro ROUNDS=' + ROUNDS + ' GAP=' + GAP + 'ms ===');
    console.log('INIT', JSON.stringify(await snap()));

    await page.locator('#navApps').click();
    await pause(700);
    const toggle = page.locator('#appsGroupBusinessToggle');
    if (await toggle.count() && await toggle.isVisible() && await toggle.getAttribute('data-expanded') !== 'true') {
      await toggle.click(); await pause(600);
    }

    const results = [];
    for (let round = 1; round <= ROUNDS; round += 1) {
      // 进入客服中心
      const cands = ['.apps-switch-item[data-app="duty"]', '#appDuty'];
      let clicked = false;
      for (const sel of cands) {
        const loc = page.locator(sel);
        if (await loc.count() && await loc.first().isVisible()) { await loc.first().click(); clicked = true; break; }
      }
      if (!clicked) throw new Error(`R${round} 找不到客服入口`);
      await page.waitForFunction(() => {
        const v = document.getElementById('appsView');
        return v && !v.classList.contains('hidden') && !v.classList.contains('apps-home');
      }, null, { timeout: 15000 });
      await pause(500);
      const inDuty = await snap();
      const beforePops = inDuty.pops;
      const beforeNav = navs;

      // 浏览器原生 history.back()
      await page.evaluate(() => history.back());
      await pause(GAP);
      const after = await snap();
      const newPops = after.pops - beforePops;
      const navDelta = navs - beforeNav;
      const ok = after.viewHidden === true && after.subOpen === false;
      results.push({ round, ok, newPops, navDelta });
      console.log(`R${round} IN    ${JSON.stringify({ len: inDuty.len, state: inDuty.state, stack: inDuty.stack })}`);
      console.log(`R${round} HIST  ${JSON.stringify(inDuty.hist)}`);
      console.log(`R${round} OUT   ${JSON.stringify({ len: after.len, state: after.state, stack: after.stack, viewHidden: after.viewHidden, subOpen: after.subOpen, loggedIn: after.loggedIn })}`);
      console.log(`R${round} POP   before=${beforePops} after=${after.pops} new=${newPops} last=${JSON.stringify(after.lastPops)} navDelta=${navDelta} => ${ok ? 'OK' : 'FAIL'}`);
      await page.screenshot({ path: path.join(ART, `r${round}.png`) }).catch(() => {});
    }
    const passed = results.filter((r) => r.ok).length;
    fs.writeFileSync(path.join(ART, 'results.json'), JSON.stringify({ passed, total: results.length, results }, null, 2));
    console.log(`\n结果 ${passed}/${results.length}`);
  } finally {
    await ctx.close();
    await browser.close();
    await app.close();
    await closeDb(db);
  }
}
main().catch((e) => { console.error('FATAL', e); process.exitCode = 1; });
