'use strict';
/** 返回键时序：每个时间点同时记录 DOM 状态（文本判据）+ 截图。 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { connect } = require('./cdp');
const ADB = 'F:/android-sdk/platform-tools/adb.exe';
const ART = path.join(__dirname, '..', 'artifacts', 'p32-duty-back-flashstate');
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(ART, { recursive: true });

const stateExpr = `(() => {
  const v = document.getElementById('appsView');
  const f = document.getElementById('appsFrame');
  const sh = document.getElementById('appShell');
  let cs = null; try { cs = f?.contentDocument?.body?.innerText?.trim().slice(0,20); } catch(e) { cs='CROSS_ORIGIN'; }
  return {
    stack: (window.JingleiNavigation?.stack||[]).map(e=>e.key),
    appsHidden: v?.classList.contains('hidden'),
    appsHome: v?.classList.contains('apps-home'),
    display: v ? getComputedStyle(v).display : null,
    mobileMain: sh?.classList.contains('mobile-main'),
    subOpen: sh?.classList.contains('apps-sub-open'),
    frame: f?.src.slice(-30),
    title: document.getElementById('appsViewTitle')?.textContent,
    body: (document.body.innerText||'').trim().slice(0,20).replace(/\\n/g,'|'),
  };
})()`;

async function main() {
  const c = await connect();
  console.log('URL', c.url);
  await c.evaluate(`document.getElementById('navApps').click()`);
  await pause(500);
  await c.evaluate(`(()=>{const t=document.getElementById('appsGroupBusinessToggle');if(t&&t.getAttribute('data-expanded')!=='true')t.click();})()`);
  await pause(300);

  for (let round = 1; round <= 3; round += 1) {
    // 进入客服
    await c.evaluate(`document.getElementById('appDuty').click()`);
    await pause(1200);
    const inState = await c.evaluate(stateExpr);
    console.log(`R${round} IN   ${JSON.stringify(inState)}`);
    // 物理返回
    execFileSync(ADB, ['shell', 'input', 'keyevent', '4'], { stdio: 'ignore' });
    const t0 = Date.now();
    for (const ms of [0, 80, 200, 400, 700]) {
      const target = t0 + ms;
      if (Date.now() < target) await pause(target - Date.now());
      const st = await c.evaluate(stateExpr);
      const png = await c.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
      const file = path.join(ART, `r${round}-${ms}ms.png`);
      fs.writeFileSync(file, Buffer.from(png.data, 'base64'));
      // 空白判据：appsView 显示但无 apps-home 且无 iframe 内容，或移动端主区仍覆盖
      const blank = (st.display !== 'none' && st.appsHidden === false && st.appsHome === false && st.mobileMain === false)
        || st.mobileMain === true;
      console.log(`R${round} ${String(ms).padStart(3)}ms ${blank ? 'BLANK?' : 'OK    '} ${JSON.stringify(st)} png=${Math.round(png.data.length*0.75/1024)}KB`);
    }
  }
  c.ws.close();
}
main().catch((e) => { console.error('FATAL', e); process.exitCode = 1; });
