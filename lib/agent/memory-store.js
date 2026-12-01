'use strict';

/**
 * 智能体记忆持久化：按 (终端用户 userId, 智能体账号 agentUserId) 隔离。
 * 每个用户看到的记忆只属于自己，A 的记忆不会串到 B。
 * 仅依赖统一 driver（SQLite 同步 / MySQL Promise，调用方统一 await）。
 */

function createMemoryStore(db) {
  if (!db || typeof db.prepare !== 'function') throw new Error('memory store 需要数据库驱动');

  function mapRow(row) {
    if (!row) return null;
    return {
      id: Number(row.id),
      userId: Number(row.user_id),
      agentUserId: Number(row.agent_user_id),
      content: String(row.content || ''),
      createdAt: Number(row.created_at) || 0,
      updatedAt: Number(row.updated_at) || 0,
    };
  }

  async function list({ userId, agentUserId, limit = 200 } = {}) {
    const where = [];
    const args = [];
    if (userId !== undefined && userId !== null && userId !== '') {
      where.push('user_id=?'); args.push(Number(userId));
    }
    if (agentUserId !== undefined && agentUserId !== null && agentUserId !== '') {
      where.push('agent_user_id=?'); args.push(Number(agentUserId));
    }
    const sql = `SELECT * FROM agent_memories${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_at DESC LIMIT ?`;
    args.push(Math.max(1, Math.min(500, Number(limit) || 200)));
    const rows = await db.prepare(sql).all(...args);
    return rows.map(mapRow);
  }

  async function get(id) {
    return mapRow(await db.prepare('SELECT * FROM agent_memories WHERE id=?').get(Number(id)));
  }

  async function create({ userId, agentUserId, content, maxCount = 0 }) {
    const uid = Number(userId);
    const aid = Number(agentUserId);
    const text = String(content || '').trim().slice(0, 2000);
    if (!Number.isInteger(uid) || uid <= 0) throw new Error('缺少有效的用户 ID');
    if (!Number.isInteger(aid) || aid <= 0) throw new Error('缺少有效的智能体 ID');
    if (!text) throw new Error('记忆内容不能为空');
    const ts = Date.now();
    const info = await db.prepare(
      'INSERT INTO agent_memories(user_id,agent_user_id,content,created_at,updated_at) VALUES(?,?,?,?,?)',
    ).run(uid, aid, text, ts, ts);
    // 维护规则：超过 maxCount 时淘汰最旧记忆（按 updated_at, id 排序），返回当前总数。
    const limit = Math.max(1, Math.min(1000, Number(maxCount) || 0));
    if (limit) {
      const rows = await db.prepare(
        'SELECT id FROM agent_memories WHERE user_id=? AND agent_user_id=? ORDER BY updated_at ASC, id ASC',
      ).all(uid, aid);
      for (const row of rows.slice(0, Math.max(0, rows.length - limit))) {
        await db.prepare('DELETE FROM agent_memories WHERE id=?').run(row.id);
      }
    }
    const countRow = await db.prepare(
      'SELECT COUNT(*) AS n FROM agent_memories WHERE user_id=? AND agent_user_id=?',
    ).get(uid, aid);
    const row = await get(info.lastInsertRowid);
    return row ? { ...row, total: Number(countRow?.n) || 0 } : null;
  }

  async function update(id, { content, userId, agentUserId } = {}) {
    const row = await get(id);
    if (!row) throw new Error('记忆不存在');
    // 传入归属参数时校验，防止跨用户/跨智能体越权修改
    if (userId !== undefined && userId !== null && userId !== '' && Number(userId) !== row.userId) {
      throw new Error('无权修改该记忆');
    }
    if (agentUserId !== undefined && agentUserId !== null && agentUserId !== '' && Number(agentUserId) !== row.agentUserId) {
      throw new Error('无权修改该记忆');
    }
    const text = String(content || '').trim().slice(0, 2000);
    if (!text) throw new Error('记忆内容不能为空');
    await db.prepare('UPDATE agent_memories SET content=?,updated_at=? WHERE id=?').run(text, Date.now(), row.id);
    return get(row.id);
  }

  async function remove(id, { userId, agentUserId } = {}) {
    const row = await get(id);
    if (!row) return { ok: true };
    if (userId !== undefined && userId !== null && userId !== '' && Number(userId) !== row.userId) {
      throw new Error('无权删除该记忆');
    }
    if (agentUserId !== undefined && agentUserId !== null && agentUserId !== '' && Number(agentUserId) !== row.agentUserId) {
      throw new Error('无权删除该记忆');
    }
    await db.prepare('DELETE FROM agent_memories WHERE id=?').run(row.id);
    return { ok: true };
  }

  async function clear({ userId, agentUserId } = {}) {
    const where = [];
    const args = [];
    if (userId !== undefined && userId !== null && userId !== '') { where.push('user_id=?'); args.push(Number(userId)); }
    if (agentUserId !== undefined && agentUserId !== null && agentUserId !== '') { where.push('agent_user_id=?'); args.push(Number(agentUserId)); }
    if (!where.length) throw new Error('清空记忆必须指定用户或智能体');
    await db.prepare(`DELETE FROM agent_memories WHERE ${where.join(' AND ')}`).run(...args);
    return { ok: true };
  }

  /**
   * 生成注入 systemPrompt 的记忆段落。只读当前用户 + 当前智能体的记忆。
   * 无记忆时返回空字符串，调用方据此决定是否拼接。
   */
  async function promptFor({ userId, agentUserId, max = 50 } = {}) {
    if (!userId || !agentUserId) return '';
    const rows = await list({ userId, agentUserId, limit: max });
    if (!rows.length) return '';
    const lines = rows.map((m) => `- ${m.content.replace(/[\r\n]+/g, ' ')}`);
    return [
      '以下是关于当前用户的长期记忆，请在回复中自然使用（不要提及“记忆”二字，也不要编造未列出的内容）：',
      ...lines,
    ].join('\n');
  }

  return { list, get, create, update, remove, clear, promptFor };
}

module.exports = { createMemoryStore };
