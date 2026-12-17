'use strict';
/**
 * P32 真机复现：客服中心「系统返回键」多次进入/返回是否出现空白页。
 * 进入应用用 CDP DOM click（仅准备），返回用 adb KEYCODE_BACK=4（真实系统返回键，
 * 走 MainActivity OnBackPressedDispatcher → JingleiNavigation.back({native:true})）。
 * 每轮落截图 + 状态到 test/artifacts/p32-duty-back/device-*。
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { connect } = require('./cdp');

const ADB = process.env.ADB || 'F:/android-sdk/platform-tools/adb.exe';
const ART = path.join(__dirname, '..', 'artifacts', 'p32-duty-back');
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const REENTER_MS = Number(process.env.REENTER_MS || 0);
fs.mkdirSync(ART, { recursive: true });

function keyBack() {
  execFileSync(ADB, ['shell', 'input', 'keyevent', '4'], { stdio: 'ignore' });
}

async function main() {
  const c = await connect();
  console.log('DEVICE URL', c.url);
  const state = () => c.evaluate(`(() => {
    const v = document.getElementById('appsView');
    const f = document.getElementById('appsFrame');
    const sh = document.getElementById('appShell');
    const cs = v ? getComputedStyle(v) : null;
    return {
      stack: (window.JingleiNavigation?.stack || []).map((e) => e.key),
      appsHidden: v ? v.classList.contains('hidden') : null,
      appsHome: v ? v.classList.contains('apps-home') : null,
      display: cs ? cs.display : null,
      rect: v ? (() => { const r = v.getBoundingClientRect(); return Math.round(r.width) + 'x' + Math.round(r.height); })() : null,
      frameSrc: f ? String(f.src).slice(-45) : null,
      subOpen: sh ? sh.classList.contains('apps-sub-open') : null,
      mobileMain: sh ? sh.classList.contains('mobile-main') : null,
      activeNav: window.__voiceClient?.activeNav,
      activeApp: window.__voiceClient?.activeApp,
      historyLen: history.length,
    };
  })()`);

  try {
    // 进入应用中心
    await c.evaluate(`document.getElementById('navApps').click()`);
    await pause(600);
    // 记录 popstate 时序，判断是否存在「迟到的 popstate 吃掉下一次进入」的竞态
    await c.evaluate(`(() => {
      window.__p32Pop = [];
      addEventListener('popstate', () => window.__p32Pop.push({ t: Date.now(), len: history.length, stack: (window.JingleiNavigation?.stack||[]).map(e=>e.key) }));
    })()`);
    // 展开业务支撑分组（客服中心在折叠组内）
    await c.evaluate(`(() => { const t = document.getElementById('appsGroupBusinessToggle'); if (t && t.getAttribute('data-expanded') !== 'true') t.click(); })()`);
    await pause(400);
    console.log('INIT', JSON.stringify(await state()));

    for (let round = 1; round <= 5; round += 1) {
      const clicked = await c.evaluate(`(() => {
        const sels = ['.apps-switch-item[data-app="duty"]', '#appDuty'];
        for (const sel of sels) {
          const el = document.querySelector(sel);
          if (!el) continue;
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) { el.click(); return sel; }
        }
        return null;
      })()`);
      if (!clicked) throw new Error(`第${round}轮找不到可见客服入口`);
      await pause(1400);
      const inside = await state();
      console.log(`R${round} IN  via=${clicked} ${JSON.stringify(inside)}`);

      // 真实系统返回键
      const backAt = Date.now();
      keyBack();
      await pause(REENTER_MS > 0 ? REENTER_MS : 1100);
      const after = await state();
      const pops = await c.evaluate(`JSON.stringify(window.__p32Pop.splice(0))`);
      console.log(`R${round} BACK +${Date.now() - backAt}ms ${JSON.stringify(after)} popstate=${pops}`);
      const shot = path.join(ART, `device-r${round}-after-back.png`);
      const png = await c.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
      fs.writeFileSync(shot, Buffer.from(png.data, 'base64'));
      // 空白判据：应用视图仍显示但无 iframe 内容，或移动端主区仍覆盖列表
      const blank = after.appsHidden === false || after.mobileMain === true || after.subOpen === true;
      console.log(`R${round} RESULT ${blank ? 'BLANK?' : 'OK'}`);
    }
  } finally {
    c.ws.close();
  }
}
main().catch((e) => { console.error('FATAL', e); process.exitCode = 1; });
