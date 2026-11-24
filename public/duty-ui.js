'use strict';

/** 客服中心配置页：服务标志、坐席账号组、坐席上岗、按呼叫方路由（仅管理员可改配置） */
(function () {
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
  const msg = (text, bad = false) => {
    const box = $('#dutyMsg');
    if (!box) return;
    box.textContent = text || '';
    box.style.color = bad ? 'var(--danger)' : 'var(--success)';
  };

  let cfg = null;
  let users = [];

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
    cfg = await api('/api/duty/config');
    if (cfg.admin) {
      try { users = (await api('/api/duty/users')).users || []; } catch { users = []; }
    }
    $('#adminPanel')?.classList.toggle('hidden', !cfg.admin);
    $('#memberPanel')?.classList.toggle('hidden', !cfg.admin);
    $('#callerPanel')?.classList.toggle('hidden', !cfg.admin);
    renderMyDuty();
    renderFlags();
    renderMembers();
    renderCallers();
    fillSelects();
  }

  function renderMyDuty() {
    const box = $('#myDuty');
    const toggles = $('#dutyToggles');
    if (!box || !toggles) return;
    const mine = cfg?.myDuty || [];
    box.innerHTML = mine.length
      ? mine.map((d) => `<div class="duty-row"><span class="duty-tag ${d.onDuty ? '' : 'off'}">${esc(d.flag)} / ${esc(d.group)}</span><span>${d.onDuty ? '上岗中' : '已下岗'}</span></div>`).join('')
      : '<p>你目前不在任何客服坐席组中，请联系管理员加入。</p>';
    toggles.replaceChildren();
    for (const flag of [...new Set(mine.map((d) => d.flag))]) {
      const on = mine.filter((d) => d.flag === flag).some((d) => d.onDuty);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `duty-btn ${on ? 'on' : ''}`;
      btn.textContent = `${flag}：${on ? '下岗' : '上岗'}`;
      btn.addEventListener('click', async () => {
        try {
          await api('/api/duty/duty-status', {
            method: 'POST', body: JSON.stringify({ flag, onDuty: !on }),
          });
          msg(`${flag} 已${on ? '下岗' : '上岗'}`);
          await load();
        } catch (err) { msg(err.message, true); }
      });
      toggles.appendChild(btn);
    }
  }

  function renderFlags() {
    const list = $('#flagList');
    if (!list) return;
    list.innerHTML = (cfg?.flags || []).map((f) => `
      <li><span class="duty-tag ${f.enabled ? '' : 'off'}">${esc(f.flag)}</span>
        <span>${esc(f.name || '未命名')}</span>
        <span class="spacer"></span>
        <span class="duty-tip">默认组 ${esc(f.default_group)}</span>
        <button class="duty-btn ghost" type="button" data-toggle-flag="${esc(f.flag)}" data-enabled="${f.enabled ? 1 : 0}">${f.enabled ? '停用' : '启用'}</button>
      </li>`).join('') || '<li class="duty-tip">暂无标志</li>';
    list.querySelectorAll('[data-toggle-flag]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const f = cfg.flags.find((x) => x.flag === btn.dataset.toggleFlag);
        try {
          await api('/api/duty/flag', {
            method: 'POST',
            body: JSON.stringify({ flag: f.flag, name: f.name, defaultGroup: f.default_group, enabled: btn.dataset.enabled !== '1' }),
          });
          await load();
        } catch (err) { msg(err.message, true); }
      });
    });
  }

  function renderMembers() {
    const list = $('#memberList');
    if (!list) return;
    list.innerHTML = (cfg?.members || []).map((m) => `
      <li><span class="duty-tag">${esc(m.flag)}</span><span>${esc(m.group_name)}</span>
        <span>${esc(m.user_name || `#${m.user_id}`)}</span>
        <span class="spacer"></span>
        <span class="duty-tag ${m.onDuty ? '' : 'off'}">${m.onDuty ? '上岗' : '下岗'}</span>
        <button class="duty-btn ghost" type="button" data-remove-member="${m.id}" data-flag="${esc(m.flag)}" data-group="${esc(m.group_name)}" data-user="${m.user_id}">移除</button>
      </li>`).join('') || '<li class="duty-tip">暂无成员</li>';
    list.querySelectorAll('[data-remove-member]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await api('/api/duty/member?' + new URLSearchParams({
            flag: btn.dataset.flag, group: btn.dataset.group, userId: btn.dataset.user,
          }), { method: 'DELETE' });
          await load();
        } catch (err) { msg(err.message, true); }
      });
    });
  }

  function renderCallers() {
    const list = $('#callerList');
    if (!list) return;
    list.innerHTML = (cfg?.callers || []).map((c) => `
      <li><span class="duty-tag">${esc(c.flag)}</span><span>${esc(c.caller_account)}</span>
        <span>→ ${esc(c.group_name)}</span><span class="spacer"></span>
        <button class="duty-btn ghost" type="button" data-remove-caller="${c.id}" data-flag="${esc(c.flag)}" data-account="${esc(c.caller_account)}">删除</button>
      </li>`).join('') || '<li class="duty-tip">未配置，全部呼叫方走默认组</li>';
    list.querySelectorAll('[data-remove-caller]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await api('/api/duty/caller?' + new URLSearchParams({
            flag: btn.dataset.flag, callerAccount: btn.dataset.account,
          }), { method: 'DELETE' });
          await load();
        } catch (err) { msg(err.message, true); }
      });
    });
  }

  function fillSelects() {
    const flags = [...new Set((cfg?.flags || []).map((f) => f.flag))];
    for (const id of ['#groupFlag', '#memberFlag', '#callerFlag']) {
      const sel = $(id);
      if (!sel) continue;
      sel.innerHTML = flags.map((f) => `<option value="${esc(f)}">${esc(f)}</option>`).join('');
    }
    const flag = $('#memberFlag')?.value || flags[0];
    const groups = (cfg?.groups || []).filter((g) => g.flag === flag).map((g) => g.name);
    for (const id of ['#memberGroup', '#callerGroup']) {
      const sel = $(id);
      if (!sel) continue;
      sel.innerHTML = groups.map((g) => `<option value="${esc(g)}">${esc(g)}</option>`).join('');
    }
    const userSel = $('#memberUser');
    if (userSel) {
      userSel.innerHTML = users.map((u) => `<option value="${u.id}">${esc(u.name)}（${esc(u.phone || u.email || u.id)}）</option>`).join('');
    }
  }

  function bind() {
    $('#dutyLogout')?.addEventListener('click', () => window.jingleiChatAuth?.logout?.());
    $('#memberFlag')?.addEventListener('change', fillSelects);
    $('#saveFlag')?.addEventListener('click', async () => {
      try {
        await api('/api/duty/flag', { method: 'POST', body: JSON.stringify({
          flag: $('#flagName').value.trim(), name: $('#flagLabel').value.trim(),
          defaultGroup: $('#flagGroup').value.trim() || 'default',
        }) });
        msg('标志已保存'); await load();
      } catch (err) { msg(err.message, true); }
    });
    $('#saveGroup')?.addEventListener('click', async () => {
      try {
        await api('/api/duty/group', { method: 'POST', body: JSON.stringify({
          flag: $('#groupFlag').value, name: $('#groupName').value.trim(),
          priority: Number($('#groupPriority').value) || 0,
        }) });
        msg('账号组已保存'); await load();
      } catch (err) { msg(err.message, true); }
    });
    $('#addMember')?.addEventListener('click', async () => {
      try {
        await api('/api/duty/member', { method: 'POST', body: JSON.stringify({
          flag: $('#memberFlag').value, group: $('#memberGroup').value,
          userId: Number($('#memberUser').value),
        }) });
        msg('成员已加入'); await load();
      } catch (err) { msg(err.message, true); }
    });
    $('#saveCaller')?.addEventListener('click', async () => {
      try {
        await api('/api/duty/caller', { method: 'POST', body: JSON.stringify({
          flag: $('#callerFlag').value, callerAccount: $('#callerAccount').value.trim(),
          group: $('#callerGroup').value,
        }) });
        msg('路由规则已保存'); await load();
      } catch (err) { msg(err.message, true); }
    });
  }

  async function boot() {
    window.Theme?.init?.();
    const auth = window.jingleiChatAuth;
    const result = await auth.bootstrap();
    if (!result.allowed) return;
    $('#appShell')?.classList.remove('hidden');
    bind();
    try { await load(); } catch (err) { msg(err.message, true); }
  }

  boot();
})();
