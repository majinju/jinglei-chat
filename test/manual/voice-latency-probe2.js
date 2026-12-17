'use strict';

/**
 * AI 通话延迟探针 II：对照本地 harness ASR 与云端 GLM ASR / TTS 的真实耗时。
 * 重点回答：本地 ASR 30s 是冷启动偶发还是稳定慢？云端是否更快且可用？
 * 用法：node test/manual/voice-latency-probe2.js
 * 安全：只输出耗时/字节数/识别字数，绝不打印密码/JWT/apiKey。
 */
const fs = require('fs');

function parseEnv(file) {
  const out = {};
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq >= 1) out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}
const env = parseEnv(process.env.ENV_PATH || '/data/jinglei-chat/.env');
const HARNESS = String(env.ASR_LOCAL_BASE_URL || 'http://127.0.0.1:8098').replace(/\/$/, '');
const ACCOUNT = env.ASR_LOCAL_ACCOUNT || '';
const PASSWORD = env.ASR_LOCAL_PASSWORD || '';
const LLM_BASE = String(env.LLM_BASE_URL || 'https://open.bigmodel.cn/api/paas/v4').replace(/\/$/, '');
const LLM_KEY = env.LLM_API_KEY || '';
const ASR_MODEL = env.LLM_ASR_MODEL || 'glm-asr-2512';
const TTS_MODEL = env.LLM_TTS_MODEL || 'glm-tts';

const now = () => Date.now();
const ms = (t0) => `${now() - t0}ms`;
async function measure(label, fn) {
  const t0 = now();
  try {
    const detail = await fn();
    console.log(`  [OK] ${label}: ${ms(t0)}${detail ? ' | ' + detail : ''}`);
  } catch (err) {
    console.log(`  [FAIL] ${label}: ${ms(t0)} | ${String(err?.message || err).slice(0, 120)}`);
  }
}

async function loginHarness() {
  const res = await fetch(`${HARNESS}/api/v1/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account: ACCOUNT, password: PASSWORD }), signal: AbortSignal.timeout(15000),
  });
  const data = await res.json();
  if (!data?.access_token) throw new Error('login no token');
  return data.access_token;
}

async function localTts(token, text) {
  const res = await fetch(`${HARNESS}/api/v1/voice/tts`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }), signal: AbortSignal.timeout(40000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.ok === false || !data?.base64) throw new Error(`HTTP ${res.status}`);
  return Buffer.from(data.base64, 'base64');
}

async function localAsr(token, buf, ext) {
  const form = new FormData();
  form.append('file', new Blob([buf], { type: ext === 'wav' ? 'audio/wav' : 'audio/mpeg' }), `probe.${ext}`);
  const res = await fetch(`${HARNESS}/api/v1/voice/transcribe`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form, signal: AbortSignal.timeout(45000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.ok === false || data?.error) throw new Error(`HTTP ${res.status} ${String(data?.error || '').slice(0, 60)}`);
  return String(data?.text || '');
}

async function cloudAsr(buf, ext) {
  const form = new FormData();
  form.append('file', new Blob([buf], { type: ext === 'wav' ? 'audio/wav' : 'audio/mpeg' }), `probe.${ext}`);
  form.append('model', ASR_MODEL);
  form.append('stream', 'false');
  const res = await fetch(`${LLM_BASE}/audio/transcriptions`, {
    method: 'POST', headers: { Authorization: `Bearer ${LLM_KEY}` }, body: form, signal: AbortSignal.timeout(45000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 100)}`);
  try { return String(JSON.parse(text).text || ''); } catch { return text.slice(0, 60); }
}

async function cloudTts(text) {
  const res = await fetch(`${LLM_BASE}/audio/speech`, {
    method: 'POST', headers: { Authorization: `Bearer ${LLM_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: TTS_MODEL, input: text, voice: 'female', stream: false }),
    signal: AbortSignal.timeout(45000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 100)}`);
  const buf = Buffer.from(await res.arrayBuffer());
  return `${buf.length}B`;
}

async function makeWavFromMp3NotAvailable() { return null; } // 占位：本轮用 mp3 直接对照

async function main() {
  console.log('=== AI 通话延迟探针 II：本地 vs 云端 ===');
  const token = await loginHarness();
  const speech = await localTts(token, '你好，我在，这是一段延迟对照测试。');
  console.log(`测试音频: ${speech.length}B mp3`);

  // 本地 ASR 连测两次：判断 30s 是冷启动偶发还是稳定慢
  await measure('本地 ASR 第1次(mp3)', () => localAsr(token, speech, 'mp3').then((t) => `${t.length}字: ${t.slice(0, 20)}`));
  await measure('本地 ASR 第2次(mp3)', () => localAsr(token, speech, 'mp3').then((t) => `${t.length}字: ${t.slice(0, 20)}`));
  // 云端 ASR 对照
  if (LLM_KEY) {
    await measure('云端 GLM ASR(mp3)', () => cloudAsr(speech, 'mp3').then((t) => `${t.length}字: ${t.slice(0, 20)}`));
    await measure('云端 GLM TTS(短句)', () => cloudTts('你好，我在。'));
  } else {
    console.log('  [SKIP] 云端测试：LLM_KEY 未配置');
  }
  console.log('=== 完成 ===');
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
