'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const service = require('../../lib/agent/service');

function okRes(json, contentType = 'application/json') {
  return {
    ok: true, status: 200,
    json: async () => json,
    arrayBuffer: async () => Buffer.from('audio'),
    headers: { get: () => contentType },
  };
}
function errRes(status) { return { ok: false, status }; }

test('ASR 遇到一次 429 后重试成功（不误报失败）', async () => {
  let n = 0;
  const fetchImpl = async () => {
    n += 1;
    return n === 1 ? errRes(429) : okRes({ text: '你好' });
  };
  const text = await service.transcribe(Buffer.from('wav'), {
    apiKey: 'k', fetchImpl, retries: 2,
  });
  assert.equal(text, '你好');
  assert.equal(n, 2);
});

test('ASR 持续 429 时抛出带 status 的限流错误', async () => {
  let n = 0;
  const fetchImpl = async () => { n += 1; return errRes(429); };
  await assert.rejects(
    service.transcribe(Buffer.from('wav'), { apiKey: 'k', fetchImpl, retries: 1 }),
    (err) => err.status === 429 && err.code === 'BAD_STATUS' && /429/.test(err.message),
  );
  assert.equal(n, 2);
});

test('TTS 遇到一次 429 后重试成功', async () => {
  let n = 0;
  const fetchImpl = async () => {
    n += 1;
    return n === 1 ? errRes(429) : okRes(null, 'audio/mpeg');
  };
  const spoken = await service.synthesize('你好', { apiKey: 'k', fetchImpl, retries: 2 });
  assert.equal(spoken.buffer.toString(), 'audio');
  assert.equal(n, 2);
});

test('非限流错误（401）不重试，直接失败', async () => {
  let n = 0;
  const fetchImpl = async () => { n += 1; return errRes(401); };
  await assert.rejects(
    service.transcribe(Buffer.from('wav'), { apiKey: 'k', fetchImpl, retries: 2 }),
    (err) => err.status === 401,
  );
  assert.equal(n, 1);
});
