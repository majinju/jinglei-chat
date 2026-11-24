'use strict';

/**
 * 客服对接规范页
 * ------------------------------------------------------------------
 * 页面主体是静态规范文本；脚本只负责：鉴权门禁、加载本平台的服务单位目录（分页）。
 * 这是「规范页」而不是配置页——三层配置在「客服值守」里改。
 */
(function () {
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));

  async function api(path) {
    const res = await fetch(path, { headers: { 'Content-Type': 'application/json' } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error || '加载失败');
    return data;
  }

  let page = 1;

  async function loadUnits(next = 1) {
    page = next;
    const box = $('#unitTable');
    if (!box) return;
    box.innerHTML = '<p class="muted">加载中…</p>';
    try {
      const q = $('#unitQ')?.value.trim() || '';
      const data = await api('/api/duty/units?' + new URLSearchParams({ q, page, size: 20 }));
      if (!data.units.length) {
        box.innerHTML = '<p class="muted">还没有登记服务单位。到「客服值守 → 服务单位」新建。</p>';
        $('#unitPager').textContent = '';
        return;
      }
      box.innerHTML = '<table><thead><tr><th>服务标志</th><th>名称</th><th>坐席</th><th>客服</th><th>设备</th><th>状态</th></tr></thead><tbody>'
        + data.units.map((u) => '<tr>'
          + `<td><code>${esc(u.flag)}</code></td>`
          + `<td>${esc(u.name)}</td>`
          + `<td>${u.seats}</td><td>${u.agents}</td><td>${u.devices}</td>`
          + `<td>${u.enabled ? '<span class="ok">启用</span>' : '<span class="muted">停用</span>'}</td>`
          + '</tr>').join('')
        + '</tbody></table>';
      const pagerEl = $('#unitPager');
      if (pagerEl) {
        pagerEl.textContent = data.pages > 1
          ? `共 ${data.total} 个 · 第 ${data.page}/${data.pages} 页（用搜索缩小范围）`
          : `共 ${data.total} 个`;
      }
    } catch (err) {
      box.innerHTML = `<p class="err">${esc(err.message)}</p>`;
    }
  }

  function bind() {
    $('#docLogout')?.addEventListener('click', () => window.jingleiChatAuth?.logout?.());
    $('#unitSearch')?.addEventListener('click', () => loadUnits(1));
    $('#unitQ')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') loadUnits(1); });
  }

  async function boot() {
    window.Theme?.init?.();
    const auth = window.jingleiChatAuth;
    const result = await auth.bootstrap();
    if (!result.allowed) return;
    $('#docShell')?.classList.remove('hidden');
    bind();
    loadUnits(1);
  }

  boot();
})();
