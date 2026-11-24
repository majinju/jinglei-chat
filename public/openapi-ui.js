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
      box.innerHTML = '<table><thead><tr><th>服务标志</th><th>名称</th><th>模式</th><th>端点</th><th>本地优先</th><th>状态</th></tr></thead><tbody>' +
        services.map((s) => '<tr>' +
          '<td><code>' + esc(s.serviceKey) + '</code></td>' +
          '<td>' + esc(s.name) + '</td>' +
          '<td>' + esc(MODE_LABEL[s.mode] || s.mode) + '</td>' +
          '<td>' + (s.endpoint ? '<code>' + esc(s.endpoint) + '</code>' : '<span class="muted">—</span>') + '</td>' +
          '<td>' + (s.mode === 'relay' ? (s.preferLocal ? '<span class="ok">开</span>' : '<span class="muted">关</span>') : '<span class="muted">—</span>') + '</td>' +
          '<td>' + (s.enabled ? '<span class="ok">启用</span>' : '<span class="muted">停用</span>') + '</td>' +
          '</tr>').join('') + '</tbody></table>';
      fillProfileOptions(services);
    } catch (err) {
      box.textContent = '加载失败：' + (err.message || '未知错误');
    }
  }

  /** 直连接管信息：下拉里只放 direct 服务 */
  function fillProfileOptions(services) {
    const select = $('#profileService');
    if (!select) return;
    const direct = services.filter((s) => s.mode === 'direct');
    select.innerHTML = direct.length
      ? '<option value="">选择直连服务…</option>' + direct.map((s) => '<option value="' + esc(s.serviceKey) + '">' + esc(s.name) + '（' + esc(s.serviceKey) + '）</option>').join('')
      : '<option value="">暂无直连服务（请在服务注册表中选择 direct 模式）</option>';
  }

  async function generateProfile() {
    const key = $('#profileService')?.value;
    const out = $('#profileOut');
    if (!key || !out) { msg('请先选择一个直连服务', true); return; }
    msg('');
    try {
      const p = await api('/api/services/direct-profile?serviceKey=' + encodeURIComponent(key));
      // 只改服务端地址：接口路径、鉴权头、请求体与在本平台时完全一样
      const lines = [
        '# 网关 /opt/mygateway/.env（只改这两行；服务方发新密钥就一起改）',
        'DUTY_SERVER=' + p.serverUrl,
        'DUTY_GATEWAY_TOKEN=<服务方颁发的接入密钥>',
        'CS_SERVICE_KEY=' + p.serviceKey,
        '',
        '# 网关调用的接口（与在本平台时完全相同）：' + p.required[0].method + ' ' + p.serverUrl + p.required[0].path,
        '# 鉴权：x-api-key；请求体：{ account, flag, video }',
        '# 响应：{ ticket, expiresIn, webUrl }（webUrl 指向服务方自己的通话页，HTTPS）',
        '',
        '# 自检：',
        p.selfTest,
        '',
        '# 通话页嵌入要求：',
        ...p.pageRequirements.map((s) => '# - ' + s),
      ];
      out.textContent = lines.join('\n');
      out.classList.remove('hidden');
    } catch (err) {
      out.classList.add('hidden');
      msg('生成失败：' + (err.message || '未知错误'), true);
    }
  }

  $('#docLogout')?.addEventListener('click', async () => {
    try { await fetch('/api/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
    location.href = '/';
  });

  $('#profileGen')?.addEventListener('click', () => { generateProfile(); });
  $('#profileCopy')?.addEventListener('click', async () => {
    const text = $('#profileOut')?.textContent || '';
    if (!text) { msg('请先生成配置', true); return; }
    try {
      await navigator.clipboard.writeText(text);
      msg('已复制到剪贴板');
    } catch {
      msg('复制失败，请手动选中复制', true);
    }
  });

  (async function boot() {
    window.Theme?.init?.();
    try {
      const result = await window.jingleiChatAuth.bootstrap();
      if (!result.allowed) return; // 未登录：auth-ui 渲染登录卡
      $('#docShell')?.classList.remove('hidden');
      try { await loadServices(); } catch { /* 文档正常展示，服务列表失败不影响阅读 */ }
    } catch {
      $('#docShell')?.classList.add('hidden');
    }
  })();
})();
