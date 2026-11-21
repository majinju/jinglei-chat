/**
 * HTTP 客户端 —— 统一处理 JSON、Cookie 会话、错误、二进制上传。
 * 服务端用 Set-Cookie: session=<token> 鉴权，RN 没有浏览器自动 Cookie jar，
 * 所以这里从响应头解析并持久化，后续请求手动带上。
 *
 * 对齐后端：
 *  - JSON body 上限 64KB（图片/录音走 uploadBinary，不受此限）
 *  - 所有写请求需带同源 Origin 否则 BAD_ORIGIN（RN 一般不发 Origin，规避）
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
async function persistSessionCookie(setCookie: string | null | string[]): Promise<void> {
  if (!setCookie) return;
  const list = Array.isArray(setCookie) ? setCookie : [setCookie];
  for (const raw of list) {
    const match = raw.match(/session=([^;]+)/i);
    if (match) {
      const token = decodeURIComponent(match[1]);
      await storage.setSessionToken(token);
      await storage.setCookie(`session=${match[1]}`);
      return;
    }
  }
}

function buildQuery(params?: Record<string, string | number | undefined | null>): string {
  if (!params) return '';
  const parts: string[] = [];
  Object.entries(params).forEach(([k, v]) => {
    if (v === undefined || v === null) return;
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  });
  return parts.length ? `?${parts.join('&')}` : '';
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

interface JsonOptions {
  method?: Method;
  body?: unknown;
  /** 是否附带会话 Cookie（默认 true） */
  withSession?: boolean;
}

async function request<T>(path: string, options: JsonOptions = {}): Promise<T> {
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

  await persistSessionCookie(res.headers.get('set-cookie') as any);

  const text = await res.text();
  let payload: any = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = text;
  }
  if (!res.ok) throw new HttpError(res.status, payload || { message: res.statusText });
  return payload as T;
}

/**
 * 二进制上传：头像 / 录音录像 / 朋友圈图片。
 * body 用 ArrayBuffer（RN fetch 支持），Content-Type 由服务端按魔数识别，这里统一 octet-stream。
 */
export async function uploadBinary<T>(
  path: string,
  data: ArrayBuffer,
  query?: Record<string, string | number | undefined | null>,
): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/octet-stream',
    Accept: 'application/json',
  };
  const cookie = await storage.getCookie();
  if (cookie) headers.Cookie = cookie;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.uploadTimeout);
  let res: Response;
  try {
    const apiBase = await config.getApiBase();
    res = await fetch(`${apiBase}${path}${buildQuery(query)}`, {
      method: 'POST',
      headers,
      body: data,
      signal: controller.signal,
    });
  } catch (e: any) {
    if (e?.name === 'AbortError') throw new Error('上传超时，请检查网络');
    throw new Error(`上传失败：${e?.message || e}`);
  } finally {
    clearTimeout(timer);
  }
  await persistSessionCookie(res.headers.get('set-cookie') as any);
  const text = await res.text();
  let payload: any = null;
  try { payload = text ? JSON.parse(text) : null; } catch { payload = text; }
  if (!res.ok) throw new HttpError(res.status, payload || { message: res.statusText });
  return payload as T;
}

/** 读取文件 URI 为 ArrayBuffer（RN fetch 支持 file:// / content://） */
export async function readFileAsArrayBuffer(uri: string): Promise<ArrayBuffer> {
  const res = await fetch(uri);
  if (!res.ok) throw new Error('读取文件失败');
  return res.arrayBuffer();
}

export const api = {
  get: <T>(path: string, withSession = true) => request<T>(path, { method: 'GET', withSession }),
  post: <T>(path: string, body?: unknown, withSession = true) =>
    request<T>(path, { method: 'POST', body, withSession }),
  put: <T>(path: string, body?: unknown, withSession = true) =>
    request<T>(path, { method: 'PUT', body, withSession }),
  patch: <T>(path: string, body?: unknown, withSession = true) =>
    request<T>(path, { method: 'PATCH', body, withSession }),
  delete: <T>(path: string, withSession = true) => request<T>(path, { method: 'DELETE', withSession }),
  uploadBinary,
  readFileAsArrayBuffer,
};
