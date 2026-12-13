'use strict';

/** 模型配置管理页：供应商 CRUD、模型拉取、连通性测试。 */
(function () {
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
  let editingId = null;
  let providers = [];
  let presets = [];
  let currentProvider = null;

  function msg(text, bad = false) {
    const box = $('#maMsg');
    if (!box) return;
    box.textContent = text || '';
    // CSS 靠 .show 控制 display:block；缺它则提示永远不显示（用户以为保存没反应）。
    box.className = `ma-msg${text ? ` show ${bad ? 'err' : 'ok'}` : ''}`;
    // 保存/删除等反馈 fleeting，给成功提示加自动淡出，错误保留更久。
    if (box._timer) clearTimeout(box._timer);
    if (text && !bad) box._timer = setTimeout(() => { box.textContent = ''; box.className = 'ma-msg'; }, 4000);
  }
  async function api(path, options = {}) {
    const res = await fetch(path, {
      ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error || '操作失败');
    return data;
  }
  function modelsFromText() {
    return $('#maModels').value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  }
  function payload() {
    const body = {
      name: $('#maName').value.trim(), baseUrl: $('#maBaseUrl').value.trim(),
      models: modelsFromText(),
      enabled: $('#maEnabled').checked, isDefault: $('#maDefault').checked,
    };
    const key = $('#maApiKey').value.trim();
    // 编辑时留空 = 保持原密钥；只有明确输入新值才覆盖
    if (key || !editingId) body.apiKey = key;
    return body;
  }
  function fill(p) {
    if (!p) { msg('供应商数据不存在，请刷新后重试', true); return; }
    editingId = p.id;
    currentProvider = p;
    syncPresetSelection(p);
    $('#maName').value = p.name || '';
    $('#maBaseUrl').value = p.baseUrl || '';
    $('#maApiKey').value = '';
    $('#maApiKey').placeholder = p.apiKeySet ? `已保存：${p.apiKey}（留空保持不变）` : '请输入 API Key';
    $('#maModels').value = (p.models || []).join('\n');
    $('#maEnabled').checked = p.enabled !== false;
    $('#maDefault').checked = !!p.isDefault;
    renderFetched(p.fetchedModels || []);
    msg(`正在编辑：${p.name}`);
    // 表单在列表上方：点「编辑」后主动滚回表单并聚焦，避免视觉上以为没带出数据
    const card = $('#maName')?.closest('.ma-card');
    if (card?.scrollIntoView) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (window.innerWidth > 920) $('#maName')?.focus?.({ preventScroll: true });
  }
  function reset() {
    editingId = null;
    currentProvider = null;
    ['#maName', '#maBaseUrl', '#maApiKey', '#maModels'].forEach((s) => { $(s).value = ''; });
    $('#maApiKey').placeholder = '留空且已保存时保持原密钥';
    $('#maEnabled').checked = true;
    $('#maDefault').checked = false;
    if ($('#maPreset')) $('#maPreset').value = '';
    if ($('#maPresetNote')) $('#maPresetNote').textContent = '';
    renderFetched([]);
  }

  /** 编辑既有供应商时回显命中的预设，但绝不覆盖已保存字段。 */
  function syncPresetSelection(p) {
    const sel = $('#maPreset'), note = $('#maPresetNote');
    if (!sel) return;
    const norm = (u) => String(u || '').replace(/\/$/, '');
    const hit = presets.find((x) => norm(x.baseUrl) && norm(x.baseUrl) === norm(p?.baseUrl))
      || presets.find((x) => x.label === p?.name);
    sel.value = hit?.key || '';
    if (note) note.textContent = hit?.note || '';
  }

  /**
   * 预设下拉：新建时填好名称/Base URL/常见模型；编辑时只补空白字段，
   * 已保存的字段（尤其密钥掩码提示）必须原样回显，不得清空。
   */
  function applyPreset(key) {
    const p = presets.find((x) => x.key === key);
    const note = $('#maPresetNote');
    if (!p) { if (note) note.textContent = ''; return; }
    // 保留 editingId：选预设不能把编辑变成新建（否则撞 name 唯一键）。
    const editing = !!editingId;
    const fillBlank = (selector, value) => {
      const el = $(selector);
      if (el && !(editing && String(el.value).trim())) el.value = value || '';
    };
    fillBlank('#maName', p.label);
    fillBlank('#maBaseUrl', p.baseUrl);
    fillBlank('#maModels', (p.models || []).join('\n'));
    if (!editing) {
      $('#maApiKey').value = '';
      $('#maApiKey').placeholder = p.needKey ? '请输入该供应商的 API Key' : '该供应商无需 API Key';
      $('#maEnabled').checked = true;
      $('#maDefault').checked = false;
      renderFetched([]);
    }
    if (note) note.textContent = p.note || '';
    msg(editing
      ? `已按「${p.label}」补全空白字段；已保存字段与密钥保持不变`
      : `已选择「${p.label}」预设，请补充 API Key 后保存`);
  }

  async function loadPresets() {
    const sel = $('#maPreset');
    if (!sel) return;
    try {
      const data = await api('/api/admin/models/presets');
      presets = Array.isArray(data.presets) ? data.presets : [];
      presets.forEach((p) => {
        const opt = document.createElement('option');
        opt.value = p.key;
        opt.textContent = p.label;
        sel.appendChild(opt);
      });
      // 预设接口可能比列表慢；加载完成后补一次编辑态回显。
      if (currentProvider) syncPresetSelection(currentProvider);
    } catch { /* 预设加载失败不影响手动填写 */ }
  }

  function renderFetched(models) {
    const box = $('#maFetched');
    if (!box) return;
    const selected = new Set(modelsFromText());
    box.innerHTML = (models || []).map((m) => `<span class="ma-tag${selected.has(m) ? ' selected' : ''}" data-model="${esc(m)}">${esc(m)}</span>`).join('');
    box.querySelectorAll('[data-model]').forEach((chip) => chip.addEventListener('click', () => {
      const list = modelsFromText();
      const i = list.indexOf(chip.dataset.model);
      if (i >= 0) list.splice(i, 1); else list.push(chip.dataset.model);
      $('#maModels').value = list.join('\n');
      renderFetched([...box.querySelectorAll('[data-model]')].map((c) => c.dataset.model));
    }));
  }

  async function load() {
    const data = await api('/api/admin/models');
    providers = Array.isArray(data.providers) ? data.providers : [];
    const body = $('#maBody');
    if (!providers.length) { body.innerHTML = '<tr><td colspan="6">暂无模型供应商</td></tr>'; return; }
    body.innerHTML = providers.map((p, i) => `<tr>
      <td>${esc(p.name)}</td><td class="ma-url">${esc(p.baseUrl)}</td>
      <td>${(p.models || []).map((m) => `<span class="ma-tag">${esc(m)}</span>`).join('') || '—'}</td>
      <td>${(p.fetchedModels || []).length} 个</td>
      <td>${p.isDefault ? '<span class="ma-tag">默认</span>' : ''}${p.enabled ? '<span class="ma-tag">启用</span>' : '<span class="ma-tag gray">停用</span>'}<br><small>${esc(p.apiKey || '未配置密钥')}</small></td>
      <td><button class="btn" type="button" data-detail="${i}">详情</button>
        <button class="btn" type="button" data-edit="${i}">编辑</button>
        <button class="btn" type="button" data-refresh="${i}">拉取</button>
        <button class="btn danger" type="button" data-del="${i}">删除</button></td>
    </tr>`).join('');
    body.querySelectorAll('[data-detail]').forEach((b) => b.addEventListener('click', () => showDetail(providers[Number(b.dataset.detail)])));
    body.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => fill(providers[Number(b.dataset.edit)])));
    body.querySelectorAll('[data-refresh]').forEach((b) => b.addEventListener('click', () => refresh(Number(b.dataset.refresh))));
    body.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', () => remove(Number(b.dataset.del))));
  }

  function showDetail(p) {
    const box = $('#maDetailBox');
    if (!box) return;
    box.innerHTML = `
      <dt>名称</dt><dd>${esc(p.name)}</dd>
      <dt>Base URL</dt><dd>${esc(p.baseUrl)}</dd>
      <dt>API Key</dt><dd>${esc(p.apiKey || '未配置')}</dd>
      <dt>项目使用模型</dt><dd>${esc((p.models || []).join('、') || '未配置')}</dd>
      <dt>官方可选（${(p.fetchedModels || []).length}）</dt><dd>${esc((p.fetchedModels || []).join('、') || '未拉取')}</dd>
      <dt>状态</dt><dd>${p.isDefault ? '默认 · ' : ''}${p.enabled ? '启用' : '停用'}</dd>
      <dt>更新时间</dt><dd>${esc(p.updatedAt || '—')}</dd>`;
    $('#maDetailModal')?.classList.remove('hidden');
  }

  async function save() {
    const body = payload();
    if (!body.name || !body.baseUrl) { msg('名称与 Base URL 必填', true); return; }
    // 无密钥的远程供应商必须拦下并提示，不允许静默落库（落库后智能体调用必兜底）。
    const loopback = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//i.test(body.baseUrl);
    const typedKey = $('#maApiKey').value.trim();
    const hasStoredKey = Boolean(currentProvider?.apiKeySet);
    if (!loopback && !typedKey && (!editingId || !hasStoredKey)) {
      msg('远程供应商必须填写 API Key 才能保存（本机 127.0.0.1 服务可留空）', true);
      return;
    }
    if (editingId) body.id = editingId;
    try {
      await api('/api/admin/models', { method: 'POST', body: JSON.stringify(body) });
      msg('模型配置已保存');
      reset();
      await load();
    } catch (err) { msg(err.message, true); }
  }
  async function refresh(index) {
    const p = providers[index];
    const body = p ? { id: p.id } : payload();
    msg(`正在拉取 ${p ? p.name : '当前表单'} 的模型列表…`);
    try {
      const data = await api('/api/admin/models/refresh', {
        method: 'POST', body: JSON.stringify(body),
      });
      const models = data.models || [];
      renderFetched(models);
      if (p) renderFetched(models);
      msg(`已拉取 ${models.length} 个官方模型，点击标签可加入使用范围`);
      await load();
    } catch (err) { msg(err.message, true); }
  }
  async function test() {
    const body = payload();
    if (editingId) body.id = editingId;
    msg('正在测试连通性…');
    try {
      const data = await api('/api/admin/models/test', { method: 'POST', body: JSON.stringify(body) });
      msg(data.ok ? '连通性测试通过' : `测试失败：${data.detail || data.message || data.status}`, !data.ok);
    } catch (err) { msg(err.message, true); }
  }
  async function remove(index) {
    const p = providers[index];
    if (!p || !window.confirm(`确认删除模型供应商「${p.name}」？`)) return;
    try {
      await api(`/api/admin/models?id=${encodeURIComponent(p.id)}`, { method: 'DELETE' });
      if (editingId === p.id) reset();
      msg('已删除');
      await load();
    } catch (err) { msg(err.message, true); }
  }

  $('#maPreset')?.addEventListener('change', (e) => applyPreset(e.target.value));
  $('#maSave')?.addEventListener('click', () => { save(); });
  $('#maReset')?.addEventListener('click', () => { reset(); msg(''); });
  $('#maRefresh')?.addEventListener('click', () => { refresh(providers.findIndex((p) => p.id === editingId)); });
  $('#maTest')?.addEventListener('click', () => { test(); });
  $('#maDetailClose')?.addEventListener('click', () => $('#maDetailModal')?.classList.add('hidden'));

  window.Theme?.apply?.('light', { persist: false });
  loadPresets().catch(() => {});
  load().catch((err) => msg(err.message, true));
})();
