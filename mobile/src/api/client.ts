/**
 * HTTP 客户端 —— 统一处理 JSON、Cookie 会话、错误。
 * 服务端用 Set-Cookie: session=<token> 鉴权，RN 没有浏览器自动 Cookie  jar，
 * 所以这里从响应头解析并持久化，后续请求手动带上。
 */
import { config } from '../config';
import { storage } from '../storage';

export interface ApiError {
  error?: string;
  message?: string;
}

export class HttpError extends Error {
  constructor(public status: number, public payload: ApiError) {
    super(payload.message || payload.error || `HTTP ${status}`);
  }
}

/** 从 Set-Cookie 中取出 session=<token>（可能带 Path/HttpOnly 等属性） */
async function persistSessionCookie(setCookie: string | null): Promise<void> {
  if (!setCookie) return;
  // 取第一个 cookie 对：session=xxx
  const match = setCookie.match(/session=([^;]+)/i);
  if (match) {
    const token = decodeURIComponent(match[1]);
    await storage.setSessionToken(token);
    await storage.setCookie(`session=${match[1]}`);
  }
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  body?: unknown;
  /** 是否附带会话 Cookie（默认 true） */
  withSession?: boolean;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, withSession = true } = options;
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  if (withSession) {
    const cookie = await storage.getCookie();
    if (cookie) headers.Cookie = cookie;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeout);
  let res: Response;
  try {
    const apiBase = await config.getApiBase();
    res = await fetch(`${apiBase}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (e: any) {
    if (e?.name === 'AbortError') throw new Error('请求超时，请检查服务器地址');
    throw new Error(`网络错误：${e?.message || e}`);
  } finally {
    clearTimeout(timer);
  }

  await persistSessionCookie(res.headers.get('set-cookie'));

  let payload: any = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  if (!res.ok) throw new HttpError(res.status, payload || { message: res.statusText });
  return payload as T;
}

export const api = {
  get: <T>(path: string, withSession = true) => request<T>(path, { method: 'GET', withSession }),
  post: <T>(path: string, body?: unknown, withSession = true) =>
    request<T>(path, { method: 'POST', body, withSession }),
};
