'use strict';

/**
 * 一键启动：本地服务 + Cloudflare 快速隧道。
 *
 * 之前版本只启动隧道、要求服务单独跑，导致"隧道起来了但 502"的困惑。
 * 现在这一条命令会把服务一并拉起：
 *   1. 若 3000 端口已有服务在监听 → 直接复用，不重复启动
 *   2. 否则自动启动 node server.js，并等端口就绪后再开隧道
 *   3. 退出（Ctrl+C / 隧道崩溃）时，两个子进程一起收掉，不留孤儿进程
 *
 * 依赖：cloudflared（若本机没有，会通过 npx 临时下载）。
 */

const { spawn } = require('node:child_process');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const PORT = Number(process.env.PORT) || 3000;

function hasCommand(cmd) {
  return new Promise((resolve) => {
    const probe = spawn(process.platform === 'win32' ? 'where' : 'which', [cmd], { stdio: 'ignore' });
    probe.on('error', () => resolve(false));
    probe.on('exit', (code) => resolve(code === 0));
  });
}

async function resolveCloudflared() {
  if (await hasCommand('cloudflared')) {
    return { cmd: 'cloudflared', args: [] };
  }
  console.log('本机未安装 cloudflared，尝试通过 npx 临时运行（首次需要下载，请稍候）…');
  return { cmd: process.platform === 'win32' ? 'npx.cmd' : 'npx', args: ['--yes', 'cloudflared@latest'] };
}

/** 探测端口上是否已有服务在监听（有就复用，避免端口冲突） */
function isPortServing(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port, timeout: 800 });
    sock.on('connect', () => {
      sock.destroy();
      resolve(true);
    });
    const fail = () => resolve(false);
    sock.on('timeout', fail);
    sock.on('error', fail);
  });
}

function lanAddresses() {
  const list = [];
  for (const infos of Object.values(os.networkInterfaces())) {
    for (const info of infos ?? []) {
      if (info.family === 'IPv4' && !info.internal) list.push(info.address);
    }
  }
  return list;
}

(async () => {
  // 生命周期标志与清理函数（必须先声明：服务/隧道的 exit 回调都会引用）
  let exiting = false;
  const cleanup = (code) => {
    if (exiting) return;
    exiting = true;
    for (const c of [serverChild, cloudflaredChild].filter(Boolean)) {
      try { c.kill(); } catch { /* 已退出则忽略 */ }
    }
    setTimeout(() => process.exit(code), 300);
  };

  // 1. 确保本地服务在运行
  let serverChild = null;
  if (await isPortServing(PORT)) {
    console.log(`\n  检测到端口 ${PORT} 已有服务在运行，直接复用（不重复启动）。`);
  } else {
    console.log('\n  正在启动本地服务（node server.js）…');
    serverChild = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: process.env });
    serverChild.stdout.on('data', (buf) => process.stdout.write(`  [服务] ${buf.toString().trimEnd().replace(/\n/g, '\n  [服务] ')}\n`));
    serverChild.stderr.on('data', (buf) => process.stdout.write(`  [服务] ${buf.toString().trimEnd().replace(/\n/g, '\n  [服务] ')}\n`));
    serverChild.on('exit', (code, signal) => {
      if (!exiting) {
        console.error(`\n  本地服务意外退出（code=${code} signal=${signal}），隧道随之关闭。请查看上方 [服务] 日志定位原因。`);
        cleanup(1);
      }
    });

    // 最多等 10 秒端口就绪，超时则判定启动失败
    const deadline = Date.now() + 10_000;
    let ready = false;
    while (Date.now() < deadline) {
      if (await isPortServing(PORT)) { ready = true; break; }
      await new Promise((r) => setTimeout(r, 300));
    }
    if (!ready) {
      console.error(`  等待端口 ${PORT} 就绪超时，本地服务启动失败（见上方 [服务] 日志）。`);
      process.exit(1);
    }
    console.log(`  本地服务已就绪：http://127.0.0.1:${PORT}\n`);
  }

  // 2. 启动 Cloudflare 快速隧道
  const { cmd, args } = await resolveCloudflared();
  const url = `http://127.0.0.1:${PORT}`;

  console.log('  正在启动 Cloudflare 快速隧道…');
  console.log(`  本地服务：${url}`);
  for (const ip of lanAddresses()) console.log(`  局域网  ：http://${ip}:${PORT}（仍需 HTTPS 才能用麦克风）`);
  console.log('  正在申请公网地址，请稍候…\n');

  const cloudflaredChild = spawn(cmd, [...args, 'tunnel', '--url', url, '--no-autoupdate', '--protocol', 'http2'], {
    cwd: ROOT,
    shell: process.platform === 'win32',
    env: process.env,
  });

  let announced = false;
  const onData = (buf) => {
    const text = buf.toString();
    process.stdout.write(text);
    if (announced) return;
    const match = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
    if (match) {
      announced = true;
      console.log('\n  ─────────────────────────────────────────────');
      console.log('  手机端访问地址（直接用手机浏览器打开）：');
      console.log(`  ${match[0]}`);
      console.log('  ─────────────────────────────────────────────');
      console.log('  说明：这是正规证书，手机无需安装任何证书即可使用麦克风。');
      console.log('  注意：快速隧道的地址随本次启动生成，重启后地址会变化。');
      console.log('  按 Ctrl+C 可同时结束服务与隧道。\n');
    }
  };

  cloudflaredChild.stdout.on('data', onData);
  cloudflaredChild.stderr.on('data', onData);
  cloudflaredChild.on('exit', (code) => {
    console.log(`\n  隧道已退出（code=${code}）。`);
    cleanup(code ?? 0);
  });

  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => cleanup(0));
  }
  process.on('uncaughtException', (err) => {
    console.error('隧道管理进程异常：', err);
    cleanup(1);
  });
})().catch((err) => {
  console.error('启动失败：', err.message);
  process.exit(1);
});
