'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRagClient, RagError } = require('../../lib/agent/rag-client');

function fakeFetch(responses) {
  const calls = [];
  const impl = async (url, opts) => {
    calls.push({ url, opts });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return { impl, calls };
}

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => 'application/json' } };
}

test('rag: 缺配置时抛出 NO_CONFIG，不发请求', async () => {
  const { impl, calls } = fakeFetch([]);
  const client = createRagClient({ baseUrl: '', apiKey: '', workspace: '', fetchImpl: impl });
  await assert.rejects(() => client.query('测试'), (e) => e instanceof RagError && e.code === 'NO_CONFIG');
  assert.equal(calls.length, 0);
});

test('rag: query 走 Bearer 鉴权并返回答案与引用', async () => {
  const { impl, calls } = fakeFetch([
    jsonResponse({ textResponse: '根据手册，年假 5 天', sources: [{ text: '年假5天', score: 0.9 }] }),
  ]);
  const client = createRagClient({
    baseUrl: 'http://127.0.0.1:3001/api/v1', apiKey: 'secret-key', workspace: 'kb', fetchImpl: impl,
  });
  const result = await client.query('年假几天');
  assert.equal(result.answer, '根据手册，年假 5 天');
  assert.equal(result.sources.length, 1);
  assert.match(calls[0].url, /\/workspace\/kb\/chat$/);
  assert.equal(calls[0].opts.headers.Authorization, 'Bearer secret-key');
  const body = JSON.parse(calls[0].opts.body);
  assert.equal(body.message, '年假几天');
  assert.equal(body.mode, 'query');
});

test('rag: query 把 think 单独拆出，可见答案保持干净', async () => {
  const { impl } = fakeFetch([
    jsonResponse({ textResponse: '<think>先查手册中的年假条款</think>根据规定，年假 5 天', sources: [] }),
  ]);
  const client = createRagClient({ baseUrl: 'http://x/api/v1', apiKey: 'k', workspace: 'kb', fetchImpl: impl });
  const result = await client.query('年假几天');
  assert.equal(result.answer, '根据规定，年假 5 天');
  assert.equal(result.think, '先查手册中的年假条款');
  assert.ok(!result.answer.includes('<think>'));
});

test('rag: query 非 2xx 抛 RagError，错误不泄露 apiKey', async () => {
  const { impl } = fakeFetch([jsonResponse({ error: 'bad key secret-key' }, 401)]);
  const client = createRagClient({ baseUrl: 'http://x/api/v1', apiKey: 'secret-key', workspace: 'kb', fetchImpl: impl });
  await assert.rejects(() => client.query('x'), (e) => {
    assert.equal(e.code, 'BAD_STATUS');
    assert.ok(!JSON.stringify(e.message).includes('secret-key'));
    return true;
  });
});

test('rag: 上游 500 原始 JSON 转成友好提示，不把内部错误抛给模型', async () => {
  const body = {
    id: 'f521dbe1-5b0b-458b-9973-fa506ece7075',
    type: 'abort',
    textResponse: null,
    sources: [],
    close: true,
    error: 'No OpenAI API key was set.',
  };
  const { impl } = fakeFetch([jsonResponse(body, 500)]);
  const client = createRagClient({ baseUrl: 'http://x/api/v1', apiKey: 'test-key-12345', workspace: 'kb', fetchImpl: impl });
  await assert.rejects(() => client.query('x'), (e) => {
    assert.equal(e.code, 'BAD_STATUS');
    assert.match(e.message, /未配置大模型密钥/);
    assert.ok(!e.message.includes('textResponse'));
    assert.ok(!e.message.includes('f521dbe1'));
    return true;
  });
});

test('rag: 上游普通错误只保留 error 字段，不泄漏其他内部字段', async () => {
  const { impl } = fakeFetch([jsonResponse({ error: 'workspace not found', id: 'internal-id' }, 404)]);
  const client = createRagClient({ baseUrl: 'http://x/api/v1', apiKey: 'test-key-12345', workspace: 'kb', fetchImpl: impl });
  await assert.rejects(() => client.query('x'), (e) => {
    assert.match(e.message, /workspace not found/);
    assert.ok(!e.message.includes('internal-id'));
    return true;
  });
});

test('rag: 列出工作区与文档（AnythingLLM 文档在工作区详情里）', async () => {
  const { impl, calls } = fakeFetch([
    jsonResponse({ workspaces: [{ slug: 'kb', name: '知识库' }] }),
    jsonResponse({ workspace: [{ slug: 'kb', documents: [{ id: 1, title: '手册.pdf' }] }] }),
  ]);
  const client = createRagClient({ baseUrl: 'http://x/api/v1', apiKey: 'k', workspace: 'kb', fetchImpl: impl });
  const ws = await client.listWorkspaces();
  assert.equal(ws[0].slug, 'kb');
  const docs = await client.listDocuments('kb');
  assert.equal(docs[0].title, '手册.pdf');
  assert.match(calls[1].url, /\/workspace\/kb$/);
});

test('rag: 文档 metadata 是 JSON 字符串时解析标题与词数', async () => {
  const meta = JSON.stringify({ title: '内部手册.txt', wordCount: 7, published: '11/29/2026' });
  const { impl } = fakeFetch([
    jsonResponse({ workspace: [{ documents: [{ docId: 'u1', filename: 'raw--x.json', metadata: meta }] }] }),
  ]);
  const client = createRagClient({ baseUrl: 'http://x/api/v1', apiKey: 'k', workspace: 'kb', fetchImpl: impl });
  const docs = await client.listDocuments('kb');
  assert.equal(docs[0].title, '内部手册.txt');
  assert.equal(docs[0].wordCount, 7);
  assert.equal(docs[0].published, '11/29/2026');
});

test('rag: 文本入库走 /document/raw-text，带工作区与标题', async () => {
  const { impl, calls } = fakeFetch([jsonResponse({ success: true, documents: [{ id: 9 }] })]);
  const client = createRagClient({ baseUrl: 'http://x/api/v1', apiKey: 'k', workspace: 'kb', fetchImpl: impl });
  const r = await client.addText('年假 5 天', '手册.md');
  assert.equal(r.success, true);
  const body = JSON.parse(calls[0].opts.body);
  assert.equal(body.textContent, '年假 5 天');
  assert.equal(body.addToWorkspaces, 'kb');
  assert.equal(body.metadata.title, '手册.md');
  assert.match(calls[0].url, /\/document\/raw-text$/);
});
