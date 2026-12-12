'use strict';

/**
 * TTS provider：默认走同机/内网 harness 的本地合成（与 ASR 共用 harness-session 的 JWT），
 * 云端智谱仅作可选回退。返回契约与 service.synthesize 完全一致，便于 api.js 等价替换。
 */

const { synthesize: synthesizeCloud } = require('./service');
const { createQwenTts } = require('./qwen-tts');

const DEFAULT_LOCAL_PATH = '/api/v1/voice/tts';

/** P29：错误码语义集中定义，前端/日志/单测共用一份表，避免各写一套字面量。 */
const TTS_CODES = Object.freeze({
  NOT_CONFIGURED: 'TTS_LOCAL_NOT_CONFIGURED',
  LOCAL_FAILED: 'TTS_LOCAL_FAILED',
  UNAVAILABLE: 'TTS_UNAVAILABLE',
});

/**
 * 对外码：本地失败且未回退云端时暴露根因码；走过云端仍失败时收敛到唯一对外码。
 * provider 抛出对象的 `code` 永远是 TTS_UNAVAILABLE（兼容 P28 契约），
 * `publicCode` 才是 voice-turn 回包/日志使用的可诊断码。
 */
function ttsPublicCode(err) {
  if (err?.publicCode === TTS_CODES.NOT_CONFIGURED || err?.publicCode === TTS_CODES.LOCAL_FAILED) {
    return err.publicCode;
  }
  return TTS_CODES.UNAVAILABLE;
}

/** 唯一对外失败码；localCode 保留内部诊断码，供 voice-turn 记日志。 */
function unavailable(message, localCode, extra = {}) {
  return Object.assign(new Error(message), {
    code: TTS_CODES.UNAVAILABLE,
    localCode: localCode || '',
    publicCode: extra.publicCode || TTS_CODES.UNAVAILABLE,
    cloudCode: '',
    ...extra,
  });
}

/**
 * @param {{config:object, session?:object, fetchImpl?:Function}} opts
 * @returns {{mode:'local'|'cloud', synthesize(text:string, o?:{voice?:string}):Promise<{buffer:Buffer,contentType:string}>}}
 */
function createTtsProvider({ config = {}, session = null, fetchImpl = globalThis.fetch } = {}) {
  const rawMode = String(config.ttsProvider || 'local').toLowerCase();
  const mode = rawMode === 'cloud' ? 'cloud' : (rawMode === 'qwen' ? 'qwen' : 'local');
  const fallbackCloud = config.ttsFallbackCloud !== false && config.ttsFallbackCloud !== '0';
  const rawPath = String(config.ttsLocalPath || DEFAULT_LOCAL_PATH);
  const localPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  const timeoutMs = Math.max(1000, Number(config.ttsLocalTimeoutMs) || 30_000);
  const cloud = {
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    model: config.ttsModel || 'glm-tts',
    voice: config.ttsVoice || 'female',
  };

  async function post(url, init) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchImpl(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  /** 网络抖动 / 5xx 退避重试一次；401 与 4xx 立即交回调用方处理。 */
  async function postWithRetry(url, init) {
    for (let attempt = 0; attempt <= 1; attempt += 1) {
      try {
        const res = await post(url, init);
        if (res.ok || res.status === 401 || (res.status >= 400 && res.status < 500)) return res;
        if (attempt === 1) return res;
      } catch (err) {
        if (attempt === 1) throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
  }

  /** harness 把错误包在 200 响应里（{ok:false,message}），必须显式判失败才能回退。 */
  function parseResult(data) {
    if (!data || data.ok === false || !data.base64) {
      const message = data && data.message ? String(data.message) : '本地 TTS 返回失败';
      throw Object.assign(new Error(message.slice(0, 200)), { code: 'TTS_LOCAL_FAILED' });
    }
    return {
      buffer: Buffer.from(String(data.base64), 'base64'),
      contentType: String(data.mime || 'audio/mpeg'),
    };
  }

  async function synthesizeLocal(text) {
    if (!session || !session.isConfigured?.()) {
      throw Object.assign(new Error('本地 TTS 未配置 harness 会话'), { code: 'TTS_LOCAL_NOT_CONFIGURED' });
    }
    const url = `${session.baseUrl}${localPath}`;
    let res = await postWithRetry(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${await session.getToken()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: String(text ?? '').slice(0, 1000) }),
    });
    if (res.status === 401) {
      // body 只能读一次：强制续期后必须用新 token 重建完整请求。
      res = await postWithRetry(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${await session.getToken(true)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: String(text ?? '').slice(0, 1000) }),
      });
    }
    if (!res.ok) {
      throw Object.assign(new Error(`本地 TTS 失败（${res.status}）`), {
        code: 'TTS_LOCAL_FAILED', status: res.status,
      });
    }
    let data;
    try { data = await res.json(); } catch {
      throw Object.assign(new Error('本地 TTS 响应不是 JSON'), { code: 'TTS_LOCAL_FAILED' });
    }
    return parseResult(data);
  }

  async function callCloud(text, voice) {
    try {
      return await synthesizeCloud(text, {
        baseUrl: cloud.baseUrl, apiKey: cloud.apiKey, model: cloud.model,
        voice: voice || cloud.voice, fetchImpl,
      });
    } catch (err) {
      throw unavailable(`云端 TTS 失败（${err?.code || 'CLOUD_FAILED'}）`, undefined, { cloudCode: err?.code });
    }
  }

  // P31：qwen 用百炼专属端点（非 OpenAI 兼容），单独实例；key 缺失时退化为空。
  const qwenKey = String(config.ttsQwenApiKey || '');
  const qwen = qwenKey ? createQwenTts({
    apiKey: qwenKey,
    endpoint: config.ttsQwenEndpoint || undefined,
    model: config.ttsQwenModel || undefined,
    voice: config.ttsQwenVoice || undefined,
    timeoutMs: timeoutMs,
    fetchImpl,
  }) : null;

  async function callQwen(text, voice) {
    if (!qwen) {
      throw Object.assign(new Error('qwen TTS 未配置 API Key'), { code: 'TTS_QWEN_NOT_CONFIGURED' });
    }
    try {
      return await qwen.synthesize(text, { voice });
    } catch (err) {
      throw unavailable(`qwen TTS 失败（${err?.code || 'QWEN_FAILED'}）`, err?.code, {
        publicCode: 'TTS_QWEN_FAILED',
      });
    }
  }

  return {
    mode,
    async synthesize(text, { voice } = {}) {
      // mode=cloud：直接云端，失败同样收敛到唯一对外码。
      if (mode === 'cloud') return callCloud(text, voice);
      // mode=qwen：阿里云优先（更快），失败回退本地 harness，仍失败才报不可达。
      if (mode === 'qwen') {
        if (qwen) {
          // P32：百炼偶发 429/5xx 或临时 audio.url 下载失败，快速重试一次再回退，
          // 显著降低「qwen+本地同时抖一下就整轮无音频」的概率（实测瞬时抖动立刻恢复）。
          let qwenErr = null;
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              const result = await callQwen(text, voice);
              return { ...result, fallback: 'qwen' };
            } catch (err) {
              qwenErr = err;
              if (attempt === 0) await new Promise((r) => setTimeout(r, 250));
            }
          }
          console.warn('[tts] qwen 合成失败（已重试1次），回退本地 harness:', qwenErr?.localCode || qwenErr?.message);
        }
        try {
          const result = await synthesizeLocal(text);
          return { ...result, fallback: 'local' };
        } catch (localErr) {
          throw unavailable('qwen 与本地语音合成均不可用', localErr?.code || 'TTS_LOCAL_FAILED', {
            publicCode: localErr?.publicCode || TTS_CODES.LOCAL_FAILED,
          });
        }
      }
      try {
        return await synthesizeLocal(text);
      } catch (err) {
        const localCode = err?.code || 'TTS_LOCAL_FAILED';
        // 定死的回退链：仅网络/5xx/200包错且允许回退且有 key 时，才走云端 GLM-TTS。
        if (!fallbackCloud || !cloud.apiKey) {
          // 没走云端：直接暴露本地根因，便于区分「未配 harness 密码」与「harness 返回失败」。
          throw unavailable('语音合成不可用，且未启用云端回退', localCode, { publicCode: localCode });
        }
        console.warn('[tts] 本地合成失败，回退云端智谱:', localCode, err?.message || err);
        try {
          const result = await callCloud(text, voice);
          // 标记回退来源：voice-turn 回包 ttsFallback='cloud'，A4-3 可按码核对。
          return { ...result, fallback: 'cloud' };
        } catch (cloudErr) {
          throw unavailable('本地与云端语音合成均不可用', localCode, {
            cloudCode: cloudErr?.cloudCode,
          });
        }
      }
    },
  };
}

module.exports = { createTtsProvider, TTS_CODES, ttsPublicCode };
