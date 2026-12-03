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
const bcrypt = require('bcryptjs');
const {
  createDb, initDatabase, startMeeting, endMeeting, getCallRecord,
  getMeeting, isRoomActive,
} = require('./lib/db');
const { createSqliteDriver } = require('./lib/driver');
const { createMailer } = require('./lib/services/mail');
const { createAuthService } = require('./lib/services/auth');
const { createApiHandler, parseCookies } = require('./lib/services/api');
const { createOpenApiService } = require('./lib/services/openapi');
const { createChatService } = require('./lib/services/chat');
const { createAgentRuntime } = require('./lib/agent/runtime');
const { createDutyService } = require('./lib/services/duty');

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
/**
 * 允许被哪些外部源 iframe 嵌入（网关大屏承载通话组件走 `?widget=1`）。
 * 默认空 = 仅同源；配置 FRAME_ANCESTORS（空格/逗号分隔）后放开对应源，
 * 同时移除 X-Frame-Options（它的 SAMEORIGIN 会盖掉 CSP 白名单）。
 */
const FRAME_ANCESTORS = (() => {
  try {
    return loadConfig().server?.frameAncestors ?? [];
  } catch {
    return [];
  }
})();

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
  `frame-ancestors 'self'${FRAME_ANCESTORS.map((o) => ` ${o}`).join('')}`,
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
      // 配置了外部嵌入白名单时不能再发 SAMEORIGIN（会与 CSP 冲突），交由 CSP frame-ancestors 控制
      ...(FRAME_ANCESTORS.length ? {} : { 'X-Frame-Options': 'SAMEORIGIN' }),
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

/** 同步创建本地 SQLite 连接（不涉及异步初始化，建表在 ready 里做） */
function createLocalDb(config) {
  const dataDir = config.data?.dir || './data';
  let file = ':memory:';
  if (dataDir !== ':memory:') {
    fs.mkdirSync(dataDir, { recursive: true });
    file = path.join(dataDir, config.data?.filename || 'jinglei-chat.db');
  }
  return createSqliteDriver({ file, codeIntervalMs: config.auth?.codeIntervalMs });
}

/** 创建可测试的 HTTP(S) + WebSocket 服务 */
function createApp(options = {}) {
  const config = options.config ?? loadConfig();
  const staticHandler = options.requestHandler ?? serveStatic;
  APP_NAME = config.app?.name || '静雷聊天';
  let server;

  // ---- P2 权限：组装数据层与鉴权服务 ----
  // P16：数据层二选一——本地 SQLite / 线上 MySQL。
  // MySQL 的连接由启动段异步建好后注入 config.__db；未注入时这里同步建 SQLite
  // （better-sqlite3 本身是同步的），因此 createApp 仍可保持同步返回。
  const db = config.__db ?? createLocalDb(config);
  // 建表与种子数据是异步的（MySQL 下必须等），统一挂在 ready 上：
  // HTTP 请求与 WS 握手都会先等 ready，避免「表还没建好就查库」。
  const ready = initDatabase(db, config);
  ready.catch((err) => console.error('[数据层] 初始化失败：', err?.message || err));
  const mailer = config.__mailer ?? createMailer(config);
  let agentRuntimeRef = null;
  const auth = createAuthService({
    db, mailer, demo: config.demo.showCode,
    onRegister: async (user) => {
      if (agentRuntimeRef) await agentRuntimeRef.linkAllAgentsToUser(user.id);
    },
  });
  config.auth.enabled = options.authEnabled !== undefined ? options.authEnabled : config.auth.enabled;

  // 最终 HTTP handler：/api/* 交给 API，其余走静态
  // apiHandler 在 hub 创建后赋值（见下方），requestHandler 只在请求到来时才引用它。
  let apiHandler;
  // 对接规范页（/openapi.html）只给管理员：这是对第三方的承诺，普通客服看到只会更困惑。
  // 页面是静态文件，鉴权必须在服务端做——只靠前端隐藏入口挡不住直接敲地址。
  const ADMIN_PAGES = new Set(['/openapi.html', '/agent-admin.html', '/knowledge-admin.html', '/flow-admin.html']);
  const guardAdminPage = async (pathname, req, res) => {
    if (!ADMIN_PAGES.has(pathname)) return false;
    if (!config.auth.enabled) return false; // 开发模式（未开鉴权）直接放行
    const token = parseCookies(req.headers.cookie).session;
    const userId = token ? await auth.resolveSession(token) : 0;
    if (!userId) {
      res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store' }).end();
      return true;
    }
    if (!(await duty.isAdmin(userId))) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
        .end('403 仅管理员可以查看对接规范');
      return true;
    }
    return false;
  };
  const requestHandler = (req, res) => {
    let pathname;
    try { pathname = new URL(req.url, 'http://localhost').pathname; } catch { pathname = ''; }
    ready.then(() => guardAdminPage(pathname, req, res))
      .then((blocked) => (blocked ? true : apiHandler(req, res, pathname)))
      .then((handled) => {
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
    // 服务端权威入会校验：不依赖前端 meeting-check（前端异常时曾 fail-open 放行）。
    // 与 chat.js 的 meeting-check 口径一致：房间有人即放行；加密会议必须校验密码。
    checkRoomAccess: async (roomId, password) => {
      try {
        const meeting = await getMeeting(db, roomId);
        // 无 DB 记录（纯临时房间/历史数据）放行，避免破坏即时会议。
        if (!meeting) return { ok: true };
        const usable = await isRoomActive(db, roomId) || Boolean(hub.rooms.get(roomId)?.members?.size);
        if (!usable) return { ok: false, reason: '该会议号不存在或已结束' };
        if (meeting.passwordHash) {
          if (!password) return { ok: false, needPassword: true, reason: '该会议设置了密码，请输入会议密码' };
          if (!bcrypt.compareSync(String(password), meeting.passwordHash)) {
            return { ok: false, reason: '会议密码错误' };
          }
        }
        return { ok: true };
      } catch (err) {
        // 校验异常时安全优先拒绝，并给出可读原因（不再 fail-open）。
        return { ok: false, reason: `入会校验异常：${err?.message || err}` };
      }
    },
  });
  // API 需要判断"内存房间里是否还有人"：数据库状态被误置 ended 时，
  // 只要房间仍有成员就应允许加入（P13 会议误结束修复）。
  // 值守中心：呼叫标志/账号组配置与网关自动登录均由聊天系统侧管理
  const duty = createDutyService({ db, auth, config, hub, onLog: options.onLog });
  ready.then(() => duty.seedDefaults()).catch((err) => {
    console.error('[值守中心] 默认配置初始化失败：', err?.message || err);
  });

  // 第三方标准接入服务：与 webth 共用账号体系、值守路由与信令层
  const openapi = createOpenApiService({ db, auth, duty, config, hub });

  // 智能体运行期：大模型 + 内嵌 MCP + 工具注册表；未配置 API Key 时功能自动降级
  const agentRuntime = options.agentRuntime ?? createAgentRuntime({ config, db, hub, ready });
  agentRuntimeRef = agentRuntime;
  if (config.agent?.apiKey) {
    ready.then(() => agentRuntime.store.listAgents()).catch(() => {});
  }

  apiHandler = createApiHandler({
    config,
    auth,
    duty,
    openapi,
    hub,
    agentRuntime,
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

  server.on('upgrade', async (req, socket, head) => {
    let pathname;
    let clientKey = '';
    let notifyOnly = false;
    let stToken = '';
    try {
      const url = new URL(req.url, 'http://localhost');
      pathname = url.pathname;
      clientKey = (url.searchParams.get('k') ?? '').slice(0, 64);
      // P22：原生后台信使的 WS 仅用于接收私聊消息弹通知，不承载 WebRTC 通话信令。
      // 打上标记后，呼叫路由会排除它，避免来电/offer 被这条无法处理信令的连接吞掉。
      notifyOnly = url.searchParams.get('notify') === '1';
      // 跨站 iframe（网关大屏嵌入通话组件）拿不到第三方 Cookie，改由 URL 携带会话令牌
      stToken = (url.searchParams.get('st') ?? '').slice(0, 200);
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
    // 数据层可能还在建表（MySQL 首次启动 / 本地首次建库），先等就绪再查会话
    await ready;
    if (socket.destroyed) return;
    let userId = null;
    if (config.auth.enabled) {
      const token = parseCookies(req.headers.cookie).session || stToken;
      userId = await auth.resolveSession(token);
      if (!userId) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
    } else {
      try {
        const token = parseCookies(req.headers.cookie).session || stToken;
        userId = (await auth.resolveSession(token)) || null;
      } catch { userId = null; }
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.clientKey = clientKey;
      ws.userId = userId;
      ws.notifyOnly = notifyOnly;
      wss.emit('connection', ws, req);
    });
  });

  // P3：聊天/关系服务（依赖 hub 与 db）
  const chatService = createChatService({
    db, hub,
    agentHook: agentRuntime.enabled ? agentRuntime.dmHook : null,
    groupHook: agentRuntime.enabled ? agentRuntime.dmHook : null,
  });
  // P6：用户上线补推——离线期间的好友申请与私聊未读立即送达
  hub.onUserOnline = (userId) => {
    chatService.notifyOnline(userId).catch((err) => console.error('[聊天] 上线补推失败', err));
  };
  // 值守中心：按呼叫标志 + 呼叫方账号路由；服务端决定被叫，网关侧不配置值守账号
  hub.onDutyCall = async (client, flag) => {
    try {
      const result = await duty.resolveTargets({ flag, callerUserId: client.userId });
      if (!result.ok) return result;
      const caller = await auth.getUserById(client.userId);
      const started = hub.callDuty(client, result.targets, {
      dutyFlag: result.flag,
      callerName: caller?.name || caller?.phone || caller?.email || null,
    });
      if (!started) return { ok: false, code: 'NO_ONLINE_AGENT', flag: result.flag };
      return { ok: true, flag: result.flag, group: result.group };
    } catch (err) {
      console.error('[值守中心] 呼叫处理异常', err);
      throw err;
    }
  };
  // P7：会议实际起止时间写库（首人入会 / 最后一人离会）
  hub.onRoomStart = (roomId) => {
    startMeeting(db, roomId).catch((err) => console.error('[会议] 开始写库失败', err));
  };
  hub.onRoomEnd = (roomId) => {
    endMeeting(db, roomId).catch((err) => console.error('[会议] 结束写库失败', err));
  };

  wss.on('connection', (ws) => {
    hub.attach(ws, { clientKey: ws.clientKey, userId: ws.userId, notifyOnly: ws.notifyOnly });
    ws.on('message', (data) => {
      // P3：聊天类消息优先交 ChatService；返回 false 表示不是聊天消息，交回 signaling
      let msg;
      try { msg = JSON.parse(typeof data === 'string' ? data : data.toString()); } catch { /* 交回 signaling 处理错误 */ }
      // 第三参传入当前连接对应的 client：请求-响应必须回给发起方，
      // 否则同一账号多终端时可能回到已断开的旧连接（表现为"搜索无响应"）。
      // 匿名连接也交给聊天层：meeting-check 不依赖登录态，其余类型内部静默忽略。
      if (msg && chatService.handle(ws.userId, msg, hub.clientForSocket(ws))) return;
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
    // 只关闭自己创建的连接；注入的（MySQL）由启动段负责
    if (!config.__db) { try { await db.close(); } catch { /* 已关闭时忽略 */ } }
  }

  return { server, wss, hub, close, auth, apiHandler, chatService, duty, openapi, db, ready };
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

    // P16：数据层二选一。MySQL 模式先把连接建好再注入（连接是异步的）；
    // 连不上就回退 SQLite，保证服务不会因为数据库抖动直接起不来。
    try {
      config.__db = await createDb({
        dataDir: config.data.dir,
        filename: config.data.filename,
        codeIntervalMs: config.auth?.codeIntervalMs,
        mysql: config.mysql.enabled ? config.mysql : null,
      });
      if (config.mysql.enabled) {
        console.log(`[MySQL] 已连接 ${config.mysql.host}:${config.mysql.port}/${config.mysql.database}（直连，无 SQLite 镜像）`);
      } else {
        console.log(`[SQLite] 数据文件：${path.join(config.data.dir, config.data.filename || 'jinglei-chat.db')}`);
      }
    } catch (err) {
      console.error(`[MySQL] 连接失败，回退 SQLite：${err.message}`);
      config.__db = undefined;
    }

    const app = createApp({ config, onLog: (msg) => console.log(msg) });
    // 建表与种子完成后再开始监听，避免首个请求撞上「表不存在」
    await app.ready;
    app.server.listen(port, '0.0.0.0', () => printAddresses(port, config));
    const shutdown = async () => {
      await app.close();
      try { if (config.__db) await config.__db.close(); } catch { /* ignore */ }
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
