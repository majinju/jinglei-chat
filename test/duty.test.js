'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createDb, migrate, closeDb, seedAdmin, seedSystemAccount, listCallRecords,
} = require('../lib/db');
const { createAuthService } = require('../lib/services/auth');
const { createDutyService } = require('../lib/services/duty');
const { createChatService } = require('../lib/services/chat');
const { SignalingHub } = require('../lib/signaling');

async function setup(t) {
  const db = createDb({ dataDir: ':memory:' });
  t.after(async () => closeDb(db));
  migrate(db);
  await seedAdmin(db, { phone: '13800000000', email: 'admin@example.com', name: '管理员', password: 'Aa12345678#' });
  await seedSystemAccount(db, {});
  const config = {
    duty: { provisionSecret: 'test-token', gatewayPassword: '' },
    auth: { seed: { phone: '13800000000', email: 'admin@example.com' } },
  };
  const auth = createAuthService({ db, mailer: { sendCode: async () => ({ ok: true }) } });
  const clients = new Map();
  const hub = {
    findAllClientsByUserId: (uid) => clients.get(Number(uid)) || [],
    sendToClient: () => {},
    clients,
  };
  const duty = createDutyService({ db, auth, config, hub });
  await duty.seedDefaults();
  return { db, auth, config, duty, hub, clients };
}

test('值守中心：令牌建号 + 一次性票据自动登录', async (t) => {
  const { auth, duty } = await setup(t);
  await assert.rejects(() => duty.provisionGateway({ account: 'GW001', token: 'wrong' }), /令牌/);
  const user = await duty.provisionGateway({ account: 'GW001', token: 'test-token' });
  assert.equal(user.phone, 'GW001');
  assert.equal(user.isGateway, true);
  // 幂等：重复初始化不报错、不产生第二个账号
  const again = await duty.provisionGateway({ account: 'GW001', token: 'test-token' });
  assert.equal(again.id, user.id);

  const ticket = await duty.issueTicket({ account: 'GW001', token: 'test-token', flag: 'duty' });
  assert.match(ticket.ticket, /^[a-f0-9]{48}$/);
  const exchanged = await duty.exchangeTicket(ticket.ticket);
  assert.equal(exchanged.user.id, user.id);
  assert.equal(await auth.resolveSession(exchanged.session), user.id);
  // 票据一次性，不能重放
  await assert.rejects(() => duty.exchangeTicket(ticket.ticket), /票据/);
});

test('值守中心：组配置、上岗状态与按呼叫方路由', async (t) => {
  const { duty, clients } = await setup(t);
  const gw = await duty.provisionGateway({ account: 'GW001', token: 'test-token' });
  await duty.saveGroup({ flag: 'duty', name: 'fire', priority: 10 });
  await duty.saveMember({ flag: 'duty', group: 'default', userId: 1 });
  await duty.saveMember({ flag: 'duty', group: 'fire', userId: 1 });
  await duty.saveCaller({ flag: 'duty', callerAccount: 'GW001', group: 'fire' });

  const cfg = await duty.listConfig(1);
  assert.equal(cfg.admin, true);
  assert.ok(cfg.groups.some((g) => g.name === 'fire'));
  assert.equal(cfg.myDuty.length, 2);

  // 未登录/下线：不路由
  const idle = await duty.resolveTargets({ flag: 'duty', callerUserId: gw.id });
  assert.equal(idle.ok, false);
  assert.equal(idle.code, 'NO_ONLINE_AGENT');

  // 管理员在线但下岗：仍不路由
  const fakeClient = { socket: { send() {}, readyState: 1 }, id: '111111', state: 'idle', awake: true };
  clients.set(1, [fakeClient]);
  await duty.setMyDuty(1, { flag: 'duty', onDuty: false });
  assert.equal((await duty.resolveTargets({ flag: 'duty', callerUserId: gw.id })).ok, false);

  // 上岗：按呼叫方 GW001 路由到 fire 组
  await duty.setMyDuty(1, { flag: 'duty', onDuty: true });
  const routed = await duty.resolveTargets({ flag: 'duty', callerUserId: gw.id });
  assert.equal(routed.ok, true);
  assert.equal(routed.group, 'fire');
  assert.equal(routed.targets[0].userId, 1);

  // 未知呼叫方走默认组
  const other = await duty.provisionGateway({ account: 'GW002', token: 'test-token' });
  clients.set(1, []);
  const normal = await duty.resolveTargets({ flag: 'duty', callerUserId: other.id });
  assert.equal(normal.ok, false); // 无在线终端
});

test('值守中心：duty-call 复用现有呼叫状态机', async (t) => {
  const { db, duty, auth, clients } = await setup(t);
  const gw = await duty.provisionGateway({ account: 'GW001', token: 'test-token' });
  await duty.saveMember({ flag: 'duty', group: 'default', userId: 1 });

  const received = [];
  function makeSocket(id) {
    return { id, readyState: 1, send: (raw) => received.push(JSON.parse(raw)) };
  }
  const hub = new SignalingHub({ codeLength: 6 });
  const gwSocket = makeSocket('gw-socket');
  const agentSocket = makeSocket('agent-socket');
  const gwClient = hub.attach(gwSocket, { clientKey: 'gw-key', userId: gw.id });
  const agentClient = hub.attach(agentSocket, { clientKey: 'agent-key', userId: 1 });
  // duty 服务使用 setup 中的 stub hub，把真实终端登记进去以便路由判定在线
  clients.set(1, [agentClient]);
  received.length = 0;

  const result = await duty.resolveTargets({ flag: 'duty', callerUserId: gw.id });
  assert.equal(result.ok, true);
  const caller = await auth.getUserById(gw.id);
  const started = hub.callDuty(gwClient, result.targets, { dutyFlag: 'duty', callerName: caller.name });
  assert.equal(started, true);
  const incoming = received.find((m) => m.type === 'incoming');
  assert.ok(incoming, '值守账号应收到来电');
  assert.equal(incoming.dutyFlag, 'duty');
  assert.equal(incoming.callerName, caller.name);
  assert.ok(received.some((m) => m.type === 'calling'), '网关侧应进入呼叫态');
  assert.equal(agentClient.state, 'ringing');

  // 网关账号呼叫非好友，通话记录仍需落库
  hub.sendToClient = () => {};
  const chat = createChatService({ db, hub });
  chat.handle(gw.id, { type: 'call-end', peerId: 1, durationSec: 3, startedAt: Date.now(), answered: true }, {
    ...gwClient, userId: gw.id,
  });
  await chat.flush();
  // 生产版「录音录像记录」只展示已落盘文件，这里直接查底层通话记录验证写入
  const rows = await db.prepare('SELECT user_id, peer_id FROM call_records WHERE user_id=?').all(gw.id);
  assert.equal(rows.length, 1, '网关呼叫非好友也应写通话记录');
  assert.equal(rows[0].peer_id, 1);
});
