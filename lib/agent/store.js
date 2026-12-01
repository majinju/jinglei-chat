'use strict';

/**
 * 智能体 / 技能 / MCP 服务的持久化层。
 * 只依赖统一的 driver（SQLite 同步、MySQL Promise，调用方统一 await）。
 */

function parseJson(text, fallback) {
  if (text === null || text === undefined || text === '') return fallback;
  try {
    const value = JSON.parse(text);
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

function mapAgent(row) {
  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    description: row.description || '',
    avatarUrl: row.avatar_url || null,
    systemPrompt: row.system_prompt || '',
    model: row.model || 'glm-5.3-flash',
    temperature: Number(row.temperature ?? 0.7),
    maxTokens: Number(row.max_tokens ?? 1024),
    tools: parseJson(row.tools_json, []),
    welcomeMessage: row.welcome_message || '',
    automation: parseJson(row.automation_json, []),
    memoryRules: parseJson(row.memory_rules_json, {}),
    enabled: Number(row.enabled) !== 0,
    createdBy: row.created_by ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapSkill(row) {
  if (!row) return null;
  return {
    id: row.id, name: row.name, description: row.description || '', content: row.content || '',
    enabled: Number(row.enabled) !== 0, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function mapMcp(row) {
  if (!row) return null;
  return {
    id: row.id, name: row.name, command: row.command,
    args: parseJson(row.args_json, []), cwd: row.cwd || null,
    env: parseJson(row.env_json, {}), enabled: Number(row.enabled) !== 0,
    tools: parseJson(row.tools_json, []), createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function patchSql(patch, map) {
  const fields = [];
  const values = [];
  for (const [key, column] of Object.entries(map)) {
    if (!(key in patch)) continue;
    fields.push(`${column}=?`);
    values.push(patch[key]);
  }
  return { fields, values };
}

function createAgentStore(db) {
  if (!db || typeof db.prepare !== 'function') throw new Error('agent store 需要数据库驱动');
  const now = () => new Date().toISOString();

  async function getAgentById(id) {
    return mapAgent(await db.prepare('SELECT * FROM agents WHERE id=?').get(id));
  }
  async function getAgentByUserId(userId) {
    return mapAgent(await db.prepare('SELECT * FROM agents WHERE user_id=?').get(userId));
  }
  async function listAgents() {
    const rows = await db.prepare('SELECT * FROM agents ORDER BY id').all();
    return rows.map(mapAgent);
  }
  async function listPublicAgents() {
    const rows = await db.prepare('SELECT * FROM agents WHERE enabled=1 ORDER BY id').all();
    return rows.map((row) => ({
      userId: row.user_id, name: row.name, description: row.description || '',
      avatarUrl: row.avatar_url || null, model: row.model || 'glm-5.3-flash',
    }));
  }
  async function createAgent(data = {}) {
    const ts = now();
    const info = await db.prepare(`
      INSERT INTO agents(user_id,name,description,avatar_url,system_prompt,model,temperature,max_tokens,
        tools_json,welcome_message,automation_json,memory_rules_json,enabled,created_by,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      data.userId, data.name || '智能体', data.description || null, data.avatarUrl || null,
      data.systemPrompt || '', data.model || 'glm-5.3-flash', data.temperature ?? 0.7,
      data.maxTokens ?? 1024, JSON.stringify(data.tools || []), data.welcomeMessage || '',
      JSON.stringify(data.automation || []), JSON.stringify(data.memoryRules || {}),
      data.enabled === false ? 0 : 1,
      data.createdBy || null, ts, ts,
    );
    return getAgentById(info.lastInsertRowid);
  }
  async function updateAgent(id, patch = {}) {
    const { fields, values } = patchSql(patch, {
      name: 'name', description: 'description', avatarUrl: 'avatar_url',
      systemPrompt: 'system_prompt', model: 'model', temperature: 'temperature',
      maxTokens: 'max_tokens', welcomeMessage: 'welcome_message',
      createdBy: 'created_by', enabled: 'enabled',
    });
    if ('tools' in patch) { fields.push('tools_json=?'); values.push(JSON.stringify(patch.tools || [])); }
    if ('automation' in patch) { fields.push('automation_json=?'); values.push(JSON.stringify(patch.automation || [])); }
    if ('memoryRules' in patch) { fields.push('memory_rules_json=?'); values.push(JSON.stringify(patch.memoryRules || {})); }
    if (!fields.length) return getAgentById(id);
    fields.push('updated_at=?'); values.push(now());
    await db.prepare(`UPDATE agents SET ${fields.join(',')} WHERE id=?`).run(...values, id);
    return getAgentById(id);
  }
  async function deleteAgent(id, { hard = false } = {}) {
    if (hard) {
      await db.prepare('DELETE FROM agents WHERE id=?').run(id);
      return { ok: true, hard: true };
    }
    await db.prepare('UPDATE agents SET enabled=0, updated_at=? WHERE id=?').run(now(), id);
    return { ok: true, hard: false };
  }

  async function listSkills() {
    return (await db.prepare('SELECT * FROM skills ORDER BY id').all()).map(mapSkill);
  }
  async function createSkill(data = {}) {
    const ts = now();
    const info = await db.prepare(`
      INSERT INTO skills(name,description,content,enabled,created_at,updated_at) VALUES(?,?,?,?,?,?)
    `).run(data.name || '未命名技能', data.description || null, data.content || '', data.enabled === false ? 0 : 1, ts, ts);
    return mapSkill(await db.prepare('SELECT * FROM skills WHERE id=?').get(info.lastInsertRowid));
  }
  async function updateSkill(id, patch = {}) {
    const { fields, values } = patchSql(patch, { name: 'name', description: 'description', content: 'content', enabled: 'enabled' });
    if (!fields.length) return mapSkill(await db.prepare('SELECT * FROM skills WHERE id=?').get(id));
    fields.push('updated_at=?'); values.push(now());
    await db.prepare(`UPDATE skills SET ${fields.join(',')} WHERE id=?`).run(...values, id);
    return mapSkill(await db.prepare('SELECT * FROM skills WHERE id=?').get(id));
  }
  async function deleteSkill(id) {
    await db.prepare('DELETE FROM skills WHERE id=?').run(id);
    return { ok: true };
  }

  async function listMcpServers() {
    return (await db.prepare('SELECT * FROM mcp_servers ORDER BY id').all()).map(mapMcp);
  }
  async function createMcpServer(data = {}) {
    const ts = now();
    const info = await db.prepare(`
      INSERT INTO mcp_servers(name,command,args_json,cwd,env_json,enabled,tools_json,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?)
    `).run(
      data.name || 'mcp', data.command || 'node', JSON.stringify(data.args || []), data.cwd || null,
      JSON.stringify(data.env || {}), data.enabled === false ? 0 : 1,
      JSON.stringify(data.tools || []), ts, ts,
    );
    return mapMcp(await db.prepare('SELECT * FROM mcp_servers WHERE id=?').get(info.lastInsertRowid));
  }
  async function updateMcpServer(id, patch = {}) {
    const { fields, values } = patchSql(patch, { name: 'name', command: 'command', cwd: 'cwd', enabled: 'enabled' });
    if ('args' in patch) { fields.push('args_json=?'); values.push(JSON.stringify(patch.args || [])); }
    if ('env' in patch) { fields.push('env_json=?'); values.push(JSON.stringify(patch.env || {})); }
    if ('tools' in patch) { fields.push('tools_json=?'); values.push(JSON.stringify(patch.tools || [])); }
    if (!fields.length) return mapMcp(await db.prepare('SELECT * FROM mcp_servers WHERE id=?').get(id));
    fields.push('updated_at=?'); values.push(now());
    await db.prepare(`UPDATE mcp_servers SET ${fields.join(',')} WHERE id=?`).run(...values, id);
    return mapMcp(await db.prepare('SELECT * FROM mcp_servers WHERE id=?').get(id));
  }
  async function deleteMcpServer(id) {
    await db.prepare('DELETE FROM mcp_servers WHERE id=?').run(id);
    return { ok: true };
  }

  return {
    getAgentById, getAgentByUserId, listAgents, listPublicAgents, createAgent, updateAgent, deleteAgent,
    listSkills, createSkill, updateSkill, deleteSkill,
    listMcpServers, createMcpServer, updateMcpServer, deleteMcpServer,
  };
}

module.exports = { createAgentStore };
