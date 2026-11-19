'use strict';

/**
 * 前端核心纯函数（P4 模块化第一层）
 * ------------------------------------------------------------------
 * 从 app.js 抽取的无依赖工具函数；app.js 保留本地定义作为回退，
 * 保证加载顺序/门面兼容不受影响。后续模块可统一 window.webthUtil 复用。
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

  function statusText(state) {
    return {
      offline: '连接已断开，正在重连…',
      calling: '正在呼叫…',
      connecting: '正在建立语音连接…',
      connected: '通话中',
    }[state] || '';
  }

  window.webthUtil = { escapeHtml, getClientKey, statusText };
})();
