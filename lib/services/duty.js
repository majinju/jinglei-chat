'use strict';

/**
 * 值守中心服务
 * ------------------------------------------------------------------
 * - 呼叫标志（flag）：大屏按钮只知道一个标志，如 duty；网关侧不保存值守账号。
 * - 账号组（group）：一个标志下可配置多组，组内成员可上岗/下岗。
 * - 呼叫方路由（caller）：同一标志可按呼叫方账号（网关编号）指定账号组。
 * - 网关账号：由 wg.py 初始化时凭服务端令牌创建，网关浏览器用一次性票据自动登录。
 *
 * 数据层仍为 SQLite / MySQL 二选一，SQL 用 SQLite 方言由 driver 转换。
 */

const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const {
  findUserByAccount, findUserById, publicUser, linkSystemFriend,
  isGatewayUser, isAdminUser,
} = require('../db');

const TICKET_TTL = 90_000;
const FLAG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const ACCOUNT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$/;
const GROUP_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

function hashTicket(ticket) {
  return crypto.createHash('sha256').update(String(ticket)).digest('hex');
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

function createDutyService({ db, auth, config, hub, onLog = () => {} }) {
  if (!db || !auth) throw new Error('createDutyService 需要 db 与 auth');
  const secret = String(config?.duty?.provisionSecret || '');
  const gatewayPassword = String(config?.duty?.gatewayPassword || '');

  function assertToken(token) {
    if (!secret) throw Object.assign(new Error('值守中心初始化令牌未配置（DUTY_PROVISION_SECRET）'), { code: 'NO_SECRET' });
    if (!safeEqual(token, secret)) throw Object.assign(new Error('初始化令牌无效'), { code: 'BAD_TOKEN' });
  }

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
    onLog(`[值守中心] 网关账号已就绪：${id}（id=${user.id}）`);
    return publicUser(await db.prepare('SELECT * FROM users WHERE id=?').get(user.id)) || user;
  }

  /** 服务端换取一次性登录票据（只在 webth 域设置 HttpOnly Cookie） */
  async function issueTicket({ account, token, flag = 'duty' }) {
    const user = await provisionGateway({ account, token });
    const flagName = FLAG_RE.test(String(flag)) ? String(flag) : 'duty';
    const ticket = crypto.randomBytes(24).toString('hex');
    const now = Date.now();
    await db.prepare(
      'INSERT INTO duty_tickets(ticket_hash,user_id,flag,expires_at,created_at) VALUES(?,?,?,?,?)',
    ).run(hashTicket(ticket), user.id, flagName, now + TICKET_TTL, now);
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
    return { user, session, flag: row.flag, targetUserId: row.target_user_id || 0 };
  }

  /** 首次启动种子：默认 duty 标志 → default 组 → 管理员账号上岗 */
  async function seedDefaults() {
    const now = Date.now();
    await db.prepare(
      'INSERT OR IGNORE INTO duty_flags(flag,name,default_group,enabled,created_at) VALUES(?,?,?,1,?)',
    ).run('duty', '客服中心', 'default', now);
    await db.prepare(
      'INSERT OR IGNORE INTO duty_groups(flag,name,priority) VALUES(?,?,0)',
    ).run('duty', 'default');
    const admin = await db.prepare('SELECT id FROM users WHERE id=1 LIMIT 1').get();
    if (admin) {
      const group = await db.prepare("SELECT id FROM duty_groups WHERE flag='duty' AND name='default'").get();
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

  /** 管理员添加值守成员时的选人列表（排除系统账号与网关账号） */
  async function listUsers() {
    const rows = await db.prepare(
      'SELECT id,name,phone,email FROM users WHERE is_system=0 AND is_gateway=0 ORDER BY id LIMIT 500',
    ).all();
    return rows.map((r) => ({
      id: r.id, name: r.name || r.phone || r.email, phone: r.phone, email: r.email,
    }));
  }

  async function listConfig(userId) {
    const admin = await isAdmin(userId);
    const flags = await db.prepare('SELECT * FROM duty_flags ORDER BY id').all();
    const groups = await db.prepare('SELECT * FROM duty_groups ORDER BY flag,id').all();
    const members = await db.prepare(`
      SELECT dm.id, dm.group_id, dm.user_id, dm.on_duty, dm.priority, dm.last_assigned_at,
             dg.flag, dg.name AS group_name, u.name AS user_name, u.phone, u.email
      FROM duty_members dm
      JOIN duty_groups dg ON dg.id=dm.group_id
      LEFT JOIN users u ON u.id=dm.user_id
      ORDER BY dg.flag, dg.priority DESC, dm.priority DESC, dm.id
    `).all();
    const callers = admin
      ? await db.prepare('SELECT * FROM duty_callers ORDER BY flag,id').all()
      : [];
    return {
      admin,
      flags: flags.map((f) => ({ ...f, enabled: Boolean(f.enabled) })),
      groups,
      members: members.map((m) => ({ ...m, onDuty: Boolean(m.on_duty) })),
      callers,
      myDuty: members.filter((m) => Number(m.user_id) === Number(userId)).map((m) => ({
        flag: m.flag, group: m.group_name, onDuty: Boolean(m.on_duty),
      })),
    };
  }

  async function saveFlag(body) {
    const flag = String(body.flag || '').trim();
    const name = String(body.name || flag).trim().slice(0, 40);
    const defaultGroup = String(body.defaultGroup || 'default').trim();
    const enabled = body.enabled === false ? 0 : 1;
    if (!FLAG_RE.test(flag)) throw Object.assign(new Error('呼叫标志格式不合法'), { code: 'BAD_FLAG' });
    if (!GROUP_RE.test(defaultGroup)) throw Object.assign(new Error('默认组格式不合法'), { code: 'BAD_GROUP' });
    await db.prepare(`
      INSERT INTO duty_flags(flag,name,default_group,enabled,created_at) VALUES(?,?,?,?,?)
      ON CONFLICT(flag) DO UPDATE SET name=excluded.name, default_group=excluded.default_group, enabled=excluded.enabled
    `).run(flag, name, defaultGroup, enabled, Date.now());
    await db.prepare('INSERT OR IGNORE INTO duty_groups(flag,name,priority) VALUES(?,?,0)').run(flag, defaultGroup);
    return { ok: true };
  }

  async function saveGroup(body) {
    const flag = String(body.flag || '').trim();
    const name = String(body.name || '').trim();
    const priority = Number(body.priority) || 0;
    if (!FLAG_RE.test(flag) || !GROUP_RE.test(name)) throw Object.assign(new Error('标志或组名格式不合法'), { code: 'BAD_INPUT' });
    const exists = await db.prepare('SELECT 1 AS x FROM duty_flags WHERE flag=?').get(flag);
    if (!exists) throw Object.assign(new Error('呼叫标志不存在'), { code: 'NO_FLAG' });
    await db.prepare(`
      INSERT INTO duty_groups(flag,name,priority) VALUES(?,?,?)
      ON CONFLICT(flag,name) DO UPDATE SET priority=excluded.priority
    `).run(flag, name, priority);
    return { ok: true };
  }

  async function saveMember(body) {
    const flag = String(body.flag || '').trim();
    const group = String(body.group || '').trim();
    const userId = Number(body.userId);
    if (!FLAG_RE.test(flag) || !GROUP_RE.test(group) || !userId) {
      throw Object.assign(new Error('参数不合法'), { code: 'BAD_INPUT' });
    }
    const g = await db.prepare('SELECT id FROM duty_groups WHERE flag=? AND name=?').get(flag, group);
    if (!g) throw Object.assign(new Error('账号组不存在'), { code: 'NO_GROUP' });
    const u = await findUserById(db, userId);
    if (!u || u.isGateway) throw Object.assign(new Error('用户不存在或不能作为值守账号'), { code: 'NO_USER' });
    await db.prepare(`
      INSERT OR IGNORE INTO duty_members(group_id,user_id,on_duty,priority,last_assigned_at) VALUES(?,?,1,?,0)
    `).run(g.id, userId, Number(body.priority) || 0);
    return { ok: true };
  }

  async function removeMember(body) {
    const flag = String(body.flag || '').trim();
    const group = String(body.group || '').trim();
    const userId = Number(body.userId);
    await db.prepare(`
      DELETE FROM duty_members WHERE user_id=? AND group_id IN
      (SELECT id FROM duty_groups WHERE flag=? AND name=?)
    `).run(userId, flag, group);
    return { ok: true };
  }

  async function saveCaller(body) {
    const flag = String(body.flag || '').trim();
    const callerAccount = String(body.callerAccount || '').trim();
    const group = String(body.group || '').trim();
    if (!FLAG_RE.test(flag) || !ACCOUNT_RE.test(callerAccount) || !GROUP_RE.test(group)) {
      throw Object.assign(new Error('参数不合法'), { code: 'BAD_INPUT' });
    }
    const g = await db.prepare('SELECT id FROM duty_groups WHERE flag=? AND name=?').get(flag, group);
    if (!g) throw Object.assign(new Error('账号组不存在'), { code: 'NO_GROUP' });
    await db.prepare(`
      INSERT INTO duty_callers(flag,caller_account,group_name) VALUES(?,?,?)
      ON CONFLICT(flag,caller_account) DO UPDATE SET group_name=excluded.group_name
    `).run(flag, callerAccount, group);
    return { ok: true };
  }

  async function removeCaller(body) {
    await db.prepare('DELETE FROM duty_callers WHERE flag=? AND caller_account=?')
      .run(String(body.flag || '').trim(), String(body.callerAccount || '').trim());
    return { ok: true };
  }

  /** 值班员自己上岗/下岗（可指定标志，缺省对所有所在组生效） */
  async function setMyDuty(userId, body) {
    const onDuty = body.onDuty === false || body.onDuty === 0 ? 0 : 1;
    const flag = String(body.flag || '').trim();
    if (flag) {
      const res = await db.prepare(`
        UPDATE duty_members SET on_duty=? WHERE user_id=? AND group_id IN
        (SELECT id FROM duty_groups WHERE flag=?)
      `).run(onDuty, userId, flag);
      if (!res.changes) throw Object.assign(new Error('你不在该呼叫标志的值守组中'), { code: 'NO_MEMBER' });
    } else {
      const res = await db.prepare('UPDATE duty_members SET on_duty=? WHERE user_id=?').run(onDuty, userId);
      if (!res.changes) throw Object.assign(new Error('你不在任何值守组中'), { code: 'NO_MEMBER' });
    }
    onLog(`[值守中心] 用户 ${userId} ${flag || '全部标志'} ${onDuty ? '上岗' : '下岗'}`);
    return { ok: true };
  }

  /**
   * 路由：查找该标志下在线且在岗的账号（按呼叫方账号选择组），全部同时振铃。
   * 返回客户端对象供信令层直接复用 1:1 呼叫状态机（多接听者由首个 accept 胜出）。
   */
  async function resolveTargets({ flag, callerUserId }) {
    const flagName = FLAG_RE.test(String(flag || '')) ? String(flag) : 'duty';
    const f = await db.prepare('SELECT * FROM duty_flags WHERE flag=?').get(flagName);
    if (!f || !f.enabled) return { ok: false, code: 'NO_FLAG', targets: [] };

    const caller = await findUserById(db, callerUserId);
    let groupName = null;
    if (caller) {
      const accounts = [caller.phone, caller.email].filter(Boolean);
      for (const acc of accounts) {
        const rule = await db.prepare('SELECT group_name FROM duty_callers WHERE flag=? AND caller_account=?')
          .get(flagName, acc);
        if (rule) { groupName = rule.group_name; break; }
      }
    }
    if (!groupName) groupName = f.default_group;

    const rows = await db.prepare(`
      SELECT dm.user_id, u.name AS user_name, dg.name AS group_name,
             dm.priority, dm.last_assigned_at
      FROM duty_members dm
      JOIN duty_groups dg ON dg.id=dm.group_id
      LEFT JOIN users u ON u.id=dm.user_id
      WHERE dg.flag=? AND dm.on_duty=1 AND dg.name=?
      ORDER BY dm.priority DESC, dm.last_assigned_at ASC, dm.id ASC
    `).all(flagName, groupName);

    const targets = [];
    for (const row of rows) {
      const clients = hub.findAllClientsByUserId(Number(row.user_id))
        .filter((c) => c.socket && c.awake && c.state === 'idle' && !c.roomId);
      for (const client of clients) {
        targets.push({
          client,
          userId: Number(row.user_id),
          name: row.user_name || String(row.user_id),
          groupName: row.group_name,
        });
      }
    }
    if (!targets.length) return { ok: false, code: 'NO_ONLINE_AGENT', targets: [], group: groupName };

    const now = Date.now();
    const marked = new Set();
    for (const t of targets) {
      if (marked.has(t.userId)) continue;
      marked.add(t.userId);
      await db.prepare('UPDATE duty_members SET last_assigned_at=? WHERE user_id=? AND group_id IN (SELECT id FROM duty_groups WHERE flag=? AND name=?)')
        .run(now, t.userId, flagName, groupName);
    }
    onLog(`[值守中心] ${caller?.name || caller?.phone || callerUserId} 呼叫 ${flagName} → 组 ${groupName}（${marked.size} 人振铃）`);
    return { ok: true, targets, group: groupName, flag: flagName };
  }

  return {
    provisionGateway, issueTicket, exchangeTicket, seedDefaults, listConfig, isAdmin, listUsers,
    saveFlag, saveGroup, saveMember, removeMember, saveCaller, removeCaller, setMyDuty, resolveTargets,
    TICKET_TTL,
  };
}

module.exports = { createDutyService, safeEqual };
