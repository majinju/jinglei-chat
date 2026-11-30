'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createDb, migrate, closeDb, createUser, listChatGroups, getChatGroup, listMessages,
} = require('../../lib/db');
const { createChatService } = require('../../lib/services/chat');

function setup(t) {
  const db = createDb({ dataDir: ':memory:' });
  t.after(async () => closeDb(db));
  migrate(db);
  const sent = [];
  const clients = new Map();
  function mkClient(userId) {
    const c = { userId, id: `p${userId}`, socket: {} };
    clients.set(userId, c);
    return c;
  }
  const hub = {
    findClientByUserId: (uid) => clients.get(uid) || null,
    findAllClientsByUserId: (uid) => (clients.get(uid) ? [clients.get(uid)] : []),
    roomClients: () => [],
    sendToClient: (c, payload) => { if (c) sent.push({ clientId: c.userId, payload }); },
  };
  return { db, hub, sent, mkClient };
}

async function mkUser(db, phone, name) {
  const u = await createUser(db, { phone, email: `${phone}@x.com`, name, passwordHash: 'x' });
  return u;
}

test('group: 创建群、成员列表、群消息落库并广播', async (t) => {
  const { db, hub, sent, mkClient } = setup(t);
  const a = await mkUser(db, '13000000001', '甲');
  const b = await mkUser(db, '13000000002', '乙');
  mkClient(a.id); mkClient(b.id);
  const hooks = [];
  const chat = createChatService({ db, hub, groupHook: { afterGroupSend: (p) => { hooks.push(p); } } });

  assert.equal(chat.handle(a.id, { type: 'group-create', name: '测试群', memberIds: [b.id] }, mkClient(a.id)), true);
  await chat.flush();
  const groups = await listChatGroups(db, a.id);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].name, '测试群');
  assert.equal((await listChatGroups(db, b.id)).length, 1);
  const gid = groups[0].id;
  const detail = await getChatGroup(db, gid, a.id);
  assert.equal(detail.memberCount, 2);
  assert.equal(detail.myRole, 'owner');

  sent.length = 0;
  assert.equal(chat.handle(a.id, { type: 'group-send', groupId: gid, kind: 'text', content: '大家好', meta: { mention: 999 }, clientMid: 'g1' }), true);
  await chat.flush();
  const msgs = sent.filter((s) => s.payload.type === 'group-message' && s.payload.message?.content === '大家好');
  assert.deepEqual([...new Set(msgs.map((x) => x.clientId))].sort(), [a.id, b.id], '群消息推给全部成员');
  assert.equal(hooks.length, 1);
  assert.equal(hooks[0].mentionId, 999);
  assert.equal(hooks[0].convId, `grp:${gid}`);
  assert.equal((await listMessages(db, `grp:${gid}`)).length, 1);
});

test('group: 非成员不能发消息，只有群主可解散', async (t) => {
  const { db, hub, mkClient } = setup(t);
  const a = await mkUser(db, '13100000001', '甲');
  const b = await mkUser(db, '13100000002', '乙');
  const c = await mkUser(db, '13100000003', '丙');
  mkClient(a.id); mkClient(b.id); mkClient(c.id);
  const chat = createChatService({ db, hub });
  chat.handle(a.id, { type: 'group-create', name: 'G', memberIds: [b.id] }, mkClient(a.id));
  await chat.flush();
  const gid = (await listChatGroups(db, a.id))[0].id;

  chat.handle(c.id, { type: 'group-send', groupId: gid, content: 'hi' }, mkClient(c.id));
  await chat.flush();
  assert.equal((await listMessages(db, `grp:${gid}`)).length, 0);

  chat.handle(b.id, { type: 'group-dissolve', groupId: gid }, mkClient(b.id));
  await chat.flush();
  assert.equal((await listChatGroups(db, a.id)).length, 1, '非群主解散应失败');
  chat.handle(a.id, { type: 'group-dissolve', groupId: gid }, mkClient(a.id));
  await chat.flush();
  assert.equal((await listChatGroups(db, a.id)).length, 0);
});
