'use strict';

/** 模型供应商配置存储：智能体模型下拉与 LLM 调用凭据的动态来源。 */
function createModelStore(db) {
  const now = () => new Date().toISOString();
  // P32：把数据库唯一键冲突翻译成可直接读懂的业务错误，禁止把 Duplicate entry 原样抛给前端。
  const dupMessage = (name) => `名称「${name}」已存在，请换一个名称或改用「编辑」`;
  const isDup = (err) => Boolean(err && /UNIQUE|Duplicate entry|SQLITE_CONSTRAINT/i.test(String(err?.message || err)));
  const mask = (key) => {
    const k = String(key || '');
    return k ? `${k.slice(0, 4)}****${k.slice(-4)}` : '';
  };
  const loopback = (url) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//i.test(String(url || ''));
  const KEY_REQUIRED = '远程供应商必须填写 API Key 才能保存（本机 127.0.0.1 服务可留空）';
  const parseModels = (raw) => {
    try {
      const val = JSON.parse(raw || '[]');
      return Array.isArray(val) ? val.filter((x) => typeof x === 'string' && x.trim()) : [];
    } catch { return []; }
  };
  function map(row) {
    if (!row) return null;
    return {
      id: row.id, name: row.name, baseUrl: row.base_url, apiKey: mask(row.api_key),
      apiKeySet: !!row.api_key, models: parseModels(row.models_json),
      fetchedModels: parseModels(row.fetched_models_json),
      enabled: Number(row.enabled) !== 0, isDefault: Number(row.is_default) !== 0,
      createdAt: row.created_at, updatedAt: row.updated_at,
    };
  }
  async function list() {
    const rows = await db.prepare('SELECT * FROM model_providers ORDER BY is_default DESC, id').all();
    return rows.map(map);
  }
  async function get(id) {
    return map(await db.prepare('SELECT * FROM model_providers WHERE id=?').get(id));
  }
  async function create(patch = {}) {
    const name = String(patch.name || '').trim();
    const baseUrl = String(patch.baseUrl || '').trim();
    if (!name || !baseUrl) throw new Error('名称与 Base URL 必填');
    // 无密钥的远程供应商一律拒绝保存：静默落库会让智能体调用必兜底失败（P34 教训）。
    if (!loopback(baseUrl) && !String(patch.apiKey || '').trim()) throw new Error(KEY_REQUIRED);
    const ts = now();
    try {
      const info = await db.prepare(`INSERT INTO model_providers
        (name,base_url,api_key,models_json,fetched_models_json,enabled,is_default,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(
        name, baseUrl, String(patch.apiKey || ''), JSON.stringify(patch.models || []),
        JSON.stringify(patch.fetchedModels || []),
        patch.enabled === false ? 0 : 1, patch.isDefault ? 1 : 0, ts, ts,
      );
      return get(info.lastInsertRowid);
    } catch (err) {
      if (isDup(err)) throw new Error(dupMessage(name));
      throw err;
    }
  }
  async function update(id, patch = {}) {
    const old = await db.prepare('SELECT * FROM model_providers WHERE id=?').get(id);
    if (!old) throw new Error('供应商不存在');
    const fields = [], values = [];
    const put = (col, val) => { fields.push(`${col}=?`); values.push(val); };
    if (patch.name !== undefined) put('name', String(patch.name).trim());
    const nextBase = patch.baseUrl !== undefined ? String(patch.baseUrl).trim() : old.base_url;
    if (patch.baseUrl !== undefined) put('base_url', nextBase);
    // 空密钥视为「不修改」（编辑时保留已存凭据），掩码回写也不覆盖真值；
    // 但如果新旧都没有密钥且是远程供应商，则拒绝保存——不允许落一个必兜底的空壳。
    const incoming = patch.apiKey !== undefined ? String(patch.apiKey).trim() : '';
    const realKey = incoming && !incoming.includes('****') ? incoming : '';
    if (!loopback(nextBase) && !realKey && !String(old.api_key || '').trim()) throw new Error(KEY_REQUIRED);
    if (realKey) put('api_key', realKey);
    if (patch.models !== undefined) put('models_json', JSON.stringify(patch.models || []));
    if (patch.fetchedModels !== undefined) put('fetched_models_json', JSON.stringify(patch.fetchedModels || []));
    if (patch.enabled !== undefined) put('enabled', patch.enabled ? 1 : 0);
    if (patch.isDefault !== undefined) put('is_default', patch.isDefault ? 1 : 0);
    if (!fields.length) return get(id);
    put('updated_at', now());
    values.push(id);
    try {
      await db.prepare(`UPDATE model_providers SET ${fields.join(',')} WHERE id=?`).run(...values);
    } catch (err) {
      if (isDup(err)) throw new Error(dupMessage(String(patch.name || '').trim()));
      throw err;
    }
    return get(id);
  }
  async function remove(id) {
    await db.prepare('DELETE FROM model_providers WHERE id=?').run(id);
    return { ok: true };
  }
  async function available() {
    const rows = await db.prepare('SELECT base_url,api_key,models_json FROM model_providers WHERE enabled=1 ORDER BY is_default DESC,id').all();
    const seen = new Set();
    const models = [];
    for (const row of rows) {
      for (const m of parseModels(row.models_json)) {
        if (!seen.has(m)) { seen.add(m); models.push(m); }
      }
    }
    return models;
  }
  async function raw(id) {
    return db.prepare('SELECT * FROM model_providers WHERE id=?').get(id);
  }
  async function byModel(model, fallback = {}) {
    const rows = await db.prepare('SELECT * FROM model_providers WHERE enabled=1 ORDER BY is_default DESC,id').all();
    // 无密钥的供应商不可用于远程调用：跳过它，回退到环境变量配置，避免静默兜底失败。
    const row = rows.find((r) => parseModels(r.models_json).includes(model)
      && (r.api_key || loopback(r.base_url)));
    if (row) return { baseUrl: row.base_url, apiKey: row.api_key, model };
    return { baseUrl: fallback.baseUrl, apiKey: fallback.apiKey, model };
  }
  return { list, get, create, update, remove, available, raw, byModel, map };
}

module.exports = { createModelStore };
