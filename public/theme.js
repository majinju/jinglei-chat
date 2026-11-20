'use strict';

/**
 * 主题管理（public/theme.js）
 *
 * 三套主题：blue（商务蓝，默认）/ graphite（石墨黑）/ light（浅色）。
 * 通过 <html data-theme="..."> 驱动 styles.css 的 CSS 变量；选择写入 localStorage。
 * 首屏由 index.html <head> 内联脚本预先应用，避免闪烁。
 */
(function () {
  const STORAGE_KEY = 'jinglei-chat-theme';
  const DEFAULT_THEME = 'blue';

  const THEMES = [
    {
      id: 'blue',
      name: '商务蓝',
      desc: '深蓝客户端 · 默认',
      swatch: ['#0a1020', '#16233c', '#3d7eff'],
    },
    {
      id: 'graphite',
      name: '石墨黑',
      desc: '工业暗色 · 琥珀信号',
      swatch: ['#0c1116', '#1e2833', '#ffb020'],
    },
    {
      id: 'light',
      name: '浅色',
      desc: '明亮办公 · 蓝白',
      swatch: ['#eef2f9', '#ffffff', '#2563eb'],
    },
  ];

  function normalize(id) {
    return THEMES.some((t) => t.id === id) ? id : DEFAULT_THEME;
  }

  function current() {
    try {
      return normalize(localStorage.getItem(STORAGE_KEY));
    } catch {
      return DEFAULT_THEME;
    }
  }

  /** 应用主题：blue 作为默认主题不写 data-theme（复用 :root） */
  function apply(id, { persist = true } = {}) {
    const theme = normalize(id);
    const root = document.documentElement;
    if (theme === DEFAULT_THEME) root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', theme);
    if (persist) {
      try { localStorage.setItem(STORAGE_KEY, theme); } catch { /* 隐私模式忽略 */ }
    }
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'light' ? '#eef2f9' : theme === 'graphite' ? '#0c1116' : '#0a1020');
    window.dispatchEvent(new CustomEvent('jinglei-chat:theme', { detail: { theme } }));
    return theme;
  }

  /** 首屏补应用（内联脚本已提前设置，这里兜底并统一 meta） */
  function init() {
    apply(current(), { persist: false });
  }

  window.Theme = { THEMES, DEFAULT_THEME, current, apply, init };
})();
