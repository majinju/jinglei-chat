'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createLlmClient, LlmError } = require('../../lib/agent/llm-client');

const DEFAULT_URL = 'https://open.bigmodel.cn/api/paas/v4/chat/completions';

function fakeResponse({ status = 200, body, textBody }) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (textBody === undefined ? JSON.stringify(body) : textBody),
  };
}

function captureFetch(response) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    return response;
  };
  return { fetchImpl, calls };
}

test('llm-client: 普通文本成功，校验请求体/头/URL 与默认参数', async () => {
  const payload = {
    choices: [{
      message: { role: 'assistant', content: '你好', reasoning_content: '内部思考过程' },
      finish_reason: 'stop',
    }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    id: 'chatcmpl-1',
  };
  const { fetchImpl, calls } = captureFetch(fakeResponse({ body: payload }));
  const client = createLlmClient({ apiKey: 'test-key', fetchImpl });

  const result = await client.chat({ messages: [{ role: 'user', content: 'hi' }] });

  assert.equal(result.content, '你好');
  assert.equal(result.think, '内部思考过程');
  assert.deepEqual(result.toolCalls, []);
  assert.deepEqual(result.usage, payload.usage);
  assert.equal(result.raw, payload);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, DEFAULT_URL);
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.headers['Authorization'], 'Bearer test-key');
  assert.equal(calls[0].opts.headers['Content-Type'], 'application/json');
  const sent = JSON.parse(calls[0].opts.body);
  assert.equal(sent.model, 'glm-5.3-flash');
  assert.deepEqual(sent.messages, [{ role: 'user', content: 'hi' }]);
  assert.equal(sent.tools, undefined);
  assert.equal(sent.tool_choice, undefined);
  assert.equal(sent.temperature, undefined);
  assert.equal(sent.max_tokens, undefined);
});

test('llm-client: 把 content 里的 <think> 拆成 think，不混入可见答案', async () => {
  const { fetchImpl } = captureFetch(fakeResponse({
    body: { choices: [{ message: { role: 'assistant', content: '<think>先想想</think>答案是 42' } }] },
  }));
  const client = createLlmClient({ apiKey: 'test-key', fetchImpl });
  const result = await client.chat({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(result.content, '答案是 42');
  assert.equal(result.think, '先想想');
});

test('llm-client: 自定义 baseUrl 去尾斜杠，并映射 tools/tool_choice/temperature/maxTokens', async () => {
  const { fetchImpl, calls } = captureFetch(fakeResponse({
    body: { choices: [{ message: { content: 'ok' } }] },
  }));
  const client = createLlmClient({
    baseUrl: 'https://example.com/v4/',
    apiKey: 'k',
    model: 'custom-model',
    fetchImpl,
  });

  const tools = [{ type: 'function', function: { name: 'f' } }];
  await client.chat({
    messages: [],
    tools,
    toolChoice: { type: 'function', function: { name: 'f' } },
    temperature: 0.3,
    maxTokens: 512,
  });

  assert.equal(calls[0].url, 'https://example.com/v4/chat/completions');
  const sent = JSON.parse(calls[0].opts.body);
  assert.equal(sent.model, 'custom-model');
  assert.deepEqual(sent.tools, tools);
  assert.deepEqual(sent.tool_choice, { type: 'function', function: { name: 'f' } });
  assert.equal(sent.temperature, 0.3);
  assert.equal(sent.max_tokens, 512);
});

test('llm-client: tool_calls 解析为对象，解析失败保留原字符串并放 _raw', async () => {
  const payload = {
    choices: [{
      message: {
        content: null,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'get_weather', arguments: '{"city":"北京","unit":"c"}' },
          },
          {
            id: 'call_2',
            type: 'function',
            function: { name: 'broken', arguments: '{this is not json' },
          },
        ],
      },
    }],
  };
  const { fetchImpl } = captureFetch(fakeResponse({ body: payload }));
  const client = createLlmClient({ apiKey: 'k', fetchImpl });

  const result = await client.chat({ messages: [] });

  assert.equal(result.content, null);
  assert.equal(result.toolCalls.length, 2);
  assert.deepEqual(result.toolCalls[0], {
    id: 'call_1',
    name: 'get_weather',
    arguments: { city: '北京', unit: 'c' },
  });
  assert.equal(result.toolCalls[1].id, 'call_2');
  assert.equal(result.toolCalls[1].name, 'broken');
  assert.equal(result.toolCalls[1].arguments, '{this is not json');
  assert.equal(result.toolCalls[1]._raw, '{this is not json');
});

test('llm-client: 401 错误不泄露 apiKey / Authorization，响应体截断到 500 字符', async () => {
  const apiKey = 'super-secret-key-12345';
  const longBody = `authentication failed for ${apiKey} ` + 'x'.repeat(1000);
  const { fetchImpl } = captureFetch(fakeResponse({ status: 401, textBody: longBody }));
  const client = createLlmClient({ apiKey, fetchImpl });

  await assert.rejects(
    () => client.chat({ messages: [] }),
    (err) => {
      assert.ok(err instanceof LlmError);
      assert.equal(err.code, 'BAD_STATUS');
      assert.match(err.message, /401/);
      assert.equal(err.message.includes(apiKey), false, '错误信息不得包含 apiKey');
      assert.equal(err.message.includes('Authorization'), false, '错误信息不得包含 Authorization 头');
      assert.equal(err.message.includes('x'.repeat(501)), false, '响应体最多取前 500 字符');
      return true;
    },
  );
});

test('llm-client: 超时抛出 LlmError code=TIMEOUT', async () => {
  const fetchImpl = (url, opts) => new Promise((resolve, reject) => {
    opts.signal.addEventListener('abort', () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    });
  });
  const client = createLlmClient({ apiKey: 'k', timeoutMs: 20, fetchImpl });

  await assert.rejects(
    () => client.chat({ messages: [] }),
    (err) => {
      assert.ok(err instanceof LlmError);
      assert.equal(err.code, 'TIMEOUT');
      return true;
    },
  );
});

test('llm-client: 调用方 signal 可中断请求（与外部 abort 组合）', async () => {
  const fetchImpl = (url, opts) => new Promise((resolve, reject) => {
    opts.signal.addEventListener('abort', () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    });
  });
  const client = createLlmClient({ apiKey: 'k', timeoutMs: 5000, fetchImpl });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 10);

  await assert.rejects(
    () => client.chat({ messages: [], signal: controller.signal }),
    (err) => {
      assert.ok(err instanceof LlmError);
      assert.equal(err.code, 'ABORTED');
      assert.notEqual(err.code, 'TIMEOUT');
      return true;
    },
  );
});

test('llm-client: 缺少 apiKey 抛出 LlmError code=NO_KEY', async () => {
  let called = false;
  const fetchImpl = async () => { called = true; };
  const client = createLlmClient({ fetchImpl });

  await assert.rejects(
    () => client.chat({ messages: [] }),
    (err) => {
      assert.ok(err instanceof LlmError);
      assert.equal(err.code, 'NO_KEY');
      return true;
    },
  );
  assert.equal(called, false, '缺 key 时不得发起请求');
});

test('llm-client: 非法 JSON 响应抛出 LlmError code=BAD_JSON', async () => {
  const { fetchImpl } = captureFetch({
    json: async () => { throw new SyntaxError('Unexpected token'); },
    text: async () => 'not json',
    ok: true,
    status: 200,
  });
  const client = createLlmClient({ apiKey: 'k', fetchImpl });

  await assert.rejects(
    () => client.chat({ messages: [] }),
    (err) => {
      assert.ok(err instanceof LlmError);
      assert.equal(err.code, 'BAD_JSON');
      return true;
    },
  );
});
