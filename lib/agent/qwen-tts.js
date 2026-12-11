'use strict';

/**
 * 阿里云百炼 Qwen-Audio-TTS 适配器（P31）。
 * ------------------------------------------------------------------
 * 与 OpenAI 兼容 chat 端点不同，语音合成走百炼专属 HTTP 端点：
 *   POST https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer
 *   { model, input: { text, voice, format, sample_rate } }
 * 响应 { output: { audio: { url } } }，需再 GET 一次 url 拿音频二进制。
 * 支持 SSE 流式，但本项目 voice-turn 是整段返回，先用非流式（实测约 1.2s，
 * 比本地 harness ~2.5s 更快）；失败由调用方回退本地 harness。
 */

const DEFAULT_ENDPOINT = 'https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer';
const DEFAULT_MODEL = 'qwen-audio-3.1-tts-flash';
const DEFAULT_VOICE = 'longanhuan_v3.1';
const DEFAULT_TIMEOUT_MS = 20_000;

/**
 * @param {{apiKey:string, endpoint?:string, model?:string, voice?:string,
 *          format?:string, sampleRate?:number, timeoutMs?:number, fetchImpl?:Function}} opts
 * @returns {{mode:'qwen', synthesize(text:string, o?:{voice?:string}):Promise<{buffer:Buffer,contentType:string}>}}
 */
function createQwenTts({
  apiKey,
  endpoint = DEFAULT_ENDPOINT,
  model = DEFAULT_MODEL,
  voice = DEFAULT_VOICE,
  format = 'wav',
  sampleRate = 24000,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!apiKey) throw new Error('qwen TTS 缺少 apiKey');
  const url = String(endpoint || DEFAULT_ENDPOINT);
  const timeout = Math.max(1000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);

  async function timed(fetchUrl, init) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      return await fetchImpl(fetchUrl, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async function synthesize(text, { voice: voiceOverride } = {}) {
    const payload = {
      model,
      input: {
        text: String(text ?? '').slice(0, 1000),
        voice: voiceOverride || voice,
        format,
        sample_rate: sampleRate,
      },
    };
    const res = await timed(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw Object.assign(new Error(`qwen TTS 失败（${res.status}）${detail.slice(0, 120)}`), {
        code: 'TTS_QWEN_FAILED', status: res.status,
      });
    }
    const data = await res.json();
    const audioUrl = data?.output?.audio?.url;
    if (!audioUrl) {
      throw Object.assign(new Error('qwen TTS 响应未返回音频地址'), { code: 'TTS_QWEN_NO_URL' });
    }
    // 音频是临时 URL（有 expires_at），需立即下载；不缓存二进制，交由上层决定。
    const audioRes = await timed(audioUrl, { method: 'GET' });
    if (!audioRes.ok) {
      throw Object.assign(new Error(`qwen TTS 音频下载失败（${audioRes.status}）`), {
        code: 'TTS_QWEN_DOWNLOAD_FAILED', status: audioRes.status,
      });
    }
    const buffer = Buffer.from(await audioRes.arrayBuffer());
    if (!buffer.length) {
      throw Object.assign(new Error('qwen TTS 音频为空'), { code: 'TTS_QWEN_EMPTY' });
    }
    return {
      buffer,
      contentType: format === 'mp3' ? 'audio/mpeg' : 'audio/wav',
      source: 'qwen',
    };
  }

  return { mode: 'qwen', synthesize };
}

module.exports = { createQwenTts, DEFAULT_ENDPOINT, DEFAULT_MODEL, DEFAULT_VOICE };
