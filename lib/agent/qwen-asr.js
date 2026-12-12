'use strict';

/**
 * 阿里云 Qwen-ASR（非流式，OpenAI 兼容 chat completions + input_audio）。
 *
 * 不是 /audio/transcriptions（404），而是 POST {baseUrl}/chat/completions：
 *   { model:'qwen3-asr-flash',
 *     messages:[{role:'user',content:[{type:'input_audio',input_audio:{data:'data:audio/wav;base64,..'}}]}] }
 * 响应取 choices[0].message.content。实测 650ms 出结果，明显优于本地 faster-whisper（~3.2s）。
 * 音频用 Base64 Data URI 内联，无需公网 URL / WorkspaceId。
 */

const DEFAULT_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
const DEFAULT_MODEL = 'qwen3-asr-flash';

function createQwenAsr({ apiKey, baseUrl = DEFAULT_BASE_URL, model = DEFAULT_MODEL,
  fetchImpl = globalThis.fetch, timeoutMs = 20_000 } = {}) {
  if (!apiKey) throw new Error('qwen ASR 需要 apiKey');
  const base = String(baseUrl).replace(/\/$/, '');

  async function transcribe(audio, mimeType = 'audio/wav') {
    if (!Buffer.isBuffer(audio) || !audio.length) {
      throw Object.assign(new Error('qwen ASR 收到空音频'), { code: 'ASR_QWEN_EMPTY' });
    }
    const dataUri = `data:${mimeType || 'audio/wav'};base64,${audio.toString('base64')}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(`${base}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          messages: [{
            role: 'user',
            content: [{ type: 'input_audio', input_audio: { data: dataUri } }],
          }],
        }),
        signal: controller.signal,
      });
    } catch (err) {
      throw Object.assign(new Error(`qwen ASR 请求失败：${err?.message || err}`), { code: 'ASR_QWEN_FETCH' });
    } finally {
      clearTimeout(timer);
    }
    const text = await res.text();
    if (!res.ok) {
      throw Object.assign(new Error(`qwen ASR HTTP ${res.status}：${text.slice(0, 200)}`), {
        code: 'ASR_QWEN_HTTP', status: res.status,
      });
    }
    let json;
    try { json = JSON.parse(text); } catch {
      throw Object.assign(new Error('qwen ASR 返回非 JSON'), { code: 'ASR_QWEN_BAD_JSON' });
    }
    const content = json?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw Object.assign(new Error('qwen ASR 返回空转写'), { code: 'ASR_QWEN_EMPTY_RESULT' });
    }
    return content.trim();
  }

  return { transcribe, model, baseUrl: base };
}

module.exports = { createQwenAsr, DEFAULT_BASE_URL, DEFAULT_MODEL };
