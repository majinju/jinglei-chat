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
  addCallRecord, listCallRecords, countCallRecords,
} = require('../../lib/db');

function fresh(t) {
  const db = createDb({ dataDir: ':memory:' });
  t.after(async () => closeDb(db));
  migrate(db);
  return db;
}

async function mkUser(db, phone, email, name) {
  return await createUser(db, { phone, email, name, passwordHash: 'H' });
}

test('db-chat: 群聊会话 upsert 去重 + 私聊会话规范化', async (t) => {
  const db = fresh(t);
  const c1 = await upsertConversation(db, { type: 'room', roomId: 'TEAM01' });
  const c2 = await upsertConversation(db, { type: 'room', roomId: 'TEAM01' });
  assert.equal(c1, 'room:TEAM01');
  assert.equal(c2, c1);
  const a = await mkUser(db, '13700000001', 'a@x.cn', 'A');
  const b = await mkUser(db, '13700000002', 'b@x.cn', 'B');
  const dm1 = await upsertConversation(db, { type: 'dm', userA: b.id, userB: a.id });
  const dm2 = await upsertConversation(db, { type: 'dm', userA: a.id, userB: b.id });
  assert.equal(dm1, `dm:${a.id}:${b.id}`);
  assert.equal(dm2, dm1);
});

test('db-chat: 消息追加/排序/clientMid 去重/seq 递增', async (t) => {
  const db = fresh(t);
  const conv = await upsertConversation(db, { type: 'room', roomId: 'R1' });
  const s1 = await nextSeq(db, conv);
  await appendMessage(db, { convId: conv, senderId: 1, kind: 'text', content: '你好', clientMid: 'm1', seq: s1, createdAt: new Date().toISOString() });
  // 重复 clientMid 不重复插入
  await appendMessage(db, { convId: conv, senderId: 1, kind: 'text', content: '你好', clientMid: 'm1', seq: s1, createdAt: new Date().toISOString() });
  const s2 = await nextSeq(db, conv);
  assert.equal(s2, s1 + 1);
  await appendMessage(db, { convId: conv, senderId: 2, kind: 'emoji', content: '👍', clientMid: 'm2', seq: s2, createdAt: new Date().toISOString() });
  const all = await listMessages(db, conv, { limit: 10 });
  assert.equal(all.length, 2);
  assert.equal(all[0].content, '你好');
  assert.equal(all[1].content, '👍');
  const small = await listMessages(db, conv, { limit: 1 });
  assert.equal(small.length, 1);
  assert.equal(small[0].content, '👍');
});

test('db-chat: 好友申请-同意-拉黑状态机', async (t) => {
  const db = fresh(t);
  const a = await mkUser(db, '13700000011', 'f1@x.cn', '甲');
  const b = await mkUser(db, '13700000012', 'f2@x.cn', '乙');
  await sendFriendRequest(db, a.id, b.id);
  assert.equal((await friendStatus(db, a.id, b.id)).status, 'pending');
  assert.equal((await friendStatus(db, a.id, b.id)).requester, a.id);
  await acceptFriendRequest(db, b.id, a.id);
  assert.equal((await friendStatus(db, a.id, b.id)).status, 'accepted');
  assert.equal((await listFriends(db, a.id)).length, 1);
  assert.equal((await listFriends(db, a.id))[0].id, b.id);
  await blockFriend(db, a.id, b.id);
  assert.equal((await friendStatus(db, a.id, b.id)).status, 'blocked');
  assert.equal((await listFriends(db, a.id)).length, 0);
});

test('db-chat: 通讯录分组与成员', async (t) => {
  const db = fresh(t);
  const a = await mkUser(db, '13700000021', 'g1@x.cn', '分组甲');
  const b = await mkUser(db, '13700000022', 'g2@x.cn', '分组乙');
  await sendFriendRequest(db, a.id, b.id);
  await acceptFriendRequest(db, a.id, b.id);
  const gid = await createContactGroup(db, a.id, '同事');
  await addFriendToGroup(db, gid, b.id);
  const groups = await listContactGroups(db, a.id);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].name, '同事');
  assert.equal(groups[0].members.length, 1);
  assert.equal(groups[0].members[0].id, b.id);
});

test('db-chat: 按手机/邮箱/姓名搜索用户', async (t) => {
  const db = fresh(t);
  await mkUser(db, '13811112222', 'searchme@x.cn', '张小明');
  assert.equal((await findUsersByQuery(db, '1381111')).length, 1);
  assert.equal((await findUsersByQuery(db, 'searchme')).length, 1);
  assert.equal((await findUsersByQuery(db, '小明')).length, 1);
  assert.equal((await findUsersByQuery(db, '不存在')).length, 0);
});

test('db-chat: 录音录像列表只返回有文件的记录，过滤无文件的通话历史', async (t) => {
  const db = fresh(t);
  const u = await mkUser(db, '13700009991', 'rec@x.cn', '录音用户');
  // 通话历史：call-end 写入，没有文件
  await addCallRecord(db, { userId: u.id, scope: 'dm', peerId: 2, kind: 'video', startedAt: 1000, durationSec: 30 });
  // 真实录音：上传后带文件路径
  await addCallRecord(db, {
    userId: u.id, scope: 'dm', peerId: 2, kind: 'voice',
    startedAt: 2000, durationSec: 5, filePath: '/data/recordings/test.webm',
  });

  assert.equal(await countCallRecords(db, u.id), 1);
  const rows = await listCallRecords(db, u.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].hasFile, true);
  assert.equal(rows[0].filePath, '/data/recordings/test.webm');
});
