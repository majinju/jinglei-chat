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

  async function load() {
    try {
      const data = await api('/api/admin/knowledge');
      if (!data.configured) {
        $('kaStatus').textContent = '知识库未配置（需设置 RAG_BASE_URL / RAG_API_KEY）';
        $('kaDocs').textContent = '—';
        return;
      }
      $('kaStatus').textContent = `已连接 · ${data.workspaces?.length || 0} 个工作区 · 当前：${data.workspace}`;
      const docs = data.documents || [];
      $('kaDocs').innerHTML = docs.length
        ? docs.map((d) => `<div class="ka-item">${esc(d.title || d.docId || '文档')}<small>${esc(d.published || '')} · ${Number(d.wordCount || 0)} 词</small></div>`).join('')
        : '暂无文档';
    } catch (err) {
      toast(err.message);
    }
  }

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  $('kaAdd')?.addEventListener('click', async () => {
    const text = $('kaText').value.trim();
    if (!text) { toast('请先填写正文内容'); return; }
    try {
      await api('/api/admin/knowledge/add', { title: $('kaTitle').value.trim() || '知识文档.md', text });
      $('kaText').value = '';
      toast('已加入知识库', true);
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
