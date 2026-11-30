'use strict';

/**
 * AnythingLLM 开发者 API 的轻量客户端。
 * 只做 HTTP 封装，不引入依赖；错误脱敏，避免 apiKey 泄露到日志/前端。
 */

class RagError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RagError';
    this.code = code;
  }
}

function endpoint(baseUrl, path) {
  return `${String(baseUrl || '').replace(/\/+$/, '')}${path}`;
}

// 智谱 GLM 会把思考过程写进 <think> 标签，不能把它当成可见答案返回给前端或模型。
function visibleAnswer(text) {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<\/?think>/gi, '')
    .trim();
}

function createRagClient({
  baseUrl = '', apiKey = '', workspace = '', timeoutMs = 30000, fetchImpl = globalThis.fetch,
} = {}) {
  const configured = Boolean(baseUrl && apiKey);

  function sanitize(text) {
    let out = String(text || '');
    if (apiKey) out = out.split(apiKey).join('***');
    out = out.replace(/Bearer\s+\S+/gi, 'Bearer ***');
    return out.slice(0, 500);
  }

  async function request(path, options = {}) {
    if (!configured) throw new RagError('NO_CONFIG', '知识库未配置');
    if (typeof fetchImpl !== 'function') throw new RagError('NO_FETCH', '无可用 fetch');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(endpoint(baseUrl, path), {
        ...options,
        signal: options.signal || controller.signal,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          ...(options.headers || {}),
        },
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new RagError('BAD_STATUS', `知识库请求失败（${res.status}）：${sanitize(detail)}`);
      }
      return await res.json();
    } catch (err) {
      if (err instanceof RagError) throw err;
      if (err?.name === 'AbortError') throw new RagError('TIMEOUT', '知识库请求超时');
      throw new RagError('NETWORK', `知识库网络错误：${sanitize(err?.message || err)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    configured,
    async query(message, { mode = 'query', workspace: wsOverride } = {}) {
      const data = await request(`/workspace/${encodeURIComponent(wsOverride || workspace || 'default')}/chat`, {
        method: 'POST',
        body: JSON.stringify({ message: String(message || ''), mode }),
      });
      const answer = visibleAnswer(data.textResponse);
      return {
        answer,
        sources: Array.isArray(data.sources) ? data.sources : [],
        raw: { ...data, textResponse: answer },
      };
    },
    async listWorkspaces() {
      const data = await request('/workspaces');
      return Array.isArray(data?.workspaces) ? data.workspaces : (Array.isArray(data) ? data : []);
    },
    async listDocuments(ws = workspace) {
      // AnythingLLM 开发者 API 不提供 /workspace/{slug}/documents；
      // 文档列表随工作区详情 /workspace/{slug} 一起返回。
      const data = await request(`/workspace/${encodeURIComponent(ws || 'default')}`);
      const detail = Array.isArray(data?.workspace) ? data.workspace[0] : data?.workspace;
      const docs = detail?.documents || data?.documents;
      const list = Array.isArray(docs) ? docs : (Array.isArray(data) ? data : []);
      return list.map((doc) => {
        let meta = doc?.metadata;
        if (typeof meta === 'string') {
          try { meta = JSON.parse(meta); } catch { meta = {}; }
        }
        meta = meta && typeof meta === 'object' ? meta : {};
        return {
          ...meta,
          ...doc,
          metadata: meta,
          title: meta.title || doc?.title || doc?.filename || doc?.docId || '文档',
          wordCount: Number(meta.wordCount ?? doc?.wordCount ?? 0),
          published: meta.published || doc?.published || '',
        };
      });
    },
    async addText(text, name) {
      return request('/document/raw-text', {
        method: 'POST',
        body: JSON.stringify({
          textContent: String(text || ''),
          addToWorkspaces: workspace || 'default',
          metadata: { title: String(name || 'knowledge.txt') },
        }),
      });
    },
    async deleteDocument(documentId, ws = workspace) {
      return request(`/workspace/${encodeURIComponent(ws || 'default')}/document/${encodeURIComponent(documentId)}`, {
        method: 'DELETE',
      });
    },
    // 更新文档：AnythingLLM 无可靠原地改文本接口，先删后加保证语义正确。
    // 删除失败时抛错、不会新增，避免产生重复文档。
    async updateDocument(documentId, text, name, ws = workspace) {
      await this.deleteDocument(documentId, ws);
      return this.addText(text, name);
    },
  };
}

module.exports = { createRagClient, RagError };
