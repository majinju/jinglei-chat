'use strict';

/**
 * 智能体参会数据层（Phase 0）。
 *
 * 只维护「虚拟与会者」的生命周期与发言轨迹，不碰 sessions / token：
 * account_type=3 禁登录是红线，虚拟身份只存在于 agent_participations 与 Hub 的
 * virtualPeers 中，不存在任何可供客户端冒充的登录凭证。
 *
 * 表结构必须与 lib/db.js（SQLite）和 lib/schema-mysql.js（MySQL）双 DDL 同步。
 */

/** 虚拟 peer 的保留前缀：服务端生成，客户端不可伪造 */
const VIRTUAL_PEER_PREFIX = 'agent:';

/** Phase 0 只用到 PRESENT/LISTENING，其余留给 Phase 1+ 的媒体状态机 */
const PARTICIPATION_STATES = Object.freeze([
  'PRESENT', 'LISTENING', 'THINKING', 'SPEAKING', 'BLOCKED_APPROVAL', 'DEGRADED', 'LEAVING', 'LEFT',
]);

function parseJson(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return fallback; }
}

function mapParticipation(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    agentUserId: Number(row.agent_user_id),
    scope: String(row.scope || ''),
    scopeId: String(row.scope_id || ''),
    state: String(row.state || 'PRESENT'),
    role: String(row.role || 'guest'),
    joinedAt: Number(row.joined_at) || 0,
    lastSpokeAt: row.last_spoke_at == null ? null : Number(row.last_spoke_at),
    endedAt: row.ended_at == null ? null : Number(row.ended_at),
    meta: parseJson(row.meta_json, {}),
  };
}

function mapEvent(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    participationId: Number(row.participation_id),
    direction: String(row.direction || ''),
    transcript: row.transcript ?? null,
    reply: row.reply ?? null,
    asrMs: Number(row.asr_ms) || 0,
    llmMs: Number(row.llm_ms) || 0,
    ttsMs: Number(row.tts_ms) || 0,
    segments: parseJson(row.segments_json, []),
    degradedCode: row.degraded_code ?? null,
    createdAt: Number(row.created_at) || 0,
  };
}

function normalizeState(state) {
  const value = String(state || 'PRESENT').toUpperCase();
  return PARTICIPATION_STATES.includes(value) ? value : 'PRESENT';
}

/** 由 userId 生成服务端保留的虚拟 peer id */
function virtualPeerId(userId) {
  return `${VIRTUAL_PEER_PREFIX}${Number(userId)}`;
}

function createParticipationStore({ db, now = () => Date.now() } = {}) {
  if (!db || typeof db.prepare !== 'function') throw new Error('participation store 需要数据库驱动');

  // 写操作串行：ensureActive 是「先查后插」，并发下必须避免重复活跃记录。
  let writeQueue = Promise.resolve();
  function write(fn) {
    const next = writeQueue.then(fn);
    writeQueue = next.catch(() => {});
    return next;
  }
  function stamp() {
    const value = now();
    return Number.isFinite(value) ? value : Date.now();
  }

  async function get(id) {
    if (!id) return null;
    return mapParticipation(await db.prepare('SELECT * FROM agent_participations WHERE id=?').get(Number(id)));
  }

  /** 同一 (agent, scope, scopeId) 至多一条活跃记录；重复加入幂等。 */
  async function findActive({ agentUserId, scope, scopeId } = {}) {
    if (!agentUserId || !scope || !scopeId) return null;
    const row = await db.prepare(`
      SELECT * FROM agent_participations
      WHERE agent_user_id=? AND scope=? AND scope_id=? AND ended_at IS NULL
      ORDER BY id DESC LIMIT 1
    `).get(Number(agentUserId), String(scope), String(scopeId));
    return mapParticipation(row);
  }

  function ensureActive({ agentUserId, scope, scopeId, role = 'guest', state = 'PRESENT', meta = {} } = {}) {
    const uid = Number(agentUserId);
    const sc = String(scope || '').trim();
    const sid = String(scopeId ?? '').trim();
    if (!uid || !sc || !sid) return Promise.resolve(null);
    return write(async () => {
      const existing = await db.prepare(`
        SELECT * FROM agent_participations
        WHERE agent_user_id=? AND scope=? AND scope_id=? AND ended_at IS NULL
        ORDER BY id DESC LIMIT 1
      `).get(uid, sc, sid);
      if (existing) return mapParticipation(existing);
      const info = await db.prepare(`
        INSERT INTO agent_participations(agent_user_id,scope,scope_id,state,role,joined_at,last_spoke_at,ended_at,meta_json)
        VALUES(?,?,?,?,?,?,NULL,NULL,?)
      `).run(uid, sc, sid, normalizeState(state), String(role || 'guest'), stamp(), JSON.stringify(meta || {}));
      return get(Number(info.lastInsertRowid));
    });
  }

  async function setState(id, state) {
    const row = await get(id);
    if (!row) return null;
    await db.prepare('UPDATE agent_participations SET state=? WHERE id=?')
      .run(normalizeState(state), row.id);
    return get(row.id);
  }

  async function markSpoke(id, at = stamp()) {
    const row = await get(id);
    if (!row) return null;
    await db.prepare('UPDATE agent_participations SET last_spoke_at=? WHERE id=?')
      .run(Number(at) || stamp(), row.id);
    return get(row.id);
  }

  async function end(id, at = stamp()) {
    const row = await get(id);
    if (!row) return null;
    await db.prepare('UPDATE agent_participations SET ended_at=?, state=? WHERE id=?')
      .run(Number(at) || stamp(), 'LEFT', row.id);
    return get(row.id);
  }

  async function list({ scope, scopeId, agentUserId, activeOnly = false, limit = 200 } = {}) {
    const where = [];
    const params = [];
    if (scope) { where.push('scope=?'); params.push(String(scope)); }
    if (scopeId !== undefined && scopeId !== null) { where.push('scope_id=?'); params.push(String(scopeId)); }
    if (agentUserId) { where.push('agent_user_id=?'); params.push(Number(agentUserId)); }
    if (activeOnly) where.push('ended_at IS NULL');
    const sql = `SELECT * FROM agent_participations${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`;
    params.push(Math.max(1, Math.min(1000, Number(limit) || 200)));
    const rows = await db.prepare(sql).all(...params);
    return rows.map(mapParticipation);
  }

  /** 一轮听/说的可观测轨迹；不替代 messages，回复正文仍走 appendMessage。 */
  function recordEvent({
    participationId, direction = 'out', transcript = null, reply = null,
    asrMs = 0, llmMs = 0, ttsMs = 0, segments = [], degradedCode = null,
  } = {}) {
    const pid = Number(participationId);
    const dir = String(direction || 'out') === 'in' ? 'in' : 'out';
    if (!pid) return Promise.resolve(null);
    return write(async () => {
      const ts = stamp();
      const info = await db.prepare(`
        INSERT INTO agent_speech_events(
          participation_id,direction,transcript,reply,asr_ms,llm_ms,tts_ms,segments_json,degraded_code,created_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?)
      `).run(pid, dir, transcript == null ? null : String(transcript),
        reply == null ? null : String(reply), Number(asrMs) || 0, Number(llmMs) || 0,
        Number(ttsMs) || 0, JSON.stringify(Array.isArray(segments) ? segments : []),
        degradedCode == null ? null : String(degradedCode), ts);
      if (dir === 'out') {
        await db.prepare('UPDATE agent_participations SET last_spoke_at=? WHERE id=?').run(ts, pid);
      }
      return getEvent(Number(info.lastInsertRowid));
    });
  }

  async function getEvent(id) {
    if (!id) return null;
    return mapEvent(await db.prepare('SELECT * FROM agent_speech_events WHERE id=?').get(Number(id)));
  }

  async function listEvents({ participationId, direction, limit = 100 } = {}) {
    const where = [];
    const params = [];
    if (participationId) { where.push('participation_id=?'); params.push(Number(participationId)); }
    if (direction) { where.push('direction=?'); params.push(String(direction)); }
    const sql = `SELECT * FROM agent_speech_events${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY id ASC LIMIT ?`;
    params.push(Math.max(1, Math.min(1000, Number(limit) || 100)));
    const rows = await db.prepare(sql).all(...params);
    return rows.map(mapEvent);
  }

  return {
    get, findActive, ensureActive, setState, markSpoke, end, list,
    recordEvent, getEvent, listEvents,
  };
}

/** 按 db 实例缓存，便于 runtime 已有的 createDmHook({db}) 直接复用，避免改动 runtime.js。 */
const instances = new WeakMap();
function getParticipationStore(db) {
  if (!db || typeof db !== 'object') return null;
  let store = instances.get(db);
  if (!store) {
    store = createParticipationStore({ db });
    instances.set(db, store);
  }
  return store;
}

module.exports = {
  createParticipationStore, getParticipationStore,
  virtualPeerId, VIRTUAL_PEER_PREFIX, PARTICIPATION_STATES,
};
