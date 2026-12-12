'use strict';
/** 真机：按系统返回后 0/80/200/400/700ms 连续截帧，检查是否有「经过空白页」的瞬态。 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { connect } = require('./cdp');
const ADB = process.env.ADB || 'F:/android-sdk/platform-tools/adb.exe';
const ART = path.join(__dirname, '..', 'artifacts', 'p32-duty-back');
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(ART, { recursive: true });

async function main() {
  const c = await connect();
  await c.evaluate(`document.getElementById('navApps').click()`);
  await pause(500);
  await c.evaluate(`(() => { const t=document.getElementById('appsGroupBusinessToggle'); if(t&&t.getAttribute('data-expanded')!=='true') t.click(); })()`);
  await pause(300);
  for (let round = 1; round <= 3; round += 1) {
    await c.evaluate(`document.getElementById('appDuty').click()`);
    await pause(1200);
    execFileSync(ADB, ['shell', 'input', 'keyevent', '4'], { stdio: 'ignore' });
    for (const ms of [0, 80, 200, 400, 700]) {
      if (ms) await pause(ms === 80 ? 80 : ms === 200 ? 120 : ms === 400 ? 200 : 300);
      const png = await c.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
      fs.writeFileSync(path.join(ART, `flash-r${round}-${ms}ms.png`), Buffer.from(png.data, 'base64'));
    }
    console.log(`round ${round} captured`);
  }
  c.ws.close();
}
main().catch((e) => { console.error('FATAL', e); process.exitCode = 1; });
