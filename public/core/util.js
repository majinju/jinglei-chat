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
      el.style.backgroundImage = `url("${url}")`;
      el.textContent = '';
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

  window.jingleiChatUtil = { escapeHtml, getClientKey, statusText, avatarUrl, avatarHtml, setAvatar };
})();
