'use strict';

/** 第三方对接服务页面：登录门禁 + 读取服务注册表（公开字段） */
(function () {
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
  const msg = (text, bad = false) => {
    const box = $('#docMsg');
    if (box) { box.textContent = text || ''; box.style.color = bad ? 'var(--danger)' : 'var(--success)'; }
  };

  const MODE_LABEL = { hosted: '托管', relay: '中转', direct: '直连' };

  async function api(path, options = {}) {
    const res = await fetch(path, {
      ...options,
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error || '操作失败');
    return data;
  }

  async function loadServices() {
    const box = $('#serviceList');
    if (!box) return;
    try {
      const { services = [] } = await api('/api/services');
      if (!services.length) { box.textContent = '暂无服务，请联系管理员创建。'; return; }
      box.innerHTML = '<table><thead><tr><th>服务标志</th><th>名称</th><th>模式</th><th>端点</th><th>状态</th></tr></thead><tbody>' +
        services.map((s) => '<tr>' +
          '<td><code>' + esc(s.serviceKey) + '</code></td>' +
          '<td>' + esc(s.name) + '</td>' +
          '<td>' + esc(MODE_LABEL[s.mode] || s.mode) + '</td>' +
          '<td>' + (s.endpoint ? '<code>' + esc(s.endpoint) + '</code>' : '<span class="muted">—</span>') + '</td>' +
          '<td>' + (s.enabled ? '<span class="ok">启用</span>' : '<span class="muted">停用</span>') + '</td>' +
          '</tr>').join('') + '</tbody></table>';
    } catch (err) {
      box.textContent = '加载失败：' + (err.message || '未知错误');
    }
  }

  $('#docLogout')?.addEventListener('click', async () => {
    try { await fetch('/api/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
    location.href = '/';
  });

  (async function boot() {
    try {
      const me = await api('/api/me');
      if (!me.user) { location.href = '/'; return; }
      $('#docShell')?.classList.remove('hidden');
      await loadServices();
    } catch {
      // auth-ui.js 会渲染登录卡；这里只保证文档区隐藏
      $('#docShell')?.classList.add('hidden');
    }
  })();
})();
