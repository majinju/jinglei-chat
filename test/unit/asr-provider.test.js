'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAsrProvider, fileExt, ASR_CODES, asrCodeOf } = require('../../lib/agent/asr-provider');

function jsonRes(status, json) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => json,
    headers: { get: () => 'application/json' },
  };
}

/** 按 URL 片段路由的 mock fetch，同时记录调用序列。 */
function mockFetch(handlers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    const hit = Object.keys(handlers).find((part) => String(url).includes(part));
    if (!hit) throw new Error(`意外的请求地址：${url}`);
    return handlers[hit](url, init);
  };
  return { fetchImpl, calls };
}

function baseConfig(patch = {}) {
  return {
    asrProvider: 'local',
    asrFallbackCloud: true,
    asrLocalBaseUrl: 'http://harness.test',
    asrLocalAccount: 'svc',
    asrLocalPassword: 'secret',
    baseUrl: 'https://cloud.test/v4',
    apiKey: 'cloud-key',
    asrModel: 'glm-asr-2512',
    ...patch,
  };
}

async function quiet(fn) {
  const warn = console.warn;
  console.warn = () => {};
  try { return await fn(); } finally { console.warn = warn; }
}

test('本地成功：登录后上传音频并返回文本，不触碰云端', async () => {
  const { fetchImpl, calls } = mockFetch({
    '/api/v1/auth/login': async () => jsonRes(200, { access_token: 'jwt-1', expires_in: 7200 }),
    '/api/v1/voice/transcribe': async (_url, init) => {
      assert.equal(init.headers.Authorization, 'Bearer jwt-1');
      const file = init.body.get('file');
      assert.equal(file.name, 'voice.webm', 'mimeType 应映射成 harness 可识别的后缀');
      return jsonRes(200, { ok: true, text: '你好，本地识别', mode: 'local', format: 'webm' });
    },
    '/audio/transcriptions': async () => { throw new Error('不应调用云端 ASR'); },
  });
  const provider = createAsrProvider({ config: baseConfig(), fetchImpl });
  const text = await provider.transcribe(Buffer.from('fake-audio'), { mimeType: 'audio/webm;codecs=opus' });
  assert.equal(text, '你好，本地识别');
  assert.deepEqual(calls.map((c) => c.url), [
    'http://harness.test/api/v1/auth/login',
    'http://harness.test/api/v1/voice/transcribe',
  ]);
});

test('JWT 缓存：多次识别只登录一次', async () => {
  let logins = 0;
  const { fetchImpl, calls } = mockFetch({
    '/api/v1/auth/login': async () => { logins += 1; return jsonRes(200, { access_token: 'jwt-cached', expires_in: 7200 }); },
    '/api/v1/voice/transcribe': async () => jsonRes(200, { ok: true, text: '收到' }),
  });
  const provider = createAsrProvider({ config: baseConfig(), fetchImpl });
  assert.equal(await provider.transcribe(Buffer.from('a')), '收到');
  assert.equal(await provider.transcribe(Buffer.from('b')), '收到');
  assert.equal(logins, 1);
  assert.equal(calls.length, 3);
});

test('本地返回 401 时强制重新登录并重试，仍不走云端', async () => {
  let logins = 0;
  let attempts = 0;
  const { fetchImpl, calls } = mockFetch({
    '/api/v1/auth/login': async () => {
      logins += 1;
      return jsonRes(200, { access_token: `jwt-${logins}`, expires_in: 7200 });
    },
    '/api/v1/voice/transcribe': async (_url, init) => {
      attempts += 1;
      if (attempts === 1) {
        assert.equal(init.headers.Authorization, 'Bearer jwt-1');
        return jsonRes(401, { detail: 'expired' });
      }
      assert.equal(init.headers.Authorization, 'Bearer jwt-2');
      return jsonRes(200, { ok: true, text: '续期后成功' });
    },
    '/audio/transcriptions': async () => { throw new Error('不应调用云端 ASR'); },
  });
  const provider = createAsrProvider({ config: baseConfig(), fetchImpl });
  assert.equal(await provider.transcribe(Buffer.from('a')), '续期后成功');
  assert.equal(logins, 2);
  assert.equal(attempts, 2);
  assert.equal(calls.some((c) => c.url.includes('/audio/transcriptions')), false);
});

test('本地失败回退云端智谱（harness 把错误包在 200 响应里）', async () => {
  const { fetchImpl, calls } = mockFetch({
    '/api/v1/auth/login': async () => jsonRes(200, { access_token: 'jwt-1', expires_in: 7200 }),
    '/api/v1/voice/transcribe': async () => jsonRes(200, { ok: true, text: '', error: 'faster_whisper 未安装' }),
    '/audio/transcriptions': async (_url, init) => {
      assert.equal(init.headers.Authorization, 'Bearer cloud-key');
      return jsonRes(200, { text: '云端兜底文本' });
    },
  });
  const provider = createAsrProvider({ config: baseConfig(), fetchImpl });
  const text = await quiet(() => provider.transcribe(Buffer.from('a'), { mimeType: 'audio/wav' }));
  assert.equal(text, '云端兜底文本');
  assert.equal(calls.at(-1).url, 'https://cloud.test/v4/audio/transcriptions');
  assert.equal(calls.at(-1).init.body.get('model'), 'glm-asr-2512');
});

test('本地 HTTP 500 也回退云端', async () => {
  const { fetchImpl, calls } = mockFetch({
    '/api/v1/auth/login': async () => jsonRes(200, { access_token: 'jwt-1', expires_in: 7200 }),
    '/api/v1/voice/transcribe': async () => jsonRes(500, {}),
    '/audio/transcriptions': async () => jsonRes(200, { text: '兜底' }),
  });
  const provider = createAsrProvider({ config: baseConfig(), fetchImpl });
  assert.equal(await quiet(() => provider.transcribe(Buffer.from('a'))), '兜底');
  assert.equal(calls.some((c) => c.url.includes('/audio/transcriptions')), true);
});

test('配置开关：ASR_PROVIDER=cloud 直接走云端，完全不访问 harness', async () => {
  const { fetchImpl, calls } = mockFetch({
    '/audio/transcriptions': async () => jsonRes(200, { text: '仅云端' }),
    '/api/v1/auth/login': async () => { throw new Error('不应登录 harness'); },
  });
  const provider = createAsrProvider({ config: baseConfig({ asrProvider: 'cloud' }), fetchImpl });
  assert.equal(await provider.transcribe(Buffer.from('a')), '仅云端');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.includes('/audio/transcriptions'), true);
});

test('配置开关：ASR_FALLBACK_CLOUD=0 时本地失败直接抛错', async () => {
  const { fetchImpl, calls } = mockFetch({
    '/api/v1/auth/login': async () => jsonRes(200, { access_token: 'jwt-1', expires_in: 7200 }),
    '/api/v1/voice/transcribe': async () => jsonRes(500, {}),
    '/audio/transcriptions': async () => { throw new Error('不应调用云端 ASR'); },
  });
  const provider = createAsrProvider({ config: baseConfig({ asrFallbackCloud: false }), fetchImpl });
  await assert.rejects(
    () => quiet(() => provider.transcribe(Buffer.from('a'))),
    (err) => err.code === 'ASR_LOCAL_FAILED',
  );
  assert.equal(calls.some((c) => c.url.includes('/audio/transcriptions')), false);
});

test('未配置本地账号密码时回退云端，并保留可诊断错误', async () => {
  const { fetchImpl, calls } = mockFetch({
    '/audio/transcriptions': async () => jsonRes(200, { text: '云端' }),
    '/api/v1/auth/login': async () => { throw new Error('不应登录 harness'); },
  });
  const provider = createAsrProvider({ config: baseConfig({ asrLocalPassword: '' }), fetchImpl });
  assert.equal(await quiet(() => provider.transcribe(Buffer.from('a'))), '云端');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.includes('/audio/transcriptions'), true);
});

test('P29 失败路径回填 asrCode：本地失败可读，云端全失败收敛为 ASR_FAILED', async () => {
  assert.equal(ASR_CODES.LOCAL_FAILED, 'ASR_LOCAL_FAILED');
  assert.equal(ASR_CODES.FAILED, 'ASR_FAILED');
  assert.equal(asrCodeOf(null), 'ASR_FAILED');

  const localFail = createAsrProvider({
    config: baseConfig({ asrFallbackCloud: false }),
    fetchImpl: async (url) => (String(url).includes('/auth/login')
      ? jsonRes(200, { access_token: 'jwt-1', expires_in: 7200 }) : jsonRes(500, {})),
  });
  await assert.rejects(() => quiet(() => localFail.transcribe(Buffer.from('a'))), (err) =>
    err.code === 'ASR_LOCAL_FAILED' && asrCodeOf(err) === 'ASR_LOCAL_FAILED');

  const allFail = createAsrProvider({
    config: baseConfig(),
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('/auth/login')) return jsonRes(200, { access_token: 'jwt-1', expires_in: 7200 });
      if (u.includes('/voice/transcribe')) return jsonRes(200, { ok: false, error: '本地失败' });
      if (u.includes('/audio/transcriptions')) return jsonRes(429, {});
      throw new Error(`意外的请求地址：${u}`);
    },
  });
  await assert.rejects(() => quiet(() => allFail.transcribe(Buffer.from('a'))), (err) =>
    err.code === 'ASR_FAILED' && asrCodeOf(err) === 'ASR_FAILED' && Boolean(err.cloudCode));
});

test('fileExt：常见浏览器录音格式与 WAV 魔数兜底', () => {
  assert.equal(fileExt('audio/webm;codecs=opus'), 'webm');
  assert.equal(fileExt('audio/wav'), 'wav');
  assert.equal(fileExt('audio/mp4'), 'm4a');
  assert.equal(fileExt('application/octet-stream', Buffer.from('RIFFxxxxWAVEfmt ')), 'wav');
  assert.equal(fileExt('', Buffer.from('abc')), 'webm');
});

test('API 调用点：transcribe 与 voice-turn 都走 provider，不再直连云端 service', async () => {
  const { createAgentApi } = require('../../lib/agent/api');
  const seen = [];
  const api = createAgentApi({
    db: {},
    store: { getAgentByUserId: async () => ({ userId: 7, enabled: true, systemPrompt: '' }) },
    memoryStore: {},
    service: {
      transcribe: async () => { throw new Error('不应直接调用云端 transcribe'); },
      synthesize: async () => ({ buffer: Buffer.from('mp3'), contentType: 'audio/mpeg' }),
    },
    isAdmin: async () => 0,
    currentUserId: async () => 2,
    readBody: async () => ({}),
    readBinary: async () => Buffer.from('audio'),
    sendJson: (res, status, body) => { res.writeHead(status); res.end(JSON.stringify(body)); },
    engine: { reply: async () => ({ content: '好的', actions: [] }) },
    toolsFor: () => ({ definitions: () => [], invoke: async () => ({}) }),
    llmConfig: {},
    asr: {
      transcribe: async (_audio, { mimeType }) => { seen.push(mimeType); return 'provider 文本'; },
    },
  });
  const fakeRes = () => ({
    writeHead(status) { this.status = status; },
    end(body) { this.body = typeof body === 'string' ? JSON.parse(body) : body; },
  });

  const res1 = fakeRes();
  await api(
    { method: 'POST', url: '/api/agents/transcribe', headers: { 'content-type': 'audio/webm' } },
    res1, '/api/agents/transcribe',
  );
  assert.equal(res1.status, 200);
  assert.equal(res1.body.text, 'provider 文本');

  const res2 = fakeRes();
  await api(
    { method: 'POST', url: '/api/agents/voice-turn?agentUserId=7', headers: { 'content-type': 'audio/wav' } },
    res2, '/api/agents/voice-turn',
  );
  assert.equal(res2.status, 200);
  assert.equal(res2.body.text, 'provider 文本');
  assert.deepEqual(seen, ['audio/webm', 'audio/wav']);
});
