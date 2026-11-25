'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createDb, migrate, closeDb, seedAdmin, seedSystemAccount,
} = require('../../lib/db');
const { createAuthService } = require('../../lib/services/auth');
const { createDutyService } = require('../../lib/services/duty');
const { createChatService } = require('../../lib/services/chat');
const { SignalingHub } = require('../../lib/signaling');

/** 一个可接听的终端（state=idle、已唤醒、不在通话中） */
function agentClient(id = 'agent-1') {
  return { socket: { send() {}, readyState: 1 }, id, state: 'idle', awake: true, roomId: null };
}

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

test('客服：密钥建号 + 一次性票据自动登录', async (t) => {
  const { auth, duty, clients } = await setup(t);
  await assert.rejects(() => duty.provisionGateway({ account: 'GW001', token: 'wrong' }), /密钥/);
  const user = await duty.provisionGateway({ account: 'GW001', token: 'test-token' });
  assert.equal(user.phone, 'GW001');
  assert.equal(user.isGateway, true);
  // 幂等：重复初始化不报错、不产生第二个账号
  const again = await duty.provisionGateway({ account: 'GW001', token: 'test-token' });
  assert.equal(again.id, user.id);

  // 票据要求「现在真的有人能接」：先把管理员放进坐席、上岗、在线
  clients.set(1, [agentClient()]);
  const ticket = await duty.issueTicket({ account: 'GW001', token: 'test-token', flag: 'default' });
  assert.match(ticket.ticket, /^[a-f0-9]{48}$/);
  const exchanged = await duty.exchangeTicket(ticket.ticket);
  assert.equal(exchanged.user.id, user.id);
  assert.equal(await auth.resolveSession(exchanged.session), user.id);
  // 票据一次性，不能重放
  await assert.rejects(() => duty.exchangeTicket(ticket.ticket), /票据/);
});

test('客服：三层（服务单位/坐席/客服人员）与按设备路由', async (t) => {
  const { duty, clients } = await setup(t);
  const gw = await duty.provisionGateway({ account: 'GW001', token: 'test-token' });
  // 第二层：在 default 之外加一个坐席
  await duty.saveSeat({ unit: 'default', seat: 'fire', priority: 10 });
  // 第三层：管理员同时值班两个坐席
  await duty.addAgent({ unit: 'default', seat: 'default', userId: 1 });
  await duty.addAgent({ unit: 'default', seat: 'fire', userId: 1 });
  // 设备绑定：GW001 呼进来落 fire 坐席
  await duty.bindDevice({ unit: 'default', account: 'GW001', seat: 'fire' });

  const unit = await duty.getUnit('default');
  assert.equal(unit.seats.length, 2, 'default + fire');
  assert.ok(unit.seats.some((s) => s.name === 'fire' && s.agents === 1));
  assert.equal(unit.deviceCount, 1);

  const cfg = await duty.listConfig(1);
  assert.equal(cfg.admin, true);
  assert.equal(cfg.myUnits.length, 1, '一个人只在一个服务单位');
  assert.equal(cfg.myUnits[0].seats.length, 2);
  assert.equal(cfg.myUnits[0].onDuty, true);

  // 无在线终端：不路由
  const idle = await duty.resolveTargets({ flag: 'default', callerUserId: gw.id });
  assert.equal(idle.ok, false);
  assert.equal(idle.code, 'NO_ONLINE_AGENT');

  // 在线但下岗：仍不路由，且预检同样给出「有值班但不在线/在岗」
  clients.set(1, [agentClient()]);
  await duty.setMyDuty(1, { unit: 'default', onDuty: false });
  assert.equal((await duty.resolveTargets({ flag: 'default', callerUserId: gw.id })).ok, false);
  const pre0 = await duty.precheck({ flag: 'default', callerAccount: 'GW001' });
  assert.equal(pre0.ok, false);
  assert.equal(pre0.code, 'NO_ONLINE_AGENT');

  // 上岗：按设备绑定路由到 fire 坐席
  await duty.setMyDuty(1, { unit: 'default', onDuty: true });
  const routed = await duty.resolveTargets({ flag: 'default', callerUserId: gw.id });
  assert.equal(routed.ok, true);
  assert.equal(routed.group, 'fire');
  assert.equal(routed.targets[0].userId, 1);

  // 预检与路由必须同源：同一台设备的预检结果也是 fire
  const pre1 = await duty.precheck({ flag: 'default', callerAccount: 'GW001' });
  assert.equal(pre1.ok, true);
  assert.equal(pre1.seat, 'fire');
  assert.equal(pre1.onlineCount, 1);

  // 未绑定设备走单位默认坐席
  const other = await duty.provisionGateway({ account: 'GW002', token: 'test-token' });
  const seatOfOther = await duty.resolveSeat('default', { phone: 'GW002' });
  assert.equal(seatOfOther.seat, 'default');
  clients.set(1, []);
  assert.equal((await duty.resolveTargets({ flag: 'default', callerUserId: other.id })).ok, false);
});

test('客服：预检先行——没人在岗时换票直接失败（不再停在呼叫中）', async (t) => {
  const { duty, clients } = await setup(t);
  await duty.provisionGateway({ account: 'GW-PRE', token: 'test-token' });
  // 种子把管理员放进了 duty/default：先下岗，构造「没人在岗」
  await duty.setMyDuty(1, { unit: 'default', onDuty: false });
  const noAgent = await duty.precheck({ flag: 'default', callerAccount: 'GW-PRE' });
  assert.equal(noAgent.ok, false);
  assert.equal(noAgent.code, 'NO_ONLINE_AGENT');
  assert.match(noAgent.message, /没有人在岗/);

  // 有值班但离线
  clients.set(1, []);
  await duty.setMyDuty(1, { unit: 'default', onDuty: true });
  const offline = await duty.precheck({ flag: 'default', callerAccount: 'GW-PRE' });
  assert.equal(offline.ok, false);
  assert.equal(offline.onDutyCount, 1);
  assert.equal(offline.onlineCount, 0);
  assert.match(offline.message, /不在线/);

  // 单位停用
  clients.set(1, [agentClient()]);
  await duty.saveUnit({ flag: 'default', name: '客服中心', enabled: false });
  const disabled = await duty.precheck({ flag: 'default', callerAccount: 'GW-PRE' });
  assert.equal(disabled.code, 'UNIT_DISABLED');

  // 服务标志不存在
  const missing = await duty.precheck({ flag: 'not-exist', callerAccount: 'GW-PRE' });
  assert.equal(missing.code, 'NO_UNIT');
});

test('客服：服务单位列表分页与关键词（上万单位不吃内存）', async (t) => {
  const { duty } = await setup(t);
  for (let i = 0; i < 5; i += 1) {
    await duty.saveUnit({ flag: `unit${i}`, name: `值守中心 ${i}` });
  }
  const page1 = await duty.listUnits({ page: 1, size: 2 });
  assert.equal(page1.total, 6, '5 个新建 + 种子 duty');
  assert.equal(page1.units.length, 2);
  assert.equal(page1.pages, 3);

  const page3 = await duty.listUnits({ page: 3, size: 2 });
  assert.equal(page3.units.length, 2);

  const hit = await duty.listUnits({ q: 'unit3' });
  assert.equal(hit.total, 1);
  assert.equal(hit.units[0].flag, 'unit3');
  assert.equal(hit.units[0].seats, 1, '新建单位自带默认坐席');
});

test('客服：反向呼叫只限自己坐席绑定的网关（跨单位不行）', async (t) => {
  const { duty } = await setup(t);
  // 两个服务单位，各有一台网关
  await duty.saveUnit({ flag: 'fire-a', name: 'A 单位' });
  await duty.saveUnit({ flag: 'fire-b', name: 'B 单位' });
  await duty.provisionGateway({ account: 'GW-A', token: 'test-token' });
  await duty.provisionGateway({ account: 'GW-B', token: 'test-token' });
  await duty.bindDevice({ unit: 'fire-a', account: 'GW-A', seat: 'default' });
  await duty.bindDevice({ unit: 'fire-b', account: 'GW-B', seat: 'default' });

  // 管理员只在 A 单位值班（先退出种子里的 duty 坐席）
  await duty.removeAgent({ unit: 'default', seat: 'default', userId: 1 });
  await duty.addAgent({ unit: 'fire-a', seat: 'default', userId: 1 });

  const list = await duty.callableDevices(1);
  assert.equal(list.scoped, true);
  assert.deepEqual(list.devices.map((d) => d.account), ['GW-A'], '只能看到 A 单位的网关');
  assert.deepEqual(list.units.map((u) => u.flag), ['fire-a']);

  // 自家网关：允许
  const ok = await duty.assertCallScope(1, 'GW-A');
  assert.equal(ok.unit, 'fire-a');

  // 越界：拒绝
  await assert.rejects(() => duty.assertCallScope(1, 'GW-B'), (e) => e.code === 'OUT_OF_SCOPE');
  // 不存在的账号 / 非设备账号：拒绝
  await assert.rejects(() => duty.assertCallScope(1, 'NOT-EXIST'), (e) => e.code === 'NO_DEVICE');
  await assert.rejects(() => duty.assertCallScope(1, '13800000000'), (e) => e.code === 'NO_DEVICE');

  // 没被安排坐席的人没有可呼叫范围
  const outsider = await duty.callableDevices(99999);
  assert.equal(outsider.scoped, false);
  assert.equal(outsider.devices.length, 0);
  await assert.rejects(() => duty.assertCallScope(99999, 'GW-A'), (e) => e.code === 'NO_SEAT');
});

test('客服：反叫范围是「坐席」不是「单位」——同单位不同坐席互相不能呼', async (t) => {
  const { duty } = await setup(t);
  // 同一个服务单位下两个坐席：白天值守 default、夜间值守 night
  await duty.saveSeat({ unit: 'default', seat: 'night' });
  await duty.provisionGateway({ account: 'GW-DAY', token: 'test-token' });
  await duty.provisionGateway({ account: 'GW-NIGHT', token: 'test-token' });
  await duty.bindDevice({ unit: 'default', account: 'GW-DAY', seat: 'default' });
  await duty.bindDevice({ unit: 'default', account: 'GW-NIGHT', seat: 'night' });

  // 管理员只在 default 坐席
  await duty.addAgent({ unit: 'default', seat: 'default', userId: 1 });

  const list = await duty.callableDevices(1);
  assert.deepEqual(list.devices.map((d) => d.account), ['GW-DAY'], '同单位的 night 坐席设备不能出现');
  assert.equal(list.units.length, 1, '单位还是同一个，只是设备已按坐席收窄');

  await duty.assertCallScope(1, 'GW-DAY');
  await assert.rejects(() => duty.assertCallScope(1, 'GW-NIGHT'), (e) => e.code === 'OUT_OF_SCOPE',
    '同单位、但不在本坐席的设备，必须按越权拒绝');

  // 轮班到 night 坐席后反过来：能呼 night 的、不能呼 day 的
  await duty.removeAgent({ unit: 'default', seat: 'default', userId: 1 });
  await duty.addAgent({ unit: 'default', seat: 'night', userId: 1 });
  const nightList = await duty.callableDevices(1);
  assert.deepEqual(nightList.devices.map((d) => d.account), ['GW-NIGHT']);
  await assert.rejects(() => duty.assertCallScope(1, 'GW-DAY'), (e) => e.code === 'OUT_OF_SCOPE');
});

test('客服：坐席内人员分页、删除保护与设备解绑', async (t) => {
  const { duty } = await setup(t);
  await duty.provisionGateway({ account: 'GW-D', token: 'test-token' });
  await duty.saveSeat({ unit: 'default', seat: 'night' });
  await duty.addAgent({ unit: 'default', seat: 'night', userId: 1 });

  const agents = await duty.listSeatAgents({ unit: 'default', seat: 'night', page: 1, size: 10 });
  assert.equal(agents.total, 1);
  assert.equal(agents.agents[0].userId, 1);
  assert.equal(agents.agents[0].onDuty, true);

  // 默认坐席不能删
  await assert.rejects(() => duty.removeSeat({ unit: 'default', seat: 'default' }), (e) => e.code === 'DEFAULT_SEAT');
  // 有设备绑定的坐席不能删
  await duty.bindDevice({ unit: 'default', account: 'GW-D', seat: 'night' });
  await assert.rejects(() => duty.removeSeat({ unit: 'default', seat: 'night' }), (e) => e.code === 'SEAT_IN_USE');

  // 解绑后可以删
  await duty.unbindDevice({ unit: 'default', account: 'GW-D' });
  await duty.removeSeat({ unit: 'default', seat: 'night' });
  const seats = await duty.getUnit('default');
  assert.equal(seats.seats.some((s) => s.name === 'night'), false);
});

test('客服：duty-call 复用现有呼叫状态机', async (t) => {
  const { db, duty, auth, clients } = await setup(t);
  const gw = await duty.provisionGateway({ account: 'GW001', token: 'test-token' });
  await duty.addAgent({ unit: 'default', seat: 'default', userId: 1 });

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

  const result = await duty.resolveTargets({ flag: 'default', callerUserId: gw.id });
  assert.equal(result.ok, true);
  const caller = await auth.getUserById(gw.id);
  const started = hub.callDuty(gwClient, result.targets, { dutyFlag: 'default', callerName: caller.name });
  assert.equal(started, true);
  const incoming = received.find((m) => m.type === 'incoming');
  assert.ok(incoming, '值守账号应收到来电');
  assert.equal(incoming.dutyFlag, 'default');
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

test('客服：无人接听的原因要说清楚——「没人值班」和「值班但都离线」不是一回事', async (t) => {
  const { duty, clients } = await setup(t);

  // 种子：管理员在 duty/default 值班，但没有在线终端
  const offDuty = await duty.resolveTargets({ flag: 'default' });
  assert.equal(offDuty.ok, false);
  assert.equal(offDuty.code, 'NO_ONLINE_AGENT');
  assert.match(offDuty.message, /值班但都不在线/, '有人在岗只是不在线，要说「值班但都不在线」');

  // 全员下岗：这时候连值班的人都没有
  await duty.setMyDuty(1, { unit: 'default', onDuty: false });
  const nobody = await duty.resolveTargets({ flag: 'default' });
  assert.equal(nobody.ok, false);
  assert.match(nobody.message, /当前没有人在岗/, '一个人都没值班，要说「没有人在岗」');
  assert.notEqual(nobody.message, offDuty.message, '两种原因不能共用一句话');

  // 有在线终端才真能呼出去
  clients.set(1, [agentClient()]);
  await duty.setMyDuty(1, { unit: 'default', onDuty: true });
  const ok = await duty.resolveTargets({ flag: 'default' });
  assert.equal(ok.ok, true);
  assert.equal(ok.targets.length, 1);
});
