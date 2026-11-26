'use strict';

/**
 * 桌面端启动器
 * ------------------------------------------------------------------
 * 直接 `electron desktop/main.js` 在部分环境会踩两个坑：
 *  1) 继承到 ELECTRON_RUN_AS_NODE=1 时，Electron 以纯 Node 模式运行，
 *     require('electron') 拿不到 app，报 requestSingleInstanceLock of undefined；
 *  2) Windows 下从某些终端启动时窗口不显示（stdout 被接管）。
 * 这里统一清掉该变量并透传参数，npm run desktop 在任何终端都表现一致。
 */

const path = require('node:path');
const { spawn } = require('node:child_process');

let electronPath;
try {
  electronPath = require('electron');
} catch {
  console.error('[desktop] 未安装 Electron，请先执行：npm install');
  process.exit(1);
}

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const args = process.argv.slice(2);
for (const arg of args) {
  const match = /^--remote-debugging-port=(\d+)$/.exec(arg);
  if (match) env.JINGLEI_CDP_PORT = match[1];
}

const child = spawn(electronPath, [path.join(__dirname, '..', '..', 'desktop', 'main.js'), ...args], {
  stdio: 'inherit',
  env,
});

child.on('close', (code) => process.exit(code ?? 0));
child.on('error', (err) => {
  console.error('[desktop] 启动失败：', err.message);
  process.exit(1);
});
