'use strict';

/**
 * 可视化流程定义存储。
 *
 * 流程只由管理员在「流程编排」页配置，按 agent_user_id 绑定到智能体身份；
 * 它不感知终端用户账号，也不保存任何用户凭据。终端用户只触发流程执行。
 */

function parseJson(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return fallback; }
}

function mapFlow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    name: String(row.name || ''),
    agentUserId: Number(row.agent_user_id) || 0,
    definition: parseJson(row.definition_json, { nodes: [], edges: [] }),
    enabled: Number(row.enabled) !== 0,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

function createFlowStore(db) {
  if (!db || typeof db.prepare !== 'function') throw new Error('flow store 需要数据库驱动');
  const now = () => Date.now();

  async function list() {
    const rows = await db.prepare('SELECT * FROM agent_flows ORDER BY id').all();
    return rows.map(mapFlow);
  }

  async function get(id) {
    return mapFlow(await db.prepare('SELECT * FROM agent_flows WHERE id=?').get(Number(id)));
  }

  /** 一个智能体同一时刻只跑一条启用的流程。 */
  async function getForAgent(agentUserId) {
    if (!agentUserId) return null;
    return mapFlow(await db.prepare(
      'SELECT * FROM agent_flows WHERE agent_user_id=? AND enabled=1 ORDER BY id DESC LIMIT 1',
    ).get(Number(agentUserId)));
  }

  async function create({ name, agentUserId = 0, definition = {}, enabled = true } = {}) {
    const ts = now();
    const info = await db.prepare(`
      INSERT INTO agent_flows(name,agent_user_id,definition_json,enabled,created_at,updated_at)
      VALUES(?,?,?,?,?,?)
    `).run(String(name || '未命名流程').slice(0, 120), Number(agentUserId) || 0,
      JSON.stringify(definition || {}), enabled ? 1 : 0, ts, ts);
    return get(Number(info.lastInsertRowid));
  }

  async function update(id, patch = {}) {
    const current = await get(id);
    if (!current) return null;
    const name = patch.name === undefined ? current.name : String(patch.name).slice(0, 120);
    const agentUserId = patch.agentUserId === undefined ? current.agentUserId : Number(patch.agentUserId) || 0;
    const definition = patch.definition === undefined ? current.definition : patch.definition;
    const enabled = patch.enabled === undefined ? current.enabled : Boolean(patch.enabled);
    await db.prepare(`
      UPDATE agent_flows SET name=?,agent_user_id=?,definition_json=?,enabled=?,updated_at=? WHERE id=?
    `).run(name, agentUserId, JSON.stringify(definition || {}), enabled ? 1 : 0, now(), Number(id));
    return get(id);
  }

  async function remove(id) {
    await db.prepare('DELETE FROM agent_flows WHERE id=?').run(Number(id));
    return true;
  }

  return { list, get, getForAgent, create, update, remove };
}

module.exports = { createFlowStore };
