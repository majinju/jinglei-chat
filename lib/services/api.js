'use strict';

/**
 * HTTP API 路由（P2）
 * ------------------------------------------------------------------
 * 返回 (req, res, pathname) => boolean：处理返回 true，未匹配返回 false。
 * 只暴露白名单字段，绝不泄露 SMTP 凭据/SESSION_SECRET。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const { AuthError } = require('./auth');
const {
  exportDmHistory, updateUserProfile, updateUserAvatar, accountTakenBy, verifyEmailCode,
  listCallRecords, countCallRecords, getCallRecord, addCallRecord, updateCallRecordFile, deleteCallRecord,
  createMomentPost, listMomentPosts, deleteMomentPost, toggleMomentLike, addMomentComment, deleteMomentComment,
  createMeeting, getMeeting, listMeetings, countMeetings, genUniqueRoomId, isRoomActive,
  createUser, listUsersPaged, adminUpdateUser, adminDeleteUser, linkSystemFriend,
  updateUserPassword, deleteUserSessions,
} = require('../db');

/** P45：聊天附件单文件上限 200MB；明确有危害的可执行/安装类文件才拒绝 */
const CHAT_FILE_MAX = 200 * 1024 * 1024;
const DANGEROUS_FILE_EXT = new Set([
  '.exe', '.com', '.scr', '.pif', '.msi', '.msp', '.bat', '.cmd', '.hta',
  '.vbs', '.vbe', '.wsf', '.wsh', '.ps1', '.psm1', '.jar', '.apk', '.app',
  '.dmg', '.pkg', '.deb', '.rpm', '.dll', '.so', '.sys', '.reg', '.lnk',
  '.iso', '.img',
]);
const CHAT_MIME_BY_EXT = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf',
  '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4',
  '.txt': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8',
  '.json': 'application/json', '.zip': 'application/zip',
  '.mov': 'video/quicktime', '.m4v': 'video/mp4', '.3gp': 'video/3gpp',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4',
};

/** P10：读取二进制请求体（录音/录像上传，上限提升到 100MB） */
function readBinary(req, maxBytes = 100 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) { reject(new Error('文件过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** P11：图片魔数识别，头像与动态图片共用同一套安全校验 */
function imageKind(buf) {
  const kinds = [
    { mime: 'image/jpeg', ext: 'jpg', magic: [0xff, 0xd8, 0xff] },
    { mime: 'image/png', ext: 'png', magic: [0x89, 0x50, 0x4e, 0x47] },
    { mime: 'image/gif', ext: 'gif', magic: [0x47, 0x49, 0x46] },
    // RIFF 容器：webp 的第 9-12 字节是 WEBP，WAV 是 WAVE，必须区分，否则语音会被存成 .webp。
    { mime: 'image/webp', ext: 'webp', magic: [0x52, 0x49, 0x46, 0x46], at8: [0x57, 0x45, 0x42, 0x50] },
  ];
  return kinds.find((k) => k.magic.every((b, i) => buf[i] === b)
    && (!k.at8 || k.at8.every((b, i) => buf[i + 8] === b)));
}

/** T-7：视频魔数识别（mp4/mov 走 ftyp box，webm 走 EBML 头），聊天与动态上传共用 */
function mediaKind(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf.slice(4, 8).toString('latin1') === 'ftyp') return { mime: 'video/mp4', ext: 'mp4' };
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return { mime: 'video/webm', ext: 'webm' };
  return null;
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    const raw = part.slice(eq + 1).trim();
    try {
      out[key] = decodeURIComponent(raw);
    } catch {
      out[key] = raw; // 非法百分号编码不影响其它 Cookie，按原始值处理
    }
  }
  return out;
}

/** P10：按浏览器实际 MIME 选择扩展名与 Content-Type，避免 mp4 被错存成 webm */
function recordingMedia(mime) {
  const value = String(mime || '').toLowerCase();
  if (value.includes('mp4')) return { ext: 'm4a', contentType: 'video/mp4' };
  if (value.includes('ogg')) return { ext: 'ogg', contentType: 'audio/ogg' };
  if (value.includes('audio/')) return { ext: 'webm', contentType: value.split(';')[0] || 'audio/webm' };
  return { ext: 'webm', contentType: value.split(';')[0] || 'video/webm' };
}

/** P47：下载时保留原始文件名；去掉路径/控制字符并按 RFC 5987 编码 */
function safeFileName(raw, fallback = 'attachment') {
  const name = String(raw || '').split(/[\\/]/).pop()
    .replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 180);
  return name || fallback;
}
function contentDisposition(disposition, name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function sendJson(res, status, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(body);
}

function cookieHeader(token, maxAge, secure = false) {
  return `session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

/**
 * 跨站 iframe 用会话 Cookie（CHIPS）。
 * 网关大屏（http://10.9.0.8:8081）用 iframe 嵌入本平台通话组件时属于第三方上下文，
 * 浏览器默认拦截第三方 Cookie（SameSite=Lax 不发、第三方 Cookie 直接丢弃），
 * 必须用 `SameSite=None; Secure; Partitioned` 的分区 Cookie 才能在该 iframe 内生效。
 * 与普通 Cookie 同名并存、按上下文各取其一，互不影响。
 */
function partitionedCookieHeader(token, maxAge, secure = false) {
  const base = `session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=None; Partitioned; Max-Age=${maxAge}`;
  return secure ? `${base}; Secure` : base;
}

/**
 * 会话令牌的来源：
 *  - Cookie `session`（常规同源页面）
 *  - 请求头 `x-session-token` / `Authorization: Bearer`（跨站 iframe 场景：
 *    网关大屏嵌入通话组件时属第三方上下文，浏览器会拦掉第三方 Cookie，改走请求头）
 */
function sessionTokenOf(req) {
  const fromCookie = parseCookies(req.headers?.cookie).session;
  if (fromCookie) return fromCookie;
  const header = req.headers?.['x-session-token'];
  if (header) return String(header).slice(0, 200);
  const bearer = /^Bearer\s+(.+)$/i.exec(String(req.headers?.authorization || ''));
  return bearer ? bearer[1].trim().slice(0, 200) : '';
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 64 * 1024) {
        // 超限必须销毁请求，否则内存会随攻击流量无界增长
        reject(new Error('body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); }
    });
    req.on('error', reject);
  });
}

function createApiHandler({ config, auth, isRoomLive, duty, openapi, hub, agentRuntime }) {
  if (!auth) return () => false;

  function notifyMomentsUpdated() {
    if (!hub?.clients?.values) return;
    for (const client of hub.clients.values()) hub.sendToClient(client, { type: 'moments-updated' });
  }

  async function replyMomentMention(userId, post, content, context = {}) {
    if (!agentRuntime?.enabled) return;
    const match = String(content || '').match(/@([\p{L}\p{N}_-]+)/u);
    if (!match) return;
    const name = match[1];
    const agents = await agentRuntime.store.listPublicAgents();
    const agent = agents.find((a) => a.name === name || a.name?.includes(name));
    if (!agent) return;
    void (async () => {
      try {
        const prompt = `${context.replyTo ? `你正在回复一条评论：${context.replyTo}\n` : ''}用户在聊聊中@你说：${content}\n原帖内容：${post?.content || ''}\n请用简短自然的口吻回复，不要输出工具协议。`;
        const result = await agentRuntime.engine.reply({
          agent, convId: `moments:${post.id}`, userId,
          history: [{ role: 'user', content: prompt }],
          systemPrompt: `${agent.systemPrompt || '你是友善的助手。'}\n你在微信式「聊聊」里回复，文字控制在 200 字以内。`,
          tools: agentRuntime.toolsFor ? agentRuntime.toolsFor(agent) : undefined,
        });
        await addMomentComment(auth.db, agent.userId, post.id, result.content || '我暂时无法回答，请稍后再试。');
        notifyMomentsUpdated();
      } catch (err) {
        console.error('[moments-agent] 回复失败:', err?.message || err);
        await addMomentComment(auth.db, agent.userId, post.id, '智能体暂时无法回复，请稍后再试。').catch(() => {});
        notifyMomentsUpdated();
      }
    })();
  }

  async function momentPost(postId) {
    if (!postId) return null;
    return auth.db.prepare('SELECT id,user_id,content FROM moments_posts WHERE id=?').get(postId);
  }

  const agentApi = agentRuntime?.enabled ? agentRuntime.createApi({
    isAdmin: async (req) => {
      const token = sessionTokenOf(req);
      const userId = token ? await auth.resolveSession(token) : 0;
      return userId && duty.isAdmin(userId) ? userId : null;
    },
    currentUserId: async (req) => {
      const token = sessionTokenOf(req);
      return token ? await auth.resolveSession(token) : 0;
    },
    readBody, readBinary, sendJson,
  }) : null;

  /** 会议是否可加入：数据库有效，或内存房间仍有人（数据库被误置 ended 时的自愈） */
  async function roomUsable(roomId) {
    if (await isRoomActive(auth.db, roomId)) return true;
    try { return Boolean(isRoomLive?.(roomId)); } catch { return false; }
  }

  const demo = !!config.demo.showCode;
  const allowSignup = config.auth.allowSignup !== false;
  // 生产环境一律给会话 Cookie 加 Secure（即使 TLS 由上层 nginx 终结）
  const secureCookie = (config.server?.nodeEnv || process.env.NODE_ENV) === 'production';
  let APP_VERSION = '';
  try { APP_VERSION = require('../../package.json').version || ''; } catch { /* ignore */ }

  return async function handleApi(req, res, pathname) {
    if (!pathname.startsWith('/api/')) return false;
    const method = req.method;

    // CSRF 防护：写请求若带 Origin，必须与当前 Host 同源（脚本/curl 不带 Origin，不受影响）
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && req.headers.origin) {
      let sameOrigin = false;
      try {
        sameOrigin = new URL(req.headers.origin).host === (req.headers.host || '');
      } catch { sameOrigin = false; }
      if (!sameOrigin) return sendJson(res, 403, { error: 'BAD_ORIGIN' }), true;
    }

    // ===== P21：用户侧智能体记忆（仅操作自己的，按 agentUserId 隔离） =====
    if (pathname.startsWith('/api/memory') && agentRuntime?.memoryStore) {
      const token = sessionTokenOf(req);
      const userId = token ? await auth.resolveSession(token) : 0;
      if (!userId) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;
      const store = agentRuntime.memoryStore;
      try {
        if (pathname === '/api/memory' && method === 'GET') {
          const url = new URL(req.url || '/', 'http://localhost');
          const agentUserId = url.searchParams.get('agentUserId') || '';
          return sendJson(res, 200, { memories: await store.list({ userId, agentUserId }) }), true;
        }
        if (pathname === '/api/memory' && method === 'POST') {
          const body = await readBody(req);
          const memory = await store.create({ userId, agentUserId: body.agentUserId, content: body.content });
          return sendJson(res, 200, { ok: true, memory }), true;
        }
        if (pathname === '/api/memory/update' && method === 'POST') {
          const body = await readBody(req);
          const memory = await store.update(Number(body.id), { content: body.content, userId });
          return sendJson(res, 200, { ok: true, memory }), true;
        }
        if (pathname === '/api/memory/delete' && method === 'POST') {
          const body = await readBody(req);
          await store.remove(Number(body.id), { userId });
          return sendJson(res, 200, { ok: true }), true;
        }
      } catch (err) {
        return sendJson(res, 400, { error: 'MEMORY_FAILED', message: err?.message || '操作失败' }), true;
      }
    }

    // 智能体接口（公开列表 / ASR / TTS / 管理 CRUD）
    if (agentApi && await agentApi(req, res, pathname)) return true;

    // ===== 第三方标准接入 Open API v1（x-api-key 鉴权，仅服务端持有密钥） =====
    // 本平台只是这套协议的一个参考实现：第三方值守平台实现同样的 /ticket 即可完整替代，
    // 平台停掉也不影响那条链路。所以这里没有「直连 / 中转」模式，只有协议本身。
    if (pathname.startsWith('/api/open/v1/')) {
      if (!openapi) return sendJson(res, 503, { error: 'OPEN_API_DISABLED' }), true;
      const key = req.headers['x-api-key'] || req.headers['x-duty-token'];
      try { openapi.assertKey(key); } catch (err) {
        return sendJson(res, 401, { error: err.code || 'UNAUTHORIZED', message: err.message }), true;
      }
      try {
        if (pathname === '/api/open/v1/account' && method === 'POST') {
          const body = await readBody(req);
          const user = await openapi.upsertAccount({
            account: body.account, name: body.name, password: body.password,
            gateway: body.gateway === true || body.gateway === 1,
          });
          return sendJson(res, 200, { user }), true;
        }
        if (pathname === '/api/open/v1/account/lookup' && method === 'GET') {
          const account = new URL(req.url, 'http://localhost').searchParams.get('account');
          return sendJson(res, 200, await openapi.lookupAccount(account)), true;
        }
        // 取通话页：网关唯一调用的接口。签票前已做路由预检，
        // 没有可接听的人直接 409，呼叫方立刻提示而不是停在「呼叫中」。
        if (pathname === '/api/open/v1/ticket' && method === 'POST') {
          const body = await readBody(req);
          return sendJson(res, 200, await openapi.issueTicket({
            account: body.account, flag: body.flag, callTarget: body.callTarget, video: body.video,
            // 父窗口 origin 由集成方声明，票据兑换后用于 postMessage 来源校验
            parentOrigin: body.parentOrigin || body.parent_origin,
            // 网关常驻待命：只登录保持在线，不做「有没有人接」的预检
            standby: body.standby === true || body.standby === 1,
          })), true;
        }
        if (pathname === '/api/open/v1/call' && method === 'POST') {
          const body = await readBody(req);
          const result = await openapi.call({
            from: body.from, flag: body.flag, toAccount: body.toAccount,
            video: body.video, hub,
          });
          return sendJson(res, 200, result), true;
        }
        if (pathname === '/api/open/v1/records' && method === 'GET') {
          const u = new URL(req.url, 'http://localhost');
          return sendJson(res, 200, await openapi.records({
            account: u.searchParams.get('account'), q: u.searchParams.get('q') || '',
            limit: u.searchParams.get('limit') || 20,
          })), true;
        }
        return sendJson(res, 404, { error: 'NOT_FOUND' }), true;
      } catch (err) {
        // 409：单位停用 / 无人在岗，属于「业务上暂时不能接」，不是调用方写错了
        const status = ['NO_ONLINE_AGENT', 'UNIT_DISABLED'].includes(err.code) ? 409
          : ['NO_UNIT', 'NO_TARGET', 'NO_USER', 'NO_FROM', 'NO_DEVICE'].includes(err.code) ? 404 : 400;
        return sendJson(res, status, {
          error: err.code || 'OPEN_API_FAILED', message: err.message,
          unit: err.unit || null, seat: err.seat || null,
          onDutyCount: err.onDutyCount, onlineCount: err.onlineCount,
        }), true;
      }
    }

    // 白名单配置
    if (pathname === '/api/config' && method === 'GET') {
      return sendJson(res, 200, {
        authEnabled: !!config.auth.enabled,
        allowSignup,
        demoShowCode: demo,
        appName: config.app?.name || '静雷聊天',
        version: APP_VERSION,
      }), true;
    }

    // 当前用户
    if (pathname === '/api/me' && method === 'GET') {
      const token = sessionTokenOf(req);
      const userId = await auth.resolveSession(token);
      if (!config.auth.enabled) {
        return sendJson(res, 200, { authEnabled: false, user: null }), true;
      }
      if (!userId) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;
      // P19：返回当前会话 token 供原生后台信使复用（Cookie 恢复登录场景）
      return sendJson(res, 200, { authEnabled: true, user: await auth.getUserById(userId), sessionToken: token }), true;
    }

    // 发送「资料变更」验证码到当前绑定邮箱（改手机/邮箱前必须先验证本人）
    if (pathname === '/api/me/send-code' && method === 'POST') {
      const token = sessionTokenOf(req);
      const userId = await auth.resolveSession(token);
      if (!userId) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;
      const me = await auth.getUserById(userId);
      if (!me?.email) return sendJson(res, 400, { error: 'NO_EMAIL', message: '当前账号未绑定邮箱' }), true;
      try {
        const result = await auth.sendCode(me.email);
        return sendJson(res, 200, result), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.code || 'SEND_FAILED', message: err.message }), true;
      }
    }

    // 更新个人资料：姓名可直接改；手机/邮箱需邮箱验证码 + 查重
    if (pathname === '/api/me' && (method === 'PATCH' || method === 'PUT')) {
      const token = sessionTokenOf(req);
      const userId = await auth.resolveSession(token);
      if (!userId) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;
      const body = await readBody(req);
      const me = await auth.getUserById(userId);
      if (!me) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;

      const name = body.name === undefined ? me.name : String(body.name).trim();
      const phone = body.phone === undefined ? me.phone : String(body.phone).trim();
      const email = body.email === undefined ? me.email : String(body.email).trim();
      if (!name || name.length > 20) {
        return sendJson(res, 400, { error: 'BAD_NAME', message: '姓名需为 1~20 个字符' }), true;
      }
      if (!/^[0-9+\-\s]{5,20}$/.test(phone)) {
        return sendJson(res, 400, { error: 'BAD_PHONE', message: '手机号格式不正确' }), true;
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return sendJson(res, 400, { error: 'BAD_EMAIL', message: '邮箱格式不正确' }), true;
      }

      // 手机/邮箱发生变化：必须提供验证码（校验发往「当前」绑定邮箱的码）
      const identityChanged = phone !== me.phone || email !== me.email;
      if (identityChanged) {
        const code = String(body.code ?? '').trim();
        if (!code) {
          return sendJson(res, 400, { error: 'CODE_REQUIRED', message: '修改手机/邮箱需要邮箱验证码' }), true;
        }
        const verify = await verifyEmailCode(auth.db, me.email, code);
        if (verify !== 'OK') {
          const msg = { BAD_CODE: '验证码错误', EXPIRED: '验证码已过期', TOO_MANY: '尝试次数过多', NOT_FOUND: '请先获取验证码' };
          return sendJson(res, 400, { error: 'BAD_CODE', message: msg[verify] || '验证码无效' }), true;
        }
        const taken = await accountTakenBy(auth.db, { phone, email }, userId);
        if (taken) return sendJson(res, 400, { error: 'TAKEN', message: taken }), true;
      }

      const user = await updateUserProfile(auth.db, userId, { name, phone, email });
      return sendJson(res, 200, { user }), true;
    }

    // P11：头像上传——二进制 body，落 <data>/avatars/，成功后更新 users.avatar_url
    if (pathname === '/api/me/avatar' && method === 'POST') {
      const token = sessionTokenOf(req);
      const userId = await auth.resolveSession(token);
      if (!userId) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;
      try {
        const buf = await readBinary(req, 5 * 1024 * 1024);
        if (buf.length < 16) return sendJson(res, 400, { error: 'EMPTY_FILE', message: '图片为空' }), true;
        const kind = imageKind(buf);
        if (!kind) return sendJson(res, 400, { error: 'BAD_IMAGE', message: '仅支持 jpg/png/gif/webp 图片' }), true;
        const dir = path.join(config.data.dir, 'avatars');
        fs.mkdirSync(dir, { recursive: true });
        const name = `${userId}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${kind.ext}`;
        await fs.promises.writeFile(path.join(dir, name), buf);
        // 换头像后删掉旧文件，避免磁盘无限增长（只删本站头像命名规则内的文件）
        const prev = (await auth.getUserById(userId))?.avatar_url || '';
        const prevName = prev.startsWith('/api/avatar/') ? prev.slice('/api/avatar/'.length) : '';
        if (/^\d+_[a-z0-9_]+\.(jpg|png|gif|webp)$/.test(prevName)) {
          fs.promises.unlink(path.join(dir, prevName)).catch(() => {});
        }
        const user = await updateUserAvatar(auth.db, userId, `/api/avatar/${name}`);
        return sendJson(res, 200, { user, url: user.avatar_url }), true;
      } catch (err) {
        return sendJson(res, 400, { error: 'UPLOAD_FAILED', message: err.message }), true;
      }
    }
    // P11：头像读取（登录用户可见，头像 URL 只在本站内使用）
    if (pathname.startsWith('/api/avatar/') && method === 'GET') {
      const token = sessionTokenOf(req);
      if (!(await auth.resolveSession(token))) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;
      const name = path.basename(pathname.slice('/api/avatar/'.length));
      if (!/^\d+_[a-z0-9_]+\.(jpg|png|gif|webp)$/.test(name)) return sendJson(res, 404, { error: 'NOT_FOUND' }), true;
      const filePath = path.join(config.data.dir, 'avatars', name);
      if (!fs.existsSync(filePath)) return sendJson(res, 404, { error: 'NOT_FOUND' }), true;
      const ext = name.split('.').pop();
      const mime = { jpg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' }[ext];
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': fs.statSync(filePath).size,
        'Cache-Control': 'no-cache',
      });
      fs.createReadStream(filePath).pipe(res);
      return true;
    }

    // ---------- 值守中心 ----------
    // 网关初始化脚本调用：用共享令牌创建/确认网关账号（网关编号即账号）
    if (pathname === '/api/duty/gateway/provision' && method === 'POST') {
      if (!duty) return sendJson(res, 503, { error: 'DUTY_DISABLED' }), true;
      const body = await readBody(req);
      try {
        const user = await duty.provisionGateway({
          account: body.account,
          token: req.headers['x-duty-token'] || body.token,
        });
        return sendJson(res, 200, { user }), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.code || 'PROVISION_FAILED', message: err.message }), true;
      }
    }
    // 网关后端换取一次性票据：票据只在 webth 域使用，避免长期令牌暴露给浏览器
    if (pathname === '/api/duty/gateway/ticket' && method === 'POST') {
      if (!duty) return sendJson(res, 503, { error: 'DUTY_DISABLED' }), true;
      const body = await readBody(req);
      try {
        const result = await duty.issueTicket({
          account: body.account,
          token: req.headers['x-duty-token'] || body.token,
          flag: body.flag || 'duty',
          parentOrigin: body.parentOrigin || body.parent_origin,
        });
        return sendJson(res, 200, result), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.code || 'TICKET_FAILED', message: err.message }), true;
      }
    }
    // 网关浏览器用票据换取 webth 会话（HttpOnly Cookie 在 webth 域写入）
    if (pathname === '/api/duty/gateway/exchange' && method === 'POST') {
      if (!duty) return sendJson(res, 503, { error: 'DUTY_DISABLED' }), true;
      const body = await readBody(req);
      try {
        const { user, session, flag, targetUserId, parentOrigins } = await duty.exchangeTicket(body.ticket);
        // 返回 session 令牌：跨站 iframe（网关大屏）里第三方 Cookie 会被浏览器拦掉，
        // 客户端改用 `x-session-token` 请求头 / WS `?st=` 携带，媒体与信令都能正常工作。
        // flag / targetUserId 让内嵌组件知道「连上后呼叫谁」，无需在 URL 里带任何密钥。
        // parentOrigins 是票据绑定的可信父窗口来源，浏览器据此校验 postMessage。
        return sendJson(res, 200, {
          user, session, flag: flag || 'duty', targetUserId: targetUserId || 0,
          parentOrigins: parentOrigins || [],
        }, {
          'Set-Cookie': [
            cookieHeader(session, auth.SESSION_TTL, secureCookie),
            partitionedCookieHeader(session, auth.SESSION_TTL, secureCookie),
          ],
        }), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.code || 'EXCHANGE_FAILED', message: err.message }), true;
      }
    }

    // ===== 用户管理（仅管理员）：列表 / 新增 / 编辑 / 删除 =====
    if (pathname === '/api/admin/users' && method === 'GET') {
      if (!auth?.db) return sendJson(res, 503, { error: 'NOT_READY' }), true;
      const token = sessionTokenOf(req);
      const userId = await auth.resolveSession(token);
      if (!userId) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;
      if (!duty || !(await duty.isAdmin(userId))) return sendJson(res, 403, { error: 'FORBIDDEN' }), true;
      const url = new URL(req.url, 'http://localhost');
      const q = url.searchParams.get('q') || '';
      const pageSize = Math.min(100, Math.max(1, Number(url.searchParams.get('pageSize')) || 20));
      const page = Math.max(1, Number(url.searchParams.get('page')) || 1);
      const result = await listUsersPaged(auth.db, { q, limit: pageSize, offset: (page - 1) * pageSize }, config?.auth?.seed || {});
      return sendJson(res, 200, { ...result, page, pageSize }), true;
    }
    if (pathname === '/api/admin/users' && method === 'POST') {
      if (!auth?.db) return sendJson(res, 503, { error: 'NOT_READY' }), true;
      const token = sessionTokenOf(req);
      const userId = await auth.resolveSession(token);
      if (!userId) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;
      if (!duty || !(await duty.isAdmin(userId))) return sendJson(res, 403, { error: 'FORBIDDEN' }), true;
      const body = await readBody(req);
      try {
        const id = Number(body.id);
        if (id) {
          // 编辑：不允许改系统账号 / 自己以外的管理员账号资料由管理员控制，但禁止删除系统账号
          const target = await auth.getUserById(id);
          if (!target) return sendJson(res, 404, { error: 'NO_USER' }), true;
          const email = String(body.email || '').trim();
          const name = String(body.name || '').trim();
          if (email && !/^\S+@\S+\.\S+$/.test(email)) return sendJson(res, 400, { error: 'BAD_EMAIL' }), true;
          await adminUpdateUser(auth.db, id, { name: name || target.name, email: email || target.email, phone: target.phone });
          const password = String(body.password || '');
          if (password) {
            if (password.length < 6) return sendJson(res, 400, { error: 'WEAK_PASSWORD' }), true;
            await updateUserPassword(auth.db, id, bcrypt.hashSync(password, 10));
            await deleteUserSessions(auth.db, id);
          }
          return sendJson(res, 200, { ok: true, id }), true;
        }
        // 新增：账号、邮箱、密码必填；不经过邮箱验证码（管理员代建）
        const account = String(body.account || '').trim();
        const email = String(body.email || '').trim();
        const name = String(body.name || '用户').trim();
        const password = String(body.password || '');
        if (!account || !email || !/^\S+@\S+\.\S+$/.test(email)) return sendJson(res, 400, { error: 'BAD_INPUT', message: '账号与合法邮箱必填' }), true;
        if (password.length < 6) return sendJson(res, 400, { error: 'WEAK_PASSWORD', message: '密码至少 6 位' }), true;
        const user = await createUser(auth.db, { phone: account, email, name, passwordHash: bcrypt.hashSync(password, 10) });
        try { await linkSystemFriend(auth.db, user.id); } catch { /* 忽略 */ }
        return sendJson(res, 200, { ok: true, user }), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.code || 'ADMIN_FAILED', message: err.message }), true;
      }
    }
    if (pathname === '/api/admin/users' && method === 'DELETE') {
      if (!auth?.db) return sendJson(res, 503, { error: 'NOT_READY' }), true;
      const token = sessionTokenOf(req);
      const userId = await auth.resolveSession(token);
      if (!userId) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;
      if (!duty || !(await duty.isAdmin(userId))) return sendJson(res, 403, { error: 'FORBIDDEN' }), true;
      const id = Number(new URL(req.url, 'http://localhost').searchParams.get('id'));
      if (!id) return sendJson(res, 400, { error: 'BAD_INPUT' }), true;
      if (id === 1) return sendJson(res, 400, { error: 'PROTECTED', message: '内置管理员不可删除' }), true;
      const targetRow = await auth.db.prepare('SELECT account_type FROM users WHERE id=?').get(id);
      if (!targetRow) return sendJson(res, 404, { error: 'NO_USER' }), true;
      if (targetRow.account_type !== 1) {
        return sendJson(res, 400, { error: 'PROTECTED', message: '仅普通账号可删除' }), true;
      }
      try {
        await adminDeleteUser(auth.db, id);
        return sendJson(res, 200, { ok: true }), true;
      } catch (err) {
        return sendJson(res, 400, { error: 'ADMIN_FAILED', message: err.message }), true;
      }
    }

    // ============ 客服值守：服务单位 → 坐席 → 客服人员 ============
    // 三层都走服务端分页 + 关键词，上万服务单位也不会把全量配置读进内存。
    if (pathname.startsWith('/api/duty/')) {
      if (!duty) return sendJson(res, 503, { error: 'DUTY_DISABLED' }), true;
      const token = sessionTokenOf(req);
      const userId = await auth.resolveSession(token);
      if (!userId) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;
      const url = new URL(req.url, 'http://localhost');
      const admin = await duty.isAdmin(userId);
      const query = {
        q: url.searchParams.get('q') || '',
        page: url.searchParams.get('page') || 1,
        size: url.searchParams.get('size') || 20,
        unit: url.searchParams.get('unit') || url.searchParams.get('flag') || '',
        seat: url.searchParams.get('seat') || '',
      };

      // ---- 读 ----
      if (method === 'GET') {
        try {
          // 首屏：我是谁、我在哪些坐席、系统有多少单位（不含明细）
          if (pathname === '/api/duty/config') {
            return sendJson(res, 200, await duty.listConfig(userId)), true;
          }
          // 我可呼叫的网关：范围由服务端按我的坐席算，前端传什么都改不了权限
          if (pathname === '/api/duty/callable') {
            return sendJson(res, 200, await duty.callableDevices(userId, query)), true;
          }
          // 服务单位清单只是管理视图；普通客服的「我的值班」由 listConfig 给出，不需要全量单位
          if (!admin) return sendJson(res, 403, { error: 'FORBIDDEN' }), true;
          if (pathname === '/api/duty/units') {
            return sendJson(res, 200, await duty.listUnits(query)), true;
          }
          if (pathname === '/api/duty/unit') {
            return sendJson(res, 200, await duty.getUnit(query.unit)), true;
          }
          if (pathname === '/api/duty/users') {
            return sendJson(res, 200, { users: await duty.listUsers(query) }), true;
          }
          if (pathname === '/api/duty/gateways') {
            return sendJson(res, 200, await duty.listGateways(query)), true;
          }
          if (pathname === '/api/duty/agents') {
            return sendJson(res, 200, await duty.listSeatAgents(query)), true;
          }
          if (pathname === '/api/duty/devices') {
            return sendJson(res, 200, await duty.listDevices(query)), true;
          }
          return sendJson(res, 404, { error: 'NOT_FOUND' }), true;
        } catch (err) {
          const status = err.code === 'NO_UNIT' || err.code === 'NO_SEAT' ? 404 : 400;
          return sendJson(res, status, { error: err.code || 'DUTY_FAILED', message: err.message }), true;
        }
      }

      if (!['POST', 'DELETE'].includes(method)) return sendJson(res, 405, { error: 'METHOD' }), true;
      const body = method === 'DELETE'
        ? Object.fromEntries(url.searchParams)
        : await readBody(req);

      // 反向呼叫：往网关设备振铃。目标必须在我服务的范围内（assertCallScope）
      if (pathname === '/api/duty/call-gateway' && method === 'POST') {
        try {
          const scope = await duty.assertCallScope(userId, body.account);
          if (!hub || typeof hub.apiCall !== 'function') {
            return sendJson(res, 503, { error: 'NO_SIGNALING', message: '信令层未就绪' }), true;
          }
          // 先看呼叫方自己：坐席常常只在配置页点了「呼叫」，工作台没开就没终端可承载通话。
          // 这条比「网关离线」更常见，也更该让本人自己去处理，所以先报。
          if (typeof hub.callerClients === 'function' && !hub.callerClients(userId).length) {
            return sendJson(res, 409, {
              error: 'CALLER_OFFLINE',
              message: '你的客服工作台不在线：请先打开工作台（网页或客户端）并保持登录，再发起呼叫',
            }), true;
          }
          const candidates = hub.findAllClientsByUserId(Number(scope.target.id))
            .filter((c) => c && c.socket && c.state === 'idle' && !c.roomId);
          if (!candidates.length) {
            return sendJson(res, 409, {
              error: 'DEVICE_OFFLINE', message: `网关 ${body.account} 当前不在线`,
            }), true;
          }
          const result = hub.apiCall(userId, candidates, {
            wantVideo: body.video === true || body.video === '1',
            meta: {
              viaReverse: true, unit: scope.unit, seat: scope.seat, target: body.account,
              // 设备账号不是坐席的好友，界面拿不到名称，服务端直接给一个可读的
              targetName: scope.target.name || `网关 ${body.account}`,
            },
          });
          if (!result.ok) {
            // 失败原因要分清楚：是「你自己没有在线终端」，还是「网关那边接不了」。
            // 混成一句「网关可能正在通话中」会让坐席一直以为对方忙，实际是自己没开工作台。
            const message = result.code === 'CALLER_OFFLINE'
              ? '你的客服工作台不在线：请先打开工作台（网页或客户端）并保持登录，再发起呼叫'
              : result.code === 'TARGET_OFFLINE'
                ? `网关 ${body.account} 当前不在线`
                : '呼叫失败，网关可能正在通话中';
            return sendJson(res, 409, { error: result.code || 'CALL_FAILED', message }), true;
          }
          return sendJson(res, 200, {
            ok: true, callId: result.callId, account: body.account, unit: scope.unit, seat: scope.seat,
          }), true;
        } catch (err) {
          const status = err.code === 'OUT_OF_SCOPE' ? 403 : err.code === 'DEVICE_OFFLINE' ? 409 : 400;
          return sendJson(res, status, { error: err.code || 'CALL_FAILED', message: err.message }), true;
        }
      }

      // 值班状态：本人可操作，不需要管理员
      if (pathname === '/api/duty/duty-status' && method === 'POST') {
        try {
          return sendJson(res, 200, await duty.setMyDuty(userId, body)), true;
        } catch (err) {
          return sendJson(res, 400, { error: err.code || 'DUTY_FAILED', message: err.message }), true;
        }
      }

      const adminRoutes = new Set([
        '/api/duty/unit', '/api/duty/seat', '/api/duty/agent', '/api/duty/device',
      ]);
      if (adminRoutes.has(pathname) && !admin) {
        return sendJson(res, 403, { error: 'FORBIDDEN', message: '仅管理员可修改客服配置' }), true;
      }
      try {
        let result;
        if (pathname === '/api/duty/unit' && method === 'POST') result = await duty.saveUnit(body);
        else if (pathname === '/api/duty/unit' && method === 'DELETE') result = await duty.removeUnit(body.flag || body.unit);
        else if (pathname === '/api/duty/seat' && method === 'POST') result = await duty.saveSeat(body);
        else if (pathname === '/api/duty/seat' && method === 'DELETE') result = await duty.removeSeat(body);
        else if (pathname === '/api/duty/agent' && method === 'POST') result = await duty.addAgent(body);
        else if (pathname === '/api/duty/agent' && method === 'DELETE') result = await duty.removeAgent(body);
        else if (pathname === '/api/duty/device' && method === 'POST') result = await duty.bindDevice(body);
        else if (pathname === '/api/duty/device' && method === 'DELETE') result = await duty.unbindDevice(body);
        else return sendJson(res, 404, { error: 'NOT_FOUND' }), true;
        return sendJson(res, 200, result), true;
      } catch (err) {
        const status = ['UNIT_NOT_EMPTY', 'SEAT_IN_USE', 'DEFAULT_SEAT'].includes(err.code) ? 409 : 400;
        return sendJson(res, status, { error: err.code || 'DUTY_FAILED', message: err.message }), true;
      }
    }

    // 通话/录音记录：列表 + 搜索 + 删除（播放按文件路由在 server.js）
    if (pathname === '/api/records' && method === 'GET') {
      const token = sessionTokenOf(req);
      const userId = await auth.resolveSession(token);
      if (!userId) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;
      const url = new URL(req.url, 'http://localhost');
      const q = url.searchParams.get('q') || '';
      const scope = url.searchParams.get('scope') || '';
      const pageSize = Math.min(100, Math.max(1, Number(url.searchParams.get('pageSize')) || 10));
      const page = Math.max(1, Number(url.searchParams.get('page')) || 1);
      const offset = (page - 1) * pageSize;
      const total = await countCallRecords(auth.db, userId, { q, scope });
      const records = await listCallRecords(auth.db, userId, { q, scope, limit: pageSize, offset });
      return sendJson(res, 200, { records, total, page, pageSize, pages: Math.ceil(total / pageSize) }), true;
    }
    if (pathname === '/api/records' && method === 'DELETE') {
      const token = sessionTokenOf(req);
      const userId = await auth.resolveSession(token);
      if (!userId) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;
      const url = new URL(req.url, 'http://localhost');
      const id = Number(url.searchParams.get('id'));
      if (!id) return sendJson(res, 400, { error: 'BAD_ID' }), true;
      // 删除时若有关联录音文件，一并清理
      const rec = await getCallRecord(auth.db, id);
      if (rec && rec.userId === userId && rec.filePath && path.isAbsolute(rec.filePath)) {
        try { fs.unlinkSync(rec.filePath); } catch { /* 文件可能已不存在 */ }
      }
      const ok = await deleteCallRecord(auth.db, id, userId);
      return sendJson(res, ok ? 200 : 404, { ok }), true;
    }

    // 录音/录像文件上传：二进制 body，元数据走 query。P10：先写文件再落库，杜绝"有记录无文件"
    if (pathname === '/api/records/upload' && method === 'POST') {
      const token = sessionTokenOf(req);
      const userId = await auth.resolveSession(token);
      if (!userId) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;
      const url = new URL(req.url, 'http://localhost');
      const scope = url.searchParams.get('scope') === 'meeting' ? 'meeting' : 'dm';
      const peerId = Number(url.searchParams.get('peerId')) || null;
      const roomId = (url.searchParams.get('roomId') || '').toUpperCase() || null;
      const rawKind = url.searchParams.get('kind') || '';
      const allowedKinds = new Set(['voice', 'video', 'meeting-voice', 'meeting-video']);
      const kind = allowedKinds.has(rawKind) ? rawKind : (scope === 'meeting' ? 'meeting-voice' : 'voice');
      const startedAt = Number(url.searchParams.get('startedAt')) || Date.now();
      const durationSec = Math.max(0, Number(url.searchParams.get('durationSec')) || 0);
      const media = recordingMedia(url.searchParams.get('mime'));
      const declared = Number(req.headers['content-length'] || 0);
      if (declared > 100 * 1024 * 1024) {
        return sendJson(res, 413, { error: 'TOO_LARGE', message: '录制文件超过 100MB' }), true;
      }
      try {
        const buf = await readBinary(req);
        // 只有容器头（几十字节）不算有效录制，直接拒绝，不再产生空记录
        if (buf.length < 1024) {
          return sendJson(res, 400, { error: 'EMPTY_FILE', message: '录制内容为空或时间过短' }), true;
        }
        const dir = path.join(config.data.dir, 'recordings');
        fs.mkdirSync(dir, { recursive: true });
        const fileName = `${userId}_${startedAt}_${crypto.randomBytes(4).toString('hex')}.${media.ext}`;
        const filePath = path.join(dir, fileName);
        await fs.promises.writeFile(filePath, buf);
        const rec = await addCallRecord(auth.db, {
          userId, scope, peerId, roomId, kind, startedAt, durationSec, filePath,
        });
        return sendJson(res, 200, { record: await getCallRecord(auth.db, rec.id) }), true;
      } catch (err) {
        return sendJson(res, 400, { error: 'UPLOAD_FAILED', message: err.message }), true;
      }
    }

    // 录音/录像播放与下载：带鉴权，校验归属，流式返回文件
    if (pathname.startsWith('/api/records/') && (pathname.endsWith('/media') || pathname.endsWith('/download')) && method === 'GET') {
      const token = sessionTokenOf(req);
      const userId = await auth.resolveSession(token);
      if (!userId) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;
      const id = Number(pathname.split('/')[3]);
      const rec = await getCallRecord(auth.db, id);
      if (!rec || rec.userId !== userId || !rec.filePath || !fs.existsSync(rec.filePath)) {
        return sendJson(res, 404, { error: 'NOT_FOUND' }), true;
      }
      const download = pathname.endsWith('/download');
      const stat = fs.statSync(rec.filePath);
      const ext = path.extname(rec.filePath).replace('.', '') || 'webm';
      const contentType = ext === 'm4a' ? 'video/mp4'
        : ext === 'ogg' ? 'audio/ogg'
          : String(rec.kind).includes('video') ? 'video/webm' : 'audio/webm';
      const safeName = `${rec.kind}_${new Date(rec.startedAt).toISOString().slice(0, 19).replace(/[:T]/g, '-')}.${ext}`;
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': stat.size,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
        ...(download ? { 'Content-Disposition': `attachment; filename="${safeName}"` } : {}),
      });
      fs.createReadStream(rec.filePath).pipe(res);
      return true;
    }

    // 会议：校验会议号是否可加入（存在且有效）+ 预定列表
    if (pathname === '/api/meetings/check' && method === 'GET') {
      const token = sessionTokenOf(req);
      const userId = await auth.resolveSession(token);
      if (!userId) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;
      const url = new URL(req.url, 'http://localhost');
      const roomId = (url.searchParams.get('room') || '').trim().toUpperCase();
      const meeting = await getMeeting(auth.db, roomId);
      const active = await roomUsable(roomId);
      return sendJson(res, 200, {
        exists: Boolean(meeting), active,
        hasPassword: Boolean(meeting?.hasPassword),
        topic: meeting?.topic || '', status: meeting?.status || null,
      }), true;
    }
    if (pathname === '/api/meetings' && method === 'GET') {
      const token = sessionTokenOf(req);
      const userId = await auth.resolveSession(token);
      if (!userId) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;
      // P8 修复：我的会议分页查询
      const url = new URL(req.url, 'http://localhost');
      const pageSize = Math.min(50, Math.max(1, Number(url.searchParams.get('pageSize')) || 10));
      const page = Math.max(1, Number(url.searchParams.get('page')) || 1);
      const total = await countMeetings(auth.db);
      const meetings = await listMeetings(auth.db, { limit: pageSize, offset: (page - 1) * pageSize });
      return sendJson(res, 200, { meetings, total, page, pageSize, pages: Math.ceil(total / pageSize) }), true;
    }
    // 生成不重复的新会议号
    if (pathname === '/api/meetings/new-room' && method === 'GET') {
      const token = sessionTokenOf(req);
      const userId = await auth.resolveSession(token);
      if (!userId) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;
      return sendJson(res, 200, { roomId: await genUniqueRoomId(auth.db) }), true;
    }
    // 预定会议（含密码哈希）
    if (pathname === '/api/meetings' && method === 'POST') {
      const token = sessionTokenOf(req);
      const userId = await auth.resolveSession(token);
      if (!userId) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;
      const body = await readBody(req);
      let roomId = String(body.roomId || '').trim().toUpperCase() || await genUniqueRoomId(auth.db);
      if (!/^[A-Z0-9-]{4,16}$/.test(roomId)) {
        return sendJson(res, 400, { error: 'BAD_ROOM', message: '会议号需为 4~16 位大写字母/数字' }), true;
      }
      const pw = String(body.password || '').trim();
      const passwordHash = pw ? bcrypt.hashSync(pw, 10) : null;
      try {
        const meeting = await createMeeting(auth.db, {
          roomId,
          topic: String(body.topic || '').trim() || `${config.app?.name || '静雷'}会议`,
          hostId: userId,
          scheduledStart: body.scheduledStart ? Number(body.scheduledStart) : null,
          scheduledEnd: body.scheduledEnd ? Number(body.scheduledEnd) : null,
          passwordHash,
        });
        return sendJson(res, 200, { meeting }), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.code || 'CREATE_FAILED', message: err.message }), true;
      }
    }

    // ---------- P8：聊聊（朋友圈式动态） ----------
    // 动态图片上传：二进制 body，落 <data>/moments/，发布时只传图片 URL
    //（data URL 方案会被 64KB JSON body 上限拒绝，导致带图发布失败）
    if (pathname === '/api/moments/upload' && method === 'POST') {
      const token = sessionTokenOf(req);
      const userId = await auth.resolveSession(token);
      if (!userId) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;
      try {
        // T-7：动态支持视频后放宽到 100MB（图片压缩后通常 <2MB，视频原样上传）
        const buf = await readBinary(req, 100 * 1024 * 1024);
        if (!buf.length) return sendJson(res, 400, { error: 'EMPTY_FILE', message: '文件为空' }), true;
        const kinds = [
          { mime: 'image/jpeg', ext: 'jpg', magic: [0xff, 0xd8, 0xff] },
          { mime: 'image/png', ext: 'png', magic: [0x89, 0x50, 0x4e, 0x47] },
          { mime: 'image/gif', ext: 'gif', magic: [0x47, 0x49, 0x46] },
          { mime: 'image/webp', ext: 'webp', magic: [0x52, 0x49, 0x46, 0x46] },
        ];
        const kind = kinds.find((k) => k.magic.every((b, i) => buf[i] === b)) || mediaKind(buf);
        if (!kind) return sendJson(res, 400, { error: 'BAD_IMAGE', message: '仅支持 jpg/png/gif/webp 图片或 mp4/webm 视频' }), true;
        const dir = path.join(config.data.dir, 'moments');
        fs.mkdirSync(dir, { recursive: true });
        const name = `${userId}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${kind.ext}`;
        fs.writeFileSync(path.join(dir, name), buf);
        return sendJson(res, 200, { url: `/api/moments/img/${name}` }), true;
      } catch (err) {
        return sendJson(res, 400, { error: 'UPLOAD_FAILED', message: err.message }), true;
      }
    }
    // 动态图片读取：登录用户可见（feed 已按好友关系过滤）
    if (pathname.startsWith('/api/moments/img/') && method === 'GET') {
      const token = sessionTokenOf(req);
      const userId = await auth.resolveSession(token);
      if (!userId) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;
      const name = path.basename(pathname.slice('/api/moments/img/'.length));
      // T-7：扩展名白名单必须含数字（mp4/webm 里的 "4"），原先 [a-z]{3,4} 会把视频存储名全部判 404
      if (!/^[a-zA-Z0-9_]+\.[a-z0-9]{3,4}$/.test(name)) return sendJson(res, 404, { error: 'NOT_FOUND' }), true;
      const filePath = path.join(config.data.dir, 'moments', name);
      if (!fs.existsSync(filePath)) return sendJson(res, 404, { error: 'NOT_FOUND' }), true;
      const ext = name.split('.').pop();
      const mime = { jpg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime' }[ext] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': mime, 'Content-Length': fs.statSync(filePath).size, 'Cache-Control': 'private, max-age=86400' });
      fs.createReadStream(filePath).pipe(res);
      return true;
    }
    if (pathname === '/api/moments' && method === 'GET') {
      const token = sessionTokenOf(req);
      const userId = await auth.resolveSession(token);
      if (!userId) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;
      const url = new URL(req.url, 'http://localhost');
      const page = Math.max(1, Number(url.searchParams.get('page') || 1));
      const pageSize = Math.min(50, Math.max(5, Number(url.searchParams.get('pageSize') || 30)));
      return sendJson(res, 200, {
        posts: await listMomentPosts(auth.db, userId, { limit: pageSize, offset: (page - 1) * pageSize }),
        me: userId,
      }), true;
    }
    if (pathname === '/api/moments' && method === 'POST') {
      const token = sessionTokenOf(req);
      const userId = await auth.resolveSession(token);
      if (!userId) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;
      const body = await readBody(req);
      const content = String(body.content || '').trim();
      const images = Array.isArray(body.images) ? body.images : [];
      if (!content && !images.length) return sendJson(res, 400, { message: '写点什么或配张图吧' }), true;
      const post = await createMomentPost(auth.db, userId, { content, images });
      void replyMomentMention(userId, post, content);
      return sendJson(res, 200, { post: { id: post.id } }), true;
    }
    // P8：聊聊——动态详情路由 /api/moments/:id[/like|/comment/:cid]
    if (pathname.startsWith('/api/moments/') && pathname !== '/api/moments/') {
      const token = sessionTokenOf(req);
      const userId = await auth.resolveSession(token);
      if (!userId) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;
      const seg = pathname.split('/').filter(Boolean); // ['api','moments', id, (like|comment), (cid)]
      const postId = Number(seg[2]);
      const isLike = seg[3] === 'like' && method === 'POST';
      const isCmtAdd = seg[3] === 'comment' && seg.length === 4 && method === 'POST';
      const isCmtDel = seg[3] === 'comment' && seg.length === 5 && method === 'DELETE';
      const isDel = seg.length === 3 && method === 'DELETE';
      if (isLike) {
        const result = await toggleMomentLike(auth.db, userId, postId);
        if (!result) return sendJson(res, 403, { message: '仅好友可见的动态可点赞' }), true;
        return sendJson(res, 200, result), true;
      }
      if (isCmtAdd) {
        const body = await readBody(req);
        const text = String(body.content || '');
        const c = await addMomentComment(auth.db, userId, postId, text);
        if (!c) return sendJson(res, 400, { message: '评论不能为空' }), true;
        if (/@/.test(text)) void replyMomentMention(userId, await momentPost(postId), text, { replyTo: text });
        return sendJson(res, 200, { comment: c }), true;
      }
      if (isCmtDel) {
        const ok = await deleteMomentComment(auth.db, userId, Number(seg[4]));
        return sendJson(res, ok ? 200 : 403, { ok }), true;
      }
      if (isDel) {
        const ok = await deleteMomentPost(auth.db, userId, postId);
        return sendJson(res, ok ? 200 : 403, { ok }), true;
      }
    }

    // 导出聊天记录（JSON 附件）
    if (pathname === '/api/chat/export' && method === 'GET') {
      const token = sessionTokenOf(req);
      const userId = await auth.resolveSession(token);
      if (!userId) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;
      const data = {
        app: 'jinglei-chat',
        exportedAt: new Date().toISOString(),
        user: await auth.getUserById(userId),
        conversations: await exportDmHistory(auth.db, userId),
      };
      const body = JSON.stringify(data, null, 2);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="jinglei-chat-${new Date().toISOString().slice(0, 10)}.json"`,
        'Cache-Control': 'no-store',
      });
      res.end(body);
      return true;
    }

    // P45：聊天附件上传——二进制 body，元数据走 query，落 <data>/chat/；图片按魔数识别
    if (pathname === '/api/chat/upload' && method === 'POST') {
      const token = sessionTokenOf(req);
      const userId = await auth.resolveSession(token);
      if (!userId) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;
      const url = new URL(req.url, 'http://localhost');
      const name = String(url.searchParams.get('name') || 'file').split(/[\\/]/).pop().slice(0, 180) || 'file';
      const mime = String(url.searchParams.get('mime') || 'application/octet-stream').slice(0, 120);
      const ext = path.extname(name).toLowerCase();
      if (DANGEROUS_FILE_EXT.has(ext)) {
        return sendJson(res, 403, { error: 'FORBIDDEN_TYPE', message: `不允许上传 ${ext || '该类型'} 文件` }), true;
      }
      if (Number(req.headers['content-length'] || 0) > CHAT_FILE_MAX) {
        return sendJson(res, 413, { error: 'TOO_LARGE', message: '单个文件不能超过 200MB' }), true;
      }
      try {
        const buf = await readBinary(req, CHAT_FILE_MAX);
        if (!buf.length) return sendJson(res, 400, { error: 'EMPTY_FILE', message: '文件为空' }), true;
        const detected = imageKind(buf);
        const vdetected = detected ? null : mediaKind(buf);
        const finalExt = detected ? detected.ext
          : vdetected ? vdetected.ext
            : (ext.replace(/^\./, '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'bin');
        const dir = path.join(config.data.dir, 'chat');
        fs.mkdirSync(dir, { recursive: true });
        const stored = `${userId}_${Date.now()}_${crypto.randomBytes(6).toString('hex')}.${finalExt}`;
        await fs.promises.writeFile(path.join(dir, stored), buf);
        // 原始文件名单独存一份，下载时按它命名，不使用随机存储名
        await fs.promises.writeFile(path.join(dir, `${stored}.name`), name);
        return sendJson(res, 200, {
          url: `/api/chat/file/${stored}`, name, size: buf.length,
          mime: detected ? detected.mime : (vdetected ? vdetected.mime : mime),
          image: Boolean(detected), video: Boolean(vdetected),
        }), true;
      } catch (err) {
        return sendJson(res, 400, { error: 'UPLOAD_FAILED', message: err.message }), true;
      }
    }

    // P45：聊天附件读取/下载。随机文件名 + 登录校验，支持 Range。
    if (pathname.startsWith('/api/chat/file/') && (method === 'GET' || method === 'HEAD')) {
      const token = sessionTokenOf(req);
      const userId = await auth.resolveSession(token);
      if (!userId) return sendJson(res, 401, { error: 'UNAUTHORIZED' }), true;
      const stored = path.basename(pathname.slice('/api/chat/file/'.length));
      if (!stored || stored.includes('..')) return sendJson(res, 404, { error: 'NOT_FOUND' }), true;
      const dir = path.join(config.data.dir, 'chat');
      const filePath = path.join(dir, stored);
      if (!fs.existsSync(filePath)) return sendJson(res, 404, { error: 'NOT_FOUND' }), true;
      const stat = fs.statSync(filePath);
      const ext = path.extname(stored).toLowerCase();
      const contentType = CHAT_MIME_BY_EXT[ext] || 'application/octet-stream';
      const url = new URL(req.url, 'http://localhost');
      const download = url.searchParams.get('download') === '1';
      const headers = {
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
      };
      if (download || !contentType.startsWith('image/')) {
        let original = String(url.searchParams.get('name') || '');
        if (!original) {
          try { original = await fs.promises.readFile(path.join(dir, `${stored}.name`), 'utf8'); } catch { /* 老文件没有 sidecar */ }
        }
        headers['Content-Disposition'] = contentDisposition(
          download ? 'attachment' : 'inline', safeFileName(original, `attachment${ext}`),
        );
      }
      const match = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''));
      let start = 0;
      let end = Math.max(0, stat.size - 1);
      if (match) {
        start = Math.min(Number(match[1]), end);
        if (match[2]) end = Math.min(Number(match[2]), end);
        headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
        headers['Content-Length'] = end - start + 1;
        res.writeHead(206, headers);
      } else {
        headers['Content-Length'] = stat.size;
        res.writeHead(200, headers);
      }
      if (method === 'HEAD') { res.end(); return true; }
      fs.createReadStream(filePath, match ? { start, end } : {}).on('error', () => res.destroy()).pipe(res);
      return true;
    }

    // 发送验证码
    if (pathname === '/api/auth/send-code' && method === 'POST') {
      const body = await readBody(req);
      try {
        const result = await auth.sendCode(body.email);
        return sendJson(res, 200, result), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.code || 'SEND_FAILED', message: err.message }), true;
      }
    }

    // 注册
    if (pathname === '/api/auth/register' && method === 'POST') {
      if (!allowSignup) return sendJson(res, 403, { error: 'SIGNUP_DISABLED' }), true;
      const body = await readBody(req);
      try {
        const user = await auth.register(body);
        const token = await auth.issueSession(user.id);
        return sendJson(res, 200, { user }, {
          'Set-Cookie': cookieHeader(token, auth.SESSION_TTL, secureCookie),
        }), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.code || 'REGISTER_FAILED', message: err.message }), true;
      }
    }

    // 登录
    if (pathname === '/api/auth/login' && method === 'POST') {
      const body = await readBody(req);
      try {
        const user = await auth.login(body);
        const token = await auth.issueSession(user.id);
        // P19：同时返回 sessionToken 供 Capacitor 原生后台信使服务建立 WS 长连接。
        // Cookie 仍是 HttpOnly（Web 端不受影响）；此字段仅原生壳使用。
        return sendJson(res, 200, { user, sessionToken: token }, {
          'Set-Cookie': cookieHeader(token, auth.SESSION_TTL, secureCookie),
        }), true;
      } catch (err) {
        const status = err.code === 'BAD_CREDENTIALS' ? 401 : 400;
        return sendJson(res, status, { error: err.code || 'LOGIN_FAILED', message: err.message }), true;
      }
    }

    // 忘记密码：校验邮箱已注册并发送重置验证码
    if (pathname === '/api/auth/forgot' && method === 'POST') {
      const body = await readBody(req);
      try {
        const result = await auth.requestPasswordReset(body.email);
        return sendJson(res, 200, result), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.code || 'SEND_FAILED', message: err.message }), true;
      }
    }

    // 重置密码：验证码校验 + 更新密码（吊销全部会话）
    if (pathname === '/api/auth/reset' && method === 'POST') {
      const body = await readBody(req);
      try {
        const result = await auth.resetPassword(body);
        return sendJson(res, 200, result), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.code || 'RESET_FAILED', message: err.message }), true;
      }
    }

    // 登出
    if (pathname === '/api/auth/logout' && method === 'POST') {
      const token = sessionTokenOf(req);
      await auth.revokeSession(token);
      return sendJson(res, 200, { ok: true }, {
        'Set-Cookie': `session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureCookie ? '; Secure' : ''}`,
      }), true;
    }

    return sendJson(res, 404, { error: 'NOT_FOUND' }), true;
  };
}

module.exports = { createApiHandler, parseCookies, imageKind, mediaKind };
