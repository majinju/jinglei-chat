'use strict';

/**
 * Electron 桌面壳：会议悬浮窗的宿主。
 *
 * 与主 Web 应用的协作方式：
 *  - 主窗口加载本地服务（默认 http://localhost:3000），完整复用 Web 端 UI
 *  - 悬浮窗是一个独立的、始终置顶的小 BrowserWindow，通过 IPC 接收主窗口
 *    的通话状态与视频流快照（用 dataURL 传输首帧，避免复杂的流代理）
 *  - 悬浮窗上的静音 / 关摄像头 / 离开按钮通过 IPC 回传主窗口执行
 *
 * 使用：npm run desktop（需先 npm start 启动 web 服务）
 */

const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');
const { spawn } = require('node:child_process');

const BASE_URL = process.env.WEBTH_URL || 'http://localhost:3000';
let mainWindow = null;
let floatWindow = null;

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 760,
    minHeight: 560,
    webPreferences: { nodeIntegration: false, contextIsolation: true, preload: path.join(__dirname, 'preload.js') },
    title: 'webth 会议桌面端',
  });
  mainWindow.loadURL(BASE_URL);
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
ipcMain.on('float-open', (_event, payload) => createFloatWindow(payload.frame, payload.state));
ipcMain.on('float-close', () => {
  if (floatWindow && !floatWindow.isDestroyed()) floatWindow.close();
});
// 悬浮窗按钮 → 主窗口执行对应操作
for (const action of ['float-mic', 'float-cam', 'float-leave']) {
  ipcMain.on(action, () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(action);
  });
}

// 若 web 服务未启动，自动拉起（复用 npm start 的 ENABLE_SFU 配置）
async function ensureServer() {
  try {
    const res = await fetch(BASE_URL, { signal: AbortSignal.timeout(2000) });
    if (res.ok) return null;
  } catch { /* 未启动 */ }
  console.log('本地服务未运行，正在启动…');
  const child = spawn(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['start'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, ENABLE_SFU: '1' },
    stdio: 'ignore',
    detached: false,
  });
  await new Promise((resolve) => setTimeout(resolve, 2500));
  return child;
}

let serverChild = null;
app.whenReady().then(async () => {
  serverChild = await ensureServer();
  createMainWindow();
});

app.on('before-quit', () => {
  if (serverChild && !serverChild.killed) serverChild.kill();
});
app.on('window-all-closed', () => app.quit());
