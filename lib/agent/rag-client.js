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
      return {
        answer: String(data.textResponse || ''),
        sources: Array.isArray(data.sources) ? data.sources : [],
        raw: data,
      };
    },
    async listWorkspaces() {
      const data = await request('/workspaces');
      return Array.isArray(data?.workspaces) ? data.workspaces : (Array.isArray(data) ? data : []);
    },
    async listDocuments(ws = workspace) {
      const data = await request(`/workspace/${encodeURIComponent(ws || 'default')}/documents`);
      return Array.isArray(data?.documents) ? data.documents : (Array.isArray(data) ? data : []);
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
  };
}

module.exports = { createRagClient, RagError };
