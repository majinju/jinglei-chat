'use strict';

/**
 * 桌面端「服务器地址可设置」专项测试
 * ------------------------------------------------------------------
 * 覆盖：
 *  1. 登录页在桌面端渲染服务器设置区块（浏览器端不应渲染——另测）
 *  2. 预设按钮「线上体验环境」「本机服务」填充正确地址
 *  3. 通过 IPC serverConfig.set() 切到另一台本地服务，主窗口 URL 真的变化
 *  4. 地址写入 userData/jinglei-server.json（重启后仍生效）
 *
 * 运行：node test/desktop/desktop-server-config.js
 */

const { spawn } = require('node:child_process');
const { chromium } = require('playwright-core');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const ROOT = path.join(__dirname, '..', '..');
const CDP_PORT = 9413;
const USER_DATA = path.join(os.homedir(), 'AppData', 'Roaming', 'Electron');
const CONFIG_FILE = path.join(USER_DATA, 'jinglei-server.json');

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

async function waitForCdp(timeout = 20_000) {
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
  // 备份并移除现存的服务器配置，测完还原，避免污染真实桌面端
  const hadConfig = fs.existsSync(CONFIG_FILE);
  const backup = hadConfig ? fs.readFileSync(CONFIG_FILE) : null;
  if (hadConfig) fs.unlinkSync(CONFIG_FILE);

  const portA = await freePort();
  const portB = await freePort();
  const urlA = `http://127.0.0.1:${portA}`;
  const urlB = `http://127.0.0.1:${portB}`;

  const dataDirA = path.join(ROOT, 'test', 'artifacts', 'desktop-config-a');
  const dataDirB = path.join(ROOT, 'test', 'artifacts', 'desktop-config-b');
  fs.rmSync(dataDirA, { recursive: true, force: true });
  fs.rmSync(dataDirB, { recursive: true, force: true });

  async function makeServer(port, dataDir) {
    const env = {
      ...process.env, DATA_DIR: dataDir, PORT: String(port), DEMO_SHOW_CODE: '1',
      ENABLE_SFU: '0', NODE_ENV: 'development', APP_NAME: '静雷聊天',
    };
    await new Promise((resolve, reject) => {
      const seed = spawn(process.execPath, [path.join(ROOT, 'scripts', 'dev', 'seed-demo.js')], { cwd: ROOT, env, stdio: 'ignore' });
      seed.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`seed 退出码 ${code}`))));
      seed.on('error', reject);
    });
    const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, env, stdio: 'ignore' });
    if (!(await waitForHttp(`http://127.0.0.1:${port}`))) { srv.kill(); throw new Error(`服务 ${port} 启动失败`); }
    return srv;
  }

  const serverA = await makeServer(portA, dataDirA);
  const serverB = await makeServer(portB, dataDirB);
  console.log(`[test] 服务A=${urlA}  服务B=${urlB}`);

  const electron = spawn(process.execPath, [path.join(ROOT, 'scripts', 'dev', 'desktop.js'), `--remote-debugging-port=${CDP_PORT}`], {
    cwd: ROOT,
    env: { ...process.env, JINGLEI_CHAT_URL: urlA, JINGLEI_CHAT_NO_SPAWN: '1' },
    stdio: 'ignore',
  });
  let electronExit = null;
  electron.on('exit', (code) => { electronExit = code; });

  const cleanup = () => {
    try { electron.kill(); } catch { /* ignore */ }
    try { serverA.kill(); } catch { /* ignore */ }
    try { serverB.kill(); } catch { /* ignore */ }
    if (hadConfig && backup) fs.writeFileSync(CONFIG_FILE, backup);
    else if (fs.existsSync(CONFIG_FILE)) fs.unlinkSync(CONFIG_FILE);
  };

  try {
    if (!(await waitForCdp())) throw new Error(`桌面端未启动（退出码 ${electronExit}）`);
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
    const context = browser.contexts()[0];
    let page = context.pages()[0] || await context.waitForEvent('page', { timeout: 15_000 });
    await page.waitForLoadState('domcontentloaded');
    await page.waitForSelector('#authSubmit', { timeout: 15_000 });

    // 1) 桌面端桥接存在
    const hasBridge = await page.evaluate(() => Boolean(window.serverConfig?.isDesktop && window.serverConfig.get && window.serverConfig.set));
    check('桌面端注入 serverConfig 桥接', hasBridge);

    // 2) 当前地址来自环境变量
    const current = await page.evaluate(() => window.serverConfig.get());
    check('读取当前服务器地址', current === urlA, current);

    // 3) 登录页服务器设置区块
    await page.click('#serverToggle');
    await page.waitForSelector('#serverBox:not(.hidden)', { timeout: 5000 });
    check('登录页服务器设置可展开', true);

    await page.click('#serverLocal');
    const localVal = await page.inputValue('#serverUrl');
    check('本机服务预设填充正确', localVal === 'http://127.0.0.1:3000', localVal);

    await page.click('#serverOnline');
    const onlineVal = await page.inputValue('#serverUrl');
    check('线上预设填充正确', onlineVal === 'https://trimdata.cn:2006', onlineVal);

    // 4) 通过 IPC 切到服务B，验证主窗口 URL 真的变了
    await page.fill('#serverUrl', urlB);
    await page.click('#serverApply');
    await page.waitForFunction((u) => location.href.startsWith(u), urlB, { timeout: 20_000 });
    check('切换到另一台服务后主窗口重新加载', page.url().startsWith(urlB), page.url());

    // 5) 配置持久化
    await page.waitForTimeout(500);
    const saved = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    check('服务器地址写入配置文件', saved.url === urlB, JSON.stringify(saved));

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
  console.error('❌ 桌面端服务器设置测试失败：', err.message);
  process.exit(1);
});
