'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createDb, migrate, closeDb, createUser,
  upsertConversation, sendFriendRequest, acceptFriendRequest,
} = require('../lib/db');
const { createChatService } = require('../lib/services/chat');

function setup(t) {
  const db = createDb({ dataDir: ':memory:' });
  t.after(() => closeDb(db));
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

test('chat: 群聊发送落库并广播给房间成员', (t) => {
  const { db, hub, sent, mkClient } = setup(t);
  const a = mkClient(1, 'TEAM01');
  const b = mkClient(2, 'TEAM01');
  const outsider = mkClient(3, 'OTHER');
  const chat = createChatService({ db, hub });
  assert.equal(chat.handle(1, { type: 'chat-send', roomId: 'TEAM01', kind: 'text', content: '大家好', clientMid: 'c1' }), true);
  assert.equal(sent.length, 2, '仅房间内两人收到');
  assert.equal(sent[0].payload.type, 'chat-message');
  assert.equal(sent[0].payload.message.content, '大家好');
  const conv = upsertConversation(db, { type: 'room', roomId: 'TEAM01' });
  assert.equal(sent[0].payload.message.seq, 1);
  // 非成员发送被拒
  assert.equal(chat.handle(3, { type: 'chat-send', roomId: 'TEAM01', content: 'hi' }), true);
  const err = sent.find((s) => s.payload.type === 'chat-error');
  assert.ok(err);
});

test('chat: 群聊历史返回', (t) => {
  const { db, hub, sent, mkClient } = setup(t);
  mkClient(1, 'R2');
  const chat = createChatService({ db, hub });
  chat.handle(1, { type: 'chat-send', roomId: 'R2', content: 'one', clientMid: 'a' });
  chat.handle(1, { type: 'chat-send', roomId: 'R2', content: 'two', clientMid: 'b' });
  chat.handle(1, { type: 'chat-history', roomId: 'R2', limit: 10 });
  const hist = sent.find((s) => s.payload.type === 'chat-history-result');
  assert.equal(hist.payload.messages.length, 2);
  assert.equal(hist.payload.messages[0].content, 'one');
});

test('chat: 私聊需互为好友，在线直推 + 离线落库', (t) => {
  const { db, hub, sent, mkClient } = setup(t);
  const a = createUser(db, { phone: '13900000001', email: 'a@x.cn', name: 'A', passwordHash: 'H' });
  const b = createUser(db, { phone: '13900000002', email: 'b@x.cn', name: 'B', passwordHash: 'H' });
  mkClient(a.id); // A 在线
  // B 不在线
  const chat = createChatService({ db, hub });
  // 非好友发私聊被拒
  chat.handle(a.id, { type: 'dm-send', toUserId: b.id, content: 'hi' });
  assert.ok(sent.some((s) => s.payload.type === 'dm-error'));
  // 建立好友
  sendFriendRequest(db, a.id, b.id);
  acceptFriendRequest(db, b.id, a.id);
  sent.length = 0;
  chat.handle(a.id, { type: 'dm-send', toUserId: b.id, content: '你好', clientMid: 'd1' });
  // 发送者收到 ack
  assert.ok(sent.some((s) => s.clientId === a.id && s.payload.ack === true));
  // B 离线，无直推
  assert.equal(sent.some((s) => s.clientId === b.id), false);
  // B 上线后拉历史能看到
  mkClient(b.id);
  chat.handle(b.id, { type: 'dm-history', peerId: a.id });
  const hist = sent.find((s) => s.payload.type === 'chat-history-result' && s.clientId === b.id);
  assert.equal(hist.payload.messages.length, 1);
  assert.equal(hist.payload.messages[0].content, '你好');
});

test('chat: 好友搜索→申请→同意→列表全流程', (t) => {
  const { db, hub, sent, mkClient } = setup(t);
  const a = createUser(db, { phone: '13900000011', email: 'f1@x.cn', name: '甲', passwordHash: 'H' });
  const b = createUser(db, { phone: '13900000012', email: 'f2@x.cn', name: '乙', passwordHash: 'H' });
  mkClient(a.id); mkClient(b.id);
  const chat = createChatService({ db, hub });
  chat.handle(a.id, { type: 'friend-search', q: 'f2@x.cn' });
  const search = sent.find((s) => s.payload.type === 'friend-search-result' && s.clientId === a.id);
  assert.equal(search.payload.users.length, 1);
  chat.handle(a.id, { type: 'friend-request', toUserId: b.id });
  assert.ok(sent.some((s) => s.clientId === b.id && s.payload.type === 'friend-requested'));
  chat.handle(b.id, { type: 'friend-accept', fromUserId: a.id });
  assert.ok(sent.some((s) => s.clientId === a.id && s.payload.type === 'friend-accepted'));
  chat.handle(a.id, { type: 'friend-list' });
  const list = sent.find((s) => s.payload.type === 'friend-list-result' && s.clientId === a.id);
  assert.equal(list.payload.friends.length, 1);
});

test('chat: 未知非聊天类型不处理（交回 signaling）', (t) => {
  const { db, hub } = setup(t);
  const chat = createChatService({ db, hub });
  assert.equal(chat.handle(1, { type: 'room-join', roomId: 'X' }), false);
  assert.equal(chat.handle(1, { type: 'call', to: 'p2' }), false);
});
