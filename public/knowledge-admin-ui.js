'use strict';

(function () {
  const $ = (id) => document.getElementById(id);
  const msg = $('kaMsg');

  function toast(text, ok = false) {
    msg.textContent = text;
    msg.className = `ka-msg show ${ok ? 'ok' : 'err'}`;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => msg.classList.remove('show'), 4000);
  }

  async function api(path, body) {
    const res = await fetch(path, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      credentials: 'same-origin',
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 404 || res.status === 501) throw new Error('该接口尚未部署');
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error || `请求失败（${res.status}）`);
    return data;
  }

  let currentWorkspace = 'jinglei-kb';
  let editingDocId = '';

  function docIdOf(d) {
    return d.docId || d.id || d.name || d.filename || '';
  }

  async function load() {
    try {
      const data = await api('/api/admin/knowledge');
      if (!data.configured) {
        $('kaStatus').textContent = '知识库未配置（需设置 RAG_BASE_URL / RAG_API_KEY）';
        $('kaDocs').textContent = '—';
        return;
      }
      currentWorkspace = data.workspace || 'jinglei-kb';
      $('kaStatus').textContent = `已连接 · ${data.workspaces?.length || 0} 个工作区 · 当前：${currentWorkspace}`;
      const docs = data.documents || [];
      $('kaDocs').innerHTML = docs.length
        ? docs.map((d) => {
          const id = docIdOf(d);
          return `<div class="ka-item">
            <span class="ka-item-main">${esc(d.title || id || '文档')}<small>${esc(d.published || '')} · ${Number(d.wordCount || 0)} 词</small></span>
            <span class="ka-item-actions">
              <button class="btn btn-ghost btn-sm" type="button" data-ka-edit="${esc(id)}" data-title="${esc(d.title || '')}">编辑</button>
              <button class="btn btn-ghost btn-sm" type="button" data-ka-del="${esc(id)}">删除</button>
            </span>
          </div>`;
        }).join('')
        : '暂无文档';
      $('kaDocs').querySelectorAll('[data-ka-edit]').forEach((b) => b.addEventListener('click', () => {
        editingDocId = b.dataset.kaEdit;
        $('kaTitle').value = b.dataset.title || '知识文档.md';
        $('kaAdd').textContent = '保存修改';
        $('kaText').focus();
        toast('已载入标题，请输入新正文后点「保存修改」', true);
      }));
      $('kaDocs').querySelectorAll('[data-ka-del]').forEach((b) => b.addEventListener('click', async () => {
        if (!window.confirm('确认从知识库删除该文档？')) return;
        try {
          await api('/api/admin/knowledge/delete', { docId: b.dataset.kaDel, workspace: currentWorkspace });
          toast('已删除', true);
          if (editingDocId === b.dataset.kaDel) resetEditor();
          await load();
        } catch (err) { toast(err.message); }
      }));
    } catch (err) {
      toast(err.message);
    }
  }

  function resetEditor() {
    editingDocId = '';
    $('kaTitle').value = '知识文档.md';
    $('kaText').value = '';
    $('kaAdd').textContent = '加入知识库';
  }

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  $('kaAdd')?.addEventListener('click', async () => {
    const text = $('kaText').value.trim();
    if (!text) { toast('请先填写正文内容'); return; }
    const title = $('kaTitle').value.trim() || '知识文档.md';
    try {
      if (editingDocId) {
        await api('/api/admin/knowledge/update', { docId: editingDocId, title, text, workspace: currentWorkspace });
        toast('已更新文档', true);
      } else {
        await api('/api/admin/knowledge/add', { title, text });
        toast('已加入知识库', true);
      }
      resetEditor();
      await load();
    } catch (err) { toast(err.message); }
  });

  $('kaAsk')?.addEventListener('click', async () => {
    const query = $('kaQuery').value.trim();
    if (!query) { toast('请输入问题'); return; }
    $('kaAnswer').innerHTML = '检索中…';
    try {
      const data = await api('/api/admin/knowledge/query', { query });
      const srcs = (data.sources || []).map((s) => esc(s.title || s.name || s.url || '')).filter(Boolean);
      $('kaAnswer').innerHTML = `<div class="ka-answer">${esc(data.answer || '（无答案）')}</div>`
        + (srcs.length ? `<div class="ka-src">来源：${srcs.join('、')}</div>` : '');
    } catch (err) { $('kaAnswer').innerHTML = ''; toast(err.message); }
  });

  load();
})();
