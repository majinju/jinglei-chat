'use strict';

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WebSocketServer } = require('ws');
const { SignalingHub } = require('./lib/signaling');
const { SfuService } = require('./lib/sfu');
const { loadConfig } = require('./lib/config');
const {
  createDb, migrate, seedAdmin, seedSystemAccount, linkSystemFriendsAll,
  getCallRecord, startMeeting, endMeeting, getSystemAccount, deleteUserSessions,
} = require('./lib/db');
const { createMailer } = require('./lib/services/mail');
const { createAuthService } = require('./lib/services/auth');
const { createApiHandler, parseCookies } = require('./lib/services/api');
const { createChatService } = require('./lib/services/chat');

const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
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

/**
 * 内容安全策略：脚本/样式仍有内联片段，故保留 'unsafe-inline'；
 * 关键限制是 connect-src 只允许本站与 ws(s)，img/media 允许 data/blob（录像回放与本地预览）。
 */
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob: mediastream:",
  "connect-src 'self' ws: wss:",
  "font-src 'self' data:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'self'",
].join('; ');

/** 应用显示名（config.app.name，HTML 中 __APP_NAME__ 占位符在响应时替换） */
let APP_NAME = '静雷聊天';
function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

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
      body = Buffer.from(
        data.toString('utf8')
          .replace(/__V__/g, ASSET_VERSION)
          .replace(/__APP_NAME__/g, escapeHtml(APP_NAME)),
        'utf8',
      );
    }
    res.writeHead(200, {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      // 强制不缓存：避免手机浏览器加载到旧版脚本（正是"接听即挂断"被掩盖的原因）
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      Pragma: 'no-cache',
      Expires: '0',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'SAMEORIGIN',
      'Referrer-Policy': 'same-origin',
      ...(ext === '.html' ? { 'Content-Security-Policy': CSP } : {}),
    });
    res.end(body);
  });
}

/** 组装下发浏览器的 ICE 服务器配置（支持 TURN 穿透） */
function buildIceServers(config) {
  const servers = [];
  // 国内可达的 STUN 放前面（Google STUN 在部分网络不可达），多个地址用逗号分隔
  if (config.ice.stunUrls.length) servers.push({ urls: config.ice.stunUrls });
  if (config.ice.turn) servers.push(config.ice.turn);
  return servers;
}

/** 创建可测试的 HTTP(S) + WebSocket 服务 */
function createApp(options = {}) {
  const config = options.config ?? loadConfig();
  const staticHandler = options.requestHandler ?? serveStatic;
  APP_NAME = config.app?.name || '静雷聊天';
  let server;

  // ---- P2 权限：组装数据层与鉴权服务 ----
  const db = config.__db ?? createDb({ dataDir: config.data.dir, codeIntervalMs: config.auth?.codeIntervalMs });
  migrate(db);
  // 首次启动自动创建种子管理员（幂等；SEED_PASSWORD 来自 .env）
  seedAdmin(db, config.auth.seed);
  // P7：初始化系统消息账号 + 给所有存量用户补默认好友关系（幂等）
  seedSystemAccount(db, config.auth.system);
  linkSystemFriendsAll(db);
  // P9：吊销系统账号历史会话——此前它可能被人登录，残留 session 仍可访问共享身份。
  // 禁止登录 + 吊销存量会话，双保险消除"串消息/看到所有聊天"根源。
  const sysAccount = getSystemAccount(db);
  if (sysAccount) {
    try { deleteUserSessions(db, sysAccount.id); } catch { /* 老库无会话时忽略 */ }
  }
  const mailer = config.__mailer ?? createMailer(config);
  const auth = createAuthService({ db, mailer, demo: config.demo.showCode });
  config.auth.enabled = options.authEnabled !== undefined ? options.authEnabled : config.auth.enabled;

  // 最终 HTTP handler：/api/* 交给 API，其余走静态
  // apiHandler 在 hub 创建后赋值（见下方），requestHandler 只在请求到来时才引用它。
  let apiHandler;
  const requestHandler = (req, res) => {
    let pathname;
    try { pathname = new URL(req.url, 'http://localhost').pathname; } catch { pathname = ''; }
    apiHandler(req, res, pathname).then((handled) => {
      if (!handled) staticHandler(req, res);
    }).catch((err) => {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }).end('API error: ' + err.message);
    });
  };

  if (config.tls.enabled) {
    server = https.createServer(
      { key: fs.readFileSync(config.tls.key), cert: fs.readFileSync(config.tls.cert) },
      requestHandler,
    );
  } else {
    server = http.createServer(requestHandler);
  }

  const hub = new SignalingHub({
    onLog: options.onLog,
    iceServers: options.iceServers ?? buildIceServers(config),
    sleepTimeout: options.sleepTimeout ?? config.timeouts.sleep,
    retireTimeout: options.retireTimeout ?? config.timeouts.retire,
    lostTimeout: options.lostTimeout ?? config.timeouts.lost,
    now: options.now,
  });
  // API 需要判断"内存房间里是否还有人"：数据库状态被误置 ended 时，
  // 只要房间仍有成员就应允许加入（P13 会议误结束修复）。
  apiHandler = createApiHandler({
    config,
    auth,
    isRoomLive: (roomId) => Boolean(hub.rooms.get(roomId)?.members?.size),
  });
  // SFU 模式：mediasoup worker 是独立进程，默认不启动以免影响单元测试；
  // 设置 ENABLE_SFU=1 或传入 options.enableSfu 开启。
  let sfu = null;
  if (options.enableSfu === true || config.sfu.enable) {
    sfu = new SfuService({
      onLog: options.onLog,
      announcedIp: config.sfu.announcedIp,
      rtcMinPort: config.sfu.rtcMinPort,
      rtcMaxPort: config.sfu.rtcMaxPort,
    });
    // 先初始化 worker 再注入 hub：否则信令到达时 sfu.handle() 会在 worker 就绪前执行
    sfu.ready = sfu.init().then(() => hub.setSfu(sfu)).catch((err) => {
      console.error(`[SFU] 初始化失败，SFU 模式不可用：${err.message}`);
      hub.setSfu(null);
    });
  }

  // 单条 WS 消息上限 1MB：聊天文本、信令、8KB 文件分片都远小于该值，
  // 避免超大帧把内存打满（ws 默认 100MB）
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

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
    // P2：生产开启鉴权时，WS 握手必须带有效 session cookie（URL 查询 ?k= 仅作终端 key，不替代鉴权）
    // P6：鉴权关闭（本地开发）时也尽力解析 cookie——登录用户照样拿到 userId 走聊天服务，
    //     未登录的匿名连接保持原信令行为（userId 为空）
    let userId = null;
    if (config.auth.enabled) {
      const token = parseCookies(req.headers.cookie).session;
      userId = auth.resolveSession(token);
      if (!userId) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
    } else {
      try {
        const token = parseCookies(req.headers.cookie).session;
        userId = auth.resolveSession(token) || null;
      } catch { userId = null; }
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.clientKey = clientKey;
      ws.userId = userId;
      wss.emit('connection', ws, req);
    });
  });

  // P3：聊天/关系服务（依赖 hub 与 db）
  const chatService = createChatService({ db, hub });
  // P6：用户上线补推——离线期间的好友申请与私聊未读立即送达
  hub.onUserOnline = (userId) => {
    try { chatService.notifyOnline(userId); } catch (err) { console.error('[聊天] 上线补推失败', err); }
  };
  // P7：会议实际起止时间写库（首人入会 / 最后一人离会）
  hub.onRoomStart = (roomId) => {
    try { startMeeting(db, roomId); } catch (err) { console.error('[会议] 开始写库失败', err); }
  };
  hub.onRoomEnd = (roomId) => {
    try { endMeeting(db, roomId); } catch (err) { console.error('[会议] 结束写库失败', err); }
  };

  wss.on('connection', (ws) => {
    hub.attach(ws, { clientKey: ws.clientKey, userId: ws.userId });
    ws.on('message', (data) => {
      // P3：聊天类消息优先交 ChatService；返回 false 表示不是聊天消息，交回 signaling
      if (ws.userId) {
        let msg;
        try { msg = JSON.parse(typeof data === 'string' ? data : data.toString()); } catch { /* 交回 signaling 处理错误 */ }
        // 第三参传入当前连接对应的 client：请求-响应必须回给发起方，
        // 否则同一账号多终端时可能回到已断开的旧连接（表现为"搜索无响应"）
        if (msg && chatService.handle(ws.userId, msg, hub.clientForSocket(ws))) return;
      }
      hub.handle(ws, data);
    });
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
    if (!config.__db && db.open) db.close();
  }

  return { server, wss, hub, close, auth, apiHandler, chatService, db };
}

function printAddresses(port, config) {
  const protocol = config.tls.enabled ? 'https' : 'http';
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
  (async () => {
    const config = loadConfig();
    const port = config.server.port;

    // P8：启用 MySQL 时，先异步建连/迁移/加载，再注入 __db 保持 createApp 同步语义
    let mysqlDb = null;
    if (config.mysql.enabled) {
      const { createMySqlDb } = require('./lib/mysql-store');
      const path = require('node:path');
      const backfillFile = path.join(config.data.dir, 'jinglei-chat.db');
      try {
        mysqlDb = await createMySqlDb(config.mysql, {
          codeIntervalMs: config.auth?.codeIntervalMs,
          backfillFile,
          onLog: (m) => console.log(m),
          onWarn: (m) => console.error(m),
        });
        config.__db = mysqlDb;
        console.log(`[MySQL] 已连接 ${config.mysql.host}:${config.mysql.port}/${config.mysql.database}，内存镜像就绪。`);
      } catch (err) {
        console.error(`[MySQL] 连接失败，回退 SQLite：${err.message}`);
        mysqlDb = null;
        config.__db = undefined;
      }
    }

    const app = createApp({ config, onLog: (msg) => console.log(msg) });
    app.server.listen(port, '0.0.0.0', () => printAddresses(port, config));
    const shutdown = async () => {
      await app.close();
      if (mysqlDb?.__mysql) {
        try { await mysqlDb.__mysql.flush(); await mysqlDb.__mysql.close(); }
        catch (err) { console.error('[MySQL] 关闭失败', err); }
      }
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  })().catch((err) => {
    console.error('[启动失败]', err);
    process.exit(1);
  });
}

module.exports = { createApp };
