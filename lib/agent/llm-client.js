'use strict';

/**
 * 可配置的大模型 HTTP 客户端（OpenAI 兼容协议）。
 * 默认面向智谱 GLM，但通过 baseUrl / model 可切换到任意兼容供应商。
 */

class LlmError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'LlmError';
    this.code = code;
  }
}

/** 错误信息脱敏：移除 apiKey、Bearer 令牌与 Authorization 字样，并限制长度。 */
function sanitizeMessage(text, apiKey) {
  let msg = String(text === null || text === undefined ? '' : text);

  const secrets = [];
  if (apiKey) secrets.push(String(apiKey));
  const bearerTokens = msg.match(/Bearer\s+[^\s"'`,;]+/gi) || [];
  for (const match of bearerTokens) {
    const token = match.replace(/^Bearer\s+/i, '');
    if (token) secrets.push(token);
  }
  // 先替换更长的串，避免短串先命中造成残留
  secrets.sort((a, b) => b.length - a.length);
  for (const secret of secrets) {
    if (secret) msg = msg.split(secret).join('[REDACTED]');
  }
  msg = msg.replace(/Authorization/gi, '[HEADER]');

  return msg.slice(0, 500);
}

function createLlmClient(options = {}) {
  const {
    baseUrl = 'https://open.bigmodel.cn/api/paas/v4',
    apiKey,
    model = 'glm-5.3-flash',
    timeoutMs = 30000,
    fetchImpl = globalThis.fetch,
  } = options;

  async function chat(params = {}) {
    const { messages, tools, toolChoice, temperature, maxTokens, signal } = params;
    const useBaseUrl = params.baseUrl || baseUrl;
    const useApiKey = params.apiKey !== undefined ? params.apiKey : apiKey;
    const useModel = params.model || model;
    const useEndpoint = `${String(useBaseUrl).replace(/\/$/, '')}/chat/completions`;

    if (!useApiKey) {
      throw new LlmError('LLM apiKey is missing', 'NO_KEY');
    }
    if (typeof fetchImpl !== 'function') {
      throw new LlmError('fetch implementation is not available', 'NO_FETCH');
    }

    const body = { model: useModel, messages };
    if (tools !== undefined) body.tools = tools;
    if (toolChoice !== undefined) body.tool_choice = toolChoice;
    if (temperature !== undefined) body.temperature = temperature;
    if (maxTokens !== undefined) body.max_tokens = maxTokens;

    const controller = new AbortController();
    let timedOut = false;
    let timer = null;

    const onExternalAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
    }

    try {
      const response = await fetchImpl(useEndpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${useApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response || !response.ok) {
        const status = response ? response.status : 'unknown';
        let detail = '';
        if (response && typeof response.text === 'function') {
          try {
            detail = await response.text();
          } catch {
            detail = '';
          }
        } else if (response && typeof response.json === 'function') {
          try {
            detail = JSON.stringify(await response.json());
          } catch {
            detail = '';
          }
        }
        throw new LlmError(
          `LLM request failed with status ${status}: ${sanitizeMessage(detail, useApiKey)}`,
          'BAD_STATUS',
        );
      }

      let payload;
      try {
        payload = await response.json();
      } catch (err) {
        throw new LlmError(
          `LLM response is not valid JSON: ${sanitizeMessage(err && err.message, useApiKey)}`,
          'BAD_JSON',
        );
      }

      if (!payload || !Array.isArray(payload.choices) || payload.choices.length === 0) {
        throw new LlmError('LLM response has no choices', 'BAD_JSON');
      }

      const message = (payload.choices[0] && payload.choices[0].message) || {};
      const rawContent = typeof message.content === 'string' ? message.content : null;
      // 智谱把思考写在 reasoning_content，其他兼容模型可能写在 <think> 标签里。
      // 两者都抽出来单独返回，content 保持干净可见答案；前端默认折叠展示思考。
      const thinks = [];
      let visible = String(rawContent || '');
      visible = visible.replace(/<think>([\s\S]*?)<\/think>/gi, (_, inner) => {
        if (String(inner || '').trim()) thinks.push(String(inner).trim());
        return '';
      }).replace(/<\/?think>/gi, '');
      if (typeof message.reasoning_content === 'string' && message.reasoning_content.trim()) {
        thinks.push(message.reasoning_content.trim());
      }
      const content = rawContent === null ? null : visible.trim();
      const think = thinks.join('\n\n');
      const toolCalls = [];

      if (Array.isArray(message.tool_calls)) {
        for (const tc of message.tool_calls) {
          const fn = (tc && tc.function) || {};
          const rawArgs = fn.arguments;
          let args = rawArgs;
          try {
            args = JSON.parse(rawArgs);
          } catch {
            args = rawArgs;
          }
          const call = { id: tc && tc.id, name: fn.name, arguments: args };
          // 解析失败时保留原字符串，并额外暴露 _raw 以便调用方识别
          if (args === rawArgs && typeof rawArgs === 'string') call._raw = rawArgs;
          toolCalls.push(call);
        }
      }

      return { content, think, toolCalls, usage: payload.usage, raw: payload };
    } catch (err) {
      if (err instanceof LlmError) throw err;
      if (timedOut) throw new LlmError('LLM request timed out', 'TIMEOUT');
      if (signal && signal.aborted) throw new LlmError('LLM request aborted', 'ABORTED');
      throw new LlmError(
        `LLM request failed: ${sanitizeMessage(err && err.message, useApiKey)}`,
        'NETWORK',
      );
    } finally {
      if (timer !== null) clearTimeout(timer);
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  return { chat };
}

module.exports = { createLlmClient, LlmError };
