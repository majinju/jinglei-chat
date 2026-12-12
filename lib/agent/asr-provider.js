'use strict';

/**
 * ASR provider：默认用同机 harness 的本地 faster-whisper，云端智谱仅作可选回退。
 *
 * 本地语音不出内网：webth 以服务方账号登录 harness 拿 JWT（缓存并在过期前续期），
 * 再把音频 multipart 上传到 harness 的 /api/v1/voice/transcribe。
 * 云端回退复用 service.js 里已有的智谱实现与 429 退避逻辑。
 */

const { transcribe: transcribeCloud } = require('./service');
const { createQwenAsr } = require('./qwen-asr');

const DEFAULT_LOCAL_BASE_URL = 'http://127.0.0.1:8098';
const TOKEN_SKEW_MS = 30_000;

/** P29：ASR 对外错误码表；与 voice-turn 回包 asrCode / degraded 共用。 */
const ASR_CODES = Object.freeze({
  NOT_CONFIGURED: 'ASR_LOCAL_NOT_CONFIGURED',
  AUTH: 'ASR_LOCAL_AUTH',
  LOCAL_FAILED: 'ASR_LOCAL_FAILED',
  FAILED: 'ASR_FAILED',
});

/** 从任意失败对象里取出可回包、可记日志的 asrCode 字符串。 */
function asrCodeOf(err) {
  const code = String(err?.asrCode || err?.code || '');
  return code || ASR_CODES.FAILED;
}

const MIME_EXT = {
  'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav',
  'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a', 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3',
  'audio/flac': 'flac', 'audio/aac': 'aac',
};

/** harness 用 filename 后缀决定解码格式；浏览器偶发把 wav 标成 octet-stream，用魔数兜底。 */
function fileExt(mimeType, audio) {
  const base = String(mimeType || '').split(';')[0].trim().toLowerCase();
  if (MIME_EXT[base]) return MIME_EXT[base];
  if (Buffer.isBuffer(audio) && audio.length >= 12
    && audio.toString('ascii', 0, 4) === 'RIFF'
    && audio.toString('ascii', 8, 12) === 'WAVE') return 'wav';
  return 'webm';
}

function createAsrProvider({ config = {}, session = null, fetchImpl = globalThis.fetch } = {}) {
  const requested = String(config.asrProvider || 'local').toLowerCase();
  const mode = requested === 'cloud' ? 'cloud' : (requested === 'qwen' ? 'qwen' : 'local');
  const fallbackCloud = config.asrFallbackCloud !== false && config.asrFallbackCloud !== '0';
  // P32：qwen 模式用阿里云 Qwen-ASR（快且准）；无 key 时降级为 local，并在 transcribe 里回退本地。
  let qwen = null;
  if (mode === 'qwen' && config.asrQwenApiKey) {
    try {
      qwen = createQwenAsr({
        apiKey: config.asrQwenApiKey, baseUrl: config.asrQwenBaseUrl, model: config.asrQwenModel, fetchImpl,
      });
    } catch { qwen = null; }
  }
  const local = {
    baseUrl: String(config.asrLocalBaseUrl || DEFAULT_LOCAL_BASE_URL).replace(/\/$/, ''),
    account: String(config.asrLocalAccount || ''),
    password: String(config.asrLocalPassword || ''),
    timeoutMs: Math.max(1000, Number(config.asrLocalTimeoutMs) || 30_000),
  };
  const cloud = {
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    model: config.asrModel || 'glm-asr-2512',
  };

  let cachedToken = null; // { value, expiresAt }
  let pendingLogin = null; // 并发只登录一次

  async function post(url, init) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), local.timeoutMs);
    try {
      return await fetchImpl(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async function login() {
    const res = await post(`${local.baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: local.account, password: local.password }),
    });
    if (!res.ok) {
      throw Object.assign(new Error(`harness 登录失败（${res.status}）`), { code: 'ASR_LOCAL_AUTH', status: res.status });
    }
    const data = await res.json();
    if (!data?.access_token) throw Object.assign(new Error('harness 登录未返回 access_token'), { code: 'ASR_LOCAL_AUTH' });
    const seconds = Math.max(60, Number(data.expires_in) || 7200);
    return { value: data.access_token, expiresAt: Date.now() + seconds * 1000 - TOKEN_SKEW_MS };
  }

  async function accessToken(force = false) {
    if (session) return session.getToken(force);
    if (!force && cachedToken && cachedToken.expiresAt > Date.now()) return cachedToken.value;
    if (!pendingLogin) {
      pendingLogin = login()
        .then((token) => { cachedToken = token; return token.value; })
        .finally(() => { pendingLogin = null; });
    }
    return pendingLogin;
  }

  function buildForm(audio, mimeType) {
    const form = new FormData();
    form.append('file', new Blob([audio], { type: mimeType || 'audio/webm' }), `voice.${fileExt(mimeType, audio)}`);
    return form;
  }

  async function transcribeLocal(audio, mimeType) {
    if (!local.account || !local.password) {
      throw Object.assign(new Error('本地 ASR 未配置 ASR_LOCAL_ACCOUNT / ASR_LOCAL_PASSWORD'), { code: 'ASR_LOCAL_NOT_CONFIGURED' });
    }
    let token = await accessToken();
    const url = `${local.baseUrl}/api/v1/voice/transcribe`;
    let res = await post(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: buildForm(audio, mimeType),
    });
    if (res.status === 401) {
      // 凭证可能已被管理员重置；强制重新登录后重建 FormData（body 只能读一次）。
      token = await accessToken(true);
      res = await post(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: buildForm(audio, mimeType),
      });
    }
    if (!res.ok) {
      throw Object.assign(new Error(`本地 ASR 失败（${res.status}）`), { code: 'ASR_LOCAL_FAILED', status: res.status });
    }
    const data = await res.json();
    // harness 把识别异常包在 200 响应里（{ok:true,text:'',error:'...'}），必须当成失败才能回退。
    if (data?.ok === false || data?.error) {
      throw Object.assign(new Error(String(data.error || '本地 ASR 返回失败').slice(0, 200)), { code: 'ASR_LOCAL_FAILED' });
    }
    return String(data?.text || '').trim();
  }

  function callCloud(audio, mimeType) {
    return transcribeCloud(audio, {
      baseUrl: cloud.baseUrl, apiKey: cloud.apiKey, model: cloud.model, mimeType, fetchImpl,
    }).catch((err) => {
      // 云端失败收敛成唯一对外码，同时保留 cloudCode 供日志定位（不暴露 key/URL）。
      throw Object.assign(err instanceof Error ? err : new Error('云端 ASR 失败'), {
        code: ASR_CODES.FAILED,
        asrCode: ASR_CODES.FAILED,
        cloudCode: String(err?.code || 'CLOUD_FAILED'),
      });
    });
  }

  return {
    mode: mode === 'qwen' && !qwen ? 'local' : mode,
    async transcribe(audio, { mimeType = 'audio/wav' } = {}) {
      if (mode === 'cloud') return callCloud(audio, mimeType);
      // P32：qwen 优先；失败回退本地 harness（比云端智谱可靠，且余额充足）。
      if (mode === 'qwen' && qwen) {
        // P32：百炼偶发网络抖动，快速重试一次再回退本地，避免整轮因瞬时失败走兜底。
        let qwenErr = null;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            return await qwen.transcribe(audio, mimeType);
          } catch (err) {
            qwenErr = err;
            if (attempt === 0) await new Promise((r) => setTimeout(r, 200));
          }
        }
        console.warn('[asr] qwen 识别失败（已重试1次），回退本地 harness:', qwenErr?.code || '', String(qwenErr?.message || qwenErr).slice(0, 140));
        try {
          return await transcribeLocal(audio, mimeType);
        } catch (localErr) {
          throw Object.assign(localErr instanceof Error ? localErr : new Error('本地 ASR 也失败'), {
            asrCode: asrCodeOf(localErr), qwenCode: qwenErr?.code || 'ASR_QWEN_FAILED',
          });
        }
      }
      try {
        return await transcribeLocal(audio, mimeType);
      } catch (err) {
        // 本地失败回填 asrCode，api.js 可据此写回包/日志；401 续期与魔数兜底逻辑不变。
        if (!err?.asrCode) err.asrCode = asrCodeOf(err);
        if (!fallbackCloud || !cloud.apiKey) throw err;
        console.warn('[asr] 本地识别失败，回退云端智谱:', err?.message || err);
        return callCloud(audio, mimeType);
      }
    },
  };
}

module.exports = { createAsrProvider, fileExt, ASR_CODES, asrCodeOf };
