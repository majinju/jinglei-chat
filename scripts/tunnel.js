'use strict';

/**
 * 一键开启公网 HTTPS 隧道（Cloudflare 快速隧道）。
 *
 * 用途：手机端只有 HTTPS 才能使用麦克风。隧道模式会得到一个自带正规证书的
 * https://xxx.trycloudflare.com 地址，手机无需安装任何证书即可直接使用，
 * 而且手机走 4G/5G 流量也能连通。
 *
 * 依赖：cloudflared（若本机没有，会通过 npx 临时下载）。
 */

const { spawn } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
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
  const { cmd, args } = await resolveCloudflared();
  const url = `http://127.0.0.1:${PORT}`;

  console.log('\n  正在启动 Cloudflare 快速隧道…');
  console.log(`  本地服务：${url}`);
  for (const ip of lanAddresses()) console.log(`  局域网  ：http://${ip}:${PORT}（仍需 HTTPS 才能用麦克风）`);
  console.log('  正在申请公网地址，请稍候…\n');

  const child = spawn(cmd, [...args, 'tunnel', '--url', url, '--no-autoupdate', '--protocol', 'http2'], {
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
      console.log('  若日志出现 "Failed to initialize DNS local resolver" 属正常现象，不影响使用。');
      console.log('  按 Ctrl+C 结束隧道。\n');
    }
  };

  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('exit', (code) => process.exit(code ?? 0));
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      child.kill(sig);
    });
  }
})().catch((err) => {
  console.error('隧道启动失败：', err.message);
  process.exit(1);
});
