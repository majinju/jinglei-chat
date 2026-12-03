'use strict';

/**
 * jinglei-chat 的 MCP 协议核心（JSON-RPC 2.0），stdio 与 HTTP 传输共用。
 *
 * 把 IM 常用能力暴露给 WorkBuddy 等 MCP 客户端：在线登录为某个用户、
 * 收发消息、图片/附件、通讯录、群聊，以及 LangGraph 的人工确认审批。
 * 聊天/通讯录能力走 WS（项目本身没有 HTTP 发消息接口），上传/登录/审批走 HTTP。
 *
 * 认证两种方式：
 *   1) jinglei_login(account, password) —— 直接在工具里传凭据；
 *   2) jinglei_auth_start() 打开浏览器登录页 → 回调 /auth/callback → jinglei_auth_wait(state)
 *      —— 推荐，密码不进入模型上下文。
 *
 * 环境变量：
 *   JINGLEI_BASE_URL   服务地址，默认 https://trimdata.cn:2006
 *   JINGLEI_SESSION    已有会话 token（优先，免去登录）
 *   JINGLEI_ACCOUNT / JINGLEI_PASSWORD  首次调用时自动在线登录（可选）
 *   JINGLEI_SESSION_FILE  会话 token 持久化文件，默认 ~/.jinglei-mcp-session.json
 *
 * 会话持久化：登录成功（jinglei_login 或浏览器认证）后 token 写入本地文件，
 * 后续新 MCP 会话启动时自动加载，避免每个轮次重复登录；jinglei_logout 会清除该文件。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const WebSocket = require('ws');

const PROTOCOL_VERSION = '2025-06-18';
const WS_TIMEOUT_MS = 15000;
const HTTP_TIMEOUT_MS = 30000;

function normalizeBase(value) {
  return String(value || 'https://trimdata.cn:2006').replace(/\/+$/, '');
}

/** 会话 token 本地持久化：避免每次新 MCP 会话都要重新登录。 */
function sessionFilePath(env = process.env) {
  return env.JINGLEI_SESSION_FILE || path.join(os.homedir(), '.jinglei-mcp-session.json');
}

function loadStoredSession(env = process.env) {
  if (env.JINGLEI_SESSION) return { token: String(env.JINGLEI_SESSION), user: null };
  try {
    const data = JSON.parse(fs.readFileSync(sessionFilePath(env), 'utf8'));
    if (data && data.token) return { token: String(data.token), user: data.user || null };
  } catch { /* 文件不存在或损坏时忽略 */ }
  return { token: '', user: null };
}

function saveStoredSession(token, user, env = process.env) {
  try {
    const payload = { token: String(token), user: user || null, savedAt: new Date().toISOString() };
    fs.writeFileSync(sessionFilePath(env), JSON.stringify(payload, null, 2), { mode: 0o600 });
  } catch { /* 写盘失败不影响登录流程 */ }
}

function clearStoredSession(env = process.env) {
  try { fs.unlinkSync(sessionFilePath(env)); } catch { /* 文件不存在时忽略 */ }
}

function wsUrlOf(baseUrl, token, key = null) {
  const url = new URL('/ws', baseUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  // 每个 MCP 会话用独立 k，避免多会话共用同一个 signaling peer id 互相踢线。
  url.searchParams.set('k', key || `jinglei-mcp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  url.searchParams.set('st', token);
  return url.toString();
}

function toText(value) {
  if (typeof value === 'string') return value;
  return JSON.stringify(value, null, 2);
}

function toolResult(value, isError = false) {
  const result = { content: [{ type: 'text', text: toText(value) }] };
  if (isError) result.isError = true;
  return result;
}

const TOOLS = [
  {
    name: 'jinglei_login',
    description: '用账号（手机号或邮箱）和密码在线登录 jinglei-chat，登录成功后本 MCP 会话以该用户身份通信。密码只用于本次认证，不会返回或写盘。也可通过 JINGLEI_SESSION 环境变量直接提供已有会话。',
    inputSchema: {
      type: 'object',
      properties: {
        account: { type: 'string', description: '手机号或邮箱' },
        password: { type: 'string', description: '登录密码' },
      },
      required: ['account', 'password'],
    },
  },
  {
    name: 'jinglei_auth_start',
    description: '发起浏览器弹窗认证：返回一个本地登录页 URL，用任意浏览器打开，用户在页面上输入账号密码完成登录后调用 jinglei_auth_wait(state)。适用于 WorkBuddy、Trae、Cursor 等任意 MCP 客户端，密码不会进入模型上下文。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'jinglei_auth_wait',
    description: '查询浏览器认证结果；参数是 jinglei_auth_start 返回的 state。pending 表示用户还没完成登录，completed 表示已自动以该用户身份登录。',
    inputSchema: {
      type: 'object',
      properties: { state: { type: 'string', description: 'jinglei_auth_start 返回的 state' } },
      required: ['state'],
    },
  },
  {
    name: 'jinglei_auth_status',
    description: '查看当前 MCP 会话已认证为哪个用户。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'jinglei_logout',
    description: '退出当前会话，清除本地保存的 token。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'jinglei_list_conversations',
    description: '列出当前用户的私聊会话（含未读数与最后一条消息）。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'jinglei_get_history',
    description: '读取与某个好友的私聊历史消息。',
    inputSchema: {
      type: 'object',
      properties: {
        peerId: { type: 'integer', description: '对方 userId' },
        peerName: { type: 'string', description: '对方姓名（与 peerId 二选一，按通讯录匹配）' },
        limit: { type: 'integer', description: '条数，1~100，默认 20' },
      },
    },
  },
  {
    name: 'jinglei_send_message',
    description: '给好友发送文本私聊消息；@智能体时传 mentionUserId 可在同一会话唤醒智能体。',
    inputSchema: {
      type: 'object',
      properties: {
        toUserId: { type: 'integer', description: '接收方 userId' },
        toUserName: { type: 'string', description: '接收方姓名（与 toUserId 二选一）' },
        text: { type: 'string', description: '消息正文' },
        mentionUserId: { type: 'integer', description: '可选：被 @ 的智能体 userId' },
      },
      required: ['text'],
    },
  },
  {
    name: 'jinglei_send_image',
    description: '把本地图片上传到服务器并作为图片消息发给好友。',
    inputSchema: {
      type: 'object',
      properties: {
        toUserId: { type: 'integer' },
        toUserName: { type: 'string' },
        path: { type: 'string', description: '本地图片文件路径' },
      },
      required: ['path'],
    },
  },
  {
    name: 'jinglei_send_file',
    description: '把本地文件作为附件发送给好友。',
    inputSchema: {
      type: 'object',
      properties: {
        toUserId: { type: 'integer' },
        toUserName: { type: 'string' },
        path: { type: 'string', description: '本地文件路径' },
      },
      required: ['path'],
    },
  },
  {
    name: 'jinglei_list_contacts',
    description: '列出通讯录好友（含备注、在线状态）。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'jinglei_search_contacts',
    description: '按姓名/手机/邮箱搜索平台用户。',
    inputSchema: {
      type: 'object',
      properties: { q: { type: 'string', description: '搜索词' } },
      required: ['q'],
    },
  },
  {
    name: 'jinglei_list_groups',
    description: '列出我加入的持久群聊。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'jinglei_send_group_message',
    description: '给群聊发送文本消息。',
    inputSchema: {
      type: 'object',
      properties: {
        groupId: { type: 'integer' },
        groupName: { type: 'string', description: '群名称（与 groupId 二选一）' },
        text: { type: 'string' },
      },
      required: ['text'],
    },
  },
  {
    name: 'jinglei_list_pending_approvals',
    description: '列出当前用户待处理的人工确认请求（LangGraph 敏感工具）。',
    inputSchema: {
      type: 'object',
      properties: { convId: { type: 'string', description: '可选：只看某会话' } },
    },
  },
  {
    name: 'jinglei_approve_action',
    description: '确认或取消一条待审批的智能体动作（如启动风扇）。只有会话参与者可审批。',
    inputSchema: {
      type: 'object',
      properties: {
        approvalId: { type: 'string' },
        decision: { type: 'string', enum: ['approve', 'reject'] },
      },
      required: ['approvalId', 'decision'],
    },
  },
];

function createMcpServer({
  baseUrl: baseOption,
  env = process.env,
  fetchImpl = globalThis.fetch,
  WebSocketCtor = WebSocket,
  input = process.stdin,
  output = process.stdout,
  authBroker = null,
  sessionKey = null,
} = {}) {
  const stored = loadStoredSession(env);
  const state = {
    baseUrl: normalizeBase(baseOption || env.JINGLEI_BASE_URL),
    token: stored.token,
    user: stored.user,
    sessionKey: sessionKey || `jinglei-mcp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
    ws: null,
    wsPromise: null,
    lock: Promise.resolve(),
  };

  function log(message) {
    process.stderr.write(`[jinglei-mcp] ${message}\n`);
  }

  async function http(pathname, { method = 'GET', body, headers = {}, binary = false } = {}) {
    const url = new URL(pathname, `${state.baseUrl}/`);
    const common = { method, headers: { ...headers } };
    if (state.token) common.headers['x-session-token'] = state.token;
    if (body !== undefined) {
      if (binary) common.body = body;
      else { common.headers['Content-Type'] = 'application/json'; common.body = JSON.stringify(body); }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
    try {
      const response = await fetchImpl(url.toString(), { ...common, signal: controller.signal });
      const contentType = response.headers?.get?.('content-type') || '';
      const payload = contentType.includes('application/json') ? await response.json() : await response.text();
      if (!response.ok) {
        const detail = payload?.message || payload?.error || `HTTP ${response.status}`;
        throw new Error(`${method} ${pathname} 失败：${detail}`);
      }
      return payload;
    } finally {
      clearTimeout(timer);
    }
  }

  async function login({ account, password }) {
    const payload = await http('/api/auth/login', {
      method: 'POST', body: { account, password }, headers: { 'Content-Type': 'application/json' },
    });
    state.token = payload.sessionToken || '';
    state.user = payload.user || null;
    if (!state.token) throw new Error('登录成功但未返回会话 token');
    saveStoredSession(state.token, state.user, env);
    await closeWs();
    return { user: state.user, authenticated: true };
  }

  /** 浏览器回调成功后由 HTTP 层注入会话 token；不再需要模型接触密码。 */
  function setToken(token, user) {
    state.token = String(token || '');
    state.user = user || null;
    saveStoredSession(state.token, state.user, env);
    return closeWs();
  }

  async function ensureAuth() {
    if (state.token) return;
    // 浏览器认证写入 token 文件后，早于此创建/或新开的 MCP 会话要能立即看到，
    // 否则用户刚认证完就报“尚未认证”，被迫每个操作都重新登录。
    const stored = loadStoredSession(env);
    if (stored.token) {
      state.token = stored.token;
      state.user = stored.user;
      return;
    }
    if (env.JINGLEI_ACCOUNT && env.JINGLEI_PASSWORD) {
      await login({ account: env.JINGLEI_ACCOUNT, password: env.JINGLEI_PASSWORD });
      return;
    }
    throw new Error('尚未认证：请调用 jinglei_auth_start 打开浏览器登录页完成认证（或配置 JINGLEI_SESSION）');
  }

  function closeWs() {
    const ws = state.ws;
    state.ws = null;
    state.wsPromise = null;
    if (!ws) return Promise.resolve();
    try { ws.close(); } catch { /* ignore */ }
    return Promise.resolve();
  }

  function ensureWs() {
    if (state.ws?.readyState === WebSocketCtor.OPEN) return Promise.resolve(state.ws);
    if (state.wsPromise) return state.wsPromise;
    state.wsPromise = new Promise((resolve, reject) => {
      const ws = new WebSocketCtor(wsUrlOf(state.baseUrl, state.token, state.sessionKey));
      const timer = setTimeout(() => {
        try { ws.close(); } catch { /* ignore */ }
        reject(new Error('连接聊天服务超时'));
      }, WS_TIMEOUT_MS);
      const onOpen = () => {
        clearTimeout(timer);
        state.ws = ws;
        resolve(ws);
      };
      const onError = (err) => {
        clearTimeout(timer);
        reject(new Error(`连接聊天服务失败：${err?.message || '未知错误'}`));
      };
      const onClose = () => {
        clearTimeout(timer);
        if (state.ws === ws) { state.ws = null; state.wsPromise = null; }
      };
      ws.once('open', onOpen);
      ws.once('error', onError);
      ws.once('close', onClose);
    }).catch((err) => { state.wsPromise = null; throw err; });
    return state.wsPromise;
  }

  /** WS 回包不带 requestId，用串行锁避免并发工具调用互相串包 */
  async function wsRequest(type, payload = {}, expected = []) {
    await ensureAuth();
    const run = async () => {
      const ws = await ensureWs();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error(`${type} 等待回包超时`));
        }, WS_TIMEOUT_MS);
        function cleanup() {
          clearTimeout(timer);
          ws.off('message', onMessage);
        }
        function onMessage(raw) {
          let msg;
          try { msg = JSON.parse(raw.toString()); } catch { return; }
          if (expected.includes(msg.type)) { cleanup(); resolve(msg); return; }
          if (msg.type === 'chat-error' || msg.type === 'error') {
            cleanup();
            reject(new Error(msg.message || msg.error || '聊天服务返回错误'));
          }
        }
        ws.on('message', onMessage);
        try { ws.send(JSON.stringify({ type, ...payload })); } catch (err) { cleanup(); reject(err); }
      });
    };
    const result = state.lock.then(run, run);
    state.lock = result.catch(() => {});
    return result;
  }

  async function resolveUserId(args) {
    if (args.toUserId || args.peerId) return Number(args.toUserId || args.peerId);
    const name = String(args.toUserName || args.peerName || '').trim();
    if (!name) throw new Error('缺少接收方：请提供 toUserId 或 toUserName');
    const list = await wsRequest('friend-list', {}, ['friend-list-result']);
    const hit = (list.friends || []).find((f) => f.name === name || String(f.remark) === name);
    if (!hit) {
      const searched = await wsRequest('friend-search', { q: name }, ['friend-search-result']);
      const found = (searched.users || []).find((u) => u.name === name);
      if (!found) throw new Error(`找不到用户：${name}`);
      return found.id;
    }
    return hit.id;
  }

  async function upload(pathname, filePath) {
    await ensureAuth();
    const absolute = path.resolve(filePath);
    const buffer = fs.readFileSync(absolute);
    const name = path.basename(absolute).slice(0, 180);
    const mime = mimeOf(name);
    const url = new URL(pathname, `${state.baseUrl}/`);
    url.searchParams.set('name', name);
    url.searchParams.set('mime', mime);
    return http(url.pathname + url.search, {
      method: 'POST', body: buffer,
      headers: { 'Content-Type': mime, 'Content-Length': String(buffer.length) },
      binary: true,
    });
  }

  function mimeOf(name) {
    const ext = path.extname(name).toLowerCase();
    const map = {
      '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
      '.gif': 'image/gif', '.webp': 'image/webp', '.wav': 'audio/wav',
      '.pdf': 'application/pdf', '.txt': 'text/plain', '.zip': 'application/zip',
    };
    return map[ext] || 'application/octet-stream';
  }

  async function sendTo(args, kind, content, meta) {
    const toUserId = await resolveUserId(args);
    const message = {
      type: 'dm-send', toUserId, kind, content: content || null,
      meta, clientMid: `mcp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    };
    if (args.mentionUserId) message.meta = { ...(meta || {}), mention: Number(args.mentionUserId) };
    const result = await wsRequest(message.type, message, ['dm-message']);
    return { ok: true, toUserId, message: result.message };
  }

  async function callTool(name, args = {}) {
    if (name === 'jinglei_auth_start') {
      if (!authBroker) throw new Error('当前 MCP 为 stdio 模式，没有浏览器认证服务；请改用 jinglei_login 或启动 HTTP 模式');
      const challenge = authBroker.start();
      return toolResult({
        state: challenge.state,
        authUrl: challenge.authUrl,
        expiresAt: challenge.expiresAt,
        message: '请用浏览器打开 authUrl 完成登录，然后调用 jinglei_auth_wait(state)。',
      });
    }
    if (name === 'jinglei_auth_wait') {
      if (!authBroker) throw new Error('当前 MCP 不支持浏览器认证');
      const result = await authBroker.poll(String(args.state || ''), { consume: false });
      if (result.status === 'completed') {
        await setToken(result.token, result.user);
        return toolResult({
          authenticated: true, user: result.user,
          message: '认证成功，后续工具会自动使用该身份，无需重复登录。',
        });
      }
      if (result.status === 'unknown') {
        return toolResult({
          ...result,
          message: '该认证请求不存在或已过期。若已登录，直接调用 jinglei_auth_status 检查；否则重新调用 jinglei_auth_start。',
        });
      }
      return toolResult(result);
    }
    if (name === 'jinglei_login') return toolResult(await login(args));
    if (name === 'jinglei_auth_status') {
      if (!state.token) {
        const stored = loadStoredSession(env);
        if (stored.token) { state.token = stored.token; state.user = stored.user; }
      }
      if (state.token) {
        try {
          const me = await http('/api/me');
          state.user = me.user || state.user;
        } catch (err) {
          // 服务端会话已失效：立刻清掉本地 token，引导重新认证，避免“显示已登录但操作全失败”。
          if (/401|403/.test(err?.message || '')) {
            state.token = ''; state.user = null; clearStoredSession(env); await closeWs();
          }
        }
      }
      return toolResult({ authenticated: Boolean(state.token), user: state.user, baseUrl: state.baseUrl });
    }
    if (name === 'jinglei_logout') {
      await http('/api/auth/logout', { method: 'POST' }).catch(() => {});
      state.token = ''; state.user = null;
      clearStoredSession(env);
      await closeWs();
      return toolResult({ ok: true });
    }

    await ensureAuth();
    switch (name) {
      case 'jinglei_list_conversations': {
        const result = await wsRequest('dm-list', {}, ['dm-list-result']);
        return toolResult({ conversations: result.conversations || [] });
      }
      case 'jinglei_get_history': {
        const peerId = await resolveUserId(args);
        const limit = Math.max(1, Math.min(100, Number(args.limit) || 20));
        const result = await wsRequest('dm-history', { peerId, limit }, ['chat-history-result']);
        return toolResult({ messages: result.messages || [], hasMore: Boolean(result.hasMore) });
      }
      case 'jinglei_send_message': {
        const text = String(args.text || '');
        if (!text.trim()) throw new Error('消息正文不能为空');
        return toolResult(await sendTo(args, 'text', text, undefined));
      }
      case 'jinglei_send_image':
      case 'jinglei_send_file': {
        const uploaded = await upload('/api/chat/upload', args.path);
        const isImage = name === 'jinglei_send_image' || uploaded.image === true;
        return toolResult(await sendTo(args, isImage ? 'image' : 'file', uploaded.url, {
          name: uploaded.name, size: uploaded.size, mime: uploaded.mime,
        }));
      }
      case 'jinglei_list_contacts': {
        const result = await wsRequest('friend-list', {}, ['friend-list-result']);
        return toolResult({ friends: result.friends || [] });
      }
      case 'jinglei_search_contacts': {
        const result = await wsRequest('friend-search', { q: String(args.q || '').slice(0, 80) }, ['friend-search-result']);
        return toolResult({ users: result.users || [] });
      }
      case 'jinglei_list_groups': {
        const result = await wsRequest('group-list', {}, ['group-list-result']);
        return toolResult({ groups: result.groups || [] });
      }
      case 'jinglei_send_group_message': {
        let groupId = Number(args.groupId || 0);
        if (!groupId) {
          const result = await wsRequest('group-list', {}, ['group-list-result']);
          const hit = (result.groups || []).find((g) => g.name === args.groupName);
          if (!hit) throw new Error(`找不到群：${args.groupName || ''}`);
          groupId = hit.id;
        }
        const text = String(args.text || '');
        if (!text.trim()) throw new Error('消息正文不能为空');
        const result = await wsRequest('group-send', {
          groupId, kind: 'text', content: text,
          clientMid: `mcp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        }, ['group-message']);
        return toolResult({ ok: true, groupId, message: result.message });
      }
      case 'jinglei_list_pending_approvals': {
        const query = args.convId ? `?convId=${encodeURIComponent(args.convId)}` : '';
        const result = await http(`/api/agents/approvals${query}`);
        return toolResult({ approvals: result.approvals || [] });
      }
      case 'jinglei_approve_action': {
        if (args.decision !== 'approve' && args.decision !== 'reject') {
          throw new Error('decision 必须是 approve 或 reject');
        }
        const result = await http(`/api/agents/approvals/${encodeURIComponent(args.approvalId)}/decide`, {
          method: 'POST', body: { decision: args.decision },
        });
        return toolResult({ ok: true, content: result.content });
      }
      default:
        throw new Error(`未知工具：${name}`);
    }
  }

  async function handleMessage(msg) {
    if (!msg || msg.jsonrpc !== '2.0') return null;
    if (msg.id === undefined || msg.id === null) return null; // notification
    const { id, method, params = {} } = msg;
    try {
      let result;
      if (method === 'initialize') {
        result = {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'jinglei-chat-mcp', version: '1.0.0' },
        };
      } else if (method === 'ping') {
        result = {};
      } else if (method === 'tools/list') {
        result = { tools: TOOLS };
      } else if (method === 'tools/call') {
        result = await callTool(String(params.name || ''), params.arguments || {});
      } else {
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
      }
      return { jsonrpc: '2.0', id, result };
    } catch (err) {
      if (method === 'tools/call') {
        return { jsonrpc: '2.0', id, result: toolResult({ error: err?.message || '工具执行失败' }, true) };
      }
      return { jsonrpc: '2.0', id, error: { code: -32000, message: err?.message || '内部错误' } };
    }
  }

  function start() {
    const rl = readline.createInterface({ input, terminal: false });
    // MCP 客户端一般串行调用，但 stdin 可能一次涌进多行（初始化 + 登录 + 查询）。
    // 串行处理，避免后一条工具在 login 完成前执行而误报“尚未认证”。
    let queue = Promise.resolve();
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      queue = queue.then(() => handleMessage(msg)).then((response) => {
        if (response) output.write(`${JSON.stringify(response)}\n`);
      }).catch((err) => log(`处理消息失败：${err?.message || err}`));
    });
    // stdin 关闭（客户端退出）时等到队列处理完再释放 WS，避免进程挂住。
    rl.on('close', () => {
      queue.then(() => closeWs()).then(() => {}).catch(() => {});
    });
    log(`已启动，服务地址 ${state.baseUrl}`);
  }

  return {
    start, handleMessage, callTool, closeWs, setToken,
    tools: TOOLS,
    get state() { return state; },
  };
}

if (require.main === module) {
  createMcpServer().start();
}

module.exports = { createMcpServer, TOOLS, normalizeBase, wsUrlOf, loadStoredSession, saveStoredSession, clearStoredSession };
