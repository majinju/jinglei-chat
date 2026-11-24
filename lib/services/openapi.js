'use strict';

/**
 * 第三方标准接入服务（Open API v1）
 * ------------------------------------------------------------------
 * 设计原则：REST 控制面 + 浏览器媒体面。
 * - REST（x-api-key 鉴权）：账号登记/查找、登录票据、按标志/账号发起呼叫、
 *   值守配置、通话记录查询。密钥只在第三方服务端保存，不暴露给浏览器。
 * - 浏览器媒体面：第三方打开 /?ticket=<票据>&autocall=<标志> 或
 *   &autocallUser=<账号>，由内嵌的 webth 客户端完成 WebRTC 音视频。
 *
 * 所有账号均为 users 表标准账号（网关编号即账号），与真人账号同一体系。
 */

const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const bcrypt = require('bcryptjs');
const {
  findUserByAccount, findUserById, publicUser, linkSystemFriend,
} = require('../db');

const ACCOUNT_RE = /^[A-Za-z0-9][A-Za-z0-9_@.\-]{0,63}$/;
const NAME_RE = /^.{1,40}$/;
const TICKET_TTL = 90_000;

function hashTicket(t) {
  return crypto.createHash('sha256').update(String(t)).digest('hex');
}

function createOpenApiService({ db, auth, duty, config, hub = null }) {
  if (!db || !auth || !duty) throw new Error('createOpenApiService 需要 db / auth / duty');
  const apiKey = String(config?.duty?.provisionSecret || '');

  function assertKey(key) {
    if (!apiKey) throw Object.assign(new Error('Open API 未启用（未配置 DUTY_PROVISION_SECRET）'), { code: 'NO_KEY' });
    const a = Buffer.from(String(key || ''));
    const b = Buffer.from(apiKey);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw Object.assign(new Error('API 密钥无效'), { code: 'BAD_KEY' });
    }
  }

  /** 账号登记：幂等创建标准账号；已存在则复用（不覆盖密码） */
  async function upsertAccount({ account, name, password, gateway = false } = {}) {
    const id = String(account || '').trim();
    if (!ACCOUNT_RE.test(id)) throw Object.assign(new Error('账号格式不合法'), { code: 'BAD_ACCOUNT' });
    let user = await findUserByAccount(db, id);
    if (user) return publicUser(await db.prepare('SELECT * FROM users WHERE id=?').get(user.id));
    const email = `${id.toLowerCase()}@open.local`;
    if (await findUserByAccount(db, email)) {
      throw Object.assign(new Error('保留邮箱已被占用'), { code: 'ACCOUNT_CONFLICT' });
    }
    const plain = String(password || '') || crypto.randomBytes(24).toString('hex');
    const hash = bcrypt.hashSync(plain, 10);
    let info;
    try {
      info = await db.prepare(
        'INSERT INTO users(phone,email,name,password_hash,verified,created_at,is_gateway,is_system) VALUES(?,?,?,?,1,?,?,0)',
      ).run(id, email, String(name || `接入账号 ${id}`).slice(0, 40), hash, new Date().toISOString(), gateway ? 1 : 0);
    } catch (err) {
      if (/UNIQUE|Duplicate/i.test(err.message)) {
        user = await findUserByAccount(db, id);
        if (user) return publicUser(await db.prepare('SELECT * FROM users WHERE id=?').get(user.id));
      }
      throw err;
    }
    try { await linkSystemFriend(db, info.lastInsertRowid); } catch { /* 系统账号未初始化时忽略 */ }
    return publicUser(await db.prepare('SELECT * FROM users WHERE id=?').get(info.lastInsertRowid));
  }

  /** 账号查找：第三方浏览器按账号直呼时换取 userId */
  async function lookupAccount(account) {
    const user = await findUserByAccount(db, String(account || '').trim());
    if (!user) throw Object.assign(new Error('账号不存在'), { code: 'NO_USER' });
    return { userId: user.id, account: user.phone || user.email, name: user.name || null };
  }

  /**
   * 为指定账号签发一次性登录票据。票据只在 webth 域兑换为会话。
   * flag / callTarget 写入票据记录，浏览器连接后据此自动呼叫。
   */
  async function issueTicket({ account, flag, callTarget, video = false } = {}) {
    const user = await findUserByAccount(db, String(account || '').trim());
    if (!user) throw Object.assign(new Error('账号不存在，请先登记'), { code: 'NO_USER' });
    const ticket = crypto.randomBytes(24).toString('hex');
    const now = Date.now();
    const flagName = String(flag || 'duty').slice(0, 32);
    await db.prepare(
      'INSERT INTO duty_tickets(ticket_hash,user_id,flag,expires_at,created_at) VALUES(?,?,?,?,?)',
    ).run(hashTicket(ticket), user.id, flagName, now + TICKET_TTL, now);
    return {
      ticket,
      expiresIn: Math.floor(TICKET_TTL / 1000),
      // 第三方据此拼出浏览器接入地址；票据与自动呼叫参数一次性使用
      webUrl: buildWebUrl({ ticket, flag, callTarget, video, apiKey }),
    };
  }

  function buildWebUrl({ ticket, flag, callTarget, video, key }) {
    const params = new URLSearchParams({ ticket });
    if (callTarget) params.set('autocallUser', String(callTarget));
    else if (flag) params.set('autocall', String(flag));
    if (video) params.set('video', '1');
    // 按账号直呼需要查询 userId，携带 key（仅本页 URL，兑换后立即从地址栏移除）
    if (callTarget && key) params.set('apiKey', key);
    return `/?${params.toString()}`;
  }

  /**
   * 服务端按标志/账号发起呼叫：让 from 账号的一个在线终端向目标振铃。
   * 目标：flag → duty 路由在岗账号；account → 指定账号。
   */
  async function call({ from, flag, toAccount, video = false, hub: hubArg } = {}) {
    const signalHub = hubArg || hub;
    if (!signalHub || typeof signalHub.apiCall !== 'function') {
      throw Object.assign(new Error('信令层未就绪，无法发起呼叫'), { code: 'NO_SIGNALING' });
    }
    const fromUser = await findUserByAccount(db, String(from || '').trim());
    if (!fromUser) throw Object.assign(new Error('呼叫方账号不存在'), { code: 'NO_FROM' });
    let candidates = [];
    let targetDesc = null;
    if (toAccount) {
      const toUser = await findUserByAccount(db, String(toAccount).trim());
      if (!toUser) throw Object.assign(new Error('被叫账号不存在'), { code: 'NO_TARGET' });
      candidates = signalHub.findAllClientsByUserId(Number(toUser.id))
        .filter((c) => c.socket && c.state === 'idle' && !c.roomId);
      targetDesc = { type: 'account', value: toAccount, userId: toUser.id };
    } else {
      const resolved = await duty.resolveTargets({ flag: flag || 'duty', callerUserId: fromUser.id });
      if (!resolved.ok) throw Object.assign(
        new Error(resolved.code === 'NO_ONLINE_AGENT' ? '当前没有在线在岗的被叫' : '呼叫标志不可用'),
        { code: resolved.code || 'NO_TARGET' },
      );
      candidates = resolved.targets.map((t) => t.client).filter(Boolean);
      targetDesc = { type: 'flag', value: flag || 'duty', group: resolved.group };
    }
    const result = signalHub.apiCall(fromUser.id, candidates, {
      wantVideo: video === true || video === '1',
      meta: { viaOpenApi: true, target: targetDesc },
    });
    if (!result.ok) {
      throw Object.assign(
        new Error(result.code === 'CALLER_OFFLINE' ? '呼叫方账号当前不在线' : '被叫账号当前不在线'),
        { code: result.code },
      );
    }
    return { ok: true, callId: result.callId, from: fromUser.phone || fromUser.email, target: targetDesc };
  }

  /** 通话记录查询（按账号） */
  async function records({ account, q = '', limit = 20 } = {}) {
    const user = await findUserByAccount(db, String(account || '').trim());
    if (!user) throw Object.assign(new Error('账号不存在'), { code: 'NO_USER' });
    const { listCallRecords } = require('../db');
    const rows = await listCallRecords(db, user.id, { q, limit: Math.min(100, Math.max(1, Number(limit) || 20)) });
    return { userId: user.id, records: rows };
  }

  // ---------------- 开放对接「服务」注册表（hosted / relay / direct） ----------------

  const SERVICE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
  const MODES = new Set(['hosted', 'relay', 'direct']);

  /** 默认服务：与内置客服 flag=duty 对应，首次读取时幂等补齐 */
  async function ensureDefaultService() {
    await db.prepare(`
      INSERT OR IGNORE INTO open_services(service_key,name,mode,endpoint,callback_token,enabled,created_at,updated_at)
      VALUES(?,?,?,?,?,1,?,?)
    `).run('duty', '客服中心', 'hosted', '', '', Date.now(), Date.now());
  }

  function normalizeService(row) {
    if (!row) return null;
    return {
      serviceKey: row.service_key, name: row.name, mode: row.mode,
      endpoint: row.endpoint || '', hasCallbackToken: Boolean(row.callback_token),
      enabled: Boolean(row.enabled), createdAt: row.created_at, updatedAt: row.updated_at,
    };
  }

  async function listServices() {
    await ensureDefaultService();
    const rows = await db.prepare('SELECT * FROM open_services ORDER BY id').all();
    return rows.map(normalizeService);
  }

  async function getService(serviceKey) {
    await ensureDefaultService();
    const row = await db.prepare('SELECT * FROM open_services WHERE service_key=?').get(String(serviceKey || '').trim());
    return normalizeService(row);
  }

  async function saveService(body = {}) {
    const serviceKey = String(body.serviceKey || body.service_key || '').trim();
    const name = String(body.name || serviceKey).trim().slice(0, 40);
    const mode = String(body.mode || 'hosted').trim();
    const endpoint = String(body.endpoint || '').trim().slice(0, 500);
    const callbackToken = String(body.callbackToken || body.callback_token || '').trim().slice(0, 128);
    const enabled = body.enabled === false || body.enabled === 0 ? 0 : 1;
    if (!SERVICE_KEY_RE.test(serviceKey)) throw Object.assign(new Error('服务标志不合法'), { code: 'BAD_SERVICE' });
    if (!MODES.has(mode)) throw Object.assign(new Error('接入模式不合法（hosted/relay/direct）'), { code: 'BAD_MODE' });
    if (mode !== 'hosted' && !endpoint) throw Object.assign(new Error('中转/直连模式必须提供 endpoint'), { code: 'NO_ENDPOINT' });
    if (endpoint && !/^https?:\/\//i.test(endpoint)) throw Object.assign(new Error('endpoint 必须是 http(s) 地址'), { code: 'BAD_ENDPOINT' });
    const now = Date.now();
    await db.prepare(`
      INSERT INTO open_services(service_key,name,mode,endpoint,callback_token,enabled,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(service_key) DO UPDATE SET
        name=excluded.name, mode=excluded.mode, endpoint=excluded.endpoint,
        callback_token=CASE WHEN excluded.callback_token='' THEN open_services.callback_token ELSE excluded.callback_token END,
        enabled=excluded.enabled, updated_at=excluded.updated_at
    `).run(serviceKey, name, mode, endpoint, callbackToken, enabled, now, now);
    return getService(serviceKey);
  }

  async function removeService(serviceKey) {
    const key = String(serviceKey || '').trim();
    if (key === 'duty') throw Object.assign(new Error('默认客服服务不可删除'), { code: 'DEFAULT_SERVICE' });
    await db.prepare('DELETE FROM open_services WHERE service_key=?').run(key);
    return { ok: true };
  }

  /** webhook 回调：把呼叫事件 POST 到服务方 endpoint，带 HMAC 签名 */
  function postWebhook(endpoint, token, payload) {
    return new Promise((resolve) => {
      let target;
      try { target = new URL(endpoint); } catch { return resolve(false); }
      const mod = target.protocol === 'https:' ? https : http;
      const body = Buffer.from(JSON.stringify(payload));
      const sig = token ? crypto.createHmac('sha256', token).update(body).digest('hex') : '';
      const req = mod.request(target, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json', 'Content-Length': body.length,
          ...(sig ? { 'x-webth-signature': `sha256=${sig}` } : {}),
        },
        timeout: 5000,
      }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode >= 200 && res.statusCode < 300)); });
      req.on('timeout', () => req.destroy());
      req.on('error', () => resolve(false));
      req.end(body);
    });
  }

  /**
   * 按服务模式路由呼叫：
   * - hosted：平台托管坐席，走 duty 路由 + 信令（原逻辑）。
   * - relay ：平台中转，向服务方 endpoint 发 call.incoming webhook（携带一次性票据），
   *           由服务方用自己的系统接听；本平台仍提供媒体回落 webUrl。
   * - direct：仅返回服务方 endpoint 与握手信息，网关与服务方直连，本平台不参与呼叫。
   */
  async function callService({ from, serviceKey, flag, toAccount, video = false, callerName } = {}) {
    const key = String(serviceKey || flag || 'duty').trim();
    const service = await getService(key);
    if (!service || !service.enabled) throw Object.assign(new Error('服务不存在或已停用'), { code: 'NO_SERVICE' });
    const fromUser = await findUserByAccount(db, String(from || '').trim());
    if (!fromUser) throw Object.assign(new Error('呼叫方账号不存在'), { code: 'NO_FROM' });

    if (service.mode === 'hosted' || service.mode === 'hosted-default') {
      return { ...await call({ from, flag: key, toAccount, video }), mode: 'hosted', serviceKey: key };
    }

    if (service.mode === 'direct') {
      const ticket = await issueTicket({ account: from, flag: key });
      return {
        ok: true, mode: 'direct', serviceKey: key, endpoint: service.endpoint,
        handshake: { account: from, serviceKey: key, ticket: ticket.ticket, expiresIn: ticket.expiresIn },
        note: '请直接连接服务方 endpoint，本平台不参与媒体',
      };
    }

    // relay：中转模式，发 webhook + 回落媒体页
    const ticket = await issueTicket({ account: from, flag: key });
    const payload = {
      event: 'call.incoming', serviceKey: key, callId: crypto.randomBytes(8).toString('hex'),
      from: fromUser.phone || fromUser.email, callerName: callerName || fromUser.name || null,
      video: video === true || video === '1', ticket: ticket.ticket,
      webUrl: ticket.webUrl, expiresIn: ticket.expiresIn, timestamp: Date.now(),
    };
    const delivered = await postWebhook(service.endpoint, '', payload);
    return {
      ok: true, mode: 'relay', serviceKey: key, webhookDelivered: delivered,
      ticket: ticket.ticket, webUrl: ticket.webUrl, expiresIn: ticket.expiresIn,
      note: delivered ? '呼叫已转交服务方' : '服务方暂时不可达，可使用 webUrl 回落至平台坐席',
    };
  }

  return {
    assertKey, upsertAccount, lookupAccount, issueTicket, call, records,
    listServices, getService, saveService, removeService, callService, postWebhook,
    TICKET_TTL,
  };
}

module.exports = { createOpenApiService, ACCOUNT_RE };
