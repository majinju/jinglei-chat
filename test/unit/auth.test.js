'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const { createDb, migrate, closeDb, getPasswordHash } = require('../../lib/db');
const { createAuthService, AuthError } = require('../../lib/services/auth');

function setup(t, opts = {}) {
  const db = createDb({ dataDir: ':memory:' });
  t.after(async () => closeDb(db));
  migrate(db);
  const sent = [];
  const mailer = {
    sendCode: async (to, code) => { sent.push({ to, code }); return { messageId: 'm' }; },
  };
  const auth = createAuthService({ db, mailer, now: opts.now || (() => Date.now()) });
  return { db, auth, sent };
}

test('auth: sendCode 生成6位码并发信，60s 内不可重发', async (t) => {
  const { auth, sent } = setup(t);
  const r = await auth.sendCode('a@example.com');
  assert.equal(r.ok, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].code, /^\d{6}$/);
  await assert.rejects(() => auth.sendCode('a@example.com'), (e) => e instanceof AuthError && e.code === 'TOO_SOON');
});

test('auth: register 验证码正确→建号；错误验证码被拒', async (t) => {
  const { db, auth, sent } = setup(t);
  await auth.sendCode('a@example.com');
  const code = sent[0].code;
  await assert.rejects(
    async () => auth.register({ phone: '13800000001', email: 'a@example.com', name: '张三', password: 'pass1234', code: '000000' }),
    (e) => e.code === 'BAD_CODE',
  );
  const user = await auth.register({ phone: '13800000001', email: 'a@example.com', name: '张三', password: 'pass1234', code });
  assert.equal(user.phone, '13800000001');
  assert.equal(user.name, '张三');
  assert.equal(user.password_hash, undefined);
  assert.match(await getPasswordHash(db, '13800000001'), /^\$2/);
});

test('auth: register 重复账号被拒', async (t) => {
  let clock = 5_000_000;
  const { auth, sent } = setup(t, { now: () => clock });
  await auth.sendCode('a@example.com');
  await auth.register({ phone: '13800000001', email: 'a@example.com', name: 'A', password: 'pass1234', code: sent[0].code });
  clock += 120_000; // 前进 2 分钟，绕过 60s 发送间隔
  await auth.sendCode('a@example.com');
  await assert.rejects(
    async () => auth.register({ phone: '13800000009', email: 'a@example.com', name: 'B', password: 'pass1234', code: sent[1].code }),
    (e) => e.code === 'DUP',
  );
});

test('auth: login 手机号与邮箱都能登录，密码错误被拒', async (t) => {
  const { auth, sent } = setup(t);
  await auth.sendCode('a@example.com');
  await auth.register({ phone: '13800000001', email: 'a@example.com', name: 'A', password: 'pass1234', code: sent[0].code });
  const byPhone = await auth.login({ account: '13800000001', password: 'pass1234' });
  const byEmail = await auth.login({ account: 'a@example.com', password: 'pass1234' });
  assert.equal(byPhone.id, byEmail.id);
  await assert.rejects(() => auth.login({ account: 'a@example.com', password: 'wrong' }), (e) => e.code === 'BAD_CREDENTIALS');
  await assert.rejects(() => auth.login({ account: 'nobody', password: 'x' }), (e) => e.code === 'BAD_CREDENTIALS');
});

test('auth: 会话签发/解析/撤销，过期失效', async (t) => {
  let clock = 1_000_000;
  const { auth } = setup(t, { now: () => clock });
  const token = await auth.issueSession(42);
  assert.equal(typeof token, 'string');
  assert.ok(token.length >= 32);
  assert.equal(await auth.resolveSession(token), 42);
  clock += 24 * 3600_000 + 1;
  assert.equal(await auth.resolveSession(token), undefined);
  const t2 = await auth.issueSession(43);
  assert.equal(await auth.resolveSession(t2), 43);
  await auth.revokeSession(t2);
  assert.equal(await auth.resolveSession(t2), undefined);
});

test('auth: 演示模式 sendCode 返回 devCode 供页面显示', async (t) => {
  const db = createDb({ dataDir: ':memory:' });
  migrate(db);
  const mailer = { sendCode: async () => ({ skipped: true }) };
  const auth = createAuthService({ db, mailer, demo: true });
  const r = await auth.sendCode('dev@example.com');
  assert.equal(r.ok, true);
  assert.match(r.devCode, /^\d{6}$/);
  await closeDb(db);
});

test('auth: 忘记密码——未注册邮箱被拒，注册邮箱可收重置码', async (t) => {
  let clock = 3_000_000;
  const { auth, sent } = setup(t, { now: () => clock });
  await auth.sendCode('b@example.com');
  const u = await auth.register({ phone: '13800000002', email: 'b@example.com', name: 'B', password: 'pass1234', code: sent[0].code });
  assert.equal(u.email, 'b@example.com');

  // 未注册邮箱请求重置 → NO_USER
  await assert.rejects(() => auth.requestPasswordReset('nobody@example.com'), (e) => e.code === 'NO_USER');
  // 60s 限频对重置流程同样生效
  clock += 10_000;
  await assert.rejects(() => auth.requestPasswordReset('b@example.com'), (e) => e.code === 'TOO_SOON');
  // 过了限频窗口 → 发送重置码
  clock += 120_000;
  const r = await auth.requestPasswordReset('b@example.com');
  assert.equal(r.ok, true);
  assert.match(sent[sent.length - 1].code, /^\d{6}$/);
});

test('auth: 重置密码——新密码生效、旧密码失效、会话全部吊销', async (t) => {
  let clock = 10_000_000;
  const { auth, sent } = setup(t, { now: () => clock });
  await auth.sendCode('c@example.com');
  const user = await auth.register({ phone: '13800000003', email: 'c@example.com', name: 'C', password: 'oldpass1', code: sent[0].code });

  const oldToken = await auth.issueSession(user.id);
  assert.equal(await auth.resolveSession(oldToken), user.id);

  clock += 120_000; // 绕过 60s 限频
  const r = await auth.requestPasswordReset('c@example.com');
  const resetCode = sent[sent.length - 1].code;
  assert.equal(r.ok, true);

  // 错误验证码被拒
  await assert.rejects(
    async () => auth.resetPassword({ email: 'c@example.com', code: '000000', password: 'newpass99' }),
    (e) => e.code === 'BAD_CODE',
  );
  // 弱密码被拒
  await assert.rejects(
    async () => auth.resetPassword({ email: 'c@example.com', code: resetCode, password: '123' }),
    (e) => e.code === 'WEAK_PASSWORD',
  );
  // 正确重置
  const out = await auth.resetPassword({ email: 'c@example.com', code: resetCode, password: 'newpass99' });
  assert.equal(out.ok, true);

  // 新密码可登录、旧密码失效
  const relogin = await auth.login({ account: 'c@example.com', password: 'newpass99' });
  assert.equal(relogin.id, user.id);
  await assert.rejects(() => auth.login({ account: 'c@example.com', password: 'oldpass1' }), (e) => e.code === 'BAD_CREDENTIALS');
  // 全部会话已吊销
  assert.equal(await auth.resolveSession(oldToken), undefined);
});
