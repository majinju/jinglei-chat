'use strict';

/** 用户管理页（仅管理员）：用户增删改查。 */
(function () {
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
  const msg = (text, bad = false) => {
    const box = $('#uaMsg');
    if (!box) return;
    box.textContent = text || '';
    box.style.color = bad ? 'var(--danger)' : 'var(--success)';
  };
  let editingId = null;
  let page = 1;
  const pageSize = 10;
  let total = 0;

  async function api(path, options = {}) {
    const res = await fetch(path, {
      ...options,
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error || '操作失败');
    return data;
  }

  async function load() {
    const q = encodeURIComponent($('#uaSearch').value.trim());
    const data = await api(`/api/admin/users?q=${q}&page=${page}&pageSize=${pageSize}`);
    total = data.total || 0;
    const rows = data.users || [];
    const body = $('#uaBody');
    if (!body) return;
    if (!rows.length) {
      body.innerHTML = '<tr><td colspan="6">暂无用户</td></tr>';
    } else {
      body.innerHTML = rows.map((u) => {
        const tags = [
          u.isAdmin ? '<span class="ua-tag">管理员</span>' : '',
          u.accountType === 2 ? '<span class="ua-tag gray">系统账号</span>' : '',
          u.accountType === 3 ? '<span class="ua-tag gray">智能体</span>' : '',
          u.accountType === 4 ? '<span class="ua-tag gray">网关</span>' : '',
        ].join('');
        // 系统账号与智能体连资料也不编辑；网关可编辑但不能删除
        const canEdit = u.accountType !== 2 && u.accountType !== 3;
        return `<tr>
          <td>${u.id}</td>
          <td>${esc(u.phone || u.email || '')}</td>
          <td>${esc(u.name || '')}</td>
          <td>${esc(u.email || '')}</td>
          <td>${tags || '<span class="ua-tag gray">普通用户</span>'}</td>
          <td>${canEdit ? `<button class="ua-btn ghost" type="button" data-edit="${u.id}">编辑</button>
            ${u.isAdmin || u.accountType !== 1 ? '' : `<button class="ua-btn danger" type="button" data-del="${u.id}">删除</button>`}` : '—'}</td>
        </tr>`;
      }).join('');
      body.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => fillForm(rows, Number(b.dataset.edit))));
      body.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', () => removeUser(Number(b.dataset.del))));
    }
    $('#uaTotal').textContent = `共 ${total} 人`;
    $('#uaPage').textContent = `${page} / ${Math.max(1, Math.ceil(total / pageSize))}`;
    $('#uaPrev').disabled = page <= 1;
    $('#uaNext').disabled = page >= Math.ceil(total / pageSize);
  }

  function fillForm(rows, id) {
    const u = rows.find((x) => x.id === id);
    if (!u) return;
    editingId = id;
    $('#uaAccount').value = u.phone || u.email || '';
    $('#uaAccount').disabled = true;
    $('#uaName').value = u.name || '';
    $('#uaEmail').value = u.email || '';
    $('#uaPassword').value = '';
    msg(`正在编辑：${u.name || u.phone || id}`);
  }

  function resetForm() {
    editingId = null;
    ['#uaAccount', '#uaName', '#uaEmail', '#uaPassword'].forEach((s) => { $(s).value = ''; });
    $('#uaAccount').disabled = false;
  }

  async function save() {
    const body = {
      account: $('#uaAccount').value.trim(),
      name: $('#uaName').value.trim(),
      email: $('#uaEmail').value.trim(),
      password: $('#uaPassword').value,
    };
    if (editingId) body.id = editingId;
    else if (!body.account || !body.email) { msg('账号与邮箱必填', true); return; }
    try {
      await api('/api/admin/users', { method: 'POST', body: JSON.stringify(body) });
      msg(editingId ? '用户已更新' : '用户已创建');
      resetForm();
      await load();
    } catch (err) { msg(err.message, true); }
  }

  async function removeUser(id) {
    if (!window.confirm(`确认删除用户 ID ${id}？该操作不可恢复。`)) return;
    try {
      await api(`/api/admin/users?id=${id}`, { method: 'DELETE' });
      msg('用户已删除');
      if (editingId === id) resetForm();
      await load();
    } catch (err) { msg(err.message, true); }
  }

  function bind() {
    $('#uaSave')?.addEventListener('click', save);
    $('#uaReset')?.addEventListener('click', () => { resetForm(); msg(''); });
    $('#uaQuery')?.addEventListener('click', () => { page = 1; load().catch((e) => msg(e.message, true)); });
    $('#uaSearch')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { page = 1; load().catch((er) => msg(er.message, true)); } });
    $('#uaPrev')?.addEventListener('click', () => { if (page > 1) { page--; load().catch((e) => msg(e.message, true)); } });
    $('#uaNext')?.addEventListener('click', () => { page++; load().catch((e) => msg(e.message, true)); });
    $('#uaLogout')?.addEventListener('click', () => window.jingleiChatAuth?.logout?.());
  }

  async function boot() {
    window.Theme?.init?.();
    const auth = window.jingleiChatAuth;
    const result = await auth.bootstrap();
    if (!result.allowed) return;
    if (new URLSearchParams(location.search).get('embed') === '1') $('#uaLogout')?.remove();
    $('#appShell')?.classList.remove('hidden');
    bind();
    try {
      const cfg = await api('/api/duty/config');
      if (!cfg.admin) { msg('仅管理员可访问用户管理', true); return; }
      await load();
    } catch (err) { msg(err.message, true); }
  }

  boot();
})();
