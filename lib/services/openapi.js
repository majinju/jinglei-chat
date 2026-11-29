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
const bcrypt = require('bcryptjs');
const {
  findUserByAccount, findUserById, publicUser, linkSystemFriend,
} = require('../db');
const { joinOrigins } = require('../origins');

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
    const row = await db.prepare('SELECT account_type FROM users WHERE id=?').get(user.id);
    const type = Number(row?.account_type) || 1;
    if (type === 2) {
      throw Object.assign(new Error('系统账号不允许通过对接接口换取会话'), { code: 'FORBIDDEN_ACCOUNT' });
    }
    if (type === 3) {
      throw Object.assign(new Error('智能体账号不允许通过对接接口换取会话'), { code: 'FORBIDDEN_ACCOUNT' });
    }
    const isAdmin = typeof duty.isAdmin === 'function' ? await duty.isAdmin(user.id) : false;
    if (isAdmin) {
      throw Object.assign(new Error('管理员账号不允许通过对接接口换取会话'), { code: 'FORBIDDEN_ACCOUNT' });
    }
    if (!config?.duty?.openTicketAnyAccount && user.accountType !== 4) {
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
        'INSERT INTO users(phone,email,name,password_hash,verified,created_at,account_type) VALUES(?,?,?,?,1,?,?)',
      ).run(id, email, String(name || `接入账号 ${id}`).slice(0, 40), hash, new Date().toISOString(), gateway ? 4 : 1);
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
   *
   * 关键：**签票前先做路由预检**。票据只是「进门的钥匙」，进门之后才发现没人在岗，
   * 呼叫方就会一直停在「呼叫中」。所以没人能接时这里直接失败（NO_ONLINE_AGENT），
   * 呼叫方可以立刻提示「当前没有值守人员在线」，而不是空转。
   *
   * flag / callTarget 写入票据记录，浏览器连接后据此自动呼叫（不在 URL 里携带任何密钥）。
   * parentOrigin（可选）：集成方声明自己承载 web 页的父窗口 origin，随票据绑定；
   * 兑换后下发给浏览器守卫，只允许该源通过 postMessage 驱动呼叫/挂断。
   * 任何集成方都能声明自己的源，不限定为某个网关域名。
   */
  async function issueTicket({ account, flag, callTarget, video = false, standby = false, parentOrigin } = {}) {
    const user = await findUserByAccount(db, String(account || '').trim());
    await assertTicketAccount(user);
    const flagName = String(flag || 'duty').trim().slice(0, 32);
    let targetUserId = 0;
    if (callTarget) {
      const target = await findUserByAccount(db, String(callTarget).trim());
      if (!target) throw Object.assign(new Error('被叫账号不存在'), { code: 'NO_TARGET' });
      targetUserId = target.id;
    } else if (!standby) {
      // 没人在岗就别发票据：让呼叫方第一时间知道「无人接听」，而不是空转。
      // standby（网关常驻待命）不做预检：它只是保持在线，等着被坐席呼叫。
      const pre = await duty.precheck({ flag: flagName, callerAccount: user.phone || user.email });
      if (!pre.ok) {
        throw Object.assign(new Error(pre.message), {
          code: pre.code, unit: pre.unit, seat: pre.seat,
          onDutyCount: pre.onDutyCount, onlineCount: pre.onlineCount,
        });
      }
    }
    const ticket = crypto.randomBytes(24).toString('hex');
    const now = Date.now();
    await db.prepare(
      'INSERT INTO duty_tickets(ticket_hash,user_id,flag,expires_at,created_at,target_user_id,parent_origin) VALUES(?,?,?,?,?,?,?)',
    ).run(hashTicket(ticket), user.id, flagName, now + TICKET_TTL, now, targetUserId, joinOrigins(parentOrigin));
    return {
      ticket,
      expiresIn: Math.floor(TICKET_TTL / 1000),
      // 第三方据此拼出浏览器接入地址；票据与自动呼叫参数一次性使用
      webUrl: buildWebUrl({ ticket, flag: flagName, callTarget, video, standby }),
      // 按账号直呼时服务端已解析好 userId，浏览器无需密钥、无需再查账号目录
      targetUserId: targetUserId || null,
    };
  }

  function buildWebUrl({ ticket, flag, callTarget, video, standby = false }) {
    const params = new URLSearchParams({ ticket });
    params.set('widget', '1');                       // 专用通话页：精简 UI + 状态回报父窗口
    if (standby) params.set('stay', '1');            // 只登录、连上信令待命，不自动呼叫
    else if (callTarget) params.set('autocallUser', String(callTarget));
    else if (flag) params.set('autocall', String(flag));
    if (video) params.set('video', '1');
    return `/widget.html?${params.toString()}`;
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

  return {
    assertKey, assertTicketAccount, upsertAccount, lookupAccount, issueTicket, call, records,
    TICKET_TTL,
  };
}

module.exports = { createOpenApiService, ACCOUNT_RE };
