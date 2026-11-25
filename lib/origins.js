'use strict';

/**
 * Origin 归一化工具（服务端）
 * ------------------------------------------------------------------
 * 用于「一次性票据绑定集成方父窗口 origin」：
 * - 票据签发时：把调用方声明的 parentOrigin 归一化后落库；
 * - 票据兑换时：把票据绑定的 origin 与全局 FRAME_ANCESTORS 合并，
 *   交给浏览器端守卫做 postMessage 的入站/出站校验。
 *
 * 只接受完整的 http(s)://host[:port] 形式，拒绝通配符、路径、用户信息，
 * 避免把 `https://a.com/path` 或 `*` 这类无效值写进信任列表。
 */

function normalizeOrigin(value) {
  if (typeof value !== 'string') return '';
  const raw = value.trim();
  if (!raw || raw === '*' || raw === 'null') return '';
  try {
    const url = new URL(raw);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return '';
    if (url.pathname !== '/' || url.search || url.hash) return '';
    return url.origin;
  } catch {
    return '';
  }
}

/** 支持字符串（空格/逗号分隔）、数组或混合输入，去重且丢弃非法值 */
function originsOf(value) {
  const parts = Array.isArray(value) ? value : String(value ?? '').split(/[\s,]+/);
  const out = [];
  for (const part of parts) {
    const origin = normalizeOrigin(part);
    if (origin && !out.includes(origin)) out.push(origin);
  }
  return out;
}

/** 落库格式：归一化后的 origin 以逗号连接 */
function joinOrigins(value) {
  return originsOf(value).join(',');
}

module.exports = { normalizeOrigin, originsOf, joinOrigins };
