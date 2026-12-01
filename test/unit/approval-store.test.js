'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApprovalStore } = require('../../lib/agent/approval-store');

function seed(store, patch = {}) {
  return store.create({
    threadId: 'thread-1', convId: 'dm:2:7', agentUserId: 7, requesterUserId: 2,
    payload: { calls: [{ name: 'fan.set' }] }, ...patch,
  });
}

test('待确认记录只有会话参与者可以审批', () => {
  const store = createApprovalStore();
  const record = seed(store);
  store.enrich(record.id, { recipients: [{ userId: 2 }, { userId: 3 }] });
  assert.equal(store.isParticipant(store.get(record.id), 2), true);
  assert.equal(store.isParticipant(store.get(record.id), 3), true);
  assert.equal(store.isParticipant(store.get(record.id), 99), false);
});

test('超时记录不再出现在待确认列表', () => {
  let clock = 1000;
  const store = createApprovalStore({ ttlMs: 100, now: () => clock });
  const record = seed(store);
  assert.equal(store.list().length, 1);
  clock += 101;
  assert.equal(store.list().length, 0);
  assert.equal(store.get(record.id).status, 'expired');
  assert.equal(store.resolve(record.id, 'approve', 2), null);
});

test('findPending 按会话和工具名定位，resolve 写入决策人', () => {
  const store = createApprovalStore();
  const record = seed(store);
  store.enrich(record.id, { recipients: [{ userId: 3 }] });
  assert.equal(store.findPending({ convId: 'dm:2:7', userId: 3, toolName: 'fan.set' })?.id, record.id);
  assert.equal(store.findPending({ convId: 'dm:2:7', userId: 3, toolName: 'other.tool' }), null);
  assert.equal(store.findPending({ convId: 'dm:9:9', userId: 3 }), null);
  const resolved = store.resolve(record.id, 'approve', 3);
  assert.equal(resolved.status, 'approved');
  assert.equal(resolved.decidedBy, 3);
  assert.equal(store.list().length, 0);
});
