'use strict';

/**
 * harness 会话（进程内单例语义）：ASR 与 TTS 共用同一份 JWT 缓存。
 *
 * - 只登录一次，expires_in 提前 skewMs 过期；并发调用复用同一个 pendingLogin。
 * - 401 由调用方传入 force=true 强制重登；token 只留在服务端内存，
 *   不回前端、不写日志（PRD §7）。
 */

const DEFAULT_SKEW_MS = 30_000;

/**
 * @param {{baseUrl?:string, account?:string, password?:string, timeoutMs?:number,
 *          skewMs?:number, fetchImpl?:Function}} opts
 * @returns {{baseUrl:string, isConfigured():boolean, getToken(force?:boolean):Promise<string>}}
 */
function createHarnessSession(opts = {}) {
  const baseUrl = String(opts.baseUrl || '').replace(/\/$/, '');
  const account = String(opts.account || '');
  const password = String(opts.password || '');
  const timeoutMs = Math.max(1000, Number(opts.timeoutMs) || 30_000);
  const skewMs = Math.max(0, Number(opts.skewMs ?? DEFAULT_SKEW_MS) || 0);
  const fetchImpl = opts.fetchImpl || globalThis.fetch;

  let cachedToken = null; // { value, expiresAt }
  let pendingLogin = null; // 并发去重

  function isConfigured() {
    return Boolean(baseUrl && account && password);
  }

  /**
   * P29：只给诊断端点/日志用的布尔来源。刻意不返回 account/password/token/baseUrl 原文，
   * 避免把 harness 凭据顺着日志或 GET /api/agents/voice/config 带出去。
   */
  function diagnostics() {
    return {
      baseUrlSet: Boolean(baseUrl),
      accountSet: Boolean(account),
      passwordSet: Boolean(password),
      configured: isConfigured(),
    };
  }

  async function post(url, init) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchImpl(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async function login() {
    if (!isConfigured()) {
      throw Object.assign(new Error('harness 会话缺少 baseUrl / account / password'), {
        code: 'HARNESS_AUTH_NOT_CONFIGURED',
      });
    }
    let res;
    try {
      res = await post(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account, password }),
      });
    } catch (err) {
      // 原始错误可能带 URL/凭据上下文，只透出精简消息，避免敏感信息进日志。
      throw Object.assign(new Error(`harness 登录请求失败（${err?.name || 'Error'}）`), {
        code: 'HARNESS_AUTH_FAILED',
      });
    }
    if (!res.ok) {
      throw Object.assign(new Error(`harness 登录失败（${res.status}）`), {
        code: 'HARNESS_AUTH_FAILED', status: res.status,
      });
    }
    let data;
    try { data = await res.json(); } catch {
      throw Object.assign(new Error('harness 登录响应不是 JSON'), { code: 'HARNESS_AUTH_FAILED' });
    }
    if (!data?.access_token) {
      throw Object.assign(new Error('harness 登录未返回 access_token'), { code: 'HARNESS_AUTH_FAILED' });
    }
    const seconds = Math.max(60, Number(data.expires_in) || 7200);
    return { value: String(data.access_token), expiresAt: Date.now() + seconds * 1000 - skewMs };
  }

  async function getToken(force = false) {
    if (!force && cachedToken && cachedToken.expiresAt > Date.now()) return cachedToken.value;
    // force 也复用正在进行的登录：那本身就是一次新登录，避免并发重复请求。
    if (!pendingLogin) {
      pendingLogin = login()
        .then((token) => { cachedToken = token; return token.value; })
        .finally(() => { pendingLogin = null; });
    }
    return pendingLogin;
  }

  return { baseUrl, isConfigured, diagnostics, getToken };
}

module.exports = { createHarnessSession };
