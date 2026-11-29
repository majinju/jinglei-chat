'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRagTool } = require('../../lib/agent/rag-tool');

test('rag tool: 未配置时不出现在工具定义里', async () => {
  const tool = createRagTool({ rag: { configured: false }, allowed: ['knowledge.search'] });
  assert.deepEqual(tool.definitions(), []);
});

test('rag tool: 配置后提供 OpenAI function 定义', async () => {
  const tool = createRagTool({ rag: { configured: true }, allowed: ['knowledge.search'] });
  const defs = tool.definitions();
  assert.equal(defs.length, 1);
  assert.equal(defs[0].function.name, 'knowledge.search');
  assert.match(defs[0].function.description, /知识库/);
});

test('rag tool: 白名单外拒绝', async () => {
  const tool = createRagTool({ rag: { configured: true }, allowed: [] });
  await assert.rejects(() => tool.invoke('knowledge.search', { query: 'x' }), /not allowed/);
});

test('rag tool: 调用返回答案与引用摘要', async () => {
  const calls = [];
  const rag = {
    configured: true,
    query: async (q) => {
      calls.push(q);
      return { answer: '年假 5 天', sources: [{ title: '手册.md', text: '入职满一年5天' }] };
    },
  };
  const tool = createRagTool({ rag, allowed: ['knowledge.search'] });
  const r = await tool.invoke('knowledge.search', { query: '年假几天' });
  assert.equal(calls[0], '年假几天');
  assert.equal(r.ok, true);
  assert.match(r.summary, /年假 5 天/);
  assert.match(r.summary, /手册\.md/);
});

test('rag tool: 检索失败返回可读错误而非抛异常', async () => {
  const rag = { configured: true, query: async () => { throw new Error('知识库请求超时'); } };
  const tool = createRagTool({ rag, allowed: ['knowledge.search'] });
  const r = await tool.invoke('knowledge.search', { query: 'x' });
  assert.equal(r.ok, false);
  assert.match(r.summary, /知识库请求超时/);
});
