'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createDb, migrate, closeDb, createUser,
  upsertConversation, sendFriendRequest, acceptFriendRequest,
} = require('../../lib/db');
const { createChatService } = require('../../lib/services/chat');

function setup(t) {
  const db = createDb({ dataDir: ':memory:' });
  t.after(async () => closeDb(db));
  migrate(db);
  const sent = []; // [{ clientId, payload }]
  const clients = new Map(); // userId → client
  function mkClient(userId, roomId = null) {
    const c = { userId, id: `p${userId}`, socket: {}, roomId };
    clients.set(userId, c);
    return c;
  }
  const hub = {
    findClientByUserId: (uid) => clients.get(uid) || null,
    findAllClientsByUserId: (uid) => (clients.get(uid) ? [clients.get(uid)] : []),
    roomClients: (roomId) => [...clients.values()].filter((c) => c.roomId === roomId),
    sendToClient: (c, payload) => { if (c) sent.push({ clientId: c.userId, payload }); },
  };
  return { db, hub, sent, mkClient };
}

test('chat: 群聊发送落库并广播给房间成员', async (t) => {
  const { db, hub, sent, mkClient } = setup(t);
  const a = mkClient(1, 'TEAM01');
  const b = mkClient(2, 'TEAM01');
  const outsider = mkClient(3, 'OTHER');
  const chat = createChatService({ db, hub });
  assert.equal(chat.handle(1, { type: 'chat-send', roomId: 'TEAM01', kind: 'text', content: '大家好', clientMid: 'c1' }), true);
  await chat.flush();
  assert.equal(sent.length, 2, '仅房间内两人收到');
  assert.equal(sent[0].payload.type, 'chat-message');
  assert.equal(sent[0].payload.message.content, '大家好');
  const conv = await upsertConversation(db, { type: 'room', roomId: 'TEAM01' });
  assert.equal(sent[0].payload.message.seq, 1);
  // 非成员发送被拒
  assert.equal(chat.handle(3, { type: 'chat-send', roomId: 'TEAM01', content: 'hi' }), true);
  await chat.flush();
  const err = sent.find((s) => s.payload.type === 'chat-error');
  assert.ok(err);
});

test('chat: 群聊历史返回', async (t) => {
  const { db, hub, sent, mkClient } = setup(t);
  mkClient(1, 'R2');
  const chat = createChatService({ db, hub });
  chat.handle(1, { type: 'chat-send', roomId: 'R2', content: 'one', clientMid: 'a' });
  await chat.flush();
  chat.handle(1, { type: 'chat-send', roomId: 'R2', content: 'two', clientMid: 'b' });
  await chat.flush();
  chat.handle(1, { type: 'chat-history', roomId: 'R2', limit: 10 });
  await chat.flush();
  const hist = sent.find((s) => s.payload.type === 'chat-history-result');
  assert.equal(hist.payload.messages.length, 2);
  assert.equal(hist.payload.messages[0].content, 'one');
});

test('chat: 私聊需互为好友，在线直推 + 离线落库', async (t) => {
  const { db, hub, sent, mkClient } = setup(t);
  const a = await createUser(db, { phone: '13900000001', email: 'a@x.cn', name: 'A', passwordHash: 'H' });
  const b = await createUser(db, { phone: '13900000002', email: 'b@x.cn', name: 'B', passwordHash: 'H' });
  mkClient(a.id); // A 在线
  // B 不在线
  const chat = createChatService({ db, hub });
  // 非好友发私聊被拒
  chat.handle(a.id, { type: 'dm-send', toUserId: b.id, content: 'hi' });
  await chat.flush();
  assert.ok(sent.some((s) => s.payload.type === 'dm-error'));
  // 建立好友
  await sendFriendRequest(db, a.id, b.id);
  await acceptFriendRequest(db, b.id, a.id);
  sent.length = 0;
  chat.handle(a.id, { type: 'dm-send', toUserId: b.id, content: '你好', clientMid: 'd1' });
  await chat.flush();
  // 发送者收到 ack
  assert.ok(sent.some((s) => s.clientId === a.id && s.payload.ack === true));
  // B 离线，无直推
  assert.equal(sent.some((s) => s.clientId === b.id), false);
  // B 上线后拉历史能看到
  mkClient(b.id);
  chat.handle(b.id, { type: 'dm-history', peerId: a.id });
  await chat.flush();
  const hist = sent.find((s) => s.payload.type === 'chat-history-result' && s.clientId === b.id);
  assert.equal(hist.payload.messages.length, 1);
  assert.equal(hist.payload.messages[0].content, '你好');
});

test('chat: 好友搜索→申请→同意→列表全流程', async (t) => {
  const { db, hub, sent, mkClient } = setup(t);
  const a = await createUser(db, { phone: '13900000011', email: 'f1@x.cn', name: '甲', passwordHash: 'H' });
  const b = await createUser(db, { phone: '13900000012', email: 'f2@x.cn', name: '乙', passwordHash: 'H' });
  mkClient(a.id); mkClient(b.id);
  const chat = createChatService({ db, hub });
  chat.handle(a.id, { type: 'friend-search', q: 'f2@x.cn' });
  await chat.flush();
  const search = sent.find((s) => s.payload.type === 'friend-search-result' && s.clientId === a.id);
  assert.equal(search.payload.users.length, 1);
  chat.handle(a.id, { type: 'friend-request', toUserId: b.id });
  await chat.flush();
  assert.ok(sent.some((s) => s.clientId === b.id && s.payload.type === 'friend-requested'));
  chat.handle(b.id, { type: 'friend-accept', fromUserId: a.id });
  await chat.flush();
  assert.ok(sent.some((s) => s.clientId === a.id && s.payload.type === 'friend-accepted'));
  chat.handle(a.id, { type: 'friend-list' });
  await chat.flush();
  const list = sent.find((s) => s.payload.type === 'friend-list-result' && s.clientId === a.id);
  assert.equal(list.payload.friends.length, 1);
});

test('chat: 好友申请方向区分（发起方不能同意自己）', async (t) => {
  const { db, hub, sent, mkClient } = setup(t);
  const a = await createUser(db, { phone: '13900000021', email: 'g1@x.cn', name: '发起方', passwordHash: 'H' });
  const b = await createUser(db, { phone: '13900000022', email: 'g2@x.cn', name: '接收方', passwordHash: 'H' });
  mkClient(a.id); mkClient(b.id);
  const chat = createChatService({ db, hub });
  chat.handle(a.id, { type: 'friend-request', toUserId: b.id });
  await chat.flush();

  // 双方各自的待处理视图：发起方看到 outgoing，接收方看到 incoming
  chat.handle(a.id, { type: 'friend-pending' });
  await chat.flush();
  const aPend = sent.filter((s) => s.clientId === a.id && s.payload.type === 'friend-pending-result').pop().payload.pending;
  assert.equal(aPend.length, 1, '发起方应看到自己发出的申请');
  assert.equal(aPend[0].incoming, false, '发起方视角是 outgoing');
  assert.equal(aPend[0].user.id, b.id, 'outgoing 的对方应是接收方');

  chat.handle(b.id, { type: 'friend-pending' });
  await chat.flush();
  const bPend = sent.filter((s) => s.clientId === b.id && s.payload.type === 'friend-pending-result').pop().payload.pending;
  assert.equal(bPend.length, 1);
  assert.equal(bPend[0].incoming, true, '接收方视角是 incoming');
  assert.equal(bPend[0].requester, a.id);
  assert.equal(bPend[0].user.id, a.id, 'incoming 的对方应是发起方');

  // 发起方尝试"同意自己"必须无效（关系仍为 pending）
  chat.handle(a.id, { type: 'friend-accept', fromUserId: a.id });
  await chat.flush();
  const rel = db.prepare('SELECT status FROM friendships WHERE user_a=? AND user_b=?').get(Math.min(a.id, b.id), Math.max(a.id, b.id));
  assert.equal(rel.status, 'pending');

  // 接收方同意后：关系 accepted，且自己的待处理立即清空（界面不会像"没反应"）
  chat.handle(b.id, { type: 'friend-accept', fromUserId: a.id });
  await chat.flush();
  assert.equal(db.prepare('SELECT status FROM friendships WHERE user_a=? AND user_b=?').get(Math.min(a.id, b.id), Math.max(a.id, b.id)).status, 'accepted');
  const after = sent.filter((s) => s.clientId === b.id && s.payload.type === 'friend-pending-result').pop().payload.pending;
  assert.equal(after.length, 0, '同意后待处理列表必须清空');
  assert.ok(sent.some((s) => s.clientId === a.id && s.payload.type === 'friend-accepted'));
});

test('chat: 撤回自己发出的申请', async (t) => {
  const { db, hub, sent, mkClient } = setup(t);
  const a = await createUser(db, { phone: '13900000031', email: 'h1@x.cn', name: '甲', passwordHash: 'H' });
  const b = await createUser(db, { phone: '13900000032', email: 'h2@x.cn', name: '乙', passwordHash: 'H' });
  mkClient(a.id); mkClient(b.id);
  const chat = createChatService({ db, hub });
  chat.handle(a.id, { type: 'friend-request', toUserId: b.id });
  await chat.flush();
  chat.handle(a.id, { type: 'friend-cancel', toUserId: b.id });
  await chat.flush();
  const row = db.prepare('SELECT status FROM friendships WHERE user_a=? AND user_b=?').get(Math.min(a.id, b.id), Math.max(a.id, b.id));
  assert.equal(row, undefined, '撤回后申请记录应删除');
  const aPend = sent.filter((s) => s.clientId === a.id && s.payload.type === 'friend-pending-result').pop().payload.pending;
  assert.equal(aPend.length, 0);
});

test('chat: 未知非聊天类型不处理（交回 signaling）', async (t) => {
  const { db, hub } = setup(t);
  const chat = createChatService({ db, hub });
  assert.equal(chat.handle(1, { type: 'room-join', roomId: 'X' }), false);
  assert.equal(chat.handle(1, { type: 'call', to: 'p2' }), false);
  // 回归：这些都以 call- / meeting- 等前缀命名，但属于 signaling.js。
  // 一旦被聊天层「前缀放行」吞掉，真实表现是「呼叫方毫无反应、被叫方收不到来电」。
  for (const type of ['call-friend', 'accept', 'reject', 'hangup', 'offer', 'answer', 'ice', 'meeting-join']) {
    assert.equal(chat.handle(1, { type }), false, `${type} 必须交回 signaling`);
  }
});

test('chat: 私聊历史分页——每页 20 条、hasMore、beforeSeq 向前翻页', async (t) => {
  const { db, hub, sent, mkClient } = setup(t);
  mkClient(1); mkClient(2);
  await createUser(db, { phone: '13700000001', email: 'pg1@t.cn', name: '甲', passwordHash: 'x' });
  await createUser(db, { phone: '13700000002', email: 'pg2@t.cn', name: '乙', passwordHash: 'x' });
  await sendFriendRequest(db, 1, 2); await acceptFriendRequest(db, 2, 1);
  const chat = createChatService({ db, hub });
  // 连续发 45 条私聊消息
  for (let i = 1; i <= 45; i += 1) {
    chat.handle(1, { type: 'dm-send', toUserId: 2, kind: 'text', content: `m${i}`, clientMid: `pg-${i}` });
    await chat.flush();
  }
  const history = async (beforeSeq) => {
    sent.length = 0;
    chat.handle(1, { type: 'dm-history', peerId: 2, limit: 20, ...(beforeSeq ? { beforeSeq } : {}) });
    await chat.flush();
    return sent.find((s) => s.payload.type === 'chat-history-result')?.payload;
  };
  const p1 = await history();
  assert.equal(p1.messages.length, 20, '第一页 20 条');
  assert.equal(p1.hasMore, true, '还有更早消息');
  assert.equal(p1.messages[0].content, 'm26', '第一页从 m26 开始（最新 m45）');
  assert.equal(p1.messages[19].content, 'm45');
  const p2 = await history(p1.messages[0].seq);
  assert.equal(p2.messages.length, 20, '第二页 20 条');
  assert.equal(p2.hasMore, true);
  assert.equal(p2.messages[0].content, 'm6');
  const p3 = await history(p2.messages[0].seq);
  assert.equal(p3.messages.length, 5, '最后一页 5 条');
  assert.equal(p3.hasMore, false, '没有更早消息');
  assert.equal(p3.messages[0].content, 'm1');
});
