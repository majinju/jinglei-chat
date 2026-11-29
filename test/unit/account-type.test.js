'use strict';

/**
 * users.account_type 单一字段的回归测试。
 * 1=普通账号 2=系统账号 3=智能体 4=网关账号
 * 旧列 is_system / is_gateway 只允许出现在迁移回填逻辑里，不再对外暴露。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcryptjs');
const {
  createDb, migrate, closeDb, seedAdmin, seedSystemAccount, getSystemAccount,
  createUser, publicUser, listUsersPaged, getFriendProfile, linkSystemFriend,
} = require('../../lib/db');
const { createAuthService } = require('../../lib/services/auth');
const { createDutyService } = require('../../lib/services/duty');

const ROOT = path.join(__dirname, '..', '..');
const PW = 'Aa12345678#';

async function setup(t) {
  const db = createDb({ dataDir: ':memory:' });
  t.after(() => closeDb(db));
  migrate(db);
  await seedAdmin(db, { phone: '13800000000', email: 'admin@example.com', name: '管理员', password: PW });
  await seedSystemAccount(db, {});
  const config = {
    duty: { provisionSecret: 'test-token', gatewayPassword: '' },
    auth: { seed: { phone: '13800000000', email: 'admin@example.com' } },
  };
  const auth = createAuthService({ db, mailer: { sendCode: async () => ({ ok: true }) } });
  const clients = new Map();
  const hub = {
    findAllClientsByUserId: (uid) => clients.get(Number(uid)) || [],
    sendToClient() {},
    clients,
  };
  const duty = createDutyService({ db, auth, config, hub });
  await duty.seedDefaults();
  return { db, auth, duty, config };
}

async function makeRawTicket(db, userId) {
  const ticket = crypto.randomBytes(24).toString('hex');
  const hash = crypto.createHash('sha256').update(ticket).digest('hex');
  const now = Date.now();
  await db.prepare(
    'INSERT INTO duty_tickets(ticket_hash,user_id,flag,expires_at,created_at,parent_origin) VALUES(?,?,?,?,?,?)',
  ).run(hash, userId, 'default', now + 90_000, now, '');
  return ticket;
}

test('account_type：新库 users 含 account_type、无旧列、普通账号默认 1', async (t) => {
  const db = createDb({ dataDir: ':memory:' });
  t.after(() => closeDb(db));
  migrate(db);
  const cols = db.pragma('table_info(users)').map((r) => r.name);
  assert.ok(cols.includes('account_type'), 'users 必须有 account_type');
  assert.ok(!cols.includes('is_system'), '不能保留 is_system 旧列');
  assert.ok(!cols.includes('is_gateway'), '不能保留 is_gateway 旧列');
  const u = await createUser(db, {
    phone: '13900000001', email: 'normal@example.com', name: '普通', passwordHash: 'h',
  });
  assert.equal(u.accountType, 1, '新注册用户应为普通账号');
  assert.equal(db.prepare('SELECT account_type FROM users WHERE id=?').get(u.id).account_type, 1);
});

test('account_type：老库回填 is_system=1→2 / is_gateway=1→4 后删旧列，且可重复迁移', async (t) => {
  const db = createDb({ dataDir: ':memory:' });
  t.after(() => closeDb(db));
  db.exec(`
    CREATE TABLE users(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      phone TEXT UNIQUE NOT NULL,
      email TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      verified INTEGER DEFAULT 0,
      created_at TEXT NOT NULL,
      is_system INTEGER DEFAULT 0,
      is_gateway INTEGER DEFAULT 0
    );
  `);
  const now = new Date().toISOString();
  const insert = db.prepare(
    'INSERT INTO users(phone,email,name,password_hash,verified,created_at,is_system,is_gateway) VALUES(?,?,?,?,1,?,?,?)',
  );
  insert.run('old-normal', 'n@old.test', '普通', 'h', now, 0, 0);
  insert.run('old-sys', 's@old.test', '系统', 'h', now, 1, 0);
  insert.run('old-gw', 'g@old.test', '网关', 'h', now, 0, 1);

  migrate(db);
  const cols = db.pragma('table_info(users)').map((r) => r.name);
  assert.ok(cols.includes('account_type'), '迁移后必须补出 account_type');
  assert.ok(!cols.includes('is_system'), '迁移后必须删除 is_system');
  assert.ok(!cols.includes('is_gateway'), '迁移后必须删除 is_gateway');
  const map = Object.fromEntries(
    db.prepare('SELECT phone, account_type FROM users').all().map((r) => [r.phone, r.account_type]),
  );
  assert.equal(map['old-normal'], 1);
  assert.equal(map['old-sys'], 2, 'is_system=1 必须回填为 2');
  assert.equal(map['old-gw'], 4, 'is_gateway=1 必须回填为 4');

  assert.doesNotThrow(() => migrate(db), '迁移必须可重复执行');
  assert.equal(db.prepare('SELECT account_type FROM users WHERE phone=?').get('old-sys').account_type, 2);
});

test('account_type：对外对象、分页列表与好友资料统一返回 accountType', async (t) => {
  const { db, duty } = await setup(t);
  const u = await createUser(db, {
    phone: '13900000002', email: 'u2@example.com', name: '李四', passwordHash: 'h',
  });
  const pub = publicUser(db.prepare('SELECT * FROM users WHERE id=?').get(u.id));
  assert.equal(pub.accountType, 1);
  assert.equal(pub.isGateway, undefined, '不留 isGateway 兼容镜像');
  assert.equal(pub.isSystem, undefined, '不留 isSystem 兼容镜像');

  await linkSystemFriend(db, u.id);
  const sysProfile = await getFriendProfile(db, u.id, (await getSystemAccount(db)).id);
  assert.equal(sysProfile.accountType, 2);
  assert.equal(sysProfile.isSystem, undefined);

  const gw = await duty.provisionGateway({ account: 'GW-TYPE', token: 'test-token' });
  assert.equal(gw.accountType, 4);

  const all = await listUsersPaged(db, {}, { phone: '13800000000' });
  const zhang = all.users.find((x) => x.phone === '13900000002');
  assert.equal(zhang.accountType, 1);
  assert.equal(zhang.isSystem, undefined);
  assert.equal(zhang.isGateway, undefined);
  assert.equal(all.users.find((x) => x.id === gw.id).accountType, 4);
  assert.equal(all.users.find((x) => x.accountType === 2).phone, 'system');
});

test('account_type：密码登录只允许普通账号，拒绝系统/智能体/网关', async (t) => {
  const { db, auth } = await setup(t);
  const hash = bcrypt.hashSync(PW, 10);
  const sys = await getSystemAccount(db);
  const agent = await createUser(db, {
    phone: '13900000003', email: 'agent@example.com', name: '智能体', passwordHash: hash,
  });
  db.prepare('UPDATE users SET account_type=3 WHERE id=?').run(agent.id);
  const gw = await createUser(db, {
    phone: 'GW-LOGIN', email: 'gwlogin@example.com', name: '网关', passwordHash: hash,
  });
  db.prepare('UPDATE users SET account_type=4 WHERE id=?').run(gw.id);

  for (const account of [sys.phone, agent.phone, gw.phone]) {
    await assert.rejects(
      () => auth.login({ account, password: PW }),
      /不可登录|账号/,
      `${account} 不应能用密码登录`,
    );
  }
  const normal = await createUser(db, {
    phone: '13900000004', email: 'ok@example.com', name: '真人', passwordHash: hash,
  });
  const logged = await auth.login({ account: normal.phone, password: PW });
  assert.equal(logged.accountType, 1);
});

test('account_type：票据兑换拒绝系统/智能体账号，允许网关账号', async (t) => {
  const { db, duty } = await setup(t);
  const gw = await duty.provisionGateway({ account: 'GW-EXCHANGE', token: 'test-token' });
  assert.equal(gw.accountType, 4);
  const ticket = await duty.issueTicket({
    account: 'GW-EXCHANGE', token: 'test-token', flag: 'default', standby: true,
  });
  const exchanged = await duty.exchangeTicket(ticket.ticket);
  assert.equal(exchanged.user.accountType, 4);

  const sys = await getSystemAccount(db);
  const sysTicket = await makeRawTicket(db, sys.id);
  await assert.rejects(
    () => duty.exchangeTicket(sysTicket),
    /不可登录|账号/,
    '系统账号不可兑换票据',
  );
  const agent = await createUser(db, {
    phone: '13900000005', email: 'a5@example.com', name: '智能体', passwordHash: 'h',
  });
  db.prepare('UPDATE users SET account_type=3 WHERE id=?').run(agent.id);
  const agentTicket = await makeRawTicket(db, agent.id);
  await assert.rejects(
    () => duty.exchangeTicket(agentTicket),
    /不可登录|账号/,
    '智能体不可兑换票据',
  );
});

test('account_type：网关候选与客服人员候选按 account_type 过滤', async (t) => {
  const { db, duty } = await setup(t);
  await duty.provisionGateway({ account: 'GW-CANDIDATE', token: 'test-token' });
  const gateways = await duty.listGateways({ q: '' });
  assert.ok(gateways.gateways.some((g) => g.account === 'GW-CANDIDATE'));
  assert.ok(
    gateways.gateways.every((g) => String(g.account).startsWith('GW')),
    '网关候选不能混入普通账号',
  );
  const sys = await getSystemAccount(db);
  const agent = await createUser(db, {
    phone: '13900000006', email: 'a6@example.com', name: '智能体', passwordHash: 'h',
  });
  db.prepare('UPDATE users SET account_type=3 WHERE id=?').run(agent.id);
  const agents = await duty.listUsers({ q: '' });
  const ids = new Set(agents.map((a) => a.id));
  assert.ok(!ids.has(sys.id), '系统账号不能作为客服人员候选');
  assert.ok(!ids.has(agent.id), '智能体不能作为客服人员候选');
});

test('account_type：管理员删除保护仅允许删除普通账号', async (t) => {
  const apiSrc = fs.readFileSync(path.join(ROOT, 'lib/services/api.js'), 'utf8');
  assert.ok(apiSrc.includes('account_type !== 1'), '删除保护必须基于 account_type !== 1');
  assert.ok(!/is_system|is_gateway/.test(apiSrc), 'api.js 不应残留旧列字面量');

  const { db, duty } = await setup(t);
  const protectedIds = [(await getSystemAccount(db)).id];
  const agent = await createUser(db, {
    phone: '13900000007', email: 'a7@example.com', name: '智能体', passwordHash: 'h',
  });
  db.prepare('UPDATE users SET account_type=3 WHERE id=?').run(agent.id);
  protectedIds.push(agent.id);
  protectedIds.push((await duty.provisionGateway({ account: 'GW-PROTECT', token: 'test-token' })).id);
  for (const id of protectedIds) {
    assert.notEqual(db.prepare('SELECT account_type FROM users WHERE id=?').get(id).account_type, 1);
  }
});

test('account_type：MySQL DDL 与各服务源码不再残留旧列', async (t) => {
  const { MYSQL_DDL } = require('../../lib/schema-mysql');
  assert.ok(MYSQL_DDL.includes('account_type'), 'MySQL DDL 必须有 account_type');
  assert.ok(!MYSQL_DDL.includes('is_system'), 'MySQL DDL 不能保留 is_system');
  assert.ok(!MYSQL_DDL.includes('is_gateway'), 'MySQL DDL 不能保留 is_gateway');

  const dbSrc = fs.readFileSync(path.join(ROOT, 'lib/db.js'), 'utf8');
  assert.ok(/DROP COLUMN is_system/.test(dbSrc), 'MySQL/SQLite 迁移必须删除 is_system');
  assert.ok(/DROP COLUMN is_gateway/.test(dbSrc), 'MySQL/SQLite 迁移必须删除 is_gateway');
  assert.ok(/account_type=2/.test(dbSrc), '必须回填系统账号为 2');
  assert.ok(/account_type=4/.test(dbSrc), '必须回填网关账号为 4');

  for (const file of ['lib/services/duty.js', 'lib/services/openapi.js', 'lib/services/chat.js', 'public/user-admin-ui.js']) {
    const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.ok(!/is_system|is_gateway|isSystem|isGateway/.test(src), `${file} 不应残留旧字段字面量`);
  }
  const uiSrc = fs.readFileSync(path.join(ROOT, 'public/user-admin-ui.js'), 'utf8');
  assert.ok(uiSrc.includes('accountType === 3'), '用户管理页需识别智能体');
  assert.ok(uiSrc.includes('accountType === 4'), '用户管理页需识别网关账号');
});

test('account_type：MySQL 老库回填后删旧列，旧列不存在时跳过（mock 驱动）', async (t) => {
  const { migrate } = require('../../lib/db');
  const calls = [];
  const db = {
    dialect: 'mysql',
    async exec(sql) { calls.push(String(sql)); },
    async query(sql) {
      // 旧列探测：模拟两张旧列都还在
      if (String(sql).includes('COLUMN_NAME IN')) {
        return [{ COLUMN_NAME: 'is_system' }, { COLUMN_NAME: 'is_gateway' }];
      }
      return []; // 其余补列探测一律返回「缺列」
    },
  };
  await migrate(db);
  assert.ok(calls.some((s) => s.includes('ADD COLUMN `account_type`')), 'MySQL 必须幂等补 account_type');
  assert.ok(calls.some((s) => s.includes('UPDATE users SET account_type=2 WHERE is_system=1')));
  assert.ok(calls.some((s) => s.includes('UPDATE users SET account_type=4 WHERE is_gateway=1')));
  assert.ok(calls.some((s) => s.includes('DROP COLUMN `is_system`')));
  assert.ok(calls.some((s) => s.includes('DROP COLUMN `is_gateway`')));

  // 旧列已删：重复迁移不再执行回填/删列
  const calls2 = [];
  const db2 = {
    dialect: 'mysql',
    async exec(sql) { calls2.push(String(sql)); },
    async query() { return []; },
  };
  await migrate(db2);
  assert.ok(!calls2.some((s) => s.includes('DROP COLUMN')), '旧列不存在时应直接跳过');
  assert.ok(!calls2.some((s) => s.includes('UPDATE users SET account_type=')), '旧列不存在时不应回填');
});
