'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createModelStore } = require('../../lib/model-config');
const { MODEL_PRESETS } = require('../../lib/agent/model-presets');

function fresh() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE model_providers(
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE,
    base_url TEXT NOT NULL, api_key TEXT NOT NULL DEFAULT '', models_json TEXT NOT NULL DEFAULT '[]', fetched_models_json TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER DEFAULT 1, is_default INTEGER DEFAULT 0,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  )`);
  const store = createModelStore(db);
  store._db = db; // 供测试直接构造历史脏数据行，绕过 create 的新校验
  return store;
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
  await s.update(p.id, { apiKey: '', baseUrl: 'https://open.bigmodel.cn/api/paas/v4' });
  assert.equal((await s.raw(p.id)).api_key, 'abcdefgh1234', '空密钥不得抹掉线上凭据');
  assert.deepEqual((await s.available()).sort(), ['glm-4.6', 'glm-5.3-flash']);
  await s.update(p.id, { fetchedModels: ['glm-4.6', 'glm-5.3-flash', 'glm-5.4'] });
  assert.deepEqual((await s.available()).sort(), ['glm-4.6', 'glm-5.3-flash'], '官方拉取不得自动扩大使用范围');
  assert.equal((await s.get(p.id)).fetchedModels.length, 3);
  // 无密钥远程供应商：即使编辑别的字段也给可读错误，不静默落空壳
  const q = await s.create({ name: '无密钥远程', baseUrl: 'https://glm.example/v4', apiKey: 'k9', models: ['x'] });
  s._db.prepare("UPDATE model_providers SET api_key='' WHERE id=?").run(q.id); // 模拟历史空密钥
  await assert.rejects(() => s.update(q.id, { name: '改名但仍无密钥' }), /必须填写 API Key 才能保存/);
  await s.remove(p.id);
  await s.remove(q.id);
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

test('无密钥的远程供应商不得保存；历史脏数据回退环境变量凭据', async () => {
  const s = fresh();
  // 新保存的远程供应商缺密钥必须拒绝，不能静默落一个必兜底的空壳
  await assert.rejects(
    () => s.create({ name: '空密钥', baseUrl: 'https://glm.example/v4', models: ['broken'] }),
    /必须填写 API Key 才能保存/,
  );
  // 历史遗留的空密钥行（如被误清空的线上数据）仍要在运行时安全回退
  await s.create({ name: '本地服务', baseUrl: 'http://127.0.0.1:8098/v1', models: ['local'] });
  const db = s._db;
  db.prepare(`INSERT INTO model_providers(name,base_url,api_key,models_json,enabled,is_default,created_at,updated_at)
    VALUES('历史空密钥','https://glm.example/v4','','["broken"]',1,0,'','')`).run();
  assert.deepEqual(await s.byModel('broken', { baseUrl: 'env-url', apiKey: 'env-key' }), {
    baseUrl: 'env-url', apiKey: 'env-key', model: 'broken',
  });
  assert.deepEqual(await s.byModel('local'), {
    baseUrl: 'http://127.0.0.1:8098/v1', apiKey: '', model: 'local',
  });
});

test('P32：重名保存返回可读错误，不再暴露 Duplicate entry', async () => {
  const s = fresh();
  const a = await s.create({ name: '通义千问（阿里云）', baseUrl: 'https://a.example', apiKey: 'k1', models: ['m'] });
  await assert.rejects(() => s.create({ name: '通义千问（阿里云）', baseUrl: 'https://b.example', apiKey: 'k2' }),
    /名称「通义千问（阿里云）」已存在/);
  const b = await s.create({ name: '其他', baseUrl: 'https://b.example', apiKey: 'k2' });
  await assert.rejects(() => s.update(b.id, { name: '通义千问（阿里云）' }), /已存在/);
  // 编辑自身同名必须成功（唯一键不冲突）
  const same = await s.update(a.id, { name: '通义千问（阿里云）', baseUrl: 'https://a2.example' });
  assert.equal(same.baseUrl, 'https://a2.example');
});

test('供应商预设：含阿里云且不含任何密钥，OpenAI 兼容 URL 可直接填充', () => {
  assert.ok(MODEL_PRESETS.length >= 5, '应有多个可选预设');
  const byKey = Object.fromEntries(MODEL_PRESETS.map((p) => [p.key, p]));
  assert.ok(byKey.qwen, '应内置通义千问（阿里云）预设');
  assert.match(byKey.qwen.baseUrl, /dashscope\.aliyuncs\.com/);
  assert.ok(byKey.qwen.models.length > 0);
  assert.ok(byKey.zhipu.models.includes('glm-5.3-flashx'), '智谱预设应含更快的主模型 flashx');
  // 安全红线：预设是公开端点，绝不能塞入任何 key/token 字段
  for (const p of MODEL_PRESETS) {
    const text = JSON.stringify(p);
    assert.ok(!/api[_-]?key\s*[:=]\s*['"][^'"]+['"]/i.test(text), `${p.key} 预设不得含密钥值`);
    assert.ok(!/bearer\s+\w+/i.test(text), `${p.key} 预设不得含令牌`);
  }
});
