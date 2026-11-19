'use strict';

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WebSocketServer } = require('ws');
const { SignalingHub } = require('./lib/signaling');
const { SfuService } = require('./lib/sfu');

const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/**
 * 静态资源版本号：注入到 HTML 的 ?v= 查询串中。
 * 手机浏览器常常无视 Cache-Control 仍使用磁盘缓存，导致加载到旧版脚本；
 * 带版本号可以让每次启动都强制拉取最新资源。
 */
const ASSET_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
    return `${pkg.version ?? '0'}-${Date.now().toString(36)}`;
  } catch {
    return String(Date.now().toString(36));
  }
})();

function serveStatic(req, res) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  } catch {
    res.writeHead(400).end('Bad Request');
    return;
  }

  // 证书下载：供手机安装自签名证书使用
  if (pathname === '/cert.pem') {
    const certPath = path.join(__dirname, 'certs', 'cert.pem');
    if (!fs.existsSync(certPath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('尚未生成证书，请先执行 npm run cert');
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/x-x509-ca-cert',
      'Content-Disposition': 'attachment; filename="voice-call-cert.crt"',
      'Cache-Control': 'no-store',
    });
    fs.createReadStream(certPath).pipe(res);
    return;
  }

  // favicon：页面已内联 SVG 图标，这里直接返回 204，避免浏览器报 404
  if (pathname === '/favicon.ico') {
    res.writeHead(204).end();
    return;
  }

  // 简写路径：/cert → cert.html（手机端接入指引）
  const relative = pathname === '/'
    ? 'index.html'
    : pathname === '/cert'
      ? 'cert.html'
      : pathname.replace(/^\/+/, '');
  const filepath = path.resolve(PUBLIC_DIR, relative);

  // 防目录穿越
  if (filepath !== path.join(PUBLIC_DIR, 'index.html') && !filepath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end('Forbidden');
    return;
  }

  fs.readFile(filepath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('404 Not Found');
      return;
    }
    const ext = path.extname(filepath).toLowerCase();
    let body = data;
    if (ext === '.html') {
      body = Buffer.from(data.toString('utf8').replace(/__V__/g, ASSET_VERSION), 'utf8');
    }
    res.writeHead(200, {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      // 强制不缓存：避免手机浏览器加载到旧版脚本（正是"接听即挂断"被掩盖的原因）
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      Pragma: 'no-cache',
      Expires: '0',
    });
    res.end(body);
  });
}

/** 组装下发浏览器的 ICE 服务器配置（支持 TURN 穿透） */
function buildIceServers() {
  const servers = [];
  // 国内可达的 STUN 放前面（Google STUN 在部分网络不可达），多个地址用逗号分隔
  const stun = process.env.STUN_URL || 'stun:stun.miwifi.com:3478,stun:stun.l.google.com:19302';
  if (stun) servers.push({ urls: stun.split(',').map((s) => s.trim()) });
  if (process.env.TURN_URL) {
    const turn = { urls: process.env.TURN_URL.split(',').map((s) => s.trim()) };
    if (process.env.TURN_USERNAME) turn.username = process.env.TURN_USERNAME;
    if (process.env.TURN_CREDENTIAL) turn.credential = process.env.TURN_CREDENTIAL;
    servers.push(turn);
  }
  return servers;
}

/** 创建可测试的 HTTP(S) + WebSocket 服务 */
function createApp(options = {}) {
  const requestHandler = options.requestHandler ?? serveStatic;
  let server;

  if (process.env.TLS_KEY && process.env.TLS_CERT) {
    server = https.createServer(
      { key: fs.readFileSync(process.env.TLS_KEY), cert: fs.readFileSync(process.env.TLS_CERT) },
      requestHandler,
    );
  } else {
    server = http.createServer(requestHandler);
  }

  const hub = new SignalingHub({
    onLog: options.onLog,
    iceServers: options.iceServers ?? buildIceServers(),
    sleepTimeout: options.sleepTimeout ?? (process.env.SLEEP_TIMEOUT ? Number(process.env.SLEEP_TIMEOUT) : 90_000),
    retireTimeout: options.retireTimeout ?? (process.env.RETIRE_TIMEOUT ? Number(process.env.RETIRE_TIMEOUT) : 300_000),
    lostTimeout: options.lostTimeout ?? (process.env.LOST_TIMEOUT ? Number(process.env.LOST_TIMEOUT) : 30_000),
    now: options.now,
  });
  // SFU 模式：mediasoup worker 是独立进程，默认不启动以免影响单元测试；
  // 设置 ENABLE_SFU=1 或传入 options.enableSfu 开启。
  let sfu = null;
  if (options.enableSfu === true || process.env.ENABLE_SFU === '1') {
    sfu = new SfuService({
      onLog: options.onLog,
      announcedIp: process.env.SFU_ANNOUNCED_IP,
      rtcMinPort: process.env.SFU_RTC_MIN_PORT ? Number(process.env.SFU_RTC_MIN_PORT) : undefined,
      rtcMaxPort: process.env.SFU_RTC_MAX_PORT ? Number(process.env.SFU_RTC_MAX_PORT) : undefined,
    });
    // 先初始化 worker 再注入 hub：否则信令到达时 sfu.handle() 会在 worker 就绪前执行
    sfu.ready = sfu.init().then(() => hub.setSfu(sfu)).catch((err) => {
      console.error(`[SFU] 初始化失败，SFU 模式不可用：${err.message}`);
      hub.setSfu(null);
    });
  }

  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    let pathname;
    let clientKey = '';
    try {
      const url = new URL(req.url, 'http://localhost');
      pathname = url.pathname;
      clientKey = (url.searchParams.get('k') ?? '').slice(0, 64);
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== '/ws') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.clientKey = clientKey;
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws) => {
    hub.attach(ws, { clientKey: ws.clientKey });
    ws.on('message', (data) => hub.handle(ws, data));
    ws.on('close', () => hub.detach(ws));
    ws.on('error', () => {});
  });

  // 定期巡检：心跳超时转休眠，超过宽限期判定离线
  const sweepTimer = setInterval(() => hub.sweep(), options.sweepInterval ?? 15_000);
  sweepTimer.unref?.();

  async function close() {
    clearInterval(sweepTimer);
    for (const client of wss.clients) client.terminate();
    await new Promise((resolve) => wss.close(resolve));
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    if (sfu) await sfu.close();
  }

  return { server, wss, hub, close };
}

function printAddresses(port) {
  const protocol = process.env.TLS_KEY && process.env.TLS_CERT ? 'https' : 'http';
  console.log(`\n  语音呼叫演示服务已启动`);
  console.log(`  本机访问：${protocol}://localhost:${port}`);
  const interfaces = os.networkInterfaces();
  for (const [name, addresses] of Object.entries(interfaces)) {
    for (const addr of addresses ?? []) {
      if (addr.family === 'IPv4' && !addr.internal) {
        console.log(`  局域网访问：${protocol}://${addr.address}:${port}  (${name})`);
      }
    }
  }
  console.log(`  信令端点：ws${protocol === 'https' ? 's' : ''}://<host>:${port}/ws\n`);
  if (protocol === 'http') {
    console.log('  提示：跨设备使用麦克风需要 HTTPS；本机 localhost 可直接使用。\n');
  }
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const app = createApp({ onLog: (msg) => console.log(msg) });
  app.server.listen(port, '0.0.0.0', () => printAddresses(port));
  process.on('SIGINT', async () => {
    await app.close();
    process.exit(0);
  });
}

module.exports = { createApp };
