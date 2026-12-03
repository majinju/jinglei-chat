'use strict';

const crypto = require('node:crypto');

// 审批已持久化到数据库，超时可以放宽到一天；用户“过一会再点”不应被误判为失效。
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * 人工确认记录。LangGraph 的 checkpointer 负责保留图状态，
 * 这里负责「哪条待确认动作由谁、在哪个会话里审批」以及过期。
 *
 * 默认进程内；传入 db 时把整张表序列化到 agent_approval_state，
 * 服务重启后未决审批仍然可查、可确认/取消。
 */
function createApprovalStore({ ttlMs = DEFAULT_TTL_MS, now = () => Date.now(), db = null, dbReady = null } = {}) {
  const records = new Map();
  let writeQueue = Promise.resolve();

  function snapshot() {
    return Array.from(records.values());
  }

  function restore(rows) {
    records.clear();
    for (const row of Array.isArray(rows) ? rows : []) {
      if (row && row.id) records.set(String(row.id), { ...row });
    }
  }

  function persist() {
    if (!db) return Promise.resolve();
    const state = JSON.stringify(snapshot());
    writeQueue = writeQueue.then(() => db.prepare(`
      INSERT INTO agent_approval_state(id,state_json,updated_at) VALUES(1,?,?)
      ON CONFLICT(id) DO UPDATE SET state_json=excluded.state_json, updated_at=excluded.updated_at
    `).run(state, now())).catch((err) => {
      console.error('[approval-store] 持久化失败:', err?.message || err);
    });
    return writeQueue;
  }

  // 由调用方在数据库 migrate 完成后等待；纯内存模式立即就绪。
  const ready = db
    ? Promise.resolve(dbReady).then(() => db.prepare('SELECT state_json FROM agent_approval_state WHERE id=1').get())
      .then((row) => {
        if (!row?.state_json) return;
        try { restore(JSON.parse(row.state_json)); } catch (err) {
          console.error('[approval-store] 读取持久化记录失败:', err?.message || err);
        }
      })
      .catch((err) => console.error('[approval-store] 初始化失败:', err?.message || err))
    : Promise.resolve();

  function create({ threadId, convId, agentUserId, requesterUserId, payload }) {
    const id = crypto.randomBytes(12).toString('hex');
    const ts = now();
    const record = {
      id, threadId, convId, agentUserId, requesterUserId,
      payload, status: 'pending', createdAt: ts, expiresAt: ts + ttlMs,
      recipients: [],
    };
    records.set(id, record);
    persist();
    return record;
  }

  function enrich(id, patch) {
    const record = records.get(id);
    if (!record) return null;
    Object.assign(record, patch);
    persist();
    return record;
  }

  function get(id) {
    const record = records.get(id);
    if (!record) return null;
    if (record.status === 'pending' && record.expiresAt <= now()) {
      record.status = 'expired';
      persist();
    }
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
      if (record.status === 'pending' && record.expiresAt <= now()) {
        record.status = 'expired';
        persist();
      }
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
    persist();
    return record;
  }

  function remove(id) {
    const removed = records.delete(id);
    if (removed) persist();
    return removed;
  }

  return {
    create, enrich, get, list, findPending, resolve, remove, isParticipant,
    ready, snapshot, restore, flush: () => writeQueue,
  };
}

module.exports = { createApprovalStore, DEFAULT_TTL_MS };
