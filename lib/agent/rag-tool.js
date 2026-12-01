'use strict';

/** 把知识库检索暴露为模型可调用的 knowledge.search 工具。 */

const NAME = 'knowledge.search';

function createRagTool({ rag, allowed = [] } = {}) {
  const enabled = Boolean(rag?.configured) && allowed.includes(NAME);

  function definitions() {
    if (!enabled) return [];
    return [{
      type: 'function',
      function: {
        name: NAME,
        description: '查询私有知识库。当用户问到内部文档、手册、制度、配置、历史记录等模型不可能知道的信息时，必须先调用本工具，依据返回的答案与引用作答，不要编造。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '要检索的问题或关键词' },
          },
          required: ['query'],
        },
      },
    }];
  }

  async function invoke(name, args, ctx) {
    if (name !== NAME || !enabled) throw new Error(`tool ${name} not allowed`);
    const query = String(args?.query || args?.question || '').trim();
    if (!query) return { ok: false, summary: '检索关键词为空' };
    try {
      const result = await rag.query(query, { mode: 'query' });
      const answer = String(result?.answer || '').trim();
      if (!answer) return { ok: false, summary: '知识库没有检索到相关内容' };
      const sources = Array.isArray(result.sources) ? result.sources : [];
      const refs = sources
        .slice(0, 3)
        .map((s) => s?.title || s?.name || s?.url || '')
        .filter(Boolean);
      const summary = `知识库答案：${answer}${refs.length ? `（来源：${refs.join('、')}）` : ''}`;
      return { ok: true, summary, answer, sources, think: result?.think || '', ctx };
    } catch (err) {
      return { ok: false, summary: `知识库检索失败：${err?.message || '未知错误'}` };
    }
  }

  return { definitions, invoke };
}

module.exports = { createRagTool, RAG_TOOL_NAME: NAME };
