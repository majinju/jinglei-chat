'use strict';

/**
 * Electron 桌面壳：会议悬浮窗的宿主。
 *
 * 与主 Web 应用的协作方式：
 *  - 主窗口加载本地服务（默认 http://127.0.0.1:3000），完整复用 Web 端 UI
 *  - 悬浮窗是一个独立的、始终置顶的小 BrowserWindow，通过 IPC 接收主窗口
 *    的通话状态与视频流快照（用 dataURL 传输首帧，避免复杂的流代理）
 *  - 悬浮窗上的静音 / 关摄像头 / 离开按钮通过 IPC 回传主窗口执行
 *
 * 服务器地址（与移动端一致，可运行时设置）：
 *  - 默认 https://trimdata.cn:2006（公开体验环境，开源代码不含私有地址）
 *  - 用户在登录页「服务器设置」里改地址 → 写入 userData/jinglei-server.json → 重新加载
 *  - JINGLEI_CHAT_URL 环境变量优先级最高（供测试与临时切换使用）
 *  - JINGLEI_CHAT_NO_SPAWN=1 不自动拉起本地服务
 *
 * 使用：npm run desktop（默认连线上；本地开发可在登录页改成 127.0.0.1:3000）
 */

const { app, BrowserWindow, ipcMain, session, desktopCapturer, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

// 自动化测试用：CLI 的 --remote-debugging-port 在部分 Electron 版本会被忽略，
// 改为由启动器通过环境变量传入，在 app ready 前显式注册。
if (process.env.JINGLEI_CDP_PORT) {
  app.commandLine.appendSwitch('remote-debugging-port', process.env.JINGLEI_CDP_PORT);
}

const DEFAULT_URL = 'https://trimdata.cn:2006';
const CONFIG_PATH = path.join(app.getPath('userData'), 'jinglei-server.json');
const AUTO_SPAWN = process.env.JINGLEI_CHAT_NO_SPAWN !== '1';
const SERVER_START_TIMEOUT = 30_000;

function normalizeUrl(input) {
  return String(input || '').trim().replace(/\/+$/, '');
}

function readSavedUrl() {
  try {
    return normalizeUrl(JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')).url);
  } catch {
    return '';
  }
}

function saveServerUrl(url) {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ url }), 'utf8');
}

/** 只有本地地址才值得自动拉起本地服务；远程地址拉起本机 server.js 没有意义 */
function isLocalUrl(url) {
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/?$/i.test(url);
}

let BASE_URL = normalizeUrl(process.env.JINGLEI_CHAT_URL) || readSavedUrl() || DEFAULT_URL;

let mainWindow = null;
let floatWindow = null;
let serverChild = null;

// 只允许单实例，避免重复拉起服务/重复悬浮窗
if (!app.requestSingleInstanceLock()) {
  app.quit();
}

async function waitForUrl(url, timeout = SERVER_START_TIMEOUT) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return true;
    } catch { /* 继续等待 */ }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

function waitForServer(timeout = SERVER_START_TIMEOUT) {
  return waitForUrl(BASE_URL, timeout);
}

/** 若目标地址是本地且未启动则自动拉起；远程地址（默认线上）只做连通性检查 */
async function ensureServer() {
  // 测试/低性能机器上本地服务可能要几秒才监听，1.2s 太短会误判为服务器不可达
  if (await waitForServer(10_000)) return true;
  if (!AUTO_SPAWN || !isLocalUrl(BASE_URL)) return false;

  console.log(`[desktop] ${BASE_URL} 未响应，正在启动本地服务…`);
  try {
    serverChild = spawn(process.env.JINGLEI_CHAT_NODE || 'node', ['server.js'], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, ENABLE_SFU: process.env.ENABLE_SFU || '1' },
      stdio: 'ignore',
      windowsHide: true,
    });
    serverChild.on('error', (err) => console.error('[desktop] 启动服务失败：', err.message));
  } catch (err) {
    console.error('[desktop] 启动服务失败：', err.message);
    return false;
  }
  return waitForServer();
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 760,
    minHeight: 560,
    backgroundColor: '#0a1020',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
    },
    title: 'jinglei-chat 桌面端',
  });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadURL(BASE_URL).catch((err) => console.error('[desktop] 页面加载失败：', err.message));
  // 外部链接交给系统浏览器，避免在应用内跳出登录页
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    // 用 URL 解析比较 origin，避免 startsWith 把 https://合法域名@evil.com 当作站内链接
    let internal = false;
    try {
      internal = new URL(url).origin === new URL(BASE_URL).origin;
    } catch { /* 解析失败按外链处理 */ }
    if (!internal) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

function createFloatWindow(frame, state) {
  if (floatWindow && !floatWindow.isDestroyed()) {
    floatWindow.webContents.send('float-state', { frame, state });
    return;
  }
  floatWindow = new BrowserWindow({
    width: 360,
    height: 270,
    alwaysOnTop: true,
    resizable: true,
    frame: false,
    transparent: true,
    skipTaskbar: true,
    hasShadow: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, preload: path.join(__dirname, 'preload.js') },
  });
  floatWindow.setAlwaysOnTop(true, 'screen-saver');
  floatWindow.loadFile(path.join(__dirname, 'float.html'));
  floatWindow.webContents.once('did-finish-load', () => {
    floatWindow.webContents.send('float-state', { frame, state });
  });
  floatWindow.on('closed', () => { floatWindow = null; });
}

// ---------- 服务器地址设置（与移动端一致） ----------
ipcMain.handle('server-get-url', () => BASE_URL);

ipcMain.handle('server-set-url', async (_event, input) => {
  const url = normalizeUrl(input);
  if (!/^https?:\/\/\S+$/i.test(url)) throw new Error('地址必须以 http:// 或 https:// 开头');
  // 先探活，避免用户填错地址后主窗口白屏
  const alive = await waitForUrl(url, 4000);
  if (!alive) throw new Error(`无法连接 ${url}，请检查地址与服务是否已启动`);
  saveServerUrl(url);
  BASE_URL = url;
  if (mainWindow && !mainWindow.isDestroyed()) {
    await mainWindow.loadURL(BASE_URL);
  }
  return BASE_URL;
});

// 主窗口请求打开/更新悬浮窗
ipcMain.on('float-open', (_event, payload) => createFloatWindow(payload?.frame, payload?.state));
ipcMain.on('float-close', () => {
  if (floatWindow && !floatWindow.isDestroyed()) floatWindow.close();
});
// 悬浮窗按钮 → 主窗口执行对应操作
for (const action of ['float-mic', 'float-cam', 'float-leave', 'float-close-toggle']) {
  ipcMain.on(action, () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(action);
  });
}

/** 媒体权限：Electron 默认不放行麦克风/摄像头/通知，必须显式授权 */
function setupPermissions() {
  const allowed = new Set(['media', 'audioCapture', 'videoCapture', 'notifications', 'display-capture', 'clipboard-sanitized-write']);
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(allowed.has(permission));
  });
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => allowed.has(permission));

  // 屏幕共享：getDisplayMedia 在 Electron 里需要显式选择源，默认弹系统选择器
  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen', 'window'] });
      callback({ video: sources[0] });
    } catch (err) {
      console.error('[desktop] 获取共享源失败：', err.message);
      callback({});
    }
  });
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.whenReady().then(async () => {
  setupPermissions();
  createMainWindow();
  const ok = await ensureServer();
  if (!ok) {
    // 不退出：加载本地设置页，用户可直接改地址重连，避免连不上就没法设置的死锁
    console.error(`[desktop] 无法连接服务器 ${BASE_URL}，显示服务器设置页`);
    mainWindow.loadFile(path.join(__dirname, 'server-setup.html'));
  }
});

app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => {
  if (serverChild && !serverChild.killed) serverChild.kill();
});
