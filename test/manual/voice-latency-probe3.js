'use strict';
/**
 * 探针 III：用 engine 相同的方式测 LLM 首 token / 首句延迟，并对照不同模型。
 * 处理 reasoning_content 与 <think> 剥离（探针 I/II 返回 0 字的原因就是没处理）。
 * 安全：不打印 key。
 */
const fs = require('fs');
function parseEnv(file) {
  const out = {};
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim(); if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('='); if (eq >= 1) out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}
const env = parseEnv(process.env.ENV_PATH || '/data/jinglei-chat/.env');
const BASE = String(env.LLM_BASE_URL || 'https://open.bigmodel.cn/api/paas/v4').replace(/\/$/, '');
const KEY = env.LLM_API_KEY || '';
const now = () => Date.now();

async function stream(model) {
  const t0 = now();
  let firstToken = 0, firstSentence = 0, visible = '', reasoning = '';
  const res = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, stream: true,
      messages: [{ role: 'user', content: '用两句话简单介绍一下你自己。' }] }),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 120)}`);
  const reader = res.body.getReader(), dec = new TextDecoder();
  let carry = '';
  for (;;) {
    const { done, value } = await reader.read(); if (done) break;
    carry += dec.decode(value, { stream: true });
    let i;
    while ((i = carry.indexOf('\n')) >= 0) {
      const line = carry.slice(0, i).trim(); carry = carry.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const chunk = line.slice(5).trim(); if (!chunk || chunk === '[DONE]') continue;
      let delta = {}, r = {};
      try { const d = JSON.parse(chunk); delta = d?.choices?.[0]?.delta || {}; r = d?.choices?.[0]?.delta || {}; } catch { continue; }
      const c = typeof delta.content === 'string' ? delta.content : '';
      const rc = typeof r.reasoning_content === 'string' ? r.reasoning_content : '';
      if (rc) { if (!firstToken) firstToken = now() - t0; reasoning += rc; }
      if (c) {
        if (!firstToken) firstToken = now() - t0;
        visible += c;
        if (!firstSentence && visible.trim().length >= 8 && /[。！？!?\n]/.test(visible)) firstSentence = now() - t0;
      }
    }
  }
  return { firstToken, firstSentence: firstSentence || '-', total: now() - t0, visible: visible.length, reasoning: reasoning.length };
}

async function main() {
  console.log('=== LLM 流式首字探针 ===');
  console.log(`BASE=${BASE.replace(/^https?:\/\//, '')} KEY=${KEY ? '已填' : '空'}`);
  const models = ['glm-5.3-flash', 'glm-4.5-flash', 'glm-4-flash'];
  for (const m of models) {
    const t0 = now();
    try {
      const r = await stream(m);
      console.log(`  [OK] ${m}: 首token=${r.firstToken}ms 首句=${r.firstSentence}ms 总=${r.total}ms 可见${r.visible}字 思考${r.reasoning}字`);
    } catch (err) {
      console.log(`  [FAIL] ${m}: ${now() - t0}ms | ${String(err?.message || err).slice(0, 100)}`);
    }
  }
  console.log('=== 完成 ===');
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
