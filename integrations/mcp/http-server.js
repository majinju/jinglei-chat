'use strict';

/**
 * jinglei-chat MCP Server 的 Streamable HTTP 传输 + 浏览器认证页。
 *
 * WorkBuddy 配置（~/.workbuddy/mcp.json，只认 type=streamable-http，字段仅限 type/url/headers）：
 *   "jinglei-chat": { "type": "streamable-http", "url": "http://127.0.0.1:3007/mcp" }
 * 注意：HTTP 服务必须先启动（npm run mcp:http），否则连接器连不上。
 * 浏览器直接访问 /mcp 会返回 405（Streamable HTTP 只接受 POST），属正常；健康检查用 /healthz。
 *
 * 启动：node integrations/mcp/http-server.js（或 npm run mcp:http）
 * 认证：调用 jinglei_auth_start 拿到 authUrl → 浏览器打开并登录 → jinglei_auth_wait(state)
 */

const http = require('node:http');
const crypto = require('node:crypto');
const { createMcpServer, normalizeBase, saveStoredSession } = require('./server');

const DEFAULT_PORT = 3007;
const DEFAULT_HOST = '127.0.0.1';
const MAX_BODY = 1024 * 1024;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

function json(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (Buffer.byteLength(data) > MAX_BODY) {
        reject(new Error('请求体过大'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

/** 浏览器弹窗认证：state 一次性、5 分钟有效；token 只留在 MCP 服务进程内。 */
function createAuthBroker({
  baseUrl,
  fetchImpl = globalThis.fetch,
  publicBaseUrl = '',
  ttlMs = CHALLENGE_TTL_MS,
  now = () => Date.now(),
  env = process.env,
} = {}) {
  const challenges = new Map();
  const attached = new Set();
  const target = normalizeBase(baseUrl);

  function start() {
    const state = crypto.randomBytes(16).toString('hex');
    const origin = String(publicBaseUrl || `http://${DEFAULT_HOST}:${DEFAULT_PORT}`).replace(/\/+$/, '');
    const challenge = { state, status: 'pending', attempts: 0, createdAt: now(), expiresAt: now() + ttlMs };
    challenges.set(state, challenge);
    return { ...challenge, authUrl: `${origin}/auth?state=${state}` };
  }

  async function complete({ state, account, password }) {
    const challenge = challenges.get(String(state || ''));
    if (!challenge) return { ok: false, error: '认证请求不存在或已完成' };
    if (challenge.expiresAt <= now()) {
      challenges.delete(challenge.state);
      return { ok: false, error: '认证已过期，请重新发起' };
    }
    if (challenge.status === 'completed') return { ok: true, user: challenge.user };
    if (++challenge.attempts > 5) {
      challenges.delete(challenge.state);
      return { ok: false, error: '尝试次数过多，请重新发起认证' };
    }
    const response = await fetchImpl(new URL('/api/auth/login', `${target}/`).toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: String(account || ''), password: String(password || '') }),
      signal: AbortSignal.timeout(30000),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload.sessionToken) {
      return { ok: false, error: payload.message || payload.error || `登录失败（HTTP ${response.status}）` };
    }
    challenge.status = 'completed';
    challenge.token = payload.sessionToken;
    challenge.user = payload.user || null;
    challenge.completedAt = now();
    // 登录回调成功即持久化 token，后续新 MCP 会话自动加载，免去重复登录。
    saveStoredSession(challenge.token, challenge.user, env);
    // 关键：回调发生时已存在的 MCP 会话（WorkBuddy 往往先建会话再认证）也必须立刻拿到 token；
    // 否则用户看到“认证成功”，下一个工具却报“尚未认证”。
    for (const server of attached) {
      try { await server.setToken(challenge.token, challenge.user); } catch { /* 单个会话失败不影响整体 */ }
    }
    return { ok: true, user: challenge.user };
  }

  async function poll(state, { consume = false } = {}) {
    const key = String(state || '');
    const challenge = challenges.get(key);
    if (!challenge) return { status: 'unknown' };
    if (challenge.expiresAt <= now()) {
      challenges.delete(key);
      return { status: 'expired' };
    }
    if (challenge.status !== 'completed') return { status: 'pending', expiresAt: challenge.expiresAt };
    const result = { status: 'completed', token: challenge.token, user: challenge.user };
    // 不再一次性消费：客户端/模型可能重复轮询同一 state（重试、确认结果）；
    // 重复调用必须仍返回 completed，否则会被误判为“登录态失效”。
    if (consume) challenges.delete(key);
    return result;
  }

  function attach(server) {
    attached.add(server);
    return () => attached.delete(server);
  }

  return { start, complete, poll, attach, size: () => challenges.size };
}

/** 认证回调必须跟随对外地址的子路径（反代前缀），否则页面会提交到主站而非 MCP 服务。 */
function callbackPathOf(publicBaseUrl) {
  try {
    const prefix = new URL(String(publicBaseUrl || '')).pathname.replace(/\/+$/, '');
    return `${prefix}/auth/callback`;
  } catch {
    return '/auth/callback';
  }
}

function authPage(state, callbackPath = '/auth/callback') {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Jinglei Chat · MCP 认证</title>
<style>
body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#f6f7fb;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center;color:#20242e}
.card{background:#fff;border:1px solid #e3e6ee;border-radius:14px;padding:28px;width:min(92vw,380px);box-shadow:0 12px 35px rgba(30,40,70,.08)}
h1{font-size:18px;margin:0 0 8px}p{font-size:13px;color:#626b80;margin:0 0 18px;line-height:1.6}
label{display:block;font-size:12px;color:#626b80;margin:12px 0 4px}
input{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #d6dae5;border-radius:8px;font-size:14px}
button{margin-top:18px;width:100%;padding:11px;border:0;border-radius:8px;background:#315efb;color:#fff;font-size:14px;cursor:pointer}
button:disabled{opacity:.6;cursor:default}.msg{margin-top:14px;font-size:13px;min-height:18px}
.ok{color:#16865b}.err{color:#c9372c}
</style></head><body>
<div class="card">
<h1>Jinglei Chat · 授权登录</h1>
<p>有 AI 客户端（WorkBuddy、Trae、Cursor 等）请求以你的账号使用 Jinglei Chat 的消息、通讯录等能力。登录成功后返回该客户端继续即可，无需在此停留。密码只提交给本服务并转发到聊天服务器，不会进入对话上下文。</p>
<form id="form">
<label for="account">手机号或邮箱</label><input id="account" name="account" autocomplete="username" required>
<label for="password">密码</label><input id="password" name="password" type="password" autocomplete="current-password" required>
<button id="submit" type="submit">登录并授权</button>
</form>
<div class="msg" id="msg"></div>
</div>
<script>
const state = ${JSON.stringify(state)};
document.getElementById('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = document.getElementById('submit');
  const msg = document.getElementById('msg');
  btn.disabled = true; msg.className = 'msg'; msg.textContent = '正在登录…';
  try {
    const res = await fetch(${JSON.stringify(callbackPath)}, {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({state, account: document.getElementById('account').value, password: document.getElementById('password').value}),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || '登录失败');
    msg.className = 'msg ok';
    msg.textContent = '认证成功（' + (data.user?.name || data.user?.phone || '已登录') + '），请返回你的 AI 客户端继续，所有后续操作会自动使用此身份。';
    document.getElementById('password').value = '';
  } catch (err) {
    msg.className = 'msg err'; msg.textContent = err.message || '登录失败';
  } finally { btn.disabled = false; }
});
</script></body></html>`;
}

function createHttpMcpServer({
  port = Number(process.env.JINGLEI_MCP_PORT) || DEFAULT_PORT,
  host = process.env.JINGLEI_MCP_HOST || DEFAULT_HOST,
  baseUrl = process.env.JINGLEI_BASE_URL,
  publicBaseUrl = process.env.JINGLEI_MCP_PUBLIC_URL,
  fetchImpl = globalThis.fetch,
  authBroker = null,
  WebSocketCtor,
  env = process.env,
} = {}) {
  const broker = authBroker || createAuthBroker({ baseUrl, fetchImpl, publicBaseUrl, env });
  const sessions = new Map();

  function sessionFor(id) {
    const key = id || 'default';
    if (!sessions.has(key)) {
      const server = createMcpServer({
        baseUrl, fetchImpl, authBroker: broker, env, sessionKey: key,
        ...(WebSocketCtor ? { WebSocketCtor } : {}),
      });
      broker.attach?.(server);
      sessions.set(key, { server, queue: Promise.resolve() });
    }
    return { key, ...sessions.get(key) };
  }

  async function handleMcp(req, res) {
    const raw = await readBody(req);
    let msg;
    try { msg = JSON.parse(raw); } catch { return json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }); }
    const isInit = msg?.method === 'initialize';
    const session = sessionFor(isInit
      ? crypto.randomBytes(12).toString('hex')
      : req.headers['mcp-session-id']);
    const headers = isInit ? { 'Mcp-Session-Id': session.key } : {};
    const run = session.queue.then(() => session.server.handleMessage(msg));
    session.queue = run.then(() => {}, () => {});
    const response = await run;
    if (!response) return json(res, 202, {}, headers);
    return json(res, 200, response, headers);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      if (url.pathname === '/healthz') return json(res, 200, { ok: true, sessions: sessions.size });
      if (url.pathname === '/auth' && req.method === 'GET') {
        const state = String(url.searchParams.get('state') || '');
        const body = authPage(state, callbackPathOf(publicBaseUrl));
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
        return res.end(body);
      }
      if (url.pathname === '/auth/callback' && req.method === 'POST') {
        const payload = JSON.parse(await readBody(req) || '{}');
        const result = await broker.complete(payload);
        return json(res, result.ok ? 200 : 400, result);
      }
      if (url.pathname === '/mcp' && req.method === 'POST') return await handleMcp(req, res);
      if (url.pathname === '/mcp' && req.method === 'GET') {
        // Streamable HTTP 的 GET 用于服务端推送；本服务不推送，明确拒绝。
        res.writeHead(405, { Allow: 'POST, DELETE' });
        return res.end();
      }
      if (url.pathname === '/mcp' && req.method === 'DELETE') {
        const id = req.headers['mcp-session-id'];
        if (id && sessions.has(id)) {
          await sessions.get(id).server.closeWs();
          sessions.delete(id);
        }
        return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: 'NOT_FOUND' });
    } catch (err) {
      return json(res, 500, { error: err?.message || '内部错误' });
    }
  });

  function start() {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        const actual = server.address();
        const boundPort = actual && typeof actual === 'object' ? actual.port : port;
        resolve({ host, port: boundPort, url: `http://${host}:${boundPort}` });
      });
    });
  }

  function close() {
    return new Promise((resolve) => server.close(() => resolve()));
  }

  return { start, close, authBroker: broker, sessions, server };
}

if (require.main === module) {
  const instance = createHttpMcpServer();
  instance.start().then((addr) => {
    process.stderr.write(`[jinglei-mcp] Streamable HTTP 已启动：${addr.url}/mcp\n`);
    process.stderr.write(`[jinglei-mcp] 浏览器认证页：${addr.url}/auth?state=<来自 jinglei_auth_start>\n`);
  }).catch((err) => {
    process.stderr.write(`[jinglei-mcp] 启动失败：${err?.message || err}\n`);
    process.exitCode = 1;
  });
}

module.exports = { createHttpMcpServer, createAuthBroker, DEFAULT_PORT, DEFAULT_HOST };
