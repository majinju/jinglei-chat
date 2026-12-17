'use strict';
/**
 * 探针 IV：验证智谱关闭思维链（thinking:disabled）能否砍掉 16s 的思考延迟。
 * 对照：默认 vs thinking disabled vs thinking enabled，测首句可见文本延迟。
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

async function stream(model, thinking) {
  const t0 = now();
  let firstToken = 0, firstSentence = 0, visible = '', reasoning = '';
  const body = { model, stream: true, messages: [{ role: 'user', content: '用两句话简单介绍一下你自己。' }] };
  if (thinking !== undefined) body.thinking = thinking;
  const res = await fetch(`${BASE}/chat/completions`, {
    method: 'POST', headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 160)}`);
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
      let d; try { d = JSON.parse(chunk); } catch { continue; }
      const delta = d?.choices?.[0]?.delta || {};
      const c = typeof delta.content === 'string' ? delta.content : '';
      const rc = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : '';
      if (rc) { if (!firstToken) firstToken = now() - t0; reasoning += rc; }
      if (c) {
        if (!firstToken) firstToken = now() - t0;
        visible += c;
        if (!firstSentence && visible.trim().length >= 8 && /[。！？!?\n]/.test(visible)) firstSentence = now() - t0;
      }
    }
  }
  return { firstToken, firstSentence: firstSentence || '-', total: now() - t0, visible: visible.length, reasoning: reasoning.length, sample: visible.slice(0, 40) };
}

async function main() {
  console.log('=== 关闭思维链验证 ===');
  const cases = [
    ['默认', undefined],
    ['thinking=disabled', { type: 'disabled' }],
    ['thinking=enabled', { type: 'enabled' }],
  ];
  for (const [label, thinking] of cases) {
    const t0 = now();
    try {
      const r = await stream('glm-5.3-flash', thinking);
      console.log(`  [OK] ${label}: 首token=${r.firstToken}ms 首句=${r.firstSentence}ms 总=${r.total}ms 可见${r.visible}字 思考${r.reasoning}字`);
      console.log(`        样例="${r.sample}"`);
    } catch (err) {
      console.log(`  [FAIL] ${label}: ${now() - t0}ms | ${String(err?.message || err).slice(0, 140)}`);
    }
  }
  console.log('=== 完成 ===');
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
