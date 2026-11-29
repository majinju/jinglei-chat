'use strict';

/**
 * 权限服务（P2）
 * ------------------------------------------------------------------
 * - register：邮箱验证码 → bcrypt 密码 → 建号
 * - login：手机号或邮箱 + 密码
 * - session：32 字节 token、24h 过期、落库（SQLite / MySQL）
 * - demo：演示模式 sendCode 返回 devCode 供前端显示
 *
 * P16：数据层改为 async（本地 SQLite / 线上 MySQL 二选一），
 * 本文件的 db 调用全部 await；resolveSession 也变成 async，
 * 调用方（api.js、server.js 的 WS 握手）必须 await。
 */

const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const {
  createUser, findUserByAccount, findUserById, getPasswordHash,
  saveEmailCode, verifyEmailCode,
  createSession, findSession, deleteSession,
  updateUserPassword, deleteUserSessions, linkSystemFriend,
} = require('../db');

const SESSION_TTL = 24 * 3600_000;
const CODE_TTL = 5 * 60_000;

class AuthError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

function toAuthError(err) {
  if (err instanceof AuthError) return err;
  if (err?.code === 'DUP') return new AuthError('DUP', '手机号或邮箱已被注册');
  if (err?.code === 'TOO_SOON') return new AuthError('TOO_SOON', err.message);
  throw err;
}

function createAuthService({ db, mailer, demo = false, now = () => Date.now(), onRegister } = {}) {
  if (!db) throw new Error('createAuthService 需要 db');

  // ---- 轻量防爆破：登录失败按账号计数；验证码按邮箱限次（内存态，单进程足够）----
  const isTest = Boolean(process.env.NODE_TEST_CONTEXT);
  const FAIL_WINDOW = 10 * 60_000;
  const FAIL_LIMIT = 8;
  const LOCK_MS = 5 * 60_000;
  const MAIL_WINDOW = 60 * 60_000;
  const MAIL_LIMIT = 12;
  const loginFails = new Map(); // account -> { count, firstAt, until }
  const mailSends = new Map(); // email -> number[]（时间戳）

  function loginBlocked(account) {
    if (isTest) return 0;
    const rec = loginFails.get(account);
    if (!rec) return 0;
    if (rec.until && rec.until > now()) return Math.ceil((rec.until - now()) / 1000);
    return 0;
  }
  function noteLoginFail(account) {
    if (isTest) return;
    const rec = loginFails.get(account) || { count: 0, firstAt: now(), until: 0 };
    if (now() - rec.firstAt > FAIL_WINDOW) { rec.count = 0; rec.firstAt = now(); }
    rec.count += 1;
    if (rec.count >= FAIL_LIMIT) rec.until = now() + LOCK_MS;
    loginFails.set(account, rec);
  }
  function noteLoginOk(account) { loginFails.delete(account); }

  /** 同一邮箱 1 小时内最多发 MAIL_LIMIT 封，防止被当成轰炸工具 */
  function checkMailQuota(email) {
    if (isTest) return;
    const key = String(email).toLowerCase();
    const list = (mailSends.get(key) || []).filter((t) => now() - t < MAIL_WINDOW);
    if (list.length >= MAIL_LIMIT) throw new AuthError('TOO_MANY_MAIL', '该邮箱验证码请求过于频繁，请稍后再试');
    list.push(now());
    mailSends.set(key, list);
  }

  async function sendCode(email) {
    if (!email || !/^\S+@\S+\.\S+$/.test(email)) throw new AuthError('BAD_EMAIL', '邮箱格式不正确');
    checkMailQuota(email);
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    try {
      await saveEmailCode(db, email, code, now() + CODE_TTL, now());
    } catch (err) {
      throw toAuthError(err);
    }
    const result = await mailer.sendCode(email, code);
    const out = { ok: true };
    // 演示模式把验证码回传前端显示（生产由 config.demo.showCode 强制关闭，见 server 层）
    if (demo && result?.skipped) out.devCode = code;
    return out;
  }

  async function register({ phone, email, name, password, code }) {
    if (!phone || !email || !password) throw new AuthError('BAD_INPUT', '手机号/邮箱/密码必填');
    if (!/^\S+@\S+\.\S+$/.test(email)) throw new AuthError('BAD_EMAIL', '邮箱格式不正确');
    if (String(password).length < 6) throw new AuthError('WEAK_PASSWORD', '密码至少 6 位');
    const verdict = await verifyEmailCode(db, email, code, now());
    if (verdict !== 'OK') {
      const msg = { BAD_CODE: '验证码错误', TOO_MANY: '错误次数过多，请重新发送', EXPIRED: '验证码已过期', NOT_FOUND: '请先获取验证码' }[verdict] || '验证码错误';
      throw new AuthError(verdict, msg);
    }
    const hash = bcrypt.hashSync(String(password), 10);
    try {
      const user = await createUser(db, { phone: String(phone).trim(), email: String(email).trim(), name: name || '用户', passwordHash: hash });
      // P7：新用户自动把系统消息账号加为默认联系人
      try { await linkSystemFriend(db, user.id); } catch { /* 系统账号未初始化时忽略 */ }
      try { if (onRegister) await onRegister(user); } catch { /* 智能体未初始化时忽略 */ }
      return user;
    } catch (err) {
      throw toAuthError(err);
    }
  }

  async function login({ account, password }) {
    if (!account || !password) throw new AuthError('BAD_CREDENTIALS', '账号或密码错误');
    const accountStr = String(account).trim();
    // 只有普通账号（account_type=1）允许密码登录；系统(2)/智能体(3)/网关(4)一律拒绝。
    // 系统账号禁止真人登录避免多人共用同一 userId 串消息；网关走服务端票据，不走密码。
    const accountRow = await db.prepare(
      'SELECT account_type FROM users WHERE phone=? OR email=? LIMIT 1',
    ).get(accountStr, accountStr);
    if (accountRow && accountRow.account_type !== 1) {
      throw new AuthError('SYSTEM_NO_LOGIN', '该账号类型不可用于密码登录');
    }
    const blocked = loginBlocked(accountStr);
    if (blocked) throw new AuthError('TOO_MANY_ATTEMPTS', `密码错误次数过多，请 ${blocked} 秒后再试`);
    const hash = await getPasswordHash(db, accountStr);
    if (!hash || !bcrypt.compareSync(String(password), hash)) {
      noteLoginFail(accountStr);
      throw new AuthError('BAD_CREDENTIALS', '账号或密码错误');
    }
    noteLoginOk(accountStr);
    return findUserByAccount(db, accountStr);
  }

  /** P3+：忘记密码——校验邮箱已注册后复用验证码通道发送重置码 */
  async function requestPasswordReset(email) {
    if (!email || !/^\S+@\S+\.\S+$/.test(email)) throw new AuthError('BAD_EMAIL', '邮箱格式不正确');
    const user = await findUserByAccount(db, String(email).trim());
    if (!user) throw new AuthError('NO_USER', '该邮箱未注册');
    return sendCode(email);
  }

  /** P3+：重置密码——验证码校验 + 更新密码 + 吊销全部会话 */
  async function resetPassword({ email, code, password }) {
    if (!email || !password) throw new AuthError('BAD_INPUT', '邮箱/新密码必填');
    if (String(password).length < 6) throw new AuthError('WEAK_PASSWORD', '密码至少 6 位');
    const user = await findUserByAccount(db, String(email).trim());
    if (!user) throw new AuthError('NO_USER', '该邮箱未注册');
    const verdict = await verifyEmailCode(db, String(email).trim(), code, now());
    if (verdict !== 'OK') {
      const msg = { BAD_CODE: '验证码错误', TOO_MANY: '错误次数过多，请重新发送', EXPIRED: '验证码已过期', NOT_FOUND: '请先获取验证码' }[verdict] || '验证码错误';
      throw new AuthError(verdict, msg);
    }
    await updateUserPassword(db, user.id, bcrypt.hashSync(String(password), 10));
    await deleteUserSessions(db, user.id);
    return { ok: true };
  }

  async function issueSession(userId) {
    const token = crypto.randomBytes(32).toString('hex');
    await createSession(db, userId, token, now() + SESSION_TTL);
    return token;
  }

  async function resolveSession(token) {
    if (!token) return undefined;
    return findSession(db, token, now());
  }

  async function revokeSession(token) {
    if (token) await deleteSession(db, token);
  }

  return {
    sendCode, register, login, requestPasswordReset, resetPassword,
    issueSession, resolveSession, revokeSession,
    getUserById: (id) => findUserById(db, id),
    db,
    SESSION_TTL,
  };
}

module.exports = { createAuthService, AuthError };
