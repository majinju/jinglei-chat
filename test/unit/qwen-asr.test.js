'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createQwenAsr, DEFAULT_MODEL, DEFAULT_BASE_URL } = require('../../lib/agent/qwen-asr');
const { createAsrProvider } = require('../../lib/agent/asr-provider');

const WAV = Buffer.from('RIFFfake-wav');

test('qwen ASR：input_audio data URI + 取 message.content', async () => {
  let captured;
  const fetchImpl = async (url, init) => {
    captured = { url, init, body: JSON.parse(init.body) };
    return {
      ok: true, status: 200, text: async () => JSON.stringify({
        choices: [{ message: { content: '你好，这是语音识别测试' } }],
      }),
    };
  };
  const p = createQwenAsr({ apiKey: 'sk-test', fetchImpl });
  const text = await p.transcribe(WAV, 'audio/wav');
  assert.equal(text, '你好，这是语音识别测试');
  assert.equal(captured.url, DEFAULT_BASE_URL + '/chat/completions');
  assert.equal(captured.body.model, DEFAULT_MODEL);
  const audio = captured.body.messages[0].content[0].input_audio.data;
  assert.ok(audio.startsWith('data:audio/wav;base64,'));
});

test('qwen ASR：缺 key 抛错', () => {
  assert.throws(() => createQwenAsr({ apiKey: '' }), /apiKey/);
});

test('qwen ASR：HTTP 错误带 code', async () => {
  const fetchImpl = async () => ({ ok: false, status: 403, text: async () => 'Forbidden' });
  const p = createQwenAsr({ apiKey: 'sk-test', fetchImpl });
  await assert.rejects(() => p.transcribe(WAV), (e) => e.code === 'ASR_QWEN_HTTP' && e.status === 403);
});

test('ASR provider qwen 模式：成功走 qwen', async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({
    choices: [{ message: { content: '识别成功' } }],
  }) });
  const provider = createAsrProvider({
    config: { asrProvider: 'qwen', asrQwenApiKey: 'sk-test' }, fetchImpl,
  });
  assert.equal(provider.mode, 'qwen');
  assert.equal(await provider.transcribe(WAV, 'audio/wav'), '识别成功');
});

test('ASR provider qwen 模式：qwen 失败回退本地 harness', async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes('compatible-mode')) return { ok: false, status: 500, text: async () => 'boom' };
    if (String(url).includes('/voice/transcribe')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, text: '本地兜底' }) };
    }
    throw new Error('unexpected ' + url);
  };
  const session = { getToken: async () => 't' };
  const provider = createAsrProvider({
    config: { asrProvider: 'qwen', asrQwenApiKey: 'sk-test', asrLocalAccount: 'a', asrLocalPassword: 'b' },
    session, fetchImpl,
  });
  assert.equal(await provider.transcribe(WAV, 'audio/wav'), '本地兜底');
});
