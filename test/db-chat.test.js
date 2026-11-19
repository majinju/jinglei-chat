'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createDb, migrate, closeDb,
  createUser,
  upsertConversation, appendMessage, listMessages, nextSeq,
  sendFriendRequest, acceptFriendRequest, blockFriend, listFriends, friendStatus,
  createContactGroup, listContactGroups, addFriendToGroup,
  findUsersByQuery,
} = require('../lib/db');

function fresh(t) {
  const db = createDb({ dataDir: ':memory:' });
  t.after(() => closeDb(db));
  migrate(db);
  return db;
}

function mkUser(db, phone, email, name) {
  return createUser(db, { phone, email, name, passwordHash: 'H' });
}

test('db-chat: 群聊会话 upsert 去重 + 私聊会话规范化', (t) => {
  const db = fresh(t);
  const c1 = upsertConversation(db, { type: 'room', roomId: 'TEAM01' });
  const c2 = upsertConversation(db, { type: 'room', roomId: 'TEAM01' });
  assert.equal(c1, 'room:TEAM01');
  assert.equal(c2, c1);
  const a = mkUser(db, '13700000001', 'a@x.cn', 'A');
  const b = mkUser(db, '13700000002', 'b@x.cn', 'B');
  const dm1 = upsertConversation(db, { type: 'dm', userA: b.id, userB: a.id });
  const dm2 = upsertConversation(db, { type: 'dm', userA: a.id, userB: b.id });
  assert.equal(dm1, `dm:${a.id}:${b.id}`);
  assert.equal(dm2, dm1);
});

test('db-chat: 消息追加/排序/clientMid 去重/seq 递增', (t) => {
  const db = fresh(t);
  const conv = upsertConversation(db, { type: 'room', roomId: 'R1' });
  const s1 = nextSeq(db, conv);
  appendMessage(db, { convId: conv, senderId: 1, kind: 'text', content: '你好', clientMid: 'm1', seq: s1, createdAt: new Date().toISOString() });
  // 重复 clientMid 不重复插入
  appendMessage(db, { convId: conv, senderId: 1, kind: 'text', content: '你好', clientMid: 'm1', seq: s1, createdAt: new Date().toISOString() });
  const s2 = nextSeq(db, conv);
  assert.equal(s2, s1 + 1);
  appendMessage(db, { convId: conv, senderId: 2, kind: 'emoji', content: '👍', clientMid: 'm2', seq: s2, createdAt: new Date().toISOString() });
  const all = listMessages(db, conv, { limit: 10 });
  assert.equal(all.length, 2);
  assert.equal(all[0].content, '你好');
  assert.equal(all[1].content, '👍');
  const small = listMessages(db, conv, { limit: 1 });
  assert.equal(small.length, 1);
  assert.equal(small[0].content, '👍');
});

test('db-chat: 好友申请-同意-拉黑状态机', (t) => {
  const db = fresh(t);
  const a = mkUser(db, '13700000011', 'f1@x.cn', '甲');
  const b = mkUser(db, '13700000012', 'f2@x.cn', '乙');
  sendFriendRequest(db, a.id, b.id);
  assert.equal(friendStatus(db, a.id, b.id).status, 'pending');
  assert.equal(friendStatus(db, a.id, b.id).requester, a.id);
  acceptFriendRequest(db, b.id, a.id);
  assert.equal(friendStatus(db, a.id, b.id).status, 'accepted');
  assert.equal(listFriends(db, a.id).length, 1);
  assert.equal(listFriends(db, a.id)[0].id, b.id);
  blockFriend(db, a.id, b.id);
  assert.equal(friendStatus(db, a.id, b.id).status, 'blocked');
  assert.equal(listFriends(db, a.id).length, 0);
});

test('db-chat: 通讯录分组与成员', (t) => {
  const db = fresh(t);
  const a = mkUser(db, '13700000021', 'g1@x.cn', '分组甲');
  const b = mkUser(db, '13700000022', 'g2@x.cn', '分组乙');
  sendFriendRequest(db, a.id, b.id);
  acceptFriendRequest(db, a.id, b.id);
  const gid = createContactGroup(db, a.id, '同事');
  addFriendToGroup(db, gid, b.id);
  const groups = listContactGroups(db, a.id);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].name, '同事');
  assert.equal(groups[0].members.length, 1);
  assert.equal(groups[0].members[0].id, b.id);
});

test('db-chat: 按手机/邮箱/姓名搜索用户', (t) => {
  const db = fresh(t);
  mkUser(db, '13811112222', 'searchme@x.cn', '张小明');
  assert.equal(findUsersByQuery(db, '1381111').length, 1);
  assert.equal(findUsersByQuery(db, 'searchme').length, 1);
  assert.equal(findUsersByQuery(db, '小明').length, 1);
  assert.equal(findUsersByQuery(db, '不存在').length, 0);
});
