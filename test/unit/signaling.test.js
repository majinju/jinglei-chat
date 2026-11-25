'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SignalingHub, CLIENT_STATE } = require('../../lib/signaling');

class FakeSocket {
  constructor() {
    this.messages = [];
    this.readyState = 1;
  }
  send(raw) {
    this.messages.push(JSON.parse(raw));
  }
  types() {
    return this.messages.map((m) => m.type);
  }
  last(type) {
    return [...this.messages].reverse().find((m) => m.type === type);
  }
  count(type) {
    return this.messages.filter((m) => m.type === type).length;
  }
}

function setup(count = 3, options = {}) {
  const hub = new SignalingHub(options);
  const sockets = Array.from({ length: count }, () => new FakeSocket());
  sockets.forEach((socket) => hub.attach(socket));
  const ids = sockets.map((socket) => socket.last('welcome').id);
  return { hub, sockets, ids };
}

test('接入时自动分配唯一 6 位编号，并携带在线列表', async () => {
  const { sockets, ids } = setup();
  assert.equal(ids.length, 3);
  for (const id of ids) {
    assert.match(id, /^\d{6}$/);
  }
  assert.equal(new Set(ids).size, 3);
  assert.deepEqual(sockets[0].last('welcome').peers, []); // 第一个接入时没有其他终端
  const welcome = sockets[2].last('welcome');
  assert.equal(welcome.id, ids[2]);
  assert.deepEqual(welcome.peers.map((p) => p.id).sort(), [ids[0], ids[1]].sort());
  assert.ok(welcome.peers.every((p) => p.awake === true && p.busy === false));
});

test('上线与离线广播：上线通知在线，掉线先进入休眠而非直接离线', async () => {
  const hub = new SignalingHub();
  const a = new FakeSocket();
  const b = new FakeSocket();
  hub.attach(a);
  hub.attach(b);
  const c = new FakeSocket();
  hub.attach(c);
  assert.equal(a.last('peer-joined').id, c.last('welcome').id);
  assert.equal(b.last('peer-joined').id, c.last('welcome').id);

  const cId = c.last('welcome').id;
  hub.detach(c);
  // 关键：断开时不应立刻广播 peer-left，而是标记休眠
  assert.equal(a.last('peer-sleeping').id, cId);
  assert.equal(a.last('peer-left'), undefined);
  assert.equal(hub.byId.has(cId), true); // 编号保留，宽限期内可复用
});

test('休眠终端重新接入会复用原编号并广播恢复', async () => {
  const hub = new SignalingHub();
  const a = new FakeSocket();
  const b = new FakeSocket();
  hub.attach(a);
  hub.attach(b);
  const idA = a.last('welcome').id;

  hub.detach(a);
  assert.equal(b.last('peer-sleeping').id, idA);

  const a2 = new FakeSocket();
  hub.attach(a2);
  assert.equal(a2.last('welcome').id, idA); // 编号保持不变
  assert.equal(a2.last('welcome').resumed, true);
  assert.equal(b.last('peer-resumed').id, idA);
});

test('心跳超时转休眠，超过宽限期才判定离线', async () => {
  let now = 1_000_000;
  const hub = new SignalingHub({
    now: () => now,
    sleepTimeout: 60_000,
    retireTimeout: 180_000,
  });
  const a = new FakeSocket();
  const b = new FakeSocket();
  hub.attach(a);
  hub.attach(b);
  const idA = a.last('welcome').id;

  now += 90_000; // 超过心跳超时
  hub.sweep();
  const sleepMsg = b.messages.find((m) => m.type === 'peer-sleeping' && m.id === idA);
  assert.ok(sleepMsg, '未广播休眠状态');
  assert.equal(hub.byId.has(idA), true);

  now += 200_000; // 超过休眠宽限期
  hub.sweep();
  const leftMsg = b.messages.find((m) => m.type === 'peer-left' && m.id === idA);
  assert.ok(leftMsg, '未广播离线状态');
  assert.equal(hub.byId.has(idA), false);
});

test('同一终端标识重连必定复用原编号', async () => {
  const hub = new SignalingHub();
  const a = new FakeSocket();
  hub.attach(a, { clientKey: 'phone-1' });
  const idA = a.last('welcome').id;

  // 池中已有其他休眠终端时，也不应拿错编号
  const other = new FakeSocket();
  hub.attach(other, { clientKey: 'phone-2' });
  hub.detach(other);

  hub.detach(a);
  const a2 = new FakeSocket();
  hub.attach(a2, { clientKey: 'phone-1' });
  assert.equal(a2.last('welcome').id, idA);
  assert.equal(a2.last('welcome').resumed, true);
});

test('客户端主动上报前后台状态：休眠与唤醒', async () => {
  const { hub, sockets, ids } = setup(2);
  const [a, b] = sockets;
  const [idA] = ids;

  hub.handle(a, JSON.stringify({ type: 'sleep' }));
  assert.equal(b.last('peer-sleeping').id, idA);
  assert.equal(hub.byId.get(idA).awake, false);

  hub.handle(a, JSON.stringify({ type: 'wake' }));
  assert.equal(b.last('peer-resumed').id, idA);
  assert.equal(hub.byId.get(idA).awake, true);
});

test('完整呼叫流程：呼叫 → 接听 → SDP/ICE 转发 → 挂断', async () => {
  const { hub, sockets, ids } = setup();
  const [caller, callee] = sockets;
  const [callerId, calleeId] = ids;

  hub.handle(caller, JSON.stringify({ type: 'call', to: calleeId }));
  const calling = caller.last('calling');
  assert.equal(calling.type, 'calling');
  assert.equal(calling.to, calleeId);
  assert.equal(calling.toUserId, null);
  assert.equal(calling.targetAwake, true);
  assert.ok(calling.callId, 'calling 应携带 callId 供多终端关联');
  const incoming = callee.last('incoming');
  assert.equal(incoming.type, 'incoming');
  assert.equal(incoming.from, callerId);
  assert.equal(incoming.fromUserId, null);
  assert.equal(incoming.video, false);
  assert.equal(incoming.callId, calling.callId);
  assert.equal(hub.clients.get(caller).state, CLIENT_STATE.CALLING);
  assert.equal(hub.clients.get(callee).state, CLIENT_STATE.RINGING);

  hub.handle(callee, JSON.stringify({ type: 'accept', to: callerId }));
  const accepted = caller.last('accepted');
  assert.equal(accepted.type, 'accepted');
  assert.equal(accepted.from, calleeId);
  assert.equal(accepted.fromUserId, null);
  assert.equal(hub.clients.get(callee).state, CLIENT_STATE.IN_CALL);

  const offer = { type: 'session-description', sdp: 'v=0 offer' };
  hub.handle(caller, JSON.stringify({ type: 'offer', to: calleeId, sdp: offer }));
  assert.deepEqual(callee.last('offer'), { type: 'offer', from: callerId, sdp: offer });

  const answer = { type: 'session-description', sdp: 'v=0 answer' };
  hub.handle(callee, JSON.stringify({ type: 'answer', to: callerId, sdp: answer }));
  assert.deepEqual(caller.last('answer'), { type: 'answer', from: calleeId, sdp: answer });

  const candidate = { candidate: 'candidate:1 host', sdpMid: '0' };
  hub.handle(caller, JSON.stringify({ type: 'ice', to: calleeId, candidate }));
  assert.deepEqual(callee.last('ice'), { type: 'ice', from: callerId, candidate });

  hub.handle(callee, JSON.stringify({ type: 'hangup', to: callerId }));
  assert.deepEqual(caller.last('hangup'), { type: 'hangup', from: calleeId, reason: 'hangup' });
  assert.equal(hub.clients.get(caller).state, CLIENT_STATE.IDLE);
  assert.equal(hub.clients.get(callee).state, CLIENT_STATE.IDLE);
});

test('拒绝通话后双方回到空闲并可重新呼叫', async () => {
  const { hub, sockets, ids } = setup(2);
  const [a, b] = sockets;
  const [aId, bId] = ids;

  hub.handle(a, JSON.stringify({ type: 'call', to: bId }));
  hub.handle(b, JSON.stringify({ type: 'reject', to: aId }));
  const rejected = a.last('rejected');
  assert.equal(rejected.type, 'rejected');
  assert.equal(rejected.from, bId);
  assert.equal(rejected.reason, 'rejected');
  assert.equal(hub.clients.get(a).state, CLIENT_STATE.IDLE);

  hub.handle(a, JSON.stringify({ type: 'call', to: bId }));
  assert.ok(a.last('calling'));
  assert.equal(hub.clients.get(b).state, CLIENT_STATE.RINGING);
});

test('忙线、自呼、空编号与不在线编号均被正确处理', async () => {
  const { hub, sockets, ids } = setup();
  const [a, b, c] = sockets;
  const [aId, bId] = ids;

  hub.handle(a, JSON.stringify({ type: 'call', to: aId }));
  assert.match(a.last('error').message, /不能呼叫自己/);

  hub.handle(a, JSON.stringify({ type: 'call', to: '' }));
  assert.match(a.last('error').message, /不能呼叫自己或空编号/);

  hub.handle(a, JSON.stringify({ type: 'call', to: '999999' }));
  assert.match(a.last('error').message, /不在线/);

  hub.handle(a, JSON.stringify({ type: 'call', to: bId }));
  hub.handle(c, JSON.stringify({ type: 'call', to: bId }));
  assert.deepEqual(c.last('busy'), { type: 'busy', from: bId });
  assert.equal(c.last('incoming'), undefined);

  hub.handle(a, JSON.stringify({ type: 'hangup', to: bId }));
  hub.handle(c, JSON.stringify({ type: 'call', to: bId }));
  assert.ok(c.last('calling'));
});

test('呼叫处于休眠状态的终端时给出提示但仍可发起', async () => {
  const { hub, sockets, ids } = setup(2);
  const [a, b] = sockets;
  const [aId, bId] = ids;

  hub.handle(b, JSON.stringify({ type: 'sleep' }));
  hub.handle(a, JSON.stringify({ type: 'call', to: bId }));
  const sleepingCall = a.last('calling');
  assert.equal(sleepingCall.type, 'calling');
  assert.equal(sleepingCall.to, bId);
  assert.equal(sleepingCall.toUserId, null);
  assert.equal(sleepingCall.targetAwake, false);
  assert.ok(sleepingCall.callId);
  assert.equal(b.last('incoming').from, aId);
});

test('通话中一方断开时先通知失联，宽限期后才真正挂断', async () => {
  const { hub, sockets, ids } = setup(2);
  const [a, b] = sockets;
  const [aId, bId] = ids;
  hub.handle(a, JSON.stringify({ type: 'call', to: bId }));
  hub.handle(b, JSON.stringify({ type: 'accept', to: aId }));

  hub.detach(a);
  // 通话中信令失联：先告知对方，给对方保留通话的机会
  assert.deepEqual(b.last('peer-lost'), { type: 'peer-lost', from: aId });
  assert.equal(b.last('hangup'), undefined);
  assert.equal(hub.byId.has(aId), true); // 编号仍在宽限期内保留
});

test('通话中信令失联超过宽限期后正式挂断', async () => {
  let now = 5_000_000;
  const hub = new SignalingHub({ now: () => now, lostTimeout: 30_000 });
  const a = new FakeSocket();
  const b = new FakeSocket();
  hub.attach(a);
  hub.attach(b);
  const idA = a.last('welcome').id;
  const idB = b.last('welcome').id;

  hub.handle(a, JSON.stringify({ type: 'call', to: idB }));
  hub.handle(b, JSON.stringify({ type: 'accept', to: idA }));
  hub.detach(a);
  assert.ok(b.last('peer-lost'));

  now += 40_000;
  hub.sweep();
  assert.deepEqual(b.last('hangup'), { type: 'hangup', from: idA, reason: 'signal-lost' });
  assert.equal(hub.byId.get(idB).state, CLIENT_STATE.IDLE);
});

test('通话中掉线后重连可恢复通话', async () => {
  const hub = new SignalingHub();
  const a = new FakeSocket();
  const b = new FakeSocket();
  hub.attach(a);
  hub.attach(b);
  const idA = a.last('welcome').id;
  const idB = b.last('welcome').id;

  hub.handle(a, JSON.stringify({ type: 'call', to: idB }));
  hub.handle(b, JSON.stringify({ type: 'accept', to: idA }));
  hub.detach(a);
  assert.ok(b.last('peer-lost'));

  const a2 = new FakeSocket();
  hub.attach(a2, { clientKey: 'phone-a' });
  // 若未绑定终端标识，则复用原编号并恢复通话
  assert.equal(a2.last('welcome').id, idA);
  assert.deepEqual(b.last('peer-back'), { type: 'peer-back', from: idA });
  assert.equal(hub.byId.get(idA).state, CLIENT_STATE.IN_CALL);
});

test('对端已断开时，复用编号不会继承残留的"通话中"状态', async () => {
  const hub = new SignalingHub();
  const a = new FakeSocket();
  const b = new FakeSocket();
  hub.attach(a, { clientKey: 'phone-1' });
  hub.attach(b, { clientKey: 'phone-2' });
  const idA = a.last('welcome').id;
  const idB = b.last('welcome').id;

  hub.handle(a, JSON.stringify({ type: 'call', to: idB }));
  hub.handle(b, JSON.stringify({ type: 'accept', to: idA }));
  assert.equal(hub.byId.get(idA).state, CLIENT_STATE.IN_CALL);

  // 双方先后断开，服务端残留"通话中"状态
  hub.detach(a);
  hub.detach(b);

  const a2 = new FakeSocket();
  hub.attach(a2, { clientKey: 'phone-1' });
  assert.equal(a2.last('welcome').id, idA);
  // 关键：不能继承旧的通话中状态，否则会卡住无法发起新呼叫
  assert.equal(hub.byId.get(idA).state, CLIENT_STATE.IDLE);
  assert.equal(hub.byId.get(idA).peerId, null);
});

test('客户端主动上报 reset-call 可清理残留通话状态', async () => {
  const hub = new SignalingHub();
  const a = new FakeSocket();
  const b = new FakeSocket();
  hub.attach(a);
  hub.attach(b);
  const idA = a.last('welcome').id;
  const idB = b.last('welcome').id;

  hub.handle(a, JSON.stringify({ type: 'call', to: idB }));
  hub.handle(b, JSON.stringify({ type: 'accept', to: idA }));

  hub.handle(a, JSON.stringify({ type: 'reset-call' }));
  assert.equal(hub.byId.get(idA).state, CLIENT_STATE.IDLE);
  assert.equal(hub.byId.get(idB).state, CLIENT_STATE.IDLE);
  assert.deepEqual(b.last('hangup'), { type: 'hangup', from: idA, reason: 'stale' });
});

test('会议只有最后一人离会才结束，中途离会不得回收房间', async () => {
  const { hub, sockets } = setup(2);
  const [a, b] = sockets;
  const starts = [];
  const ends = [];
  hub.onRoomStart = (roomId) => starts.push(roomId);
  hub.onRoomEnd = (roomId) => ends.push(roomId);

  hub.handle(a, JSON.stringify({ type: 'room-join', roomId: 'ROOM01', mode: 'mesh' }));
  hub.handle(b, JSON.stringify({ type: 'room-join', roomId: 'ROOM01', mode: 'mesh' }));
  assert.equal(hub.rooms.get('ROOM01').members.size, 2);

  // 中间有人离会：房间仍在，会议不得结束，其余成员继续在会中
  hub.handle(a, JSON.stringify({ type: 'room-leave' }));
  assert.equal(ends.length, 0, '房间里还有人时不得触发会议结束');
  assert.equal(hub.rooms.get('ROOM01')?.members.size, 1, '房间应保留剩余成员');
  assert.equal(hub.rooms.get('ROOM01')?.id, 'ROOM01');

  // 最后一人离会：此时才回收房间并写结束时间
  hub.handle(b, JSON.stringify({ type: 'room-leave' }));
  assert.deepEqual(ends, ['ROOM01']);
  assert.equal(hub.rooms.has('ROOM01'), false);
  // 每次入会都会调 onRoomStart（幂等），保证被误置 ended 的记录能自愈
  assert.deepEqual(starts, ['ROOM01', 'ROOM01']);
});

test('非法信令返回错误而不影响在线状态', async () => {
  const { hub, sockets } = setup(1);
  const a = sockets[0];
  hub.handle(a, 'this is not json');
  assert.match(a.last('error').message, /JSON/);
  hub.handle(a, JSON.stringify({ foo: 'bar' }));
  assert.match(a.last('error').message, /type/);
  hub.handle(a, JSON.stringify({ type: 'unknown' }));
  assert.match(a.last('error').message, /未知消息类型/);
  assert.equal(hub.clients.get(a).state, CLIENT_STATE.IDLE);
  hub.handle(a, JSON.stringify({ type: 'ping' }));
  assert.ok(a.last('pong'));
});

test('麦克风暂停/恢复状态会转发给通话对端', async () => {
  const { hub, sockets, ids } = setup(2);
  const [a, b] = sockets;
  const [idA, idB] = ids;

  hub.handle(a, JSON.stringify({ type: 'call', to: idB }));
  hub.handle(b, JSON.stringify({ type: 'accept', to: idA }));

  hub.handle(a, JSON.stringify({ type: 'mic-paused' }));
  assert.deepEqual(b.last('mic-paused'), { type: 'mic-paused', from: idA });

  hub.handle(a, JSON.stringify({ type: 'mic-resumed' }));
  assert.deepEqual(b.last('mic-resumed'), { type: 'mic-resumed', from: idA });

  // 非通话关系时不得转发
  hub.handle(a, JSON.stringify({ type: 'hangup', to: idB }));
  const before = b.messages.length;
  hub.handle(a, JSON.stringify({ type: 'mic-paused' }));
  assert.equal(b.messages.length, before, '挂断后不应再转发麦克风状态');
});

test('视频通话标志随呼叫信令转发给被叫方', async () => {
  const { hub, sockets, ids } = setup(2);
  const [a, b] = sockets;
  const [idA, idB] = ids;

  hub.handle(a, JSON.stringify({ type: 'call', to: idB, video: true }));
  assert.equal(b.last('incoming').type, 'incoming');
  assert.equal(b.last('incoming').from, idA);
  assert.equal(b.last('incoming').fromUserId, null);
  assert.equal(b.last('incoming').video, true);

  // 挂断后再次发起纯语音呼叫，video 必须为 false 而不是残留 true
  hub.handle(b, JSON.stringify({ type: 'reject', to: idA }));
  hub.handle(a, JSON.stringify({ type: 'call', to: idB }));
  assert.equal(b.last('incoming').video, false);
});

test('call-friend：按账号呼叫好友在线终端，复用标准呼叫流程', async () => {
  const hub = new SignalingHub();
  const caller = new FakeSocket();
  const callee = new FakeSocket();
  hub.attach(caller, { clientKey: 'pc-1', userId: 11 });
  hub.attach(callee, { clientKey: 'phone-1', userId: 22 });
  const calleeId = callee.last('welcome').id;

  // 不在线的 userId → 报错而不是误路由
  hub.handle(caller, JSON.stringify({ type: 'call-friend', userId: 999 }));
  assert.equal(caller.last('error')?.message, '对方不在线，稍后再试');

  // 按账号呼叫 → 与 call 相同的状态机与 incoming（带 fromUserId 供前端显示姓名）
  hub.handle(caller, JSON.stringify({ type: 'call-friend', userId: 22 }));
  const friendCall = caller.last('calling');
  assert.equal(friendCall.type, 'calling');
  assert.equal(friendCall.to, calleeId);
  assert.equal(friendCall.toUserId, 22);
  assert.equal(friendCall.targetAwake, true);
  assert.ok(friendCall.callId);
  const friendIncoming = callee.last('incoming');
  assert.equal(friendIncoming.type, 'incoming');
  assert.equal(friendIncoming.from, caller.last('welcome').id);
  assert.equal(friendIncoming.fromUserId, 11);
  assert.equal(friendIncoming.video, false);
  assert.equal(friendIncoming.callId, friendCall.callId);
  assert.equal(hub.clients.get(caller).state, CLIENT_STATE.CALLING);
  assert.equal(hub.clients.get(callee).state, CLIENT_STATE.RINGING);

  // 呼叫自己 → 拒绝
  hub.handle(callee, JSON.stringify({ type: 'reject', to: caller.last('welcome').id }));
  hub.handle(caller, JSON.stringify({ type: 'call-friend', userId: 11 }));
  assert.equal(caller.last('error')?.message, '不能呼叫自己或空编号');
});

test('多终端振铃：同账号所有在线终端收到来电，首个接听者获得会话', async () => {
  const hub = new SignalingHub();
  const caller = new FakeSocket();
  const pc = new FakeSocket();
  const phone = new FakeSocket();
  hub.attach(caller, { clientKey: 'caller', userId: 11 });
  hub.attach(pc, { clientKey: 'pc', userId: 22 });
  hub.attach(phone, { clientKey: 'phone', userId: 22 });
  const callerId = caller.last('welcome').id;
  const pcId = pc.last('welcome').id;
  const phoneId = phone.last('welcome').id;

  hub.handle(caller, JSON.stringify({ type: 'call-friend', userId: 22, video: true }));
  assert.ok(pc.last('incoming'), '电脑端必须收到来电');
  assert.ok(phone.last('incoming'), '手机端也必须收到来电');
  assert.equal(pc.last('incoming').callId, phone.last('incoming').callId);
  assert.equal(caller.last('calling').ringCount, 2);

  // 手机接听：电脑收到"已在别处接听"，主叫只与手机协商
  hub.handle(phone, JSON.stringify({ type: 'accept', to: callerId, callId: phone.last('incoming').callId }));
  assert.equal(pc.last('hangup')?.reason, 'answered-elsewhere');
  assert.equal(caller.last('accepted')?.from, phoneId);
  assert.equal(hub.clients.get(caller).peerId, phoneId);
  assert.equal(hub.clients.get(caller).state, CLIENT_STATE.IN_CALL);

  const sdp = { type: 'offer', sdp: 'v=0' };
  hub.handle(caller, JSON.stringify({ type: 'offer', to: phoneId, sdp }));
  assert.equal(phone.last('offer')?.from, callerId);
  assert.equal(pc.last('offer'), undefined);
});

// ---------------- 多人会议房间 ----------------

test('房间加入：分配模式、同步已有成员、广播新人加入', async () => {
  const { hub, sockets, ids } = setup(3);
  hub.handle(sockets[0], JSON.stringify({ type: 'room-join', roomId: 'test-room', mode: 'mesh', name: '甲', video: true }));
  const joined = sockets[0].last('room-joined');
  assert.equal(joined.roomId, 'TEST-ROOM');
  assert.equal(joined.mode, 'mesh');
  assert.equal(joined.selfId, ids[0]);
  assert.deepEqual(joined.peers, []);

  hub.handle(sockets[1], JSON.stringify({ type: 'room-join', roomId: 'test-room', mode: 'sfu', name: '乙' }));
  const joined2 = sockets[1].last('room-joined');
  assert.equal(joined2.mode, 'mesh'); // 房间模式以创建者为准，后来者不覆盖
  assert.deepEqual(joined2.peers.map((p) => p.id), [ids[0]]);
  assert.equal(joined2.peers[0].name, '甲');
  assert.equal(joined2.peers[0].video, true);
  assert.equal(sockets[0].last('room-peer-joined').id, ids[1]);
});

test('房间内 offer/ice 按 to 定向转发，且不发给房间外成员', async () => {
  const { hub, sockets, ids } = setup(3);
  for (const s of sockets) hub.handle(s, JSON.stringify({ type: 'room-join', roomId: 'ROOM-1' }));
  hub.handle(sockets[0], JSON.stringify({ type: 'offer', to: ids[1], sdp: { type: 'offer', sdp: 'v=0' } }));
  assert.equal(sockets[1].last('offer').from, ids[0]);
  assert.equal(sockets[2].last('offer'), undefined);
  hub.handle(sockets[0], JSON.stringify({ type: 'ice', to: ids[1], candidate: { candidate: 'x' } }));
  assert.equal(sockets[1].last('ice').candidate.candidate, 'x');
  assert.equal(sockets[2].last('ice'), undefined);
});

test('room-signal 定向与广播两种路由', async () => {
  const { hub, sockets, ids } = setup(3);
  for (const s of sockets) hub.handle(s, JSON.stringify({ type: 'room-join', roomId: 'ROOM-1' }));
  hub.handle(sockets[0], JSON.stringify({ type: 'room-signal', to: ids[1], data: { kind: 'stroke', x: 1 } }));
  assert.deepEqual(sockets[1].last('room-signal').data, { kind: 'stroke', x: 1 });
  assert.equal(sockets[2].last('room-signal'), undefined);
  hub.handle(sockets[0], JSON.stringify({ type: 'room-signal', data: { kind: 'clear' } }));
  assert.deepEqual(sockets[1].last('room-signal').data, { kind: 'clear' });
  assert.deepEqual(sockets[2].last('room-signal').data, { kind: 'clear' });
});

test('房间模式切换广播给全体成员，离场广播且空房间回收', async () => {
  const { hub, sockets, ids } = setup(2);
  for (const s of sockets) hub.handle(s, JSON.stringify({ type: 'room-join', roomId: 'ROOM-1' }));
  hub.handle(sockets[1], JSON.stringify({ type: 'room-mode', mode: 'sfu' }));
  assert.equal(sockets[0].last('room-mode-changed').mode, 'sfu');
  assert.equal(sockets[1].last('room-mode-changed').mode, 'sfu');
  hub.handle(sockets[0], JSON.stringify({ type: 'room-leave' }));
  assert.equal(sockets[1].last('room-peer-left').id, ids[0]);
  hub.handle(sockets[1], JSON.stringify({ type: 'room-leave' }));
  assert.equal(hub.rooms.size, 0);
});

test('会议与 1:1 呼叫互斥', async () => {
  const { hub, sockets, ids } = setup(2);
  hub.handle(sockets[0], JSON.stringify({ type: 'room-join', roomId: 'ROOM-1' }));
  hub.handle(sockets[0], JSON.stringify({ type: 'call', to: ids[1] }));
  assert.equal(sockets[0].last('error').message, '请先离开会议再发起呼叫');
  hub.handle(sockets[1], JSON.stringify({ type: 'call', to: ids[0] }));
  assert.equal(sockets[1].last('busy').from, ids[0]);
});

// ============ P22：原生后台消息通道不污染通话路由 ============
test('P22：notifyOnly 终端不参与呼叫路由，避免来电被后台信使 WS 吞掉', async () => {
  const hub = new SignalingHub();
  const caller = new FakeSocket();
  const webview = new FakeSocket();
  const messenger = new FakeSocket(); // 原生后台信使 WS
  hub.attach(caller, { clientKey: 'caller', userId: 11 });
  hub.attach(webview, { clientKey: 'webview', userId: 22 });
  hub.attach(messenger, { notifyOnly: true, userId: 22 }); // ?notify=1
  const webviewId = webview.last('welcome').id;

  // findAllClientsByUserId 默认排除 notifyOnly；显式 includeNotify=true 才包含
  assert.equal(hub.findAllClientsByUserId(22).length, 1);
  assert.equal(hub.findAllClientsByUserId(22, true).length, 2);

  // 呼叫 22 → 只振铃 WebView，后台信使 WS 收不到来电（它无法处理信令）
  hub.handle(caller, JSON.stringify({ type: 'call-friend', userId: 22, video: true }));
  assert.ok(webview.last('incoming'), 'WebView 必须收到来电');
  assert.equal(messenger.last('incoming'), undefined, '后台信使 WS 不应收到来电');
  assert.equal(caller.last('calling').to, webviewId);
  assert.equal(caller.last('calling').ringCount, 1);

  // P26：对方只有后台信使在线（安卓退到后台）→ 由原生弹来电提醒，不再误报不在线
  const hub2 = new SignalingHub();
  const c2 = new FakeSocket();
  const m2 = new FakeSocket();
  hub2.attach(c2, { userId: 11 });
  hub2.attach(m2, { notifyOnly: true, userId: 22, clientKey: 'android-key' });
  hub2.handle(c2, JSON.stringify({ type: 'call-friend', userId: 22, video: true }));
  assert.equal(c2.last('error')?.message, undefined);
  assert.equal(c2.last('calling').viaNotify, true);
  assert.equal(m2.last('incoming')?.viaNotify, true);
  assert.equal(m2.last('incoming')?.video, true);
});

// ============ P26：后台信使代振铃 + 回前台转交 WebView ============
test('P26：后台信使不得顶替普通终端编号（即使同一 clientKey）', async () => {
  const hub = new SignalingHub();
  const webview = new FakeSocket();
  const messenger = new FakeSocket();
  hub.attach(webview, { clientKey: 'android-key', userId: 22 });
  const webviewId = webview.last('welcome').id;

  // 主 WS 断开进入休眠后，后台信使用同一 key 接入，必须新分配编号
  hub.detach(webview);
  hub.attach(messenger, { clientKey: 'android-key', notifyOnly: true, userId: 22 });
  const messengerId = messenger.last('welcome').id;
  assert.notEqual(messengerId, webviewId, '后台信使不能复用 WebView 终端编号');
  assert.equal(hub.byKey.get('android-key'), webviewId, 'byKey 仍指向 WebView 终端');
  assert.equal(hub.findAllClientsByUserId(22).length, 0);
  assert.equal(hub.findAllClientsByUserId(22, true).length, 1);
});

test('P26：原生上报后台后，休眠 WebView 不再抢占来电路由', async () => {
  const hub = new SignalingHub();
  const caller = new FakeSocket();
  const webview = new FakeSocket();
  const messenger = new FakeSocket();
  hub.attach(caller, { clientKey: 'caller', userId: 11 });
  hub.attach(webview, { clientKey: 'android-key', userId: 22 });
  hub.attach(messenger, { clientKey: 'android-key', notifyOnly: true, userId: 22 });

  hub.handle(messenger, JSON.stringify({ type: 'bg-state', foreground: false }));
  assert.equal(hub.clients.get(webview).awake, false, '原生 onPause 应把 WebView 标记为后台');
  hub.handle(caller, JSON.stringify({ type: 'call-friend', userId: 22 }));
  assert.equal(webview.last('incoming'), undefined, '后台 WebView 不应被选中振铃');
  assert.equal(caller.last('calling').viaNotify, true, '应改由后台信使代振铃');
  assert.ok(messenger.last('incoming'));

  hub.handle(messenger, JSON.stringify({ type: 'bg-state', foreground: true }));
  assert.equal(hub.clients.get(webview).awake, true, '回到前台应恢复活跃');
});

// ============ P36：后台状态同步鲁棒性（vivo WebView 误报防护） ============
test('P36：后台信使 key 与 WebView 不一致时，bg-state 按 userId 兜底标记休眠并代振铃', async () => {
  const hub = new SignalingHub();
  const caller = new FakeSocket();
  const webview = new FakeSocket();
  const messenger = new FakeSocket();
  hub.attach(caller, { clientKey: 'caller', userId: 11 });
  hub.attach(webview, { clientKey: 'web-key', userId: 22 });
  // 启动时序/页面重载导致两边 key 对不上，仍不能让呼叫落到冻结的 WebView
  hub.attach(messenger, { clientKey: 'stale-key', notifyOnly: true, userId: 22 });

  hub.handle(messenger, JSON.stringify({ type: 'bg-state', foreground: false }));
  assert.equal(hub.clients.get(webview).awake, false, 'userId 兜底应把 WebView 标为休眠');
  hub.handle(caller, JSON.stringify({ type: 'call-friend', userId: 22 }));
  assert.equal(webview.last('incoming'), undefined, '休眠 WebView 不应收到来电');
  assert.equal(caller.last('calling').viaNotify, true, '应由后台信使代振铃');
  assert.ok(messenger.last('incoming'));
});

test('P36：JS 误发 wake 后，原生心跳再次上报后台能纠正状态', async () => {
  const hub = new SignalingHub();
  const caller = new FakeSocket();
  const webview = new FakeSocket();
  const messenger = new FakeSocket();
  hub.attach(caller, { clientKey: 'caller', userId: 11 });
  hub.attach(webview, { clientKey: 'android-key', userId: 22 });
  hub.attach(messenger, { clientKey: 'android-key', notifyOnly: true, userId: 22 });

  // 原生 onPause 上报后台
  hub.handle(messenger, JSON.stringify({ type: 'bg-state', foreground: false }));
  assert.equal(hub.clients.get(webview).awake, false);
  // 旧缓存 JS 的不可靠 visibilitychange 误发 wake（vivo 冻结前常见）
  hub.handle(webview, JSON.stringify({ type: 'wake' }));
  assert.equal(hub.clients.get(webview).awake, true, 'wake 会短暂把状态改回前台');
  // 原生 10s 兜底心跳重新声明后台，必须纠正回来
  hub.handle(messenger, JSON.stringify({ type: 'bg-state', foreground: false }));
  assert.equal(hub.clients.get(webview).awake, false, '心跳应恢复权威后台状态');

  hub.handle(caller, JSON.stringify({ type: 'call-friend', userId: 22 }));
  assert.equal(webview.last('incoming'), undefined, '最终仍应走后台信使');
  assert.equal(caller.last('calling').viaNotify, true);
  assert.ok(messenger.last('incoming'));
});

test('P26：WebView 带同一 key 重连时，后台来电转交到 WebView 并可接听', async () => {
  const hub = new SignalingHub();
  const caller = new FakeSocket();
  const messenger = new FakeSocket();
  hub.attach(caller, { clientKey: 'caller', userId: 11 });
  hub.attach(messenger, { clientKey: 'android-key', notifyOnly: true, userId: 22 });
  hub.handle(caller, JSON.stringify({ type: 'call-friend', userId: 22, video: true }));
  assert.ok(messenger.last('incoming'), '后台信使应先收到来电提醒');

  const back = new FakeSocket();
  hub.attach(back, { clientKey: 'android-key', userId: 22 });
  const incoming = back.last('incoming');
  assert.ok(incoming, 'WebView 重连后必须收到转交的来电');
  assert.equal(incoming.handedOff, true);
  assert.equal(incoming.callId, messenger.last('incoming').callId);
  assert.equal(caller.last('calling').to, back.last('welcome').id, '主叫目标应切换到 WebView 终端');

  hub.handle(back, JSON.stringify({ type: 'accept' }));
  assert.ok(caller.last('accepted'), '转交后应能正常接听');
});

test('P22：振铃中某一终端断开不误挂主叫，全部终端不可达才提示离线', async () => {
  const hub = new SignalingHub();
  const caller = new FakeSocket();
  const phone = new FakeSocket();
  const pc = new FakeSocket();
  hub.attach(caller, { clientKey: 'caller', userId: 11 });
  hub.attach(phone, { clientKey: 'phone', userId: 22 });
  hub.attach(pc, { clientKey: 'pc', userId: 22 });

  hub.handle(caller, JSON.stringify({ type: 'call-friend', userId: 22 }));
  assert.equal(caller.last('calling').ringCount, 2);

  // 手机端振铃中断开 → 主叫不应收到 peer-left，通话状态保持
  hub.detach(phone);
  assert.equal(caller.last('hangup'), undefined, '仅一个终端断开不应挂掉主叫');
  assert.equal(hub.clients.get(caller).state, CLIENT_STATE.CALLING);

  // 电脑端也断开 → 全部振铃终端不可达，主叫才收到 peer-left
  hub.detach(pc);
  assert.equal(caller.last('hangup')?.reason, 'peer-left');
  assert.equal(hub.clients.get(caller).state, CLIENT_STATE.IDLE);
});

// ============ P27：后台来电通知竞态修复 ============
test('P27：后台信使断开不清掉来电，重连后接管并重新提醒', async () => {
  const hub = new SignalingHub({ notifyRingGraceMs: 5000 });
  const caller = new FakeSocket();
  const messenger = new FakeSocket();
  hub.attach(caller, { clientKey: 'caller', userId: 11 });
  hub.attach(messenger, { clientKey: 'android-key', notifyOnly: true, userId: 22 });
  hub.handle(caller, JSON.stringify({ type: 'call-friend', userId: 22, video: true }));
  const callId = messenger.last('incoming').callId;

  hub.detach(messenger);
  assert.equal(caller.last('hangup'), undefined, '信使 WS 短暂断开不能立刻挂断主叫');
  assert.equal(hub.clients.get(caller).state, CLIENT_STATE.CALLING);

  const messenger2 = new FakeSocket();
  hub.attach(messenger2, { clientKey: 'android-key', notifyOnly: true, userId: 22 });
  assert.equal(messenger2.last('incoming')?.callId, callId, '新 WS 应接管并重新弹出同一来电');
  assert.equal(messenger2.last('incoming')?.video, true);
  assert.equal(caller.last('hangup'), undefined);

  const back = new FakeSocket();
  hub.attach(back, { clientKey: 'android-key', userId: 22 });
  assert.equal(back.last('incoming')?.handedOff, true, '回前台后来电应转交 WebView');
  assert.equal(caller.last('calling')?.to, back.last('welcome').id);
  hub.handle(back, JSON.stringify({ type: 'accept' }));
  assert.ok(caller.last('accepted'), '转交后仍可正常接听');
});

test('P27：后台信使振铃宽限期到期才通知主叫未接听', async () => {
  let clock = 1_700_000_000_000;
  const hub = new SignalingHub({ now: () => clock, notifyRingGraceMs: 5000 });
  const caller = new FakeSocket();
  const messenger = new FakeSocket();
  hub.attach(caller, { clientKey: 'caller', userId: 11 });
  hub.attach(messenger, { clientKey: 'android-key', notifyOnly: true, userId: 22 });
  hub.handle(caller, JSON.stringify({ type: 'call-friend', userId: 22 }));
  hub.detach(messenger);

  clock += 4000;
  hub.sweep();
  assert.equal(caller.last('hangup'), undefined, '宽限期内不应挂断');

  clock += 2000;
  hub.sweep();
  assert.equal(caller.last('hangup')?.reason, 'no-answer');
  assert.equal(hub.clients.get(caller).state, CLIENT_STATE.IDLE);
});

test('反向呼叫（apiCall）：坐席终端休眠（页签切后台）仍可发起，不误判为不在线', async () => {
  const hub = new SignalingHub();
  const agent = new FakeSocket();
  const gateway = new FakeSocket();
  hub.attach(agent, { clientKey: 'agent-pc', userId: 11 });
  hub.attach(gateway, { clientKey: 'gateway-screen', userId: 22 });
  const gatewayId = gateway.last('welcome').id;

  // 坐席在配置页点「呼叫网关」：工作台页签已切到后台 → 终端休眠
  hub.handle(agent, JSON.stringify({ type: 'sleep' }));
  assert.equal(hub.clients.get(agent).awake, false, '前置条件：坐席终端已休眠');

  const out = hub.apiCall(11, hub.findAllClientsByUserId(22), { meta: { targetName: '网关 100000100008' } });
  assert.equal(out.ok, true, '休眠只是不在前台，WS 还在，呼叫必须照常发起');
  assert.equal(agent.last('calling').to, gatewayId);
  assert.equal(agent.last('calling').toName, '网关 100000100008', '设备账号不是好友，名称由服务端下发');
  assert.equal(gateway.last('incoming').from, agent.last('welcome').id);

  // 坐席确实没有任何在线终端时才算离线
  hub.detach(agent);
  const offline = hub.apiCall(11, hub.findAllClientsByUserId(22));
  assert.equal(offline.ok, false);
  assert.equal(offline.code, 'CALLER_OFFLINE');
});

test('反向呼叫（apiCall）：前台终端优先，多个终端里挑醒着的那个当主叫', async () => {
  const hub = new SignalingHub();
  const asleep = new FakeSocket();
  const awake = new FakeSocket();
  const gateway = new FakeSocket();
  hub.attach(asleep, { clientKey: 'agent-bg', userId: 11 });
  hub.attach(awake, { clientKey: 'agent-fg', userId: 11 });
  hub.attach(gateway, { clientKey: 'gateway-screen', userId: 22 });
  hub.handle(asleep, JSON.stringify({ type: 'sleep' }));

  const out = hub.apiCall(11, hub.findAllClientsByUserId(22));
  assert.equal(out.ok, true);
  assert.equal(hub.clients.get(awake).state, CLIENT_STATE.CALLING, '应由前台终端发起');
  assert.equal(hub.clients.get(asleep).state, CLIENT_STATE.IDLE);
});

// ============ P35：转交后 WebView 短暂断连不应误挂主叫 ============
test('P35：后台来电转交 WebView 后短暂断连重连，主叫不被误挂且来电恢复', async () => {
  const hub = new SignalingHub({ notifyRingGraceMs: 5000 });
  const caller = new FakeSocket();
  const webview = new FakeSocket();
  const messenger = new FakeSocket();
  hub.attach(caller, { clientKey: 'caller', userId: 11 });
  hub.attach(webview, { clientKey: 'android-key', userId: 22 });
  hub.attach(messenger, { clientKey: 'android-key', notifyOnly: true, userId: 22 });
  hub.detach(webview); // WebView 退后台断开，只剩后台信使

  // 主叫呼叫 → 后台信使代振铃 → 回前台转交 WebView
  hub.handle(caller, JSON.stringify({ type: 'call-friend', userId: 22, video: true }));
  assert.ok(messenger.last('incoming'));
  const callId = messenger.last('incoming').callId;
  // WebView 回前台重连（复用同一 clientKey），服务端把后台信使的来电转交回来
  const webviewBack = new FakeSocket();
  hub.attach(webviewBack, { clientKey: 'android-key', userId: 22 });
  assert.equal(webviewBack.last('incoming')?.handedOff, true, 'WebView 应收到转交来电');
  assert.equal(hub.clients.get(caller).state, CLIENT_STATE.CALLING);
  assert.equal(caller.last('calling')?.peerChanged, true, '主叫应收到目标变更');

  // WebView 因 Activity 重建短暂断连
  hub.detach(webviewBack);
  assert.equal(caller.last('hangup'), undefined, '断连不能立刻给主叫发 peer-left');
  assert.equal(hub.clients.get(caller).state, CLIENT_STATE.CALLING);
  const handedOffClient = [...hub.byId.values()].find((c) => c.handedOff && !c.socket);
  assert.ok(handedOffClient?.ringGraceUntil, '转交来电应进入宽限期');

  // WebView 重连：重新弹来电，主叫仍振铃，接听可继续
  const webview2 = new FakeSocket();
  hub.attach(webview2, { clientKey: 'android-key', userId: 22 });
  const welcome = webview2.last('welcome');
  assert.equal(welcome?.resumedRing, true, 'welcome 应标记来电恢复');
  assert.equal(welcome?.callState, CLIENT_STATE.RINGING);
  assert.equal(webview2.last('incoming')?.callId, callId, '应重新弹同一来电');
  assert.equal(caller.last('hangup'), undefined);

  hub.handle(webview2, JSON.stringify({ type: 'accept' }));
  assert.ok(caller.last('accepted'), '恢复后仍可正常接听');
  assert.equal(caller.last('accepted').from, welcome.id);
});

// ============ P36：转交就发生在重连的 attach 里，welcome 必须标记恢复振铃 ============
test('P36：后台来电在 WebView 重连时转交，welcome 带 resumedRing 不被当残留清掉', async () => {
  const hub = new SignalingHub({ notifyRingGraceMs: 5000 });
  const caller = new FakeSocket();
  const webview = new FakeSocket();
  const messenger = new FakeSocket();
  hub.attach(caller, { clientKey: 'caller', userId: 11 });
  hub.attach(webview, { clientKey: 'android-key', userId: 22 });
  hub.attach(messenger, { clientKey: 'android-key', notifyOnly: true, userId: 22 });
  hub.handle(messenger, JSON.stringify({ type: 'bg-state', foreground: false }));
  hub.detach(webview);

  // 主叫呼叫 → 后台信使代振铃（WebView 已断开）
  hub.handle(caller, JSON.stringify({ type: 'call-friend', userId: 22, video: true }));
  const callId = messenger.last('incoming').callId;

  // WebView 回前台重连：转交就发生在这一次 attach 里
  const webviewBack = new FakeSocket();
  hub.attach(webviewBack, { clientKey: 'android-key', userId: 22 });
  const welcome = webviewBack.last('welcome');
  assert.equal(webviewBack.last('incoming')?.handedOff, true, '应已转交来电');
  assert.equal(welcome?.callState, CLIENT_STATE.RINGING, 'welcome 应带振铃状态');
  assert.equal(welcome?.resumedRing, true, 'welcome 必须标记恢复振铃，否则客户端会 reset-call');
  assert.equal(webviewBack.last('incoming')?.callId, callId, '应重新弹同一来电');
  assert.equal(caller.last('hangup'), undefined, '主叫不应收到 stale 挂断');
  assert.equal(hub.clients.get(caller).state, CLIENT_STATE.CALLING, '主叫应仍在振铃');

  hub.handle(webviewBack, JSON.stringify({ type: 'accept' }));
  assert.ok(caller.last('accepted'), '恢复后仍可正常接听');
});

// ============ P37：WebView 重建后 clientKey 变化，仍需按 userId 兜底转交来电 ============
test('P37：WebView 用新 clientKey 重连时，后台来电仍能按 userId 兜底转交', async () => {
  const hub = new SignalingHub({ notifyRingGraceMs: 5000 });
  const caller = new FakeSocket();
  const webview = new FakeSocket();
  const messenger = new FakeSocket();
  hub.attach(caller, { clientKey: 'caller', userId: 11 });
  hub.attach(webview, { clientKey: 'android-key-old', userId: 22 });
  hub.attach(messenger, { clientKey: 'android-key-old', notifyOnly: true, userId: 22 });
  hub.handle(messenger, JSON.stringify({ type: 'bg-state', foreground: false }));
  hub.detach(webview);

  // 主叫呼叫 → 后台信使代振铃（key 仍是 android-key-old）
  hub.handle(caller, JSON.stringify({ type: 'call-friend', userId: 22, video: true }));
  const callId = messenger.last('incoming').callId;

  // WebView 因 Activity 重建用【全新 key】重连，与信使的 linkedKey 不一致
  const webviewBack = new FakeSocket();
  hub.attach(webviewBack, { clientKey: 'android-key-NEW', userId: 22 });
  assert.equal(webviewBack.last('incoming')?.handedOff, true, 'key 不一致时仍应按 userId 转交来电');
  assert.equal(webviewBack.last('incoming')?.callId, callId, '应转交同一来电');
  assert.equal(hub.clients.get(caller).state, CLIENT_STATE.CALLING, '主叫应仍在振铃');

  hub.handle(webviewBack, JSON.stringify({ type: 'accept' }));
  assert.ok(caller.last('accepted'), '转交后仍可正常接听');
});
