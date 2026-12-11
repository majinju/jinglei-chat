'use strict';

/**
 * 前端核心纯函数（P4 模块化第一层）
 * ------------------------------------------------------------------
 * 从 app.js 抽取的无依赖工具函数；app.js 保留本地定义作为回退，
 * 保证加载顺序/门面兼容不受影响。后续模块可统一 window.jingleiChatUtil 复用。
 */
(function () {
  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[ch]);
  }

  function getClientKey() {
    const STORAGE_KEY = 'voice-call-client-key';
    try {
      let key = sessionStorage.getItem(STORAGE_KEY);
      if (!key) {
        key = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
        sessionStorage.setItem(STORAGE_KEY, key);
      }
      return key;
    } catch {
      return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    }
  }

  /** P11：头像工具。只接受本站 /api/avatar/... URL，避免任意地址注入。 */
  function avatarUrl(user) {
    const url = user && typeof user === 'object' ? user.avatar_url : '';
    return typeof url === 'string' && /^\/api\/avatar\/[A-Za-z0-9_.]+\.(jpg|png|gif|webp)$/.test(url) ? url : '';
  }

  function avatarLabel(user, fallback) {
    if (user && typeof user === 'object') return user.name || user.phone || user.email || fallback || '用';
    return user || fallback || '用';
  }

  function avatarHtml(user, className, fallback) {
    const cls = escapeHtml(className || 'avatar');
    const label = avatarLabel(user, fallback);
    const url = avatarUrl(user);
    if (url) {
      return `<span class="${cls} avatar-image" style="background-image:url('${escapeHtml(url)}')" title="${escapeHtml(label)}"></span>`;
    }
    const ch = escapeHtml(String(label).trim().charAt(0).toUpperCase() || '用');
    return `<span class="${cls}">${ch}</span>`;
  }

  function setAvatar(el, user, fallback) {
    if (!el) return;
    const label = avatarLabel(user, fallback);
    const url = avatarUrl(user);
    el.title = `${label}`;
    el.classList.toggle('avatar-image', Boolean(url));
    if (url) {
      // P29：头像文件损坏/404（历史上有过 208 字节伪图片）时回退首字，绝不留空白按钮。
      // 背景图失败不会触发元素 onerror，所以用 Image 预检；首字先写进 DOM，加载成功再清空。
      const initial = String(label).trim().charAt(0).toUpperCase() || '用';
      el.textContent = initial;
      el.style.backgroundImage = `url("${url}")`;
      if (typeof Image !== 'undefined') {
        const probe = new Image();
        probe.onload = () => {
          if (el.classList.contains('avatar-image') && el.style.backgroundImage.includes(url)) el.textContent = '';
        };
        probe.onerror = () => {
          if (el.classList.contains('avatar-image') && el.style.backgroundImage.includes(url)) {
            el.classList.remove('avatar-image');
            el.style.backgroundImage = '';
            el.textContent = initial;
          }
        };
        probe.src = url;
      }
    } else {
      el.style.backgroundImage = '';
      el.textContent = String(label).trim().charAt(0).toUpperCase() || '用';
    }
  }

  function statusText(state) {
    return {
      offline: '连接已断开，正在重连…',
      calling: '正在呼叫…',
      connecting: '正在建立语音连接…',
      connected: '通话中',
    }[state] || '';
  }

  // -------------------------------------------------------------- postMessage 守卫
  // 票据兑换时由服务端下发可信父窗口 origin（票据声明 + FRAME_ANCESTORS 全局白名单）。
  // 二者都不是「网关专用」：任何集成方签票时声明自己的 origin 即可，没有硬编码域名。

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

  function originsOf(value) {
    const parts = Array.isArray(value) ? value : String(value ?? '').split(/[\s,]+/);
    const out = [];
    for (const part of parts) {
      const origin = normalizeOrigin(part);
      if (origin && !out.includes(origin)) out.push(origin);
    }
    return out;
  }

  function widgetParentOrigins() {
    return originsOf(window.__widgetParentOrigins);
  }

  /** 入站：必须是自己的父窗口，且来源在票据绑定/全局白名单内（同源父窗口始终允许） */
  function isTrustedParent(event) {
    if (!event || !event.source || event.source !== window.parent) return false;
    const origin = event.origin || '';
    if (origin === window.location.origin) return true;
    return widgetParentOrigins().includes(normalizeOrigin(origin));
  }

  /** 出站：显式目标 origin，永不使用 '*' */
  function parentMessageTargets() {
    const targets = new Set(widgetParentOrigins());
    if (window.location.origin && window.location.origin !== 'null') targets.add(window.location.origin);
    return [...targets];
  }

  window.jingleiChatUtil = {
    escapeHtml, getClientKey, statusText, avatarUrl, avatarHtml, setAvatar,
    normalizeOrigin, originsOf, isTrustedParent, parentMessageTargets, widgetParentOrigins,
  };
})();
