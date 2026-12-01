'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createAgentStore } = require('../../lib/agent/store');

function fresh() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE users(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);
    CREATE TABLE agents(
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL UNIQUE,
      name TEXT NOT NULL, description TEXT, avatar_url TEXT, system_prompt TEXT,
      model TEXT, temperature REAL DEFAULT 0.7, max_tokens INTEGER DEFAULT 1024,
      tools_json TEXT DEFAULT '[]', welcome_message TEXT, automation_json TEXT DEFAULT '[]',
      memory_rules_json TEXT DEFAULT '{}',
      enabled INTEGER DEFAULT 1, created_by INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      FOREIGN KEY(user_id) REFERENCES users(id)
    );
    CREATE TABLE skills(
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, description TEXT,
      content TEXT NOT NULL, enabled INTEGER DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE mcp_servers(
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, command TEXT NOT NULL,
      args_json TEXT DEFAULT '[]', cwd TEXT, env_json TEXT DEFAULT '{}',
      enabled INTEGER DEFAULT 1, tools_json TEXT DEFAULT '[]',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
  `);
  db.prepare('INSERT INTO users(id,name) VALUES(?,?)').run(7, '风扇助手');
  return { db, store: createAgentStore(db) };
}

test('智能体 CRUD 与 JSON 字段解析', async () => {
  const { store } = fresh();
  const created = await store.createAgent({ userId: 7, name: '风扇助手', systemPrompt: '你是助手', tools: ['fan.set'] });
  assert.equal(created.userId, 7);
  assert.deepEqual(created.tools, ['fan.set']);

  const byUser = await store.getAgentByUserId(7);
  assert.equal(byUser.id, created.id);
  assert.equal(byUser.enabled, true);

  await store.updateAgent(created.id, { description: '控制风扇', enabled: 0 });
  const updated = await store.getAgentById(created.id);
  assert.equal(updated.description, '控制风扇');
  assert.equal(updated.enabled, false);

  const list = await store.listAgents();
  assert.equal(list.length, 1);
  assert.equal(list[0].name, '风扇助手');

  await store.deleteAgent(created.id);
  assert.equal((await store.getAgentById(created.id)).enabled, false);

  await store.deleteAgent(created.id, { hard: true });
  assert.equal(await store.getAgentById(created.id), null);
});

test('技能与 MCP 服务 CRUD', async () => {
  const { store } = fresh();
  const skill = await store.createSkill({ name: '风扇控制', content: '调用 fan.set' });
  assert.equal(skill.enabled, true);
  await store.updateSkill(skill.id, { content: '新提示词' });
  assert.equal((await store.listSkills())[0].content, '新提示词');

  const server = await store.createMcpServer({ name: 'mqtt', command: 'node', args: ['dist/index.js'] });
  assert.deepEqual(server.args, ['dist/index.js']);
  await store.updateMcpServer(server.id, { tools: [{ name: 'mqtt_send' }] });
  assert.equal((await store.listMcpServers())[0].tools[0].name, 'mqtt_send');
  await store.deleteSkill(skill.id);
  await store.deleteMcpServer(server.id);
  assert.equal((await store.listSkills()).length, 0);
  assert.equal((await store.listMcpServers()).length, 0);
});
