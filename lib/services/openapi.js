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

  /**
   * 换票账号准入。
   *
   * 服务端密钥（x-api-key）是「接入方凭据」，不是「任意账号的登录凭据」：
   * 拿到密钥的人若能指定 `account` 换票，就等于可以登录任意账号（含管理员）。
   * 因此默认只允许非管理员、非系统的**设备/网关账号**换票；
   * 自研平台确有需要时由运维显式开启 `OPEN_TICKET_ANY_ACCOUNT=1`（仍禁管理员与系统账号）。
   */
  async function assertTicketAccount(user) {
    if (!user) throw Object.assign(new Error('账号不存在，请先登记'), { code: 'NO_USER' });
    if (user.id === 1) {
      throw Object.assign(new Error('管理员账号不允许通过对接接口换取会话'), { code: 'FORBIDDEN_ACCOUNT' });
    }
    const row = await db.prepare('SELECT is_system FROM users WHERE id=?').get(user.id);
    if (row?.is_system) {
      throw Object.assign(new Error('系统账号不允许通过对接接口换取会话'), { code: 'FORBIDDEN_ACCOUNT' });
    }
    const isAdmin = typeof duty.isAdmin === 'function' ? await duty.isAdmin(user.id) : false;
    if (isAdmin) {
      throw Object.assign(new Error('管理员账号不允许通过对接接口换取会话'), { code: 'FORBIDDEN_ACCOUNT' });
    }
    if (!config?.duty?.openTicketAnyAccount && !user.isGateway) {
      throw Object.assign(
        new Error('该账号不是设备账号：请先用 /api/open/v1/account 登记（gateway:true），或改用账号密码登录'),
        { code: 'FORBIDDEN_ACCOUNT' },
      );
    }
    return user;
  }

  /** 账号登记：幂等创建标准账号；已存在则复用（不覆盖密码） */  async function upsertAccount({ account, name, password, gateway = false } = {}) {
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
   * flag / callTarget 写入票据记录，浏览器连接后据此自动呼叫（不在 URL 里携带任何密钥）。
   */
  async function issueTicket({ account, flag, callTarget, video = false } = {}) {
    const user = await findUserByAccount(db, String(account || '').trim());
    await assertTicketAccount(user);
    let targetUserId = 0;
    if (callTarget) {
      const target = await findUserByAccount(db, String(callTarget).trim());
      if (!target) throw Object.assign(new Error('被叫账号不存在'), { code: 'NO_TARGET' });
      targetUserId = target.id;
    }
    const ticket = crypto.randomBytes(24).toString('hex');
    const now = Date.now();
    const flagName = String(flag || 'duty').slice(0, 32);
    await db.prepare(
      'INSERT INTO duty_tickets(ticket_hash,user_id,flag,expires_at,created_at,target_user_id) VALUES(?,?,?,?,?,?)',
    ).run(hashTicket(ticket), user.id, flagName, now + TICKET_TTL, now, targetUserId);
    return {
      ticket,
      expiresIn: Math.floor(TICKET_TTL / 1000),
      // 第三方据此拼出浏览器接入地址；票据与自动呼叫参数一次性使用
      webUrl: buildWebUrl({ ticket, flag, callTarget, video }),
      // 按账号直呼时服务端已解析好 userId，浏览器无需密钥、无需再查账号目录
      targetUserId: targetUserId || null,
    };
  }

  function buildWebUrl({ ticket, flag, callTarget, video }) {
    const params = new URLSearchParams({ ticket });
    if (callTarget) params.set('autocallUser', String(callTarget));
    else if (flag) params.set('autocall', String(flag));
    if (video) params.set('video', '1');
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
      // relay：账号在本平台在线时优先本平台闭环，否则才转服务方（账号在哪上线就在哪接）
      preferLocal: row.prefer_local === undefined || row.prefer_local === null ? true : Boolean(row.prefer_local),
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
    const preferLocal = body.preferLocal === false || body.preferLocal === 0 ? 0 : 1;
    if (!SERVICE_KEY_RE.test(serviceKey)) throw Object.assign(new Error('服务标志不合法'), { code: 'BAD_SERVICE' });
    if (!MODES.has(mode)) throw Object.assign(new Error('接入模式不合法（hosted/relay/direct）'), { code: 'BAD_MODE' });
    if (mode !== 'hosted' && !endpoint) throw Object.assign(new Error('中转/直连模式必须提供 endpoint'), { code: 'NO_ENDPOINT' });
    if (endpoint && !/^https?:\/\//i.test(endpoint)) throw Object.assign(new Error('endpoint 必须是 http(s) 地址'), { code: 'BAD_ENDPOINT' });
    const now = Date.now();
    await db.prepare(`
      INSERT INTO open_services(service_key,name,mode,endpoint,callback_token,enabled,prefer_local,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(service_key) DO UPDATE SET
        name=excluded.name, mode=excluded.mode, endpoint=excluded.endpoint,
        callback_token=CASE WHEN excluded.callback_token='' THEN open_services.callback_token ELSE excluded.callback_token END,
        enabled=excluded.enabled, prefer_local=excluded.prefer_local, updated_at=excluded.updated_at
    `).run(serviceKey, name, mode, endpoint, callbackToken, enabled, preferLocal, now, now);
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
   * 接管信息（direct 专用）。
   *
   * 「直连」不是另一套协议，而是**换个服务端**：服务方按与本平台完全相同的接口
   * （POST /api/open/v1/ticket、x-api-key 鉴权、返回 {ticket,webUrl}）应答网关即可。
   * 本函数只做目录查询：告诉运维「这个服务由哪台服务器提供、网关要改哪个地址」，
   * 不签发票据、不查账号、不落库——平台停机也不影响这条链路。
   */
  async function directProfile(serviceKey) {
    const service = await getService(String(serviceKey || '').trim());
    if (!service) throw Object.assign(new Error('服务不存在'), { code: 'NO_SERVICE' });
    if (service.mode !== 'direct') throw Object.assign(new Error('该服务不是直连模式'), { code: 'BAD_MODE' });
    if (!service.endpoint) throw Object.assign(new Error('直连服务必须配置服务端地址'), { code: 'NO_ENDPOINT' });
    const base = service.endpoint.replace(/\/+$/, '');
    const key = service.serviceKey;
    return {
      protocol: 'open/v1',
      serviceKey: key,
      serverUrl: base,
      platformInvolved: false,
      // 网关侧只需要改地址（服务方发新密钥就一起改），接口与鉴权方式不变
      gatewayEnv: {
        DUTY_SERVER: base,
        DUTY_GATEWAY_TOKEN: '<服务方颁发的接入密钥>',
        CS_SERVICE_KEY: key,
      },
      required: [{
        method: 'POST',
        path: '/api/open/v1/ticket',
        headers: { 'Content-Type': 'application/json', 'x-api-key': '<接入密钥>' },
        body: { account: '<网关编号>', flag: key, video: false },
        response: { ticket: '<一次性票据>', expiresIn: 90, webUrl: '<服务方自己的通话页，HTTPS>' },
        note: '与本平台同一份规范：换地址即接管，网关代码不变',
      }],
      pageRequirements: [
        'webUrl 必须是 HTTPS（父页面网关也是 HTTPS，否则浏览器不给跨域 iframe 麦克风权限）',
        '服务方需允许网关 origin 嵌入：Content-Security-Policy frame-ancestors <网关 origin>',
        '通话页向父窗口回报状态：postMessage({type:"cs-call-state",state,durationSec})',
        '父窗口发 postMessage({type:"cs-hangup"}) 时挂断',
        '通话页可直接用自带票据（webUrl 里拼好），也可返回 ticket 让网关追加',
      ],
      selfTest: `curl -s -X POST ${base}/api/open/v1/ticket -H 'Content-Type: application/json' -H 'x-api-key: <KEY>' -d '{"account":"<网关编号>","flag":"${key}"}'`,
      note: '本平台不签票、不查账号、不落库：平台停机、断网、账号体系下线都不影响通话。账号目录、坐席、媒体、路由全部由服务方自行管理。',
    };
  }

  /**
   * 按服务模式路由呼叫：
   * - hosted：平台托管坐席，走 duty 路由 + 信令（原逻辑）。
   * - relay ：平台中转。账号在本平台有在线终端且能找到在线坐席 → 平台就地闭环（relay-local）；
   *           否则向服务方 endpoint 推 call.incoming webhook（携带一次性票据）。
   *           「账号在哪上线就在哪服务」——两端都只是客户端，规则只有一套。
   * - direct：平台零参与。本接口不呼叫、不签票、不查账号、不写库，只告知
   *           「这个服务由 serverUrl 提供，网关把服务端地址指过去、鉴权不变」。
   *           第三方值守系统实现同一份协议（POST /api/open/v1/ticket）即可完整替代本平台。
   */
  async function callService({ from, serviceKey, flag, toAccount, video = false, callerName } = {}) {
    const key = String(serviceKey || flag || 'duty').trim();
    const service = await getService(key);
    if (!service || !service.enabled) throw Object.assign(new Error('服务不存在或已停用'), { code: 'NO_SERVICE' });

    if (service.mode === 'direct') {
      // 平台不在链路里，所以这里没有任何「呼叫」动作，也没有票据。
      // 返回的是给运维/集成的接管信息：改哪个地址，其余不变。
      const profile = await directProfile(key);
      return {
        ok: false,
        mode: 'direct',
        error: 'EXTERNAL_SERVICE',
        serviceKey: key,
        platformInvolved: false,
        serverUrl: profile.serverUrl,
        protocol: profile.protocol,
        message: `该服务由外部值守系统提供（${profile.serverUrl}），本平台不参与呼叫；`
          + '网关把服务端地址改为该地址即可，接口与鉴权方式不变。',
      };
    }

    const fromUser = await findUserByAccount(db, String(from || '').trim());
    if (!fromUser) throw Object.assign(new Error('呼叫方账号不存在'), { code: 'NO_FROM' });

    if (service.mode === 'hosted' || service.mode === 'hosted-default') {
      return { ...await call({ from, flag: key, toAccount, video }), mode: 'hosted', serviceKey: key };
    }

    // relay：先看呼叫方在本平台是否在线（在线 = 账号就在本平台服务）
    if (service.preferLocal) {
      const localClients = typeof hub?.findAllClientsByUserId === 'function'
        ? hub.findAllClientsByUserId(Number(fromUser.id)).filter((c) => c.socket && c.state === 'idle' && !c.roomId)
        : [];
      if (localClients.length) {
        // 服务标志通常直接对应客服标志；自建服务可能只配了服务、没建同标志的坐席组，
        // 此时回落到平台默认客服标志（duty），仍然「账号在平台上线就平台接」。
        for (const localFlag of [...new Set([key, 'duty'])]) {
          const resolved = await duty.resolveTargets({ flag: localFlag, callerUserId: fromUser.id }).catch(() => ({ ok: false }));
          if (!resolved?.ok) continue;
          const result = await call({ from, flag: localFlag, toAccount, video });
          return { ...result, mode: 'relay-local', serviceKey: key, note: '呼叫方在本平台在线，已由本平台坐席接听' };
        }
      }
    }

    // 中转模式：发 webhook + 回落媒体页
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
    assertKey, assertTicketAccount, upsertAccount, lookupAccount, issueTicket, call, records,
    listServices, getService, saveService, removeService, callService, directProfile, postWebhook,
    TICKET_TTL, DIRECT_PROTOCOL: 'open/v1',
  };
}

module.exports = { createOpenApiService, ACCOUNT_RE };
