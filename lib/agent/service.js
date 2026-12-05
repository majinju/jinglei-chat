'use strict';

const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');

/** 把智能体账号加为所有人的好友（与系统账号同范式） */
async function linkAgentToAllUsers(db, agentUserId) {
  const rows = await db.prepare('SELECT id FROM users WHERE id<>?').all(agentUserId);
  const ts = Date.now();
  for (const row of rows) {
    const a = Math.min(agentUserId, row.id);
    const b = Math.max(agentUserId, row.id);
    await db.prepare(`
      INSERT OR REPLACE INTO friendships(user_a,user_b,status,requester,created_at,updated_at)
      VALUES(?,?,?,?,?,?)
    `).run(a, b, 'accepted', agentUserId, ts, ts);
  }
}

/** 新用户注册时补上所有已启用智能体好友 */
async function linkAllAgentsToUser(db, userId) {
  const rows = await db.prepare('SELECT user_id FROM agents WHERE enabled=1').all();
  const ts = Date.now();
  for (const row of rows) {
    const agentUserId = row.user_id;
    if (Number(agentUserId) === Number(userId)) continue;
    const a = Math.min(agentUserId, userId);
    const b = Math.max(agentUserId, userId);
    await db.prepare(`
      INSERT OR REPLACE INTO friendships(user_a,user_b,status,requester,created_at,updated_at)
      VALUES(?,?,?,?,?,?)
    `).run(a, b, 'accepted', agentUserId, ts, ts);
  }
}

async function createAgentAccount(db, store, data = {}) {
  const tag = crypto.randomBytes(8).toString('hex');
  const phone = `agent-${tag}`;
  const email = `agent-${tag}@local.invalid`;
  const passwordHash = bcrypt.hashSync(crypto.randomBytes(24).toString('hex'), 10);
  const ts = new Date().toISOString();
  const info = await db.prepare(`
    INSERT INTO users(phone,email,name,password_hash,verified,created_at,account_type,avatar_url)
    VALUES(?,?,?,?,1,?,3,?)
  `).run(phone, email, data.name || '智能体', passwordHash, ts, data.avatarUrl || null);
  const userId = Number(info.lastInsertRowid || info.insertId);
  const agent = await store.createAgent({ ...data, userId });
  await linkAgentToAllUsers(db, userId);
  return agent;
}

async function updateAgentAccount(db, store, id, patch = {}) {
  const agent = await store.getAgentById(id);
  if (!agent) return null;
  const updated = await store.updateAgent(id, patch);
  if (patch.name !== undefined || patch.avatarUrl !== undefined) {
    const fields = [];
    const values = [];
    if (patch.name !== undefined) { fields.push('name=?'); values.push(patch.name); }
    if (patch.avatarUrl !== undefined) { fields.push('avatar_url=?'); values.push(patch.avatarUrl || null); }
    if (fields.length) {
      await db.prepare(`UPDATE users SET ${fields.join(',')} WHERE id=?`).run(...values, agent.userId);
    }
  }
  return updated;
}

async function deleteAgentAccount(db, store, id, { hard = false } = {}) {
  const agent = await store.getAgentById(id);
  if (!agent) return { ok: false };
  const result = await store.deleteAgent(id, { hard });
  if (hard) {
    await db.prepare('DELETE FROM sessions WHERE user_id=?').run(agent.userId);
    await db.prepare('DELETE FROM friendships WHERE user_a=? OR user_b=?').run(agent.userId, agent.userId);
    await db.prepare('DELETE FROM users WHERE id=?').run(agent.userId);
  }
  return result;
}

function endpoint(baseUrl, path) {
  return `${String(baseUrl || 'https://open.bigmodel.cn/api/paas/v4').replace(/\/$/, '')}${path}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 智谱等厂商偶发 429（限流）是短暂窗口，做有限退避重试。
 * 注意：每次重试都要重建 FormData/body（流只能读一次）。
 */
async function requestWithRetry(build, fetchImpl, { retries = 2 } = {}) {
  const delays = [350, 900];
  let last;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const { url, init } = build();
    let res;
    try {
      res = await fetchImpl(url, init);
    } catch (err) {
      last = err;
      if (attempt < retries) { await sleep(delays[attempt]); continue; }
      throw err;
    }
    if (res.ok) return res;
    last = Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
    if (res.status === 429 && attempt < retries) { await sleep(delays[attempt]); continue; }
    return res;
  }
  throw last;
}

/** 语音转写：智谱 GLM-ASR（OpenAI 兼容 multipart） */
async function transcribe(audio, { baseUrl, apiKey, model = 'glm-asr-2512', mimeType = 'audio/wav', fetchImpl = globalThis.fetch, retries = 2 } = {}) {
  if (!apiKey) throw Object.assign(new Error('语音识别未配置密钥'), { code: 'NO_KEY' });
  const res = await requestWithRetry(() => {
    const form = new FormData();
    form.append('file', new Blob([audio], { type: mimeType }), 'voice.wav');
    form.append('model', model);
    form.append('stream', 'false');
    return {
      url: endpoint(baseUrl, '/audio/transcriptions'),
      init: { method: 'POST', headers: { Authorization: `Bearer ${apiKey}` }, body: form },
    };
  }, fetchImpl, { retries });
  if (!res.ok) {
    throw Object.assign(new Error(`语音识别失败（${res.status}）`), { code: 'BAD_STATUS', status: res.status });
  }
  const data = await res.json();
  return String(data.text || '').trim();
}

/** 语音合成：智谱 GLM-TTS（OpenAI 兼容 audio/speech） */
async function synthesize(text, { baseUrl, apiKey, model = 'glm-tts', voice = 'female', fetchImpl = globalThis.fetch, retries = 2 } = {}) {
  if (!apiKey) throw Object.assign(new Error('语音合成未配置密钥'), { code: 'NO_KEY' });
  const body = JSON.stringify({ model, input: String(text).slice(0, 500), voice, stream: false });
  const res = await requestWithRetry(() => ({
    url: endpoint(baseUrl, '/audio/speech'),
    init: {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body,
    },
  }), fetchImpl, { retries });
  if (!res.ok) {
    throw Object.assign(new Error(`语音合成失败（${res.status}）`), { code: 'BAD_STATUS', status: res.status });
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  return { buffer, contentType: res.headers?.get?.('content-type') || 'audio/mpeg' };
}

/** 发现 MCP 服务可用工具 */
async function refreshMcpTools(store, server, createMcpClient) {
  const client = createMcpClient({
    command: server.command,
    args: server.args || [],
    cwd: server.cwd || undefined,
    env: server.env || undefined,
  });
  try {
    await client.start();
    const tools = await client.listTools();
    return await store.updateMcpServer(server.id, { tools });
  } finally {
    await client.stop();
  }
}

module.exports = {
  linkAgentToAllUsers, linkAllAgentsToUser, createAgentAccount, updateAgentAccount,
  deleteAgentAccount, transcribe, synthesize, refreshMcpTools,
};
