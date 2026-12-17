'use strict';

/**
 * AI 通话分段延迟探针（只读诊断，在服务器运行）。
 * 用途：分别测量 harness 本地 ASR / TTS、云端 GLM ASR / TTS、LLM 非流式与流式首句的
 * 真实耗时，用数据定位「通话慢」的大头，而不是靠猜。
 *
 * 用法：node test/manual/voice-latency-probe.js
 * 安全：只输出耗时与字节数，绝不打印密码 / JWT / apiKey / 完整 URL。
 */

const fs = require('fs');

function parseEnv(file) {
  const out = {};
  try {
    for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq < 1) continue;
      out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
    }
  } catch (err) {
    console.error('读取 .env 失败:', err.message);
  }
  return out;
}

const ENV_PATH = process.env.ENV_PATH || '/data/jinglei-chat/.env';
const env = parseEnv(ENV_PATH);
const HARNESS = String(env.ASR_LOCAL_BASE_URL || 'http://127.0.0.1:8098').replace(/\/$/, '');
const ACCOUNT = env.ASR_LOCAL_ACCOUNT || '';
const PASSWORD = env.ASR_LOCAL_PASSWORD || '';
const LLM_BASE = String(env.LLM_BASE_URL || 'https://open.bigmodel.cn/api/paas/v4').replace(/\/$/, '');
const LLM_KEY = env.LLM_API_KEY || '';
const LLM_MODEL = env.LLM_MODEL || 'glm-5.3-flash';
const ASR_MODEL = env.LLM_ASR_MODEL || 'glm-asr-2512';
const TTS_MODEL = env.LLM_TTS_MODEL || 'glm-tts';

const now = () => Date.now();
const ms = (t0) => `${now() - t0}ms`;
const LONG_TEXT = '你好，这是语音通话延迟诊断的一段测试文本，用来测量合成整段话需要多久。我们希望找到真正拖慢反应的环节。';
const SHORT_TEXT = '你好，我在。';

async function measure(label, fn) {
  const t0 = now();
  try {
    const detail = await fn(t0);
    console.log(`  [OK] ${label}: ${ms(t0)}${detail ? ' | ' + detail : ''}`);
    return { ok: true, elapsed: now() - t0 };
  } catch (err) {
    console.log(`  [FAIL] ${label}: ${ms(t0)} | ${String(err?.message || err).slice(0, 160)}`);
    return { ok: false, elapsed: now() - t0 };
  }
}

async function loginHarness() {
  const res = await fetch(`${HARNESS}/api/v1/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account: ACCOUNT, password: PASSWORD }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`login HTTP ${res.status}`);
  const data = await res.json();
  if (!data?.access_token) throw new Error('login 未返回 access_token');
  return data.access_token;
}

async function ttsLocal(token, text) {
  const res = await fetch(`${HARNESS}/api/v1/voice/tts`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(40000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.ok === false || !data?.base64) {
    throw new Error(`tts HTTP ${res.status} ${String(data?.message || data?.error || '').slice(0, 80)}`);
  }
  const buf = Buffer.from(data.base64, 'base64');
  return { base64: data.base64, mime: data.mime || 'audio/mpeg', bytes: buf.length };
}

async function asrLocal(token, base64, mime) {
  const buf = Buffer.from(base64, 'base64');
  const ext = String(mime).includes('wav') ? 'wav' : 'mp3';
  const form = new FormData();
  form.append('file', new Blob([buf], { type: mime }), `probe.${ext}`);
  const res = await fetch(`${HARNESS}/api/v1/voice/transcribe`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form,
    signal: AbortSignal.timeout(40000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.ok === false || data?.error) {
    throw new Error(`asr HTTP ${res.status} ${String(data?.error || data?.message || '').slice(0, 80)}`);
  }
  return String(data?.text || '');
}

async function llmNonStream() {
  const res = await fetch(`${LLM_BASE}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${LLM_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: LLM_MODEL,
      messages: [{ role: 'user', content: '请用大约150字介绍一下语音通话的工作原理。' }],
      max_tokens: 512,
    }),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`llm HTTP ${res.status}`);
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content || '';
  return `${String(content).length}字`;
}

async function llmStream() {
  let firstTokenAt = 0;
  let firstSentenceAt = 0;
  let buf = '';
  const t0 = now();
  const res = await fetch(`${LLM_BASE}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${LLM_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: LLM_MODEL, stream: true,
      messages: [{ role: 'user', content: '请用大约150字介绍一下语音通话的工作原理。' }],
      max_tokens: 512,
    }),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`llm stream HTTP ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let carry = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    carry += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = carry.indexOf('\n')) >= 0) {
      const line = carry.slice(0, idx).trim();
      carry = carry.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const chunk = line.slice(5).trim();
      if (!chunk || chunk === '[DONE]') continue;
      try {
        const delta = JSON.parse(chunk)?.choices?.[0]?.delta?.content || '';
        if (!delta) continue;
        if (!firstTokenAt) firstTokenAt = now() - t0;
        buf += delta;
        if (!firstSentenceAt && /[。！？!?\n]/.test(buf) && buf.trim().length >= 8) {
          firstSentenceAt = now() - t0;
        }
      } catch { /* 忽略非 JSON 行 */ }
    }
  }
  if (!firstTokenAt) throw new Error('stream 未收到任何 token');
  return `首token=${firstTokenAt}ms 首句=${firstSentenceAt || '未成句'}ms 总长=${buf.length}字 总耗时=${ms(t0)}`;
}

async function main() {
  console.log('=== AI 通话分段延迟探针 ===');
  console.log(`harness=${HARNESS.replace(/^https?:\/\//, '')} llm=${LLM_MODEL}`);
  console.log(`配置: harness账号=${ACCOUNT ? '已填' : '空'} harness密码=${PASSWORD ? '已填' : '空'} LLM_KEY=${LLM_KEY ? '已填' : '空'}`);

  let token = '';
  await measure('harness 登录', async () => {
    token = await loginHarness();
    return '拿到 JWT';
  });

  let shortAudio = null;
  let longAudio = null;
  await measure('本地 TTS 短句(6字)', async () => {
    shortAudio = await ttsLocal(token, SHORT_TEXT);
    return `${shortAudio.bytes}B ${shortAudio.mime}`;
  });
  await measure('本地 TTS 长句(48字)', async () => {
    longAudio = await ttsLocal(token, LONG_TEXT);
    return `${longAudio.bytes}B ${longAudio.mime}`;
  });
  if (shortAudio) {
    await measure('本地 ASR 短句回环', async () => {
      const text = await asrLocal(token, shortAudio.base64, shortAudio.mime);
      return `识别=${text.slice(0, 30)}`;
    });
  }
  if (LLM_KEY) {
    await measure('LLM 非流式整段', () => llmNonStream());
    await measure('LLM 流式', () => llmStream());
  } else {
    console.log('  [SKIP] LLM 测试：LLM_KEY 未配置');
  }

  console.log('=== 完成（所有数据均为真实服务往返计时） ===');
}

main().catch((err) => {
  console.error('探针异常:', err);
  process.exitCode = 1;
});
