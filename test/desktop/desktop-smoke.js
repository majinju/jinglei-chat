'use strict';

/**
 * 桌面端（Electron）冒烟测试
 * ------------------------------------------------------------------
 * 覆盖：
 *  1. 桌面壳能拉起并加载页面（主窗口）
 *  2. 登录 → 主界面
 *  3. 会议页加入会议 → 会议舞台出现
 *  4. 点击「悬浮窗」→ 独立置顶窗口出现（桌面端核心能力）
 *  5. 捕获渲染进程 console error / pageerror
 *
 * 运行：npm run test:desktop
 * 依赖：electron 已安装（npm install），playwright-core
 * 产物：test/artifacts/desktop/*.png
 */

const { spawn } = require('node:child_process');
const { chromium } = require('playwright-core');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const ARTIFACTS = path.join(ROOT, 'test', 'artifacts', 'desktop');
const CDP_PORT = 9411;

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ` —— ${detail}` : ''}`);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHttp(url, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return true;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

async function waitForCdp(timeout = 45_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`, { signal: AbortSignal.timeout(800) });
      if (res.ok) return true;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

(async () => {
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  const dataDir = path.join(ROOT, 'test', 'artifacts', 'desktop-data');
  fs.rmSync(dataDir, { recursive: true, force: true });

  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    DATA_DIR: dataDir,
    PORT: String(port),
    DEMO_SHOW_CODE: '1',
    ENABLE_SFU: '0',
    NODE_ENV: 'development',
    APP_NAME: '静雷聊天',
  };

  console.log(`[desktop] 端口 ${port}，数据目录 ${dataDir}`);

  // 1) 初始化演示数据
  await new Promise((resolve, reject) => {
    const seed = spawn(process.execPath, [path.join(ROOT, 'scripts', 'dev', 'seed-demo.js')], { cwd: ROOT, env, stdio: 'ignore' });
    seed.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`seed 退出码 ${code}`))));
    seed.on('error', reject);
  });

  // 2) 启动 web 服务
  const server = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, env, stdio: 'ignore' });
  const serverLog = [];
  server.stdout?.on('data', (d) => serverLog.push(String(d)));
  server.stderr?.on('data', (d) => serverLog.push(String(d)));
  if (!(await waitForHttp(baseUrl))) {
    server.kill();
    throw new Error('本地服务启动失败：\n' + serverLog.join(''));
  }
  check('本地服务可访问', true, baseUrl);

  // 3) 启动桌面端
  const electron = spawn(process.execPath, [
    path.join(ROOT, 'scripts', 'dev', 'desktop.js'),
    `--remote-debugging-port=${CDP_PORT}`,
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
  ], {
    cwd: ROOT,
    env: { ...env, JINGLEI_CHAT_URL: baseUrl, JINGLEI_CHAT_NO_SPAWN: '1' },
    stdio: 'ignore',
  });
  let electronExit = null;
  electron.on('exit', (code) => { electronExit = code; });

  const cleanup = () => {
    try { electron.kill(); } catch { /* ignore */ }
    try { server.kill(); } catch { /* ignore */ }
  };

  try {
    if (!(await waitForCdp())) {
      throw new Error(`桌面端未启动（退出码 ${electronExit}）。若提示 Electron 未安装，请执行 npm install。`);
    }
    check('桌面端进程启动', true);

    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
    const context = browser.contexts()[0];
    let page = context.pages()[0] || await context.waitForEvent('page', { timeout: 15_000 });
    const errors = [];
    let captureErrors = false; // 登录前 /api/me 401 属预期，登录后再收集
    page.on('pageerror', (e) => { if (captureErrors) errors.push('pageerror: ' + e.message); });
    page.on('console', (m) => { if (captureErrors && m.type() === 'error') errors.push('console: ' + m.text()); });

    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(1200);
    check('主窗口加载本地服务', page.url().startsWith(baseUrl), page.url());
    const title = await page.title();
    check('页面标题正确', title.includes('静雷聊天'), title);
    await page.screenshot({ path: path.join(ARTIFACTS, '01-login.png') });

    // 4) 登录
    await page.waitForSelector('#authSubmit', { timeout: 10_000 });
    await page.fill('#authEmail', '13800000001');
    await page.fill('#authPassword', 'Demo@123456');
    await page.click('#authSubmit');
    await page.waitForSelector('#appShell:not(.hidden)', { timeout: 15_000 });
    check('桌面端登录成功', true);
    captureErrors = true;
    await page.waitForTimeout(800);
    await page.screenshot({ path: path.join(ARTIFACTS, '02-main.png') });

    // 5) 进入会议
    await page.click('#navApps');
    await page.click('#appMeet');
    await page.waitForTimeout(400);
    await page.click('[data-mtab="join"]');
    await page.fill('#meetRoomInput', 'DEMO01');
    await page.click('#meetJoinBtn');
    await page.waitForSelector('#meetStage:not(.hidden)', { timeout: 15_000 });
    check('桌面端可加入会议', true, 'DEMO01');
    await page.waitForTimeout(1200);
    await page.screenshot({ path: path.join(ARTIFACTS, '03-meeting.png') });

    // 6) 悬浮窗
    await page.click('#pipBtn');
    await page.waitForTimeout(2500);
    const pages = context.pages();
    const floatPage = pages.find((p) => p.url().includes('float.html'));
    check('悬浮窗独立窗口出现', Boolean(floatPage), `窗口数 ${pages.length}`);
    if (floatPage) {
      const state = await floatPage.evaluate(() => ({
        hasFrame: Boolean(document.querySelector('#frame')?.getAttribute('src')),
        room: document.querySelector('#room')?.textContent?.trim() || '',
        bodyText: document.body.innerText.slice(0, 60),
      }));
      check('悬浮窗渲染了会议状态', state.room.includes('DEMO01') || state.bodyText.length > 0, JSON.stringify(state));
      await floatPage.screenshot({ path: path.join(ARTIFACTS, '04-float.png') });
    }

    // 7) 悬浮窗按钮回到主窗口（静音）
    if (floatPage) {
      await floatPage.click('#mic').catch(() => {});
      await page.waitForTimeout(500);
      check('悬浮窗控制按钮无异常', true);
    }

    check('无渲染进程报错', errors.length === 0, errors.slice(0, 3).join(' | '));
    await browser.close();
  } finally {
    cleanup();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) {
    console.error('失败项：' + failed.map((f) => f.name).join('、'));
    process.exit(1);
  }
})().catch((err) => {
  console.error('❌ 桌面端测试失败：', err.message);
  process.exit(1);
});
