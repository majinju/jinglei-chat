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
 * 环境变量：
 *  - JINGLEI_CHAT_URL        指定要加载的地址（默认 http://127.0.0.1:3000）
 *  - JINGLEI_CHAT_NO_SPAWN=1 不自动拉起本地服务（连接已有部署时使用）
 *
 * 使用：npm run desktop（本地服务未启动时会自动拉起）
 */

const { app, BrowserWindow, ipcMain, session, desktopCapturer, shell, dialog } = require('electron');
const path = require('node:path');
const { spawn } = require('node:child_process');

const BASE_URL = (process.env.JINGLEI_CHAT_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const AUTO_SPAWN = process.env.JINGLEI_CHAT_NO_SPAWN !== '1';
const SERVER_START_TIMEOUT = 30_000;

let mainWindow = null;
let floatWindow = null;
let serverChild = null;

// 只允许单实例，避免重复拉起服务/重复悬浮窗
if (!app.requestSingleInstanceLock()) {
  app.quit();
}

async function waitForServer(timeout = SERVER_START_TIMEOUT) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(BASE_URL, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return true;
    } catch { /* 继续等待 */ }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

/** 若 web 服务未启动则自动拉起（直接跑 node server.js，避开 Windows 下 spawn npm.cmd 的坑） */
async function ensureServer() {
  if (await waitForServer(1200)) return true;
  if (!AUTO_SPAWN) return false;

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
    if (!url.startsWith(BASE_URL)) shell.openExternal(url);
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
  const ok = await ensureServer();
  if (!ok) {
    dialog.showErrorBox(
      '无法连接本地服务',
      `请先在项目目录执行 npm start 启动服务，或设置 JINGLEI_CHAT_URL 指向已部署地址。\n\n当前地址：${BASE_URL}`,
    );
    app.quit();
    return;
  }
  createMainWindow();
});

app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => {
  if (serverChild && !serverChild.killed) serverChild.kill();
});
