'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHarnessSession } = require('../../lib/agent/harness-session');
const { createTtsProvider, TTS_CODES, ttsPublicCode } = require('../../lib/agent/tts-provider');

function jsonRes(status, json) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => json,
    headers: { get: () => 'application/json' },
  };
}

function bufRes(buffer, contentType = 'audio/mpeg') {
  return {
    ok: true,
    status: 200,
    arrayBuffer: async () => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
    headers: { get: () => contentType },
  };
}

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
    ttsProvider: 'local',
    ttsFallbackCloud: true,
    ttsLocalPath: '/api/v1/voice/tts',
    ttsLocalTimeoutMs: 5000,
    baseUrl: 'https://cloud.test/v4',
    apiKey: 'cloud-key',
    ttsModel: 'glm-tts',
    ttsVoice: 'female',
    ...patch,
  };
}

function makeSession(fetchImpl, patch = {}) {
  return createHarnessSession({
    baseUrl: 'http://harness.test', account: 'svc', password: 'secret',
    fetchImpl, ...patch,
  });
}

async function quiet(fn) {
  const warn = console.warn;
  console.warn = () => {};
  try { return await fn(); } finally { console.warn = warn; }
}

test('JWT 缓存复用：两次合成只登录一次，Bearer 与 1000 字截断正确', async () => {
  let logins = 0;
  let synthCalls = 0;
  const { fetchImpl, calls } = mockFetch({
    '/api/v1/auth/login': async () => { logins += 1; return jsonRes(200, { access_token: 'jwt-1', expires_in: 7200 }); },
    '/api/v1/voice/tts': async (_url, init) => {
      synthCalls += 1;
      assert.equal(init.headers.Authorization, 'Bearer jwt-1');
      const body = JSON.parse(init.body);
      if (synthCalls === 1) assert.equal(body.text.length, 1000, '超长文本应截断到 1000 字');
      else assert.equal(body.text, '你好');
      return jsonRes(200, { ok: true, mime: 'audio/mpeg', base64: Buffer.from('mp3').toString('base64') });
    },
  });
  const session = makeSession(fetchImpl);
  const provider = createTtsProvider({ config: baseConfig(), session, fetchImpl });
  const first = await provider.synthesize('你'.repeat(2000));
  const second = await provider.synthesize('你好');
  assert.equal(Buffer.from(first.buffer).toString(), 'mp3');
  assert.equal(Buffer.from(second.buffer).toString(), 'mp3');
  assert.equal(first.contentType, 'audio/mpeg');
  assert.equal(logins, 1);
  assert.deepEqual(calls.map((c) => c.url), [
    'http://harness.test/api/v1/auth/login',
    'http://harness.test/api/v1/voice/tts',
    'http://harness.test/api/v1/voice/tts',
  ]);
});

test('200 包裹错误视为失败并回退云端（不能只看 res.ok）', async () => {
  const { fetchImpl, calls } = mockFetch({
    '/api/v1/auth/login': async () => jsonRes(200, { access_token: 'jwt-1', expires_in: 7200 }),
    '/api/v1/voice/tts': async () => jsonRes(200, { ok: false, message: '未配置 TTS（需要智谱 API Key）' }),
    '/audio/speech': async (_url, init) => {
      assert.equal(init.headers.Authorization, 'Bearer cloud-key');
      return bufRes(Buffer.from('cloud-mp3'), 'audio/wav');
    },
  });
  const session = makeSession(fetchImpl);
  const provider = createTtsProvider({ config: baseConfig(), session, fetchImpl });
  const result = await quiet(() => provider.synthesize('你好'));
  assert.equal(Buffer.from(result.buffer).toString(), 'cloud-mp3');
  assert.equal(result.contentType, 'audio/wav');
  assert.equal(calls.at(-1).url, 'https://cloud.test/v4/audio/speech');
});

test('401 时强制续期并重建 body 重试一次', async () => {
  let logins = 0;
  let attempts = 0;
  const { fetchImpl, calls } = mockFetch({
    '/api/v1/auth/login': async () => {
      logins += 1;
      return jsonRes(200, { access_token: `jwt-${logins}`, expires_in: 7200 });
    },
    '/api/v1/voice/tts': async (_url, init) => {
      attempts += 1;
      if (attempts === 1) {
        assert.equal(init.headers.Authorization, 'Bearer jwt-1');
        return jsonRes(401, { detail: 'expired' });
      }
      assert.equal(init.headers.Authorization, 'Bearer jwt-2');
      return jsonRes(200, { ok: true, mime: 'audio/mpeg', base64: Buffer.from('retried').toString('base64') });
    },
    '/audio/speech': async () => { throw new Error('不应调用云端'); },
  });
  const session = makeSession(fetchImpl);
  const provider = createTtsProvider({ config: baseConfig({ ttsFallbackCloud: false }), session, fetchImpl });
  const result = await provider.synthesize('你好');
  assert.equal(Buffer.from(result.buffer).toString(), 'retried');
  assert.equal(logins, 2);
  assert.equal(attempts, 2);
  assert.equal(calls.some((c) => c.url.includes('/audio/speech')), false);
});

test('cloud 模式直接走云端；不可用（含云端失败）统一抛 TTS_UNAVAILABLE', async () => {
  const { fetchImpl: cloudFetch, calls: cloudCalls } = mockFetch({
    '/audio/speech': async () => bufRes(Buffer.from('only-cloud')),
    '/api/v1/auth/login': async () => { throw new Error('不应登录 harness'); },
  });
  const cloudProvider = createTtsProvider({
    config: baseConfig({ ttsProvider: 'cloud' }), session: makeSession(cloudFetch), fetchImpl: cloudFetch,
  });
  const cloudResult = await cloudProvider.synthesize('你好', { voice: 'male' });
  assert.equal(Buffer.from(cloudResult.buffer).toString(), 'only-cloud');
  assert.equal(cloudCalls.length, 1);

  const { fetchImpl: localFetch, calls: localCalls } = mockFetch({
    '/api/v1/auth/login': async () => jsonRes(200, { access_token: 'jwt-1', expires_in: 7200 }),
    '/api/v1/voice/tts': async () => jsonRes(200, { ok: true, base64: Buffer.from('x').toString('base64') }),
    '/audio/speech': async () => { throw new Error('无 key 不应回退云端'); },
  });
  const localProvider = createTtsProvider({
    config: baseConfig({ apiKey: '', ttsFallbackCloud: false }),
    session: makeSession(localFetch), fetchImpl: localFetch,
  });
  // 覆盖成功路径后，再强制会话重登失败场景以验证错误码可诊断。
  assert.equal(Buffer.from((await localProvider.synthesize('你好')).buffer).toString(), 'x');
  assert.equal(localCalls.some((c) => c.url.includes('/audio/speech')), false);

  const notConfigured = createTtsProvider({
    config: baseConfig({ apiKey: '', ttsFallbackCloud: false }),
    session: null, fetchImpl: localFetch,
  });
  await assert.rejects(() => notConfigured.synthesize('你好'), (err) =>
    err.code === 'TTS_UNAVAILABLE' && err.localCode === 'TTS_LOCAL_NOT_CONFIGURED');

  // 本地失败 + 有 key 但云端也失败 → 仍必须是唯一对外码，不允许静默成功
  const { fetchImpl: bothFailFetch } = mockFetch({
    '/api/v1/auth/login': async () => jsonRes(200, { access_token: 'jwt-1', expires_in: 7200 }),
    '/api/v1/voice/tts': async () => jsonRes(200, { ok: false, message: '未配置 TTS' }),
    '/audio/speech': async () => jsonRes(500, {}),
  });
  const bothFail = createTtsProvider({
    config: baseConfig(), session: makeSession(bothFailFetch), fetchImpl: bothFailFetch,
  });
  await assert.rejects(() => quiet(() => bothFail.synthesize('你好')), (err) =>
    err.code === 'TTS_UNAVAILABLE' && err.localCode === 'TTS_LOCAL_FAILED');

  const cloudFail = createTtsProvider({
    config: baseConfig({ ttsProvider: 'cloud' }), session: null,
    fetchImpl: async () => jsonRes(500, {}),
  });
  await assert.rejects(() => cloudFail.synthesize('你好'), (err) => err.code === 'TTS_UNAVAILABLE');
});

test('P29 错误码映射：未配置/本地失败/云端也失败给出可诊断的对外码', async () => {
  assert.equal(TTS_CODES.NOT_CONFIGURED, 'TTS_LOCAL_NOT_CONFIGURED');
  assert.equal(TTS_CODES.LOCAL_FAILED, 'TTS_LOCAL_FAILED');
  assert.equal(TTS_CODES.UNAVAILABLE, 'TTS_UNAVAILABLE');
  assert.equal(ttsPublicCode({ code: 'TTS_UNAVAILABLE', publicCode: TTS_CODES.NOT_CONFIGURED, localCode: TTS_CODES.NOT_CONFIGURED }), TTS_CODES.NOT_CONFIGURED);
  assert.equal(ttsPublicCode({ code: 'TTS_UNAVAILABLE', publicCode: TTS_CODES.LOCAL_FAILED, localCode: TTS_CODES.LOCAL_FAILED }), TTS_CODES.LOCAL_FAILED);
  assert.equal(ttsPublicCode({ code: 'TTS_UNAVAILABLE', localCode: TTS_CODES.LOCAL_FAILED, cloudCode: '429' }), TTS_CODES.UNAVAILABLE);
  assert.equal(ttsPublicCode(null), TTS_CODES.UNAVAILABLE);

  const notConfigured = createTtsProvider({
    config: baseConfig({ apiKey: '', ttsFallbackCloud: false }), session: null,
  });
  await assert.rejects(() => notConfigured.synthesize('你好'), (err) =>
    err.code === TTS_CODES.UNAVAILABLE && err.localCode === TTS_CODES.NOT_CONFIGURED
    && ttsPublicCode(err) === TTS_CODES.NOT_CONFIGURED);

  const { fetchImpl: bothFailFetch } = mockFetch({
    '/api/v1/auth/login': async () => jsonRes(200, { access_token: 'jwt-1', expires_in: 7200 }),
    '/api/v1/voice/tts': async () => jsonRes(200, { ok: false, message: '未配置 TTS' }),
    '/audio/speech': async () => jsonRes(429, {}),
  });
  const bothFail = createTtsProvider({
    config: baseConfig(), session: makeSession(bothFailFetch), fetchImpl: bothFailFetch,
  });
  await assert.rejects(() => quiet(() => bothFail.synthesize('你好')), (err) =>
    err.code === TTS_CODES.UNAVAILABLE && err.localCode === TTS_CODES.LOCAL_FAILED
    && Boolean(err.cloudCode) && ttsPublicCode(err) === TTS_CODES.UNAVAILABLE);
});

test('P29 回退标记：走云端回退成功的包带 fallback=cloud，可写进 voice-turn 回包', async () => {
  const { fetchImpl, calls } = mockFetch({
    '/api/v1/auth/login': async () => jsonRes(200, { access_token: 'jwt-1', expires_in: 7200 }),
    '/api/v1/voice/tts': async () => jsonRes(200, { ok: false, message: '本地未配置' }),
    '/audio/speech': async () => bufRes(Buffer.from('cloud-mp3')),
  });
  const provider = createTtsProvider({ config: baseConfig(), session: makeSession(fetchImpl), fetchImpl });
  const result = await quiet(() => provider.synthesize('你好'));
  assert.equal(result.fallback, 'cloud');
  assert.equal(calls.at(-1).url, 'https://cloud.test/v4/audio/speech');
});

test('网络失败：退避重试一次后回退云端 GLM-TTS', async () => {
  let attempts = 0;
  let cloudCalls = 0;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.includes('/api/v1/auth/login')) return jsonRes(200, { access_token: 'jwt-1', expires_in: 7200 });
    if (u.includes('/api/v1/voice/tts')) {
      attempts += 1;
      assert.equal(init.headers.Authorization, 'Bearer jwt-1');
      throw new Error('ECONNRESET');
    }
    if (u.includes('/audio/speech')) {
      cloudCalls += 1;
      return bufRes(Buffer.from('cloud-fallback'));
    }
    throw new Error(`意外的请求地址：${u}`);
  };
  const provider = createTtsProvider({
    config: baseConfig(), session: makeSession(fetchImpl), fetchImpl,
  });
  const result = await quiet(() => provider.synthesize('你好'));
  assert.equal(Buffer.from(result.buffer).toString(), 'cloud-fallback');
  assert.equal(attempts, 2, '网络失败应退避重试一次');
  assert.equal(cloudCalls, 1);
});
