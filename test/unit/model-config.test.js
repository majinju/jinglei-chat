'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createModelStore } = require('../../lib/model-config');

function fresh() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE model_providers(
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE,
    base_url TEXT NOT NULL, api_key TEXT NOT NULL DEFAULT '', models_json TEXT NOT NULL DEFAULT '[]', fetched_models_json TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER DEFAULT 1, is_default INTEGER DEFAULT 0,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  )`);
  return createModelStore(db);
}

test('模型供应商 CRUD 与密钥掩码', async () => {
  const s = fresh();
  const p = await s.create({ name: '智谱', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', apiKey: 'abcdefgh1234', models: ['glm-5.3-flash'], isDefault: true });
  assert.equal(p.apiKey, 'abcd****1234');
  assert.equal(p.apiKeySet, true);
  const list = await s.list();
  assert.equal(list.length, 1);
  await s.update(p.id, { apiKey: 'abcd****1234', models: ['glm-5.3-flash', 'glm-4.6'] });
  const raw = await s.raw(p.id);
  assert.equal(raw.api_key, 'abcdefgh1234', '掩码回写不得覆盖真实密钥');
  assert.deepEqual((await s.available()).sort(), ['glm-4.6', 'glm-5.3-flash']);
  await s.update(p.id, { fetchedModels: ['glm-4.6', 'glm-5.3-flash', 'glm-5.4'] });
  assert.deepEqual((await s.available()).sort(), ['glm-4.6', 'glm-5.3-flash'], '官方拉取不得自动扩大使用范围');
  assert.equal((await s.get(p.id)).fetchedModels.length, 3);
  await s.remove(p.id);
  assert.equal((await s.list()).length, 0);
});

test('按模型名解析对应供应商凭据', async () => {
  const s = fresh();
  await s.create({ name: 'GLM', baseUrl: 'https://glm.example', apiKey: 'k1', models: ['glm-5.3-flash'] });
  await s.create({ name: 'DeepSeek', baseUrl: 'https://ds.example', apiKey: 'k2', models: ['deepseek-chat'] });
  assert.deepEqual(await s.byModel('deepseek-chat'), { baseUrl: 'https://ds.example', apiKey: 'k2', model: 'deepseek-chat' });
  assert.deepEqual(await s.byModel('unknown', { baseUrl: 'env-url', apiKey: 'env-key' }), {
    baseUrl: 'env-url', apiKey: 'env-key', model: 'unknown',
  });
});
