'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createQwenTts, DEFAULT_ENDPOINT } = require('../../lib/agent/qwen-tts');
const { createTtsProvider } = require('../../lib/agent/tts-provider');

const AUDIO = Buffer.from('RIFFfake-wav-data');
function mockFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url: String(url), init }); return handler(String(url), init); };
  return { fetchImpl, calls };
}
function jsonRes(json) {
  return { ok: true, status: 200, json: async () => json, text: async () => JSON.stringify(json) };
}
function bufRes(buf) {
  return { ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
}

test('qwen TTS：专属端点 POST + 下载 audio.url，返回 wav', async () => {
  const { fetchImpl, calls } = mockFetch((url) => {
    if (url.includes('SpeechSynthesizer')) return jsonRes({ output: { audio: { url: 'https://cdn/audio.wav' } } });
    if (url.includes('audio.wav')) return bufRes(AUDIO);
    throw new Error('unexpected ' + url);
  });
  const p = createQwenTts({ apiKey: 'sk-test', fetchImpl });
  const r = await p.synthesize('你好');
  assert.equal(r.contentType, 'audio/wav');
  assert.equal(r.source, 'qwen');
  assert.equal(r.buffer.length, AUDIO.length);
  assert.equal(calls[0].url, DEFAULT_ENDPOINT);
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.input.text, '你好');
  assert.equal(calls[1].url, 'https://cdn/audio.wav');
});

test('qwen TTS：缺 apiKey 直接抛错', () => {
  assert.throws(() => createQwenTts({ apiKey: '' }), /apiKey/);
});

test('qwen TTS：响应无 audio.url 时抛 TTS_QWEN_NO_URL', async () => {
  const { fetchImpl } = mockFetch(() => jsonRes({ output: {} }));
  const p = createQwenTts({ apiKey: 'sk-test', fetchImpl });
  await assert.rejects(() => p.synthesize('你好'), (e) => e.code === 'TTS_QWEN_NO_URL');
});

test('TTS provider qwen 模式：qwen 成功时标记 fallback=qwen', async () => {
  const { fetchImpl } = mockFetch((url) => {
    if (url.includes('SpeechSynthesizer')) return jsonRes({ output: { audio: { url: 'https://cdn/a.wav' } } });
    if (url.includes('a.wav')) return bufRes(AUDIO);
    throw new Error('unexpected ' + url);
  });
  const provider = createTtsProvider({
    config: { ttsProvider: 'qwen', ttsQwenApiKey: 'sk-test' }, fetchImpl,
  });
  assert.equal(provider.mode, 'qwen');
  const r = await provider.synthesize('测试');
  assert.equal(r.fallback, 'qwen');
  assert.equal(r.contentType, 'audio/wav');
});

test('TTS provider qwen 模式：qwen 失败回退本地 harness', async () => {
  const { fetchImpl } = mockFetch((url) => {
    if (url.includes('SpeechSynthesizer')) return { ok: false, status: 500, text: async () => 'boom' };
    if (url.includes('/api/v1/voice/tts')) return jsonRes({ ok: true, base64: AUDIO.toString('base64'), mime: 'audio/mpeg' });
    throw new Error('unexpected ' + url);
  });
  const session = { isConfigured: () => true, baseUrl: 'http://harness', getToken: async () => 't' };
  const provider = createTtsProvider({
    config: { ttsProvider: 'qwen', ttsQwenApiKey: 'sk-test' }, session, fetchImpl,
  });
  const r = await provider.synthesize('测试');
  assert.equal(r.fallback, 'local');
  assert.equal(r.contentType, 'audio/mpeg');
});
