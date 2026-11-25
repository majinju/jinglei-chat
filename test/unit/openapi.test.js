'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createDb, migrate, closeDb, seedAdmin, seedSystemAccount,
} = require('../../lib/db');
const { createAuthService } = require('../../lib/services/auth');
const { createDutyService } = require('../../lib/services/duty');
const { createOpenApiService } = require('../../lib/services/openapi');

const KEY = 'test-open-api-key-0123456789abcdef';

async function setup(t) {
  const db = createDb({ dataDir: ':memory:' });
  t.after(() => closeDb(db));
  migrate(db);
  await seedAdmin(db, { phone: '13800000000', email: 'admin@example.com', name: '管理员', password: 'Aa12345678#' });
  await seedSystemAccount(db, {});
  const auth = createAuthService({ db, mailer: { sendCode: async () => ({ ok: true }) } });
  const clients = new Map();
  const hub = {
    findAllClientsByUserId: (u) => clients.get(Number(u)) || [],
    apiCall: () => ({ ok: true, callId: 'c1' }),
  };
  /** 可接听的终端：预检/路由都要求「空闲 + 已唤醒 + 不在通话」 */
  const online = () => [{ socket: { send() {}, readyState: 1 }, state: 'idle', awake: true, roomId: null }];
  const duty = createDutyService({ db, auth, config: { duty: { provisionSecret: KEY }, auth: { seed: {} } }, hub });
  await duty.seedDefaults();
  const openapi = createOpenApiService({ db, auth, duty, hub, config: { duty: { provisionSecret: KEY }, auth: { seed: {} } } });
  return { db, auth, duty, openapi, hub, clients, online };
}

test('Open API：密钥校验', async (t) => {
  const { openapi } = await setup(t);
  assert.doesNotThrow(() => openapi.assertKey(KEY));
  assert.throws(() => openapi.assertKey('wrong'), (e) => e.code === 'BAD_KEY');
});

test('Open API：账号登记幂等 + 查找', async (t) => {
  const { openapi } = await setup(t);
  const a = await openapi.upsertAccount({ account: 'GW-OPEN-001', name: '测试网关', password: 'pass123456' });
  const b = await openapi.upsertAccount({ account: 'GW-OPEN-001' });
  assert.equal(a.id, b.id, '重复登记返回同一账号');
  const found = await openapi.lookupAccount('GW-OPEN-001');
  assert.equal(found.userId, a.id);
  await assert.rejects(() => openapi.lookupAccount('NOT-EXIST'), (e) => e.code === 'NO_USER');
});

test('Open API：设备账号票据可兑换为标准账号会话', async (t) => {
  const { openapi, duty, clients, online } = await setup(t);
  await openapi.upsertAccount({ account: 'AGENT-001', name: '坐席', gateway: true });
  // 签票前会做路由预检：种子管理员在 duty/default 值班，这里让他在线
  clients.set(1, online());
  const issued = await openapi.issueTicket({ account: 'AGENT-001', flag: 'default' });
  assert.match(issued.ticket, /^[a-f0-9]{48}$/);
  assert.ok(issued.webUrl.includes('ticket='));
  assert.ok(!issued.webUrl.includes('apiKey'), '票据 URL 不得携带密钥');
  const exchanged = await duty.exchangeTicket(issued.ticket);
  assert.equal(exchanged.user.phone, 'AGENT-001');
  assert.ok(exchanged.session);
  // 一次性：再次兑换失败
  await assert.rejects(() => duty.exchangeTicket(issued.ticket), (e) => e.code === 'BAD_TICKET');
});

test('Open API：按账号直呼票据带 autocallUser 参数与被叫 userId', async (t) => {
  const { openapi } = await setup(t);
  await openapi.upsertAccount({ account: 'CALLER-01', gateway: true });
  await openapi.upsertAccount({ account: 'AGENT-X' });
  const issued = await openapi.issueTicket({ account: 'CALLER-01', callTarget: 'AGENT-X', video: true });
  assert.ok(issued.webUrl.includes('autocallUser=AGENT-X'));
  assert.ok(issued.webUrl.includes('video=1'));
  assert.ok(issued.targetUserId > 0, '被叫 userId 由服务端解析后随票据返回');
  assert.ok(!/apiKey/i.test(issued.webUrl), 'webUrl 不含密钥');
});

test('Open API：按标志呼叫经 duty 路由并调用信令层', async (t) => {
  const { openapi, duty, hub } = await setup(t);
  await openapi.upsertAccount({ account: 'GW-CALLER', gateway: true });
  await duty.addAgent({ unit: 'default', seat: 'default', userId: 1 });
  let captured = null;
  hub.apiCall = (from, targets, opts) => {
    captured = { from, targets: targets.length, opts };
    return { ok: true, callId: 'call-xyz' };
  };
  // 让可能被叫的账号存在（此处以管理员为在岗成员，findAllClientsByUserId 可能为空，
  // 但 resolveTargets 会返回空 targets；因此直接验证按账号分支）
  hub.findAllClientsByUserId = () => [{ socket: {}, state: 'idle', awake: true, roomId: null }];
  const res = await openapi.call({ from: 'GW-CALLER', flag: 'default' });
  assert.equal(res.ok, true);
  assert.equal(res.callId, 'call-xyz');
  assert.equal(captured.opts.meta.viaOpenApi, true);
});

test('Open API：设置账号值守状态', async (t) => {
  const { openapi, duty } = await setup(t);
  await openapi.upsertAccount({ account: 'AGENT-DUTY' });
  const u = await openapi.lookupAccount('AGENT-DUTY');
  await duty.addAgent({ unit: 'default', seat: 'default', userId: u.userId });
  const r = await duty.setMyDuty(u.userId, { unit: 'default', onDuty: false });
  assert.equal(r.ok, true);
  const cfg = await duty.listConfig(u.userId);
  const mine = cfg.myUnits.find((d) => d.flag === 'default');
  assert.equal(mine.onDuty, false);
  assert.equal(mine.seats.length, 1);
});
