'use strict';

/**
 * 客服值守服务 —— 三层模型
 * ==================================================================
 * 服务单位（unit，对外标识 flag）：一个消防值守中心 / 业务单位。
 *   └─ 坐席（seat）：单位下的一个岗位，可多人轮班，缺省 default。
 *        └─ 客服人员（agent）：具体账号，挂在坐席上，上岗/下岗决定是否接听。
 *
 * 两条绑定关系决定双向路由（核心就是「被服务账号 ⇄ 坐席」的绑定）：
 *  - 设备 → 单位/坐席：duty_callers(flag, caller_account, group_name)
 *      网关账号属于哪个服务单位；呼进来落到该单位的哪个坐席。
 *  - 人员 → 坐席：duty_members(group_id, user_id)
 *      客服在哪个坐席值班；同时限定他只能呼叫这些单位下的设备。
 *
 * 正向（网关 → 客服）：网关换票 → 按设备绑定取坐席 → 坐席内在岗且在线的人振铃。
 * 反向（客服 → 网关）：会话鉴权 → 坐席所属单位下的设备，不能超范围、不能借他人身份。
 *
 * 数据量假设：上万服务单位、每单位数百坐席。所有列表接口都走服务端分页 + 关键词，
 * 统计用 SQL 聚合，不把全量配置读进内存。
 *
 * 说明：表名沿用 duty_flags / duty_groups / duty_members / duty_callers（避免迁移），
 * 但语义一律按上面的三层命名，接口与文案不再出现「标志 / 账号组」这种含糊说法。
 */

const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const {
  findUserByAccount, findUserById, publicUser, linkSystemFriend,
  isGatewayUser, isAdminUser,
} = require('../db');
const { originsOf, joinOrigins } = require('../origins');

const TICKET_TTL = 90_000;
/** 服务单位标识（对外叫「服务标志」） */
const FLAG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const ACCOUNT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$/;
/** 坐席标识 */
const GROUP_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

const MAX_PAGE_SIZE = 100;

function hashTicket(ticket) {
  return crypto.createHash('sha256').update(String(ticket)).digest('hex');
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

/** 分页参数归一：page 从 1 开始，size 上限 100（大数据量下防止一次拉全表） */
function pageOf(q = {}) {
  const page = Math.max(1, Number(q.page) || 1);
  const size = Math.min(MAX_PAGE_SIZE, Math.max(1, Number(q.size) || 20));
  return { page, size, offset: (page - 1) * size };
}

/** LIKE 关键词：转义 % _ \ ，避免用户输入把全表扫出来 */
function likeOf(keyword) {
  const k = String(keyword || '').trim().slice(0, 64);
  if (!k) return { any: 1, pattern: '%' };
  // 用 ! 作转义符：反斜杠在 MySQL 字符串里会被当成转义起始符，'\' 会直接语法错误
  const escaped = k.replace(/[!%_]/g, (c) => `!${c}`);
  return { any: 0, pattern: `%${escaped}%` };
}

function createDutyService({ db, auth, config, hub, onLog = () => {} }) {
  if (!db || !auth) throw new Error('createDutyService 需要 db 与 auth');
  const secret = String(config?.duty?.provisionSecret || '');
  const gatewayPassword = String(config?.duty?.gatewayPassword || '');

  function assertToken(token) {
    if (!secret) throw Object.assign(new Error('客服接入密钥未配置（DUTY_PROVISION_SECRET）'), { code: 'NO_SECRET' });
    if (!safeEqual(token, secret)) throw Object.assign(new Error('接入密钥无效'), { code: 'BAD_TOKEN' });
  }

  /** 在线且空闲的媒体终端（可接听） */
  function idleClients(userId) {
    if (!hub || typeof hub.findAllClientsByUserId !== 'function') return [];
    return hub.findAllClientsByUserId(Number(userId))
      .filter((c) => c && c.socket && c.awake && c.state === 'idle' && !c.roomId);
  }

  function isOnline(userId) {
    return idleClients(userId).length > 0;
  }

  // ---------------------------------------------------------------- 网关账号

  /** 幂等创建网关账号：网关编号即账号（手机号字段），邮箱为保留域名避免与真人冲突 */
  async function provisionGateway({ account, token }) {
    assertToken(token);
    const id = String(account || '').trim();
    if (!ACCOUNT_RE.test(id)) throw Object.assign(new Error('网关编号格式不合法'), { code: 'BAD_ACCOUNT' });
    let user = await findUserByAccount(db, id);
    if (user && !user.isGateway) {
      throw Object.assign(new Error('该账号已存在且不是网关账号'), { code: 'ACCOUNT_CONFLICT' });
    }
    if (!user) {
      const email = `${id.toLowerCase()}@gateway.local`;
      const taken = await findUserByAccount(db, email);
      if (taken) throw Object.assign(new Error('网关邮箱已被占用'), { code: 'ACCOUNT_CONFLICT' });
      const plain = gatewayPassword || crypto.randomBytes(24).toString('hex');
      const passwordHash = bcrypt.hashSync(plain, 10);
      try {
        const info = await db.prepare(
          'INSERT INTO users(phone,email,name,password_hash,verified,created_at,is_gateway,is_system) VALUES(?,?,?,?,1,?,1,0)',
        ).run(id, email, `网关 ${id}`, passwordHash, new Date().toISOString());
        user = await findUserById(db, info.lastInsertRowid);
      } catch (err) {
        if (/UNIQUE|Duplicate/i.test(err.message)) {
          user = await findUserByAccount(db, id);
          if (!user) throw Object.assign(new Error('网关账号创建冲突'), { code: 'ACCOUNT_CONFLICT' });
        } else throw err;
      }
    }
    try { await linkSystemFriend(db, user.id); } catch { /* 系统账号未初始化时忽略 */ }
    onLog(`[客服] 网关账号已就绪：${id}（id=${user.id}）`);
    return publicUser(await db.prepare('SELECT * FROM users WHERE id=?').get(user.id)) || user;
  }

  // ---------------------------------------------------------------- 票据

  /** 服务端换取一次性登录票据（只在 webth 域设置 HttpOnly Cookie） */
  async function issueTicket({ account, token, flag = 'duty', parentOrigin } = {}) {
    const user = await provisionGateway({ account, token });
    const flagName = FLAG_RE.test(String(flag)) ? String(flag) : 'duty';
    const ticket = crypto.randomBytes(24).toString('hex');
    const now = Date.now();
    await db.prepare(
      'INSERT INTO duty_tickets(ticket_hash,user_id,flag,expires_at,created_at,parent_origin) VALUES(?,?,?,?,?,?)',
    ).run(hashTicket(ticket), user.id, flagName, now + TICKET_TTL, now, joinOrigins(parentOrigin));
    return { ticket, flag: flagName, expiresIn: Math.floor(TICKET_TTL / 1000) };
  }

  /** 浏览器用票据换取会话；票据一次性、过期即失效 */
  async function exchangeTicket(ticket) {
    if (!ticket || !/^[a-f0-9]{48}$/.test(String(ticket))) {
      throw Object.assign(new Error('登录票据格式不合法'), { code: 'BAD_TICKET' });
    }
    const hash = hashTicket(ticket);
    const row = await db.prepare('SELECT * FROM duty_tickets WHERE ticket_hash=?').get(hash);
    if (!row) throw Object.assign(new Error('登录票据无效或已使用'), { code: 'BAD_TICKET' });
    if (row.expires_at < Date.now()) {
      await db.prepare('DELETE FROM duty_tickets WHERE ticket_hash=?').run(hash);
      throw Object.assign(new Error('登录票据已过期，请重试'), { code: 'EXPIRED_TICKET' });
    }
    const res = await db.prepare('DELETE FROM duty_tickets WHERE ticket_hash=?').run(hash);
    if (!res.changes && res.changes !== undefined) {
      throw Object.assign(new Error('登录票据已被使用'), { code: 'BAD_TICKET' });
    }
    const user = await findUserById(db, row.user_id);
    // 票据由服务端凭密钥签发，本身即凭证；系统账号不可登录（publicUser 不含 is_system，需显式查）
    const flags = user ? await db.prepare('SELECT is_system FROM users WHERE id=?').get(user.id) : null;
    if (!user || flags?.is_system) throw Object.assign(new Error('账号不存在或不可登录'), { code: 'NO_USER' });
    const session = await auth.issueSession(user.id);
    // 浏览器端据此校验 postMessage 的父窗口来源；全局白名单与票据绑定项合并下发。
    // 未声明时为 []：前端只接受同源父窗口，跨源 widget 命令一律拒绝（fail-close）。
    const parentOrigins = originsOf([
      ...originsOf(row.parent_origin),
      ...originsOf(config?.server?.frameAncestors),
    ]);
    return { user, session, flag: row.flag, targetUserId: row.target_user_id || 0, parentOrigins };
  }

  // ---------------------------------------------------------------- 种子

  /** 首次启动种子：默认服务单位 default → 默认坐席 default → 管理员值班 */
  async function seedDefaults() {
    const now = Date.now();
    // 默认服务单位：flag = default，默认坐席也叫 default。
    // 网关侧 DUTY_FLAG 的默认值同样是 default，两边都不写配置就能对上——配置项该有的样子。
    // 只在空库播种：老部署已有自己的单位（可能叫 duty），不能凭空多出一个空单位。
    const exists = await db.prepare('SELECT 1 AS x FROM duty_flags LIMIT 1').get();
    if (!exists) {
      await db.prepare(
        'INSERT INTO duty_flags(flag,name,default_group,enabled,created_at) VALUES(?,?,?,1,?)',
      ).run('default', '默认值守中心', 'default', now);
      await db.prepare(
        'INSERT INTO duty_groups(flag,name,priority) VALUES(?,?,0)',
      ).run('default', 'default');
    }
    const admin = await db.prepare('SELECT id FROM users WHERE id=1 LIMIT 1').get();
    if (admin) {
      // 挂到「第一个单位的默认坐席」上：单单位部署即 default/default，与老行为一致
      const group = await db.prepare(`
        SELECT dg.id FROM duty_groups dg JOIN duty_flags df ON df.flag=dg.flag
        WHERE dg.name='default' ORDER BY df.created_at, df.flag LIMIT 1
      `).get();
      if (group) {
        await db.prepare(
          'INSERT OR IGNORE INTO duty_members(group_id,user_id,on_duty,priority,last_assigned_at) VALUES(?,?,1,0,0)',
        ).run(group.id, admin.id);
      }
    }
  }

  async function isAdmin(userId) {
    return isAdminUser(db, userId, config?.auth?.seed || {});
  }

  /** 管理员添加客服人员时的选人列表（排除系统账号与网关账号），支持关键词 */
  async function listUsers({ q = '', limit = 500 } = {}) {
    const kw = likeOf(q);
    const rows = await db.prepare(`
      SELECT id,name,phone,email FROM users
      WHERE is_system=0 AND is_gateway=0
        AND (?=1 OR phone LIKE ? ESCAPE '!' OR email LIKE ? ESCAPE '!' OR name LIKE ? ESCAPE '!')
      ORDER BY id DESC LIMIT ?
    `).all(kw.any, kw.pattern, kw.pattern, kw.pattern, Math.min(2000, Number(limit) || 500));
    return rows.map((r) => ({
      id: r.id, name: r.name || r.phone || r.email, phone: r.phone, email: r.email,
    }));
  }

  /**
   * 设备接入页的网关候选：已登记（is_gateway=1）的网关账号，带已绑单位/坐席。
   * 这样「网关编号」从手输改成点选——绑定本来就要求账号已登记，列出来更不容易填错。
   */
  async function listGateways({ q = '', page = 1, size = 20 } = {}) {
    const kw = likeOf(q);
    const { page: p, size: s, offset } = pageOf({ page, size });
    const where = `(?=1 OR u.phone LIKE ? ESCAPE '!' OR u.name LIKE ? ESCAPE '!')`;
    const args = [kw.any, kw.pattern, kw.pattern];
    const totalRow = await db.prepare(`
      SELECT COUNT(*) AS c FROM users u
      WHERE u.is_gateway=1 AND u.is_system=0 AND ${where}
    `).get(...args);
    const rows = await db.prepare(`
      SELECT u.id, u.phone, u.name,
        (SELECT c.flag FROM duty_callers c WHERE c.caller_account=u.phone LIMIT 1) AS bound_unit,
        (SELECT c.group_name FROM duty_callers c WHERE c.caller_account=u.phone LIMIT 1) AS bound_seat
      FROM users u
      WHERE u.is_gateway=1 AND u.is_system=0 AND ${where}
      ORDER BY u.id DESC LIMIT ? OFFSET ?
    `).all(...args, s, offset);
    const total = Number(totalRow?.c || 0);
    return {
      gateways: rows.map((r) => ({
        account: r.phone || String(r.id),
        name: r.name || r.phone || '',
        unit: r.bound_unit || '',
        seat: r.bound_seat || '',
      })),
      total, page: p, size: s, pages: Math.max(1, Math.ceil(total / s)),
    };
  }

  // ---------------------------------------------------------------- 我的值班

  /**
   * 登录用户的客服身份：我所在的坐席（含所属服务单位与在岗状态）。
   * 这是「反向呼叫范围」的唯一来源——不信任任何前端传入的账号。
   */
  async function mySeats(userId) {
    const rows = await db.prepare(`
      SELECT dm.id, dm.on_duty, dm.priority,
             dg.id AS seat_id, dg.name AS seat_name, dg.priority AS seat_priority,
             df.flag AS unit_flag, df.name AS unit_name, df.enabled AS unit_enabled
      FROM duty_members dm
      JOIN duty_groups dg ON dg.id = dm.group_id
      JOIN duty_flags df ON df.flag = dg.flag
      WHERE dm.user_id = ?
      ORDER BY df.flag, dg.priority DESC, dg.name
    `).all(Number(userId));
    return rows.map((r) => ({
      memberId: r.id,
      unit: { flag: r.unit_flag, name: r.unit_name || r.unit_flag, enabled: Boolean(r.unit_enabled) },
      seat: { id: r.seat_id, name: r.seat_name },
      onDuty: Boolean(r.on_duty),
      online: isOnline(userId),
    }));
  }

  /** 同一单位在多个坐席时，按单位聚合上岗状态（页面上的一个开关控制整单位） */
  function groupMySeatsByUnit(seats) {
    const map = new Map();
    for (const s of seats) {
      const key = s.unit.flag;
      if (!map.has(key)) {
        map.set(key, {
          flag: s.unit.flag, name: s.unit.name, enabled: s.unit.enabled,
          seats: [], onDuty: false, online: s.online,
        });
      }
      const item = map.get(key);
      item.seats.push({ id: s.seat.id, name: s.seat.name, onDuty: s.onDuty });
      item.onDuty = item.onDuty || s.onDuty;
    }
    return [...map.values()];
  }

  /**
   * 我「有权服务」的坐席对：[单位 flag, 坐席名]。
   * 反向呼叫（客服 → 网关）的权限单位就是这一层——不是单位，是坐席。
   * 停用的单位自动排除（停用后既不能呼、也不该出现在可呼叫列表里）。
   */
  async function mySeatPairs(userId) {
    const seats = await mySeats(userId);
    const seen = new Set();
    const pairs = [];
    for (const s of seats) {
      if (!s.unit.enabled) continue;
      const key = `${s.unit.flag}\u0000${s.seat.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      pairs.push([s.unit.flag, s.seat.name]);
    }
    return pairs;
  }

  /**
   * 生成「(flag, group_name) 落在我的坐席里」的 SQL 片段。
   * pairs 一定非空（调用方先判空），空列表会生成 `()` 这种非法 SQL。
   */
  function seatScopeSql(alias, pairs) {
    const p = alias ? `${alias}.` : '';
    return `(${pairs.map(() => `(${p}flag=? AND ${p}group_name=?)`).join(' OR ')})`;
  }

  /** 值班员自己上岗/下岗（按单位，缺省对所有所在单位生效） */
  async function setMyDuty(userId, body = {}) {
    const onDuty = body.onDuty === false || body.onDuty === 0 ? 0 : 1;
    const flag = String(body.unit || body.flag || '').trim();
    if (flag) {
      const res = await db.prepare(`
        UPDATE duty_members SET on_duty=? WHERE user_id=? AND group_id IN
        (SELECT id FROM duty_groups WHERE flag=?)
      `).run(onDuty, userId, flag);
      if (!res.changes) throw Object.assign(new Error('你不在该服务单位的坐席中'), { code: 'NO_MEMBER' });
    } else {
      const res = await db.prepare('UPDATE duty_members SET on_duty=? WHERE user_id=?').run(onDuty, userId);
      if (!res.changes) throw Object.assign(new Error('你还没有被安排到任何坐席'), { code: 'NO_MEMBER' });
    }
    onLog(`[客服] 用户 ${userId} ${flag || '全部服务单位'} ${onDuty ? '上岗' : '下岗'}`);
    return { ok: true };
  }

  // ---------------------------------------------------------------- 配置总览（轻量）

  /**
   * 配置页首屏：只返回「我是谁、我在哪个坐席、系统有多少单位」。
   * 明细一律走分页接口，上万服务单位也不会一次性读进内存。
   */
  async function listConfig(userId) {
    const admin = await isAdmin(userId);
    const seats = await mySeats(userId);
    const totalUnits = await db.prepare('SELECT COUNT(*) AS c FROM duty_flags').get();
    return {
      admin,
      mySeats: seats,
      myUnits: groupMySeatsByUnit(seats),
      unitCount: Number(totalUnits?.c || 0),
    };
  }

  // ---------------------------------------------------------------- 服务单位（分页）

  /**
   * 服务单位列表：服务端分页 + 关键词（标识 / 名称）。
   * 统计列走相关子查询，避免把上万个单位的人员明细拉回内存。
   */
  async function listUnits(query = {}) {
    const { page, size, offset } = pageOf(query);
    const kw = likeOf(query.q);
    const where = `(?=1 OR f.flag LIKE ? ESCAPE '!' OR f.name LIKE ? ESCAPE '!')`;
    const totalRow = await db.prepare(`SELECT COUNT(*) AS c FROM duty_flags f WHERE ${where}`)
      .get(kw.any, kw.pattern, kw.pattern);
    const rows = await db.prepare(`
      SELECT f.flag, f.name, f.default_group, f.enabled, f.created_at,
        (SELECT COUNT(*) FROM duty_groups g WHERE g.flag=f.flag) AS seat_count,
        (SELECT COUNT(*) FROM duty_members m JOIN duty_groups g2 ON g2.id=m.group_id WHERE g2.flag=f.flag) AS agent_count,
        (SELECT COUNT(*) FROM duty_members m JOIN duty_groups g3 ON g3.id=m.group_id WHERE g3.flag=f.flag AND m.on_duty=1) AS on_duty_count,
        (SELECT COUNT(*) FROM duty_callers c WHERE c.flag=f.flag) AS device_count
      FROM duty_flags f
      WHERE ${where}
      ORDER BY f.flag
      LIMIT ? OFFSET ?
    `).all(kw.any, kw.pattern, kw.pattern, size, offset);
    return {
      units: rows.map((r) => ({
        flag: r.flag,
        name: r.name || r.flag,
        defaultSeat: r.default_group || 'default',
        enabled: Boolean(r.enabled),
        seats: Number(r.seat_count || 0),
        agents: Number(r.agent_count || 0),
        onDuty: Number(r.on_duty_count || 0),
        devices: Number(r.device_count || 0),
        createdAt: r.created_at,
      })),
      total: Number(totalRow?.c || 0),
      page, size, pages: Math.max(1, Math.ceil(Number(totalRow?.c || 0) / size)),
    };
  }

  /** 单个服务单位 + 它的坐席（每个坐席带人数/在岗/在线） */
  async function getUnit(flag) {
    const f = await db.prepare('SELECT * FROM duty_flags WHERE flag=?').get(String(flag || '').trim());
    if (!f) throw Object.assign(new Error('服务单位不存在'), { code: 'NO_UNIT' });
    const seats = await db.prepare(`
      SELECT g.id, g.name, g.priority,
        (SELECT COUNT(*) FROM duty_members m WHERE m.group_id=g.id) AS agent_count,
        (SELECT COUNT(*) FROM duty_members m WHERE m.group_id=g.id AND m.on_duty=1) AS on_duty_count
      FROM duty_groups g WHERE g.flag=? ORDER BY g.priority DESC, g.name
    `).all(f.flag);
    const detail = [];
    for (const s of seats) {
      const agents = await db.prepare('SELECT user_id FROM duty_members WHERE group_id=? AND on_duty=1').all(s.id);
      detail.push({
        id: s.id,
        name: s.name,
        priority: Number(s.priority || 0),
        agents: Number(s.agent_count || 0),
        onDuty: Number(s.on_duty_count || 0),
        // 在线人数只对本单位的坐席算（每单位人数有限，不会放大到全库）
        online: agents.filter((a) => isOnline(a.user_id)).length,
        isDefault: s.name === (f.default_group || 'default'),
      });
    }
    const devices = await db.prepare('SELECT COUNT(*) AS c FROM duty_callers WHERE flag=?').get(f.flag);
    return {
      flag: f.flag,
      name: f.name || f.flag,
      defaultSeat: f.default_group || 'default',
      enabled: Boolean(f.enabled),
      seats: detail,
      deviceCount: Number(devices?.c || 0),
    };
  }

  async function saveUnit(body = {}) {
    const flag = String(body.flag || body.unit || '').trim();
    const name = String(body.name || flag).trim().slice(0, 40);
    const defaultSeat = String(body.defaultSeat || body.defaultGroup || 'default').trim();
    const enabled = body.enabled === false ? 0 : 1;
    if (!FLAG_RE.test(flag)) throw Object.assign(new Error('服务标志格式不合法（字母数字开头，可含 _ -）'), { code: 'BAD_FLAG' });
    if (!GROUP_RE.test(defaultSeat)) throw Object.assign(new Error('默认坐席格式不合法'), { code: 'BAD_SEAT' });
    await db.prepare(`
      INSERT INTO duty_flags(flag,name,default_group,enabled,created_at) VALUES(?,?,?,?,?)
      ON CONFLICT(flag) DO UPDATE SET name=excluded.name, default_group=excluded.default_group, enabled=excluded.enabled
    `).run(flag, name, defaultSeat, enabled, Date.now());
    await db.prepare('INSERT OR IGNORE INTO duty_groups(flag,name,priority) VALUES(?,?,0)').run(flag, defaultSeat);
    return { ok: true, flag };
  }

  async function removeUnit(flag) {
    const key = String(flag || '').trim();
    if (!key) throw Object.assign(new Error('缺少服务标志'), { code: 'BAD_FLAG' });
    // 只允许删除空单位，避免误删把上千坐席/人员一并丢掉
    const g = await db.prepare('SELECT COUNT(*) AS c FROM duty_groups WHERE flag=?').get(key);
    if (Number(g?.c || 0) > 0) {
      throw Object.assign(new Error('该服务单位下还有坐席，请先清理坐席与人员'), { code: 'UNIT_NOT_EMPTY' });
    }
    await db.prepare('DELETE FROM duty_flags WHERE flag=?').run(key);
    await db.prepare('DELETE FROM duty_callers WHERE flag=?').run(key);
    return { ok: true };
  }

  // ---------------------------------------------------------------- 坐席与客服人员

  async function saveSeat(body = {}) {
    const flag = String(body.unit || body.flag || '').trim();
    const name = String(body.seat || body.name || '').trim();
    const priority = Number(body.priority) || 0;
    if (!FLAG_RE.test(flag) || !GROUP_RE.test(name)) {
      throw Object.assign(new Error('服务标志或坐席名格式不合法'), { code: 'BAD_INPUT' });
    }
    const exists = await db.prepare('SELECT 1 AS x FROM duty_flags WHERE flag=?').get(flag);
    if (!exists) throw Object.assign(new Error('服务单位不存在'), { code: 'NO_UNIT' });
    await db.prepare(`
      INSERT INTO duty_groups(flag,name,priority) VALUES(?,?,?)
      ON CONFLICT(flag,name) DO UPDATE SET priority=excluded.priority
    `).run(flag, name, priority);
    return { ok: true };
  }

  /** 删除坐席（连同坐席内人员关系；有设备的坐席不允许删，避免路由悬空） */
  async function removeSeat(body = {}) {
    const flag = String(body.unit || body.flag || '').trim();
    const name = String(body.seat || body.name || '').trim();
    const g = await db.prepare('SELECT id FROM duty_groups WHERE flag=? AND name=?').get(flag, name);
    if (!g) throw Object.assign(new Error('坐席不存在'), { code: 'NO_SEAT' });
    const f = await db.prepare('SELECT default_group FROM duty_flags WHERE flag=?').get(flag);
    if (f && f.default_group === name) {
      throw Object.assign(new Error('默认坐席不能删除，请先把默认坐席改到别的坐席'), { code: 'DEFAULT_SEAT' });
    }
    const used = await db.prepare('SELECT COUNT(*) AS c FROM duty_callers WHERE flag=? AND group_name=?').get(flag, name);
    if (Number(used?.c || 0) > 0) {
      throw Object.assign(new Error('该坐席还绑定着网关设备，请先解绑'), { code: 'SEAT_IN_USE' });
    }
    await db.prepare('DELETE FROM duty_members WHERE group_id=?').run(g.id);
    await db.prepare('DELETE FROM duty_groups WHERE id=?').run(g.id);
    return { ok: true };
  }

  /** 坐席内客服人员（分页 + 关键词），在线状态只算当前页 */
  async function listSeatAgents(query = {}) {
    const flag = String(query.unit || query.flag || '').trim();
    const seat = String(query.seat || '').trim();
    const { page, size, offset } = pageOf(query);
    const kw = likeOf(query.q);
    if (!flag) throw Object.assign(new Error('缺少服务标志'), { code: 'BAD_FLAG' });
    const g = await db.prepare('SELECT id,name FROM duty_groups WHERE flag=? AND name=?').get(flag, seat || 'default');
    if (!g) throw Object.assign(new Error('坐席不存在'), { code: 'NO_SEAT' });
    const where = `dm.group_id=? AND (?=1 OR u.phone LIKE ? ESCAPE '!' OR u.email LIKE ? ESCAPE '!' OR u.name LIKE ? ESCAPE '!')`;
    const total = await db.prepare(`
      SELECT COUNT(*) AS c FROM duty_members dm LEFT JOIN users u ON u.id=dm.user_id WHERE ${where}
    `).get(g.id, kw.any, kw.pattern, kw.pattern, kw.pattern);
    const rows = await db.prepare(`
      SELECT dm.id, dm.user_id, dm.on_duty, dm.priority, dm.last_assigned_at,
             u.name, u.phone, u.email
      FROM duty_members dm LEFT JOIN users u ON u.id=dm.user_id
      WHERE ${where}
      ORDER BY dm.priority DESC, dm.id
      LIMIT ? OFFSET ?
    `).all(g.id, kw.any, kw.pattern, kw.pattern, kw.pattern, size, offset);
    return {
      unit: flag, seat: g.name,
      agents: rows.map((r) => ({
        id: r.id,
        userId: r.user_id,
        name: r.name || r.phone || r.email || `#${r.user_id}`,
        phone: r.phone || '',
        email: r.email || '',
        onDuty: Boolean(r.on_duty),
        online: isOnline(r.user_id),
        priority: Number(r.priority || 0),
        lastAssignedAt: Number(r.last_assigned_at || 0),
      })),
      total: Number(total?.c || 0), page, size, pages: Math.max(1, Math.ceil(Number(total?.c || 0) / size)),
    };
  }

  async function addAgent(body = {}) {
    const flag = String(body.unit || body.flag || '').trim();
    const seat = String(body.seat || body.group || '').trim();
    const userId = Number(body.userId);
    if (!FLAG_RE.test(flag) || !GROUP_RE.test(seat) || !userId) {
      throw Object.assign(new Error('参数不合法'), { code: 'BAD_INPUT' });
    }
    const g = await db.prepare('SELECT id FROM duty_groups WHERE flag=? AND name=?').get(flag, seat);
    if (!g) throw Object.assign(new Error('坐席不存在'), { code: 'NO_SEAT' });
    const u = await findUserById(db, userId);
    if (!u || u.isGateway || (await isGatewayUser(db, userId))) {
      throw Object.assign(new Error('网关设备不能作为客服人员'), { code: 'BAD_AGENT' });
    }
    await db.prepare(`
      INSERT OR IGNORE INTO duty_members(group_id,user_id,on_duty,priority,last_assigned_at) VALUES(?,?,1,?,0)
    `).run(g.id, userId, Number(body.priority) || 0);
    return { ok: true };
  }

  async function removeAgent(body = {}) {
    const flag = String(body.unit || body.flag || '').trim();
    const seat = String(body.seat || body.group || '').trim();
    const userId = Number(body.userId);
    await db.prepare(`
      DELETE FROM duty_members WHERE user_id=? AND group_id IN
      (SELECT id FROM duty_groups WHERE flag=? AND name=?)
    `).run(userId, flag, seat);
    return { ok: true };
  }

  // ---------------------------------------------------------------- 设备绑定（被服务账号）

  /**
   * 服务单位下的网关设备（分页 + 关键词）。
   * 这张表同时是「呼进来落到哪个坐席」的路由表：group_name 即该设备的目标坐席。
   */
  async function listDevices(query = {}) {
    const { page, size, offset } = pageOf(query);
    const kw = likeOf(query.q);
    const flag = String(query.unit || query.flag || '').trim();
    const where = `(?='' OR c.flag=?) AND (?=1 OR c.caller_account LIKE ? ESCAPE '!' OR u.name LIKE ? ESCAPE '!')`;
    const total = await db.prepare(`
      SELECT COUNT(*) AS c FROM duty_callers c LEFT JOIN users u ON u.id=c.device_user_id WHERE ${where}
    `).get(flag, flag, kw.any, kw.pattern, kw.pattern);
    const rows = await db.prepare(`
      SELECT c.id, c.flag, c.caller_account, c.group_name, c.device_user_id,
             u.name, u.phone
      FROM duty_callers c LEFT JOIN users u ON u.id=c.device_user_id
      WHERE ${where}
      ORDER BY c.flag, c.caller_account
      LIMIT ? OFFSET ?
    `).all(flag, flag, kw.any, kw.pattern, kw.pattern, size, offset);
    return {
      devices: rows.map((r) => ({
        id: r.id,
        unit: r.flag,
        account: r.caller_account,
        seat: r.group_name,
        name: r.name || '',
        userId: Number(r.device_user_id || 0),
      })),
      total: Number(total?.c || 0), page, size, pages: Math.max(1, Math.ceil(Number(total?.c || 0) / size)),
    };
  }

  /**
   * 绑定网关设备到服务单位 + 坐席。
   * 认证后的设备身份由服务端自己解析（账号必须是 is_gateway），不接受前端指定身份。
   */
  async function bindDevice(body = {}) {
    const flag = String(body.unit || body.flag || '').trim();
    const account = String(body.account || '').trim();
    const seat = String(body.seat || body.group || '').trim() || 'default';
    if (!FLAG_RE.test(flag) || !ACCOUNT_RE.test(account) || !GROUP_RE.test(seat)) {
      throw Object.assign(new Error('参数不合法'), { code: 'BAD_INPUT' });
    }
    const f = await db.prepare('SELECT default_group FROM duty_flags WHERE flag=?').get(flag);
    if (!f) throw Object.assign(new Error('服务单位不存在'), { code: 'NO_UNIT' });
    const g = await db.prepare('SELECT id FROM duty_groups WHERE flag=? AND name=?').get(flag, seat);
    if (!g) throw Object.assign(new Error('坐席不存在'), { code: 'NO_SEAT' });
    const u = await findUserByAccount(db, account);
    if (!u) throw Object.assign(new Error('该网关账号尚未登记（需先以 gateway:true 接入一次）'), { code: 'NO_DEVICE' });
    if (!u.isGateway) throw Object.assign(new Error('该账号不是网关设备账号'), { code: 'BAD_DEVICE' });
    await db.prepare(`
      INSERT INTO duty_callers(flag,caller_account,group_name,device_user_id) VALUES(?,?,?,?)
      ON CONFLICT(flag,caller_account) DO UPDATE SET group_name=excluded.group_name, device_user_id=excluded.device_user_id
    `).run(flag, account, seat, u.id);
    return { ok: true };
  }

  async function unbindDevice(body = {}) {
    const flag = String(body.unit || body.flag || '').trim();
    const account = String(body.account || '').trim();
    await db.prepare('DELETE FROM duty_callers WHERE flag=? AND caller_account=?').run(flag, account);
    return { ok: true };
  }

  // ---------------------------------------------------------------- 正向路由（网关 → 客服）

  /** 找出该设备在该单位下要落的坐席：设备绑定优先，否则用单位默认坐席 */
  async function resolveSeat(flag, caller) {
    const f = await db.prepare('SELECT * FROM duty_flags WHERE flag=?').get(flag);
    if (!f) return { unit: null, seat: null };
    const accounts = [caller?.phone, caller?.email, caller?.id ? String(caller.id) : ''].filter(Boolean);
    for (const acc of accounts) {
      const rule = await db.prepare('SELECT group_name FROM duty_callers WHERE flag=? AND caller_account=?')
        .get(flag, acc);
      if (rule) return { unit: f, seat: rule.group_name };
    }
    return { unit: f, seat: f.default_group || 'default' };
  }

  /** 该坐席内在岗的人员（按优先级 + 最久未接） */
  async function seatAgentsOnDuty(flag, seat) {
    return db.prepare(`
      SELECT dm.user_id, u.name AS user_name, dm.priority, dm.last_assigned_at
      FROM duty_members dm
      JOIN duty_groups dg ON dg.id=dm.group_id
      LEFT JOIN users u ON u.id=dm.user_id
      WHERE dg.flag=? AND dg.name=? AND dm.on_duty=1
      ORDER BY dm.priority DESC, dm.last_assigned_at ASC, dm.id ASC
    `).all(flag, seat);
  }

  /**
   * 呼叫前预检：只回答「现在有没有人能接」，不发起呼叫、不写库。
   * 换票接口必须先用它，否则网关会一直停在「呼叫中」——因为呼叫被服务端静默拒绝了。
   */
  async function precheck({ flag, callerAccount }) {
    const flagName = String(flag || 'duty').trim();
    if (!FLAG_RE.test(flagName)) {
      return { ok: false, code: 'BAD_FLAG', message: '服务标志不合法', unit: null, seat: null };
    }
    const caller = callerAccount ? await findUserByAccount(db, String(callerAccount).trim()) : null;
    const { unit, seat } = await resolveSeat(flagName, caller);
    if (!unit) {
      return { ok: false, code: 'NO_UNIT', message: `服务单位 ${flagName} 不存在`, unit: null, seat: null };
    }
    if (!unit.enabled) {
      return {
        ok: false, code: 'UNIT_DISABLED',
        message: `服务单位「${unit.name || unit.flag}」已停用`, unit, seat,
      };
    }
    const rows = await seatAgentsOnDuty(flagName, seat);
    const online = rows.filter((r) => isOnline(r.user_id));
    const base = {
      unit: { flag: unit.flag, name: unit.name || unit.flag },
      seat,
      onDutyCount: rows.length,
      onlineCount: online.length,
    };
    if (!online.length) {
      return {
        ...base,
        ok: false,
        code: 'NO_ONLINE_AGENT',
        message: rows.length
          ? `坐席「${seat}」有 ${rows.length} 人值班但都不在线，暂时无人接听`
          : `坐席「${seat}」当前没有人在岗，无人接听`,
      };
    }
    return { ...base, ok: true };
  }

  /**
   * 路由：查找该标志下在线且在岗的账号（按设备绑定选择坐席），全部同时振铃。
   * 返回客户端对象供信令层直接复用 1:1 呼叫状态机（多接听者由首个 accept 胜出）。
   */
  async function resolveTargets({ flag, callerUserId, callerAccount }) {
    const flagName = FLAG_RE.test(String(flag || '')) ? String(flag) : 'duty';
    const caller = callerUserId
      ? await findUserById(db, callerUserId)
      : (callerAccount ? await findUserByAccount(db, String(callerAccount)) : null);
    const { unit, seat } = await resolveSeat(flagName, caller);
    if (!unit || !unit.enabled) {
      return { ok: false, code: unit ? 'UNIT_DISABLED' : 'NO_UNIT', targets: [], group: seat };
    }
    const groupName = seat || unit.default_group || 'default';

    const targets = [];
    const marked = new Set();
    const now = Date.now();
    const onDuty = await seatAgentsOnDuty(flagName, groupName);
    for (const row of onDuty) {
      const clients = idleClients(row.user_id);
      if (!clients.length) continue;
      for (const client of clients) {
        targets.push({
          client,
          userId: Number(row.user_id),
          name: row.user_name || String(row.user_id),
          groupName,
        });
      }
      if (!marked.has(row.user_id)) {
        marked.add(row.user_id);
        await db.prepare('UPDATE duty_members SET last_assigned_at=? WHERE user_id=? AND group_id IN (SELECT id FROM duty_groups WHERE flag=? AND name=?)')
          .run(now, row.user_id, flagName, groupName);
      }
    }
    if (!targets.length) {
      // 文案要和 precheck 一致：区分「没人值班」和「有人值班但都不在线」，
      // 网关大屏直接展示这句话，含糊的说法会让人以为是设备坏了。
      return {
        ok: false,
        code: 'NO_ONLINE_AGENT',
        targets: [],
        group: groupName,
        message: onDuty.length
          ? `坐席「${groupName}」有 ${onDuty.length} 人值班但都不在线，暂时无人接听`
          : `坐席「${groupName}」当前没有人在岗，无人接听`,
      };
    }
    onLog(`[客服] ${caller?.name || caller?.phone || callerUserId} 呼叫 ${flagName} → 坐席 ${groupName}（${marked.size} 人振铃）`);
    return { ok: true, targets, group: groupName, flag: flagName, unit };
  }

  // ---------------------------------------------------------------- 反向路由（客服 → 网关）

  /**
   * 我可以呼叫的网关设备：**只限我所在坐席绑定的设备**。
   *
   * 为什么不是「本单位」：同一个单位下有多个坐席（消防值守 / 安防值守 / 夜间值守…），
   * 各自服务不同的网关。按单位放行等于让 A 坐席能呼 B 坐席管辖的设备，越权。
   * 设备的归属是 duty_callers 上的 (flag, group_name)，所以范围就是「我的 (单位, 坐席) 对」。
   *
   * 范围由服务端按会话里的 userId 计算，前端传什么账号都不影响权限。
   */
  async function callableDevices(userId, query = {}) {
    const pairs = await mySeatPairs(userId);
    const { page, size, offset } = pageOf(query);
    const kw = likeOf(query.q);
    if (!pairs.length) {
      return { devices: [], units: [], total: 0, page, size, pages: 1, scoped: false };
    }
    const where = `${seatScopeSql('c', pairs)} AND (?=1 OR c.caller_account LIKE ? ESCAPE '!' OR u.name LIKE ? ESCAPE '!')`;
    const args = [...pairs.flat(), kw.any, kw.pattern, kw.pattern];
    const total = await db.prepare(`
      SELECT COUNT(*) AS c FROM duty_callers c LEFT JOIN users u ON u.id=c.device_user_id WHERE ${where}
    `).get(...args);
    const rows = await db.prepare(`
      SELECT c.id, c.flag, c.caller_account, c.group_name, u.name, f.name AS unit_name
      FROM duty_callers c
      LEFT JOIN users u ON u.id=c.device_user_id
      LEFT JOIN duty_flags f ON f.flag=c.flag
      WHERE ${where}
      ORDER BY c.flag, c.caller_account
      LIMIT ? OFFSET ?
    `).all(...args, size, offset);
    const flags = [...new Set(pairs.map((p) => p[0]))];
    const flagList = flags.map(() => '?').join(',');
    const units = await db.prepare(`
      SELECT f.flag, f.name FROM duty_flags f WHERE f.flag IN (${flagList}) ORDER BY f.flag
    `).all(...flags);
    return {
      devices: rows.map((r) => ({
        id: r.id, unit: r.flag, unitName: r.unit_name || r.flag,
        account: r.caller_account, seat: r.group_name, name: r.name || '',
      })),
      units: units.map((u) => ({ flag: u.flag, name: u.name || u.flag })),
      total: Number(total?.c || 0), page, size, pages: Math.max(1, Math.ceil(Number(total?.c || 0) / size)),
      scoped: true,
    };
  }

  /**
   * 校验「我能不能呼叫这台网关」。
   * 三条硬约束：目标必须是网关设备、设备必须绑在我的**某个坐席**上、我的坐席所属单位必须启用。
   *
   * 注意是坐席级不是单位级：同单位多个坐席各自管辖不同设备，按单位放行就是越权。
   */
  async function assertCallScope(userId, account) {
    const acc = String(account || '').trim();
    if (!acc) throw Object.assign(new Error('缺少被叫网关编号'), { code: 'BAD_ACCOUNT' });
    const target = await findUserByAccount(db, acc);
    if (!target || !target.isGateway) {
      throw Object.assign(new Error('被叫不是网关设备'), { code: 'NO_DEVICE' });
    }
    const pairs = await mySeatPairs(userId);
    if (!pairs.length) {
      throw Object.assign(new Error('你还没有被安排到坐席，无法呼叫网关'), { code: 'NO_SEAT' });
    }
    const row = await db.prepare(`
      SELECT flag, group_name FROM duty_callers
      WHERE caller_account=? AND ${seatScopeSql('', pairs)}
    `).get(acc, ...pairs.flat());
    if (!row) {
      throw Object.assign(new Error('该网关不在你所在坐席的服务范围内'), { code: 'OUT_OF_SCOPE' });
    }
    return { target, unit: row.flag, seat: row.group_name };
  }

  return {
    provisionGateway, issueTicket, exchangeTicket, seedDefaults, listConfig, isAdmin, listUsers, listGateways,
    mySeats, mySeatPairs, setMyDuty,
    listUnits, getUnit, saveUnit, removeUnit,
    saveSeat, removeSeat, listSeatAgents, addAgent, removeAgent,
    listDevices, bindDevice, unbindDevice,
    resolveSeat, precheck, resolveTargets,
    callableDevices, assertCallScope,
    TICKET_TTL,
  };
}

module.exports = { createDutyService, safeEqual, pageOf, likeOf };
