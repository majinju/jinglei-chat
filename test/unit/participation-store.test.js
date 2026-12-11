'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createDb, migrate, closeDb, appendMessage, chatGroupMemberIds } = require('../../lib/db');
const {
  createParticipationStore, getParticipationStore, virtualPeerId,
} = require('../../lib/agent/participation-store');
const { createDmHook } = require('../../lib/agent/dm-hook');
const { SignalingHub } = require('../../lib/signaling');

function freshDb(t) {
  const db = createDb({ dataDir: ':memory:' });
  migrate(db);
  t.after(async () => closeDb(db));
  return db;
}

test('双 DDL 同步：SQLite 与 MySQL 都建 agent_participations / agent_speech_events', () => {
  const sqlite = fs.readFileSync(path.join(__dirname, '../../lib/db.js'), 'utf8');
  const mysql = fs.readFileSync(path.join(__dirname, '../../lib/schema-mysql.js'), 'utf8');
  for (const table of ['agent_participations', 'agent_speech_events']) {
    assert.match(sqlite, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\(`));
    assert.match(mysql, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\(`));
  }
  const storeSrc = fs.readFileSync(path.join(__dirname, '../../lib/agent/participation-store.js'), 'utf8');
  assert.ok(!/\b(INSERT|UPDATE|DELETE)\s+INTO\s+sessions\b/i.test(storeSrc), '参会存储不得写 sessions');
  assert.ok(!/createSession|sessionToken|INSERT\s+INTO\s+sessions/i.test(storeSrc), '参会存储不得生成登录凭证');
});

test('migrate 后新建表字段完整，重复迁移幂等', (t) => {
  const db = freshDb(t);
  assert.doesNotThrow(() => migrate(db));
  const cols = db.prepare('PRAGMA table_info(agent_participations)').all().map((r) => r.name);
  for (const c of ['agent_user_id', 'scope', 'scope_id', 'state', 'role', 'joined_at', 'last_spoke_at', 'ended_at', 'meta_json']) {
    assert.ok(cols.includes(c), `agent_participations 缺字段 ${c}`);
  }
  const eventCols = db.prepare('PRAGMA table_info(agent_speech_events)').all().map((r) => r.name);
  for (const c of ['participation_id', 'direction', 'transcript', 'reply', 'asr_ms', 'llm_ms', 'tts_ms', 'segments_json', 'degraded_code', 'created_at']) {
    assert.ok(eventCols.includes(c), `agent_speech_events 缺字段 ${c}`);
  }
});

test('活跃参会幂等，状态/发言时间/离开可更新', async (t) => {
  const db = freshDb(t);
  let clock = 1_700_000_000_000;
  const store = createParticipationStore({ db, now: () => clock });
  const first = await store.ensureActive({ agentUserId: 7, scope: 'grp', scopeId: '55', role: 'guest' });
  assert.equal(first.state, 'PRESENT');
  assert.equal(virtualPeerId(7), 'agent:7');
  const again = await store.ensureActive({ agentUserId: 7, scope: 'grp', scopeId: '55' });
  assert.equal(again.id, first.id, '同一人同一群只能有一条活跃参与');
  assert.equal((await store.list({ scope: 'grp', scopeId: '55', activeOnly: true })).length, 1);

  const listening = await store.setState(first.id, 'LISTENING');
  assert.equal(listening.state, 'LISTENING');
  clock += 1000;
  const spoke = await store.markSpoke(first.id);
  assert.equal(spoke.lastSpokeAt, clock);

  const ended = await store.end(first.id);
  assert.equal(ended.state, 'LEFT');
  assert.ok(ended.endedAt);
  assert.equal(await store.findActive({ agentUserId: 7, scope: 'grp', scopeId: '55' }), null);
});

test('发言轨迹记录用户文本与智能体回复及延迟字段', async (t) => {
  const db = freshDb(t);
  const store = createParticipationStore({ db, now: () => 123456 });
  const p = await store.ensureActive({ agentUserId: 7, scope: 'grp', scopeId: '55' });
  const event = await store.recordEvent({
    participationId: p.id, direction: 'out', transcript: '@风扇管家 开风扇', reply: '已打开',
    asrMs: 10, llmMs: 20, ttsMs: 0, segments: [{ text: '已打开' }],
  });
  assert.equal(event.direction, 'out');
  assert.equal(event.transcript, '@风扇管家 开风扇');
  assert.equal(event.reply, '已打开');
  assert.equal(event.llmMs, 20);
  assert.deepEqual(event.segments, [{ text: '已打开' }]);
  assert.equal((await store.listEvents({ participationId: p.id })).length, 1);
  assert.equal((await store.get(p.id)).lastSpokeAt, 123456, 'out 事件应刷新最后发言时间');
  assert.equal(getParticipationStore(db), getParticipationStore(db), '按 db 实例缓存');
});

test('afterGroupSend 旁路写参与记录与发言轨迹，且不影响原有回复与落库', async (t) => {
  const db = freshDb(t);
  db.prepare('INSERT INTO chat_group_members(group_id,user_id,role,joined_at) VALUES(?,?,?,?)')
    .run(55, 2, 'owner', 1);
  db.prepare('INSERT INTO chat_group_members(group_id,user_id,role,joined_at) VALUES(?,?,?,?)')
    .run(55, 7, 'member', 1);
  const hub = new SignalingHub();
  const pushed = [];
  const hook = createDmHook({
    db,
    findAgent: async () => ({ userId: 7, enabled: true }),
    engine: { reply: async () => ({ content: '已打开风扇', actions: [] }) },
    appendMessage,
    replyToUser: (userId, type, payload) => pushed.push({ userId, type, payload }),
    chatGroupMemberIds: (gid) => chatGroupMemberIds(db, gid),
  });
  await hook.afterGroupSend({
    groupId: 55, fromUserId: 2, convId: 'grp:55', mentionId: 7,
    message: { kind: 'text', content: '@风扇管家 开风扇' },
  });
  const store = getParticipationStore(db);
  const p = await store.findActive({ agentUserId: 7, scope: 'grp', scopeId: '55' });
  assert.ok(p, '缺少活跃参与记录');
  const events = await store.listEvents({ participationId: p.id, direction: 'out' });
  assert.equal(events.length, 1);
  assert.equal(events[0].transcript, '@风扇管家 开风扇');
  assert.equal(events[0].reply, '已打开风扇');
  assert.equal(pushed.filter((x) => x.type === 'group-message').length, 2, '回复仍推给全体成员');
  const virtual = hub.listVirtualPeers({ scope: 'grp', scopeId: '55' });
  assert.equal(virtual.length, 1, '@智能体应注册虚拟 peer 骨架');
  assert.equal(virtual[0].id, 'agent:7');
  assert.equal(virtual[0].socket, null);
  const rows = db.prepare("SELECT content FROM messages WHERE conv_id='grp:55'").all();
  assert.ok(rows.some((r) => r.content === '已打开风扇'), '回复仍按既有 appendMessage 落库');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sessions").get().n, 0, '不得写 sessions');
});

test('落库失败被吞掉，群回复流程照常完成', async () => {
  const pushed = [];
  const hook = createDmHook({
    db: {}, // 无 prepare，模拟轨迹落库不可用
    findAgent: async () => ({ userId: 7, enabled: true }),
    engine: { reply: async () => ({ content: '仍然回复', actions: [] }) },
    appendMessage: async (_db, payload) => ({ ...payload, id: 1 }),
    replyToUser: (userId, type, payload) => pushed.push({ userId, type, payload }),
    chatGroupMemberIds: async () => [2, 7],
  });
  await hook.afterGroupSend({
    groupId: 9, fromUserId: 2, convId: 'grp:9', mentionId: 7,
    message: { kind: 'text', content: '@bot 你好' },
  });
  assert.ok(pushed.some((x) => x.type === 'group-message'), '轨迹失败不能阻断回复推送');
});

test('Hub 虚拟 peer 不进入 listPeers / 呼叫路由，只在 listVirtualPeers 可见', () => {
  const hub = new SignalingHub();
  const sent = [];
  const socket = { readyState: 1, send: (raw) => sent.push(JSON.parse(raw)) };
  const client = hub.attach(socket);
  const v = hub.registerVirtualPeer({ userId: 7, scope: 'grp', scopeId: '55' });
  assert.equal(v.id, 'agent:7');
  assert.equal(v.kind, 'agent');
  assert.equal(v.socket, null);
  assert.equal(v.awake, true);
  assert.equal(v.state, 'PRESENT');
  assert.deepEqual(hub.listPeers(), [{ id: client.id, busy: false, awake: true }], '在线终端列表不得混入虚拟 peer');
  assert.deepEqual(hub.listVirtualPeers({ scope: 'grp', scopeId: '55' }).map((x) => x.id), ['agent:7']);
  assert.deepEqual(hub.listVirtualPeers({ scope: 'room', scopeId: 'ABC' }), []);
  assert.equal(hub.setVirtualPeerState('agent:7', 'LISTENING').state, 'LISTENING');
  hub._onCall(client, 'agent:7', { kind: 'agent' });
  assert.ok(sent.some((m) => m.type === 'error' && /智能体/.test(m.message)), '虚拟 peer 不可呼叫');
  assert.equal(hub.unregisterVirtualPeer(7), true);
  assert.deepEqual(hub.listVirtualPeers(), []);
});

test('前端群成员徽标：数据来自 participation 状态且复用现有样式变量', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../public/chat.js'), 'utf8');
  assert.match(src, /groupParticipations/);
  assert.match(src, /participationStateFor\(g\.id, m\.userId\)/);
  assert.match(src, /gd-ai-tag[^>]*border:1px solid var\(--line-strong\)/);
  assert.ok(!/--accent-cyan/.test(src.slice(src.indexOf('groupParticipations'), src.indexOf('groupParticipations') + 2000)),
    'AI 徽标不得新增冷青签名色');
});
