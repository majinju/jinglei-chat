'use strict';

const crypto = require('node:crypto');

const DEFAULT_TTL_MS = 15 * 60 * 1000;

/**
 * 人工确认记录（进程内）。LangGraph 的 checkpointer 负责保留图状态，
 * 这里只负责「哪条待确认动作由谁、在哪个会话里审批」以及过期。
 */
function createApprovalStore({ ttlMs = DEFAULT_TTL_MS, now = () => Date.now() } = {}) {
  const records = new Map();

  function create({ threadId, convId, agentUserId, requesterUserId, payload }) {
    const id = crypto.randomBytes(12).toString('hex');
    const ts = now();
    const record = {
      id, threadId, convId, agentUserId, requesterUserId,
      payload, status: 'pending', createdAt: ts, expiresAt: ts + ttlMs,
      recipients: [],
    };
    records.set(id, record);
    return record;
  }

  function enrich(id, patch) {
    const record = records.get(id);
    if (!record) return null;
    Object.assign(record, patch);
    return record;
  }

  function get(id) {
    const record = records.get(id);
    if (!record) return null;
    if (record.status === 'pending' && record.expiresAt <= now()) record.status = 'expired';
    return record;
  }

  function isParticipant(record, userId) {
    if (!userId) return false;
    if (record.requesterUserId === userId) return true;
    return (record.recipients || []).some((r) => Number(r.userId) === Number(userId));
  }

  function list({ userId, convId } = {}) {
    const result = [];
    for (const record of records.values()) {
      if (record.status === 'pending' && record.expiresAt <= now()) record.status = 'expired';
      if (record.status !== 'pending') continue;
      if (convId && record.convId !== convId) continue;
      if (userId && !isParticipant(record, userId)) continue;
      result.push({ ...record });
    }
    return result;
  }

  function findPending({ convId, userId, toolName } = {}) {
    return list({ convId, userId }).find((r) => !toolName
      || (r.payload?.calls || []).some((c) => c.name === toolName)) || null;
  }

  function resolve(id, decision, by) {
    const record = get(id);
    if (!record || record.status !== 'pending') return null;
    record.status = decision === 'approve' ? 'approved' : 'rejected';
    record.decidedBy = by || null;
    record.decidedAt = now();
    return record;
  }

  function remove(id) {
    return records.delete(id);
  }

  return { create, enrich, get, list, findPending, resolve, remove, isParticipant };
}

module.exports = { createApprovalStore, DEFAULT_TTL_MS };
