'use strict';

/** 智能体管理页（仅管理员）：智能体 / 技能 / MCP 服务 的增删改查。 */
(function () {
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
  const msg = (text, bad = false) => {
    const box = $('#aaMsg');
    if (!box) return;
    box.textContent = text || '';
    box.style.color = bad ? 'var(--danger)' : 'var(--text)';
  };
  const DEFAULT_MODEL = 'glm-5.3-flash';
  const KNOWN_COMMANDS = ['node', 'python', 'npx', 'uvx', 'custom'];

  function setChoosable(selectId, customId, value, known) {
    const sel = $(selectId), custom = $(customId);
    if (!sel) return;
    if (value && !known.includes(value)) {
      if (![...sel.options].some((o) => o.value === value)) sel.add(new Option(value, value));
      sel.value = value;
    } else sel.value = value || known[0];
    if (custom) {
      custom.classList.toggle('hidden', sel.value !== 'custom');
      if (sel.value === 'custom') custom.value = value || '';
    }
  }
  function readChoosable(selectId, customId) {
    const sel = $(selectId);
    return sel?.value === 'custom' ? ($(customId)?.value.trim() || '') : (sel?.value || '');
  }
  function linesToArray(raw) {
    const text = String(raw || '').trim();
    if (!text) return [];
    if (text.startsWith('[')) return parseJsonArray(text);
    return text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  }
  function linesToObject(raw) {
    const text = String(raw || '').trim();
    if (!text) return {};
    if (text.startsWith('{')) return parseJsonObject(text);
    const out = {};
    for (const line of text.split(/\r?\n/)) {
      const i = line.indexOf('=');
      if (i < 1) throw new Error(`环境变量格式错误：${line}（应为 KEY=VALUE）`);
      out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    return out;
  }
  function showAvatar(url) {
    const img = $('#aaAgentAvatarPreview');
    if (!img) return;
    img.hidden = !url;
    img.src = url || '';
  }
  async function uploadAvatar(file) {
    if (!file) return;
    if (!editingAgentId) { msg('请先从列表点击「编辑」选中智能体，再上传头像', true); return; }
    if (file.size > 5 * 1024 * 1024) { msg('图片不能超过 5MB', true); return; }
    msg('正在上传头像…');
    const res = await fetch(`/api/admin/agents/avatar?agentId=${encodeURIComponent(editingAgentId)}`, {
      method: 'POST', headers: { 'Content-Type': file.type || 'image/png' }, body: file,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error || '头像上传失败');
    $('#aaAgentAvatar').value = data.url;
    showAvatar(data.url);
    await loadAgents();
    msg('头像已上传，记得点击「保存」');
  }
  function arrayToLines(arr) { return (Array.isArray(arr) ? arr : []).join('\n'); }
  function objectToLines(obj) {
    return obj && typeof obj === 'object' && !Array.isArray(obj)
      ? Object.entries(obj).map(([k, v]) => `${k}=${v}`).join('\n') : '';
  }

  let editingAgentId = null;
  let editingSkillId = null;
  let editingMcpId = null;
  let agents = [];
  let skills = [];
  let mcpServers = [];
  let discoveredTools = [];
  const mcpToolsMap = new Map();

  async function api(path, options = {}) {
    let res;
    try {
      res = await fetch(path, {
        ...options,
        headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      });
    } catch {
      throw new Error('网络请求失败，请稍后重试');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 404 || res.status === 501) throw new Error('该接口尚未部署');
      throw new Error(data.message || data.error || '操作失败');
    }
    return data;
  }

  function parseCsv(str) {
    return String(str || '').split(',').map((s) => s.trim()).filter(Boolean);
  }

  function parseJsonArray(raw) {
    const text = String(raw || '').trim();
    if (!text) return [];
    let val;
    try { val = JSON.parse(text); } catch { throw new Error('参数必须是合法的 JSON 数组，例如 ["-y", "server-name"]'); }
    if (!Array.isArray(val)) throw new Error('参数必须是 JSON 数组');
    return val;
  }

  function parseJsonObject(raw) {
    const text = String(raw || '').trim();
    if (!text) return {};
    let val;
    try { val = JSON.parse(text); } catch { throw new Error('环境变量必须是合法的 JSON 对象，例如 {"KEY": "value"}'); }
    if (!val || typeof val !== 'object' || Array.isArray(val)) throw new Error('环境变量必须是 JSON 对象');
    return val;
  }

  function toolNames(tools) {
    if (!Array.isArray(tools)) return [];
    return tools.map((t) => (typeof t === 'string' ? t : (t && t.name))).filter(Boolean);
  }

  // ---------- P21：智能体记忆（按用户 + 智能体隔离） ----------
  let memLoaded = false;
  let memUsers = [];
  function memSelection() {
    return {
      userId: $('#aaMemUser')?.value || '',
      agentUserId: $('#aaMemAgent')?.value || '',
    };
  }
  async function loadMemOptions() {
    const [usersRes, agentsRes] = await Promise.all([
      api('/api/admin/memories/users'),
      api('/api/admin/agents'),
    ]);
    const userSel = $('#aaMemUser'), agentSel = $('#aaMemAgent');
    if (userSel) {
      const cur = userSel.value;
    memUsers = usersRes.users || [];
    const users = memUsers;
    userSel.innerHTML = '<option value="">— 全部用户 —</option>'
        + users.map((u) => {
          const type = Number(u.accountType) || 1;
          const tag = type === 2 ? '系统' : type === 4 ? '网关' : '';
          return `<option value="${Number(u.id)}">${esc(u.name || u.phone || u.email || ('用户' + u.id))}（#${Number(u.id)}${tag ? ' · ' + tag : ''}）</option>`;
        }).join('');
      userSel.value = cur;
    }
    if (agentSel) {
      const cur = agentSel.value;
      agentSel.innerHTML = '<option value="">— 选择智能体 —</option>'
        + (agentsRes.agents || []).map((a) => `<option value="${Number(a.userId)}">${esc(a.name || ('智能体' + a.userId))}（#${Number(a.userId)}）</option>`).join('');
      agentSel.value = cur;
    }
  }
  async function loadMemories() {
    const box = $('#aaMemList');
    if (!box) return;
    const { userId, agentUserId } = memSelection();
    if (!agentUserId) {
      box.innerHTML = '<p class="hint">请先选择智能体；用户可留空表示查看该智能体的全部用户记忆。</p>';
      return;
    }
    const params = [`agentUserId=${encodeURIComponent(agentUserId)}`];
    if (userId) params.push(`userId=${encodeURIComponent(userId)}`);
    const data = await api(`/api/admin/memories?${params.join('&')}`);
    const rows = data.memories || [];
    const userLabel = (id) => {
      const u = memUsers.find((x) => Number(x.id) === Number(id));
      return u ? (u.name || u.phone || u.email || `用户${u.id}`) : `用户${id}`;
    };
    box.innerHTML = rows.length
      ? rows.map((m) => `<div class="aa-mem-row">
        ${userId ? '' : `<span class="aa-mem-user">${esc(userLabel(m.userId))}（#${Number(m.userId)}）</span>`}
        <span class="aa-mem-text">${esc(m.content)}</span>
        <span class="aa-mem-meta">${m.updatedAt ? new Date(m.updatedAt).toLocaleDateString('zh-CN') : ''}</span>
        <button class="aa-btn ghost aa-mem-edit" type="button" data-id="${Number(m.id)}">编辑</button>
        <button class="aa-btn ghost aa-mem-del" type="button" data-id="${Number(m.id)}">删除</button>
      </div>`).join('')
      : '<p class="hint">该用户对此智能体暂无记忆。</p>';
    box.querySelectorAll('.aa-mem-edit').forEach((b) => b.addEventListener('click', () => {
      const row = rows.find((m) => Number(m.id) === Number(b.dataset.id));
      if (!row) return;
      const input = $('#aaMemContent');
      if (input) { input.value = row.content; input.dataset.editId = String(row.id); input.focus(); }
      $('#aaMemAdd').textContent = '保存修改';
    }));
    box.querySelectorAll('.aa-mem-del').forEach((b) => b.addEventListener('click', async () => {
      if (!window.confirm('确认删除这条记忆？')) return;
      try {
        const sel = memSelection();
        await api('/api/admin/memories/delete', { method: 'POST', body: JSON.stringify({ id: Number(b.dataset.id), ...sel }) });
        msg('已删除记忆', true);
        await loadMemories();
      } catch (err) { msg(err.message, true); }
    }));
  }
  async function bindMemories() {
    $('#aaMemUser')?.addEventListener('change', () => loadMemories());
    $('#aaMemAgent')?.addEventListener('change', () => loadMemories());
    $('#aaMemRefresh')?.addEventListener('click', () => { void loadMemories(); });
    $('#aaMemAdd')?.addEventListener('click', async () => {
      const input = $('#aaMemContent');
      const content = input?.value?.trim();
      const sel = memSelection();
      if (!sel.userId || !sel.agentUserId) { msg('请先选择用户与智能体', true); return; }
      if (!content) { msg('请输入记忆内容', true); return; }
      try {
        const editId = input.dataset.editId;
        if (editId) {
          await api('/api/admin/memories/update', { method: 'POST', body: JSON.stringify({ id: Number(editId), content, ...sel }) });
          delete input.dataset.editId;
          $('#aaMemAdd').textContent = '新增记忆';
          msg('已更新记忆', true);
        } else {
          await api('/api/admin/memories', { method: 'POST', body: JSON.stringify({ ...sel, content }) });
          msg('已新增记忆', true);
        }
        input.value = '';
        await loadMemories();
      } catch (err) { msg(err.message, true); }
    });
  }

  /**
   * 知识库/模型配置是控制台的页内分区：复用独立管理页的标记与脚本，
   * 不跳转、不 iframe。同一分区只装载一次，切换标签只是显示/隐藏。
   */
  const EMBEDDED_PANELS = {
    knowledge: { url: '/knowledge-admin.html', script: '/knowledge-admin-ui.js', selector: '.ka-wrap', styleId: 'aa-ka-style', host: '#aaKnowledgeHost' },
    models: { url: '/model-admin.html', script: '/model-admin-ui.js', selector: '.ma-wrap', styleId: 'aa-ma-style', host: '#aaModelsHost' },
  };
  const panelLoads = new Map();
  function loadEmbeddedPanel(tab) {
    const cfg = EMBEDDED_PANELS[tab];
    if (!cfg) return Promise.resolve();
    if (panelLoads.has(tab)) return panelLoads.get(tab);
    const task = (async () => {
      const res = await fetch(cfg.url, { credentials: 'same-origin' });
      if (!res.ok) throw new Error(`分区加载失败（HTTP ${res.status}）`);
      const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
      if (!document.getElementById(cfg.styleId)) {
        const style = document.createElement('style');
        style.id = cfg.styleId;
        style.textContent = Array.from(doc.querySelectorAll('style')).map((s) => s.textContent).join('\n');
        document.head.appendChild(style);
      }
      const wrap = doc.querySelector(cfg.selector);
      if (!wrap) throw new Error('分区标记缺失，请刷新后重试');
      wrap.querySelectorAll('[data-from-agents], #kaBack, #maBack, .ka-badge, .ma-badge').forEach((el) => el.remove());
      const host = $(cfg.host);
      host.replaceChildren(document.importNode(wrap, true));
      await new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = cfg.script;
        script.onload = resolve;
        script.onerror = () => reject(new Error('分区脚本加载失败'));
        document.head.appendChild(script);
      });
    })().catch((err) => {
      panelLoads.delete(tab);
      const host = $(cfg.host);
      if (host) host.innerHTML = `<p class="hint">加载失败：${esc(err.message)}</p>`;
      throw err;
    });
    panelLoads.set(tab, task);
    return task;
  }

  async function switchTab(tab) {
    msg('');
    document.querySelectorAll('.aa-tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    document.querySelectorAll('.aa-panel').forEach((p) => p.classList.toggle('hidden', p.dataset.panel !== tab));
    if (tab === 'memories' && !memLoaded) {
      memLoaded = true;
      void loadMemOptions().then(() => loadMemories()).catch((err) => msg(err.message, true));
    }
    if (EMBEDDED_PANELS[tab]) {
      try { await loadEmbeddedPanel(tab); } catch (err) { msg(err.message, true); }
    }
  }

  function renderDiscoveredTools() {
    discoveredTools = [];
    const seen = new Set();
    mcpServers.forEach((s) => {
      toolNames(s.tools).forEach((name) => {
        if (!seen.has(name)) {
          seen.add(name);
          const raw = (Array.isArray(s.tools) ? s.tools : []).find((t) => (typeof t === 'string' ? t : (t && t.name)) === name);
          discoveredTools.push({ name, description: (raw && raw.description) || '' });
        }
      });
    });
    const box = $('#aaAgentToolsDiscovered');
    if (!box) return;
    if (!discoveredTools.some((t) => t.name === 'knowledge.search')) {
      discoveredTools.push({ name: 'knowledge.search', description: '内置：检索 AnythingLLM 知识库（需已配置）' });
    }
    if (!discoveredTools.some((t) => t.name === 'memory.write')) {
      discoveredTools.push({ name: 'memory.write', description: '内置：AI 主动维护当前用户的长期记忆（增/改/删/查）' });
    }
    box.innerHTML = discoveredTools.map((t) => (
      `<label title="${esc(t.description || t.name)}"><input type="checkbox" class="aa-tool-cb" value="${esc(t.name)}"> ${esc(t.name)}</label>`
    )).join('') + '<span style="font-size:12px;color:var(--muted)">未发现的工具可在下方手动填写</span>';
  }

  // ---------- 智能体 ----------
  async function loadModels() {
    const sel = $('#aaAgentModel');
    if (!sel) return;
    try {
      const data = await api('/api/admin/agents/models');
      const models = Array.isArray(data.models) ? data.models : [];
      if (!models.length) return;
      const cur = sel.value;
      sel.innerHTML = models.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join('');
      sel.add(new Option('自定义…', 'custom'));
      sel.value = models.includes(cur) ? cur : models[0];
      $('#aaAgentModelCustom')?.classList.add('hidden');
    } catch { /* 接口失败时保留内置默认值 */ }
  }

  async function loadAgents() {
    const data = await api('/api/admin/agents');
    agents = Array.isArray(data.agents) ? data.agents : [];
    renderAgents();
  }

  function renderAgents() {
    const body = $('#aaAgentBody');
    if (!body) return;
    if (!agents.length) { body.innerHTML = '<tr><td colspan="6">暂无智能体</td></tr>'; return; }
    body.innerHTML = agents.map((a, i) => {
      const toolsText = toolNames(a.tools).join('、') || '—';
      return `<tr>
        <td>${esc(a.name || '—')}</td>
        <td class="aa-ellipsis" title="${esc(a.description || '')}">${esc(a.description || '—')}</td>
        <td>${esc(a.model || '—')}</td>
        <td class="aa-ellipsis" title="${esc(toolsText)}">${esc(toolsText)}</td>
        <td>${a.enabled !== false ? '<span class="aa-tag">启用</span>' : '<span class="aa-tag gray">停用</span>'}</td>
        <td class="aa-ops">
          <button class="aa-btn ghost" type="button" data-agent-edit="${i}">编辑</button>
          <button class="aa-btn ghost" type="button" data-agent-toggle="${i}">${a.enabled !== false ? '停用' : '启用'}</button>
          <button class="aa-btn danger" type="button" data-agent-del="${i}">删除</button>
        </td>
      </tr>`;
    }).join('');
    body.querySelectorAll('[data-agent-edit]').forEach((b) => b.addEventListener('click', () => fillAgentForm(Number(b.dataset.agentEdit))));
    body.querySelectorAll('[data-agent-toggle]').forEach((b) => b.addEventListener('click', () => {
      toggleAgent(Number(b.dataset.agentToggle)).catch((e) => msg(e.message, true));
    }));
    body.querySelectorAll('[data-agent-del]').forEach((b) => b.addEventListener('click', () => {
      deleteAgent(Number(b.dataset.agentDel)).catch((e) => msg(e.message, true));
    }));
  }

  function fillAgentForm(index) {
    const a = agents[index];
    if (!a) return;
    editingAgentId = a.id;
    $('#aaAgentName').value = a.name || '';
    setChoosable('#aaAgentModel', '#aaAgentModelCustom', a.model || DEFAULT_MODEL,
      [...document.querySelectorAll('#aaAgentModel option')].map((o) => o.value).filter((v) => v !== 'custom'));
    $('#aaAgentDesc').value = a.description || '';
    $('#aaAgentTemp').value = a.temperature ?? 0.7;
    $('#aaAgentTempVal').textContent = $('#aaAgentTemp').value;
    $('#aaAgentMaxTokens').value = a.maxTokens ?? '';
    $('#aaAgentMemMax').value = a.memoryRules?.maxCount ?? 100;
    $('#aaAgentAvatar').value = a.avatarUrl || '';
    showAvatar(a.avatarUrl || '');
    $('#aaAgentWelcome').value = a.welcomeMessage || '';
    $('#aaAgentPrompt').value = a.systemPrompt || '';
    $('#aaAgentEnabled').checked = a.enabled !== false;
    const tools = toolNames(a.tools);
    const discovered = new Set(discoveredTools.map((t) => t.name));
    document.querySelectorAll('#aaAgentToolsDiscovered .aa-tool-cb').forEach((cb) => {
      cb.checked = discovered.has(cb.value) && tools.includes(cb.value);
    });
    $('#aaAgentTools').value = tools.filter((t) => !discovered.has(t)).join(', ');
    msg(`正在编辑：${a.name || a.id}`);
    $('#aaAgentFormCard')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function resetAgentForm() {
    editingAgentId = null;
    ['#aaAgentName', '#aaAgentDesc', '#aaAgentAvatar', '#aaAgentWelcome', '#aaAgentPrompt', '#aaAgentTools'].forEach((s) => { $(s).value = ''; });
    setChoosable('#aaAgentModel', '#aaAgentModelCustom', DEFAULT_MODEL,
      [...document.querySelectorAll('#aaAgentModel option')].map((o) => o.value).filter((v) => v !== 'custom'));
    $('#aaAgentTemp').value = '0.7';
    $('#aaAgentTempVal').textContent = '0.7';
    showAvatar('');
    $('#aaAgentMaxTokens').value = '4096';
    $('#aaAgentMemMax').value = '100';
    $('#aaAgentEnabled').checked = true;
    document.querySelectorAll('#aaAgentToolsDiscovered .aa-tool-cb').forEach((cb) => { cb.checked = false; });
  }

  async function saveAgent() {
    const name = $('#aaAgentName').value.trim();
    if (!name) { msg('名称必填', true); return; }
    const manual = parseCsv($('#aaAgentTools').value);
    const checked = Array.from(document.querySelectorAll('#aaAgentToolsDiscovered .aa-tool-cb:checked')).map((cb) => cb.value);
    const body = {
      name,
      description: $('#aaAgentDesc').value.trim(),
      avatarUrl: $('#aaAgentAvatar').value.trim(),
      systemPrompt: $('#aaAgentPrompt').value,
      model: readChoosable('#aaAgentModel', '#aaAgentModelCustom') || DEFAULT_MODEL,
      temperature: Number($('#aaAgentTemp').value) || 0,
      maxTokens: Number($('#aaAgentMaxTokens').value) || 0,
      tools: Array.from(new Set([...manual, ...checked])),
      welcomeMessage: $('#aaAgentWelcome').value.trim(),
      memoryRules: {
        maxCount: Math.max(1, Math.min(1000, Number($('#aaAgentMemMax').value) || 100)),
      },
      enabled: $('#aaAgentEnabled').checked,
    };
    if (editingAgentId != null) body.id = editingAgentId;
    try {
      await api('/api/admin/agents', { method: 'POST', body: JSON.stringify(body) });
      msg(editingAgentId != null ? '智能体已更新' : '智能体已创建');
      resetAgentForm();
      await loadAgents();
    } catch (err) { msg(err.message, true); }
  }

  async function toggleAgent(index) {
    const a = agents[index];
    if (!a) return;
    const body = {
      id: a.id,
      name: a.name || '',
      description: a.description || '',
      avatarUrl: a.avatarUrl || '',
      systemPrompt: a.systemPrompt || '',
      // P32：启停操作必须保留该智能体自身的模型，不得被表单里残留的选择覆盖。
      model: a.model || DEFAULT_MODEL,
      temperature: a.temperature ?? 0,
      maxTokens: a.maxTokens ?? 0,
      tools: toolNames(a.tools),
      welcomeMessage: a.welcomeMessage || '',
      enabled: a.enabled === false,
    };
    await api('/api/admin/agents', { method: 'POST', body: JSON.stringify(body) });
    msg(`已${body.enabled ? '启用' : '停用'}：${a.name || a.id}`);
    if (String(editingAgentId) === String(a.id)) {
      $('#aaAgentEnabled').checked = body.enabled;
    }
    await loadAgents();
  }

  async function deleteAgent(index) {
    const a = agents[index];
    if (!a) return;
    const label = a.name || a.id;
    const ok = window.confirm(
      `确认删除智能体「${label}」？\n\n默认操作为「停用」（数据保留，之后可重新启用）。\n点击「确定」继续选择删除方式。`
    );
    if (!ok) return;
    const hard = window.confirm(
      '是否永久删除（硬删除）？\n\n硬删除会保留历史消息但无法恢复账号。\n\n「确定」= 硬删除（不可恢复）\n「取消」= 仅停用（可恢复）'
    );
    await api(`/api/admin/agents?id=${encodeURIComponent(a.id)}${hard ? '&hard=1' : ''}`, { method: 'DELETE' });
    msg(`已${hard ? '硬删除' : '停用'}：${label}`);
    if (String(editingAgentId) === String(a.id)) resetAgentForm();
    await loadAgents();
  }

  // ---------- 技能 ----------
  async function loadSkills() {
    const data = await api('/api/admin/skills');
    skills = Array.isArray(data.skills) ? data.skills : [];
    renderSkills();
  }

  function renderSkills() {
    const body = $('#aaSkillBody');
    if (!body) return;
    if (!skills.length) { body.innerHTML = '<tr><td colspan="4">暂无技能</td></tr>'; return; }
    body.innerHTML = skills.map((s, i) => `<tr>
      <td>${esc(s.name || '—')}</td>
      <td class="aa-ellipsis" title="${esc(s.description || '')}">${esc(s.description || '—')}</td>
      <td>${s.enabled !== false ? '<span class="aa-tag">启用</span>' : '<span class="aa-tag gray">停用</span>'}</td>
      <td class="aa-ops">
        <button class="aa-btn ghost" type="button" data-skill-edit="${i}">编辑</button>
        <button class="aa-btn danger" type="button" data-skill-del="${i}">删除</button>
      </td>
    </tr>`).join('');
    body.querySelectorAll('[data-skill-edit]').forEach((b) => b.addEventListener('click', () => fillSkillForm(Number(b.dataset.skillEdit))));
    body.querySelectorAll('[data-skill-del]').forEach((b) => b.addEventListener('click', () => {
      deleteSkill(Number(b.dataset.skillDel)).catch((e) => msg(e.message, true));
    }));
  }

  function fillSkillForm(index) {
    const s = skills[index];
    if (!s) return;
    editingSkillId = s.id;
    $('#aaSkillName').value = s.name || '';
    $('#aaSkillDesc').value = s.description || '';
    $('#aaSkillContent').value = s.content || '';
    $('#aaSkillEnabled').checked = s.enabled !== false;
    msg(`正在编辑：${s.name || s.id}`);
    $('#aaSkillFormCard')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function resetSkillForm() {
    editingSkillId = null;
    ['#aaSkillName', '#aaSkillDesc', '#aaSkillContent'].forEach((s) => { $(s).value = ''; });
    $('#aaSkillEnabled').checked = true;
  }

  async function saveSkill() {
    const name = $('#aaSkillName').value.trim();
    if (!name) { msg('名称必填', true); return; }
    const body = {
      name,
      description: $('#aaSkillDesc').value.trim(),
      content: $('#aaSkillContent').value,
      enabled: $('#aaSkillEnabled').checked,
    };
    if (editingSkillId != null) body.id = editingSkillId;
    try {
      await api('/api/admin/skills', { method: 'POST', body: JSON.stringify(body) });
      msg(editingSkillId != null ? '技能已更新' : '技能已创建');
      resetSkillForm();
      await loadSkills();
    } catch (err) { msg(err.message, true); }
  }

  async function deleteSkill(index) {
    const s = skills[index];
    if (!s) return;
    if (!window.confirm(`确认删除技能「${s.name || s.id}」？该操作不可恢复。`)) return;
    try {
      await api(`/api/admin/skills?id=${encodeURIComponent(s.id)}`, { method: 'DELETE' });
      msg('技能已删除');
      if (String(editingSkillId) === String(s.id)) resetSkillForm();
      await loadSkills();
    } catch (err) { msg(err.message, true); }
  }

  // ---------- MCP 服务 ----------
  async function loadMcp() {
    const data = await api('/api/admin/mcp');
    mcpServers = Array.isArray(data.servers) ? data.servers : [];
    mcpToolsMap.clear();
    mcpServers.forEach((s) => mcpToolsMap.set(String(s.id), Array.isArray(s.tools) ? s.tools : []));
    renderMcp();
  }

  function renderMcp() {
    const body = $('#aaMcpBody');
    if (!body) return;
    if (!mcpServers.length) { body.innerHTML = '<tr><td colspan="6">暂无 MCP 服务</td></tr>'; return; }
    body.innerHTML = mcpServers.map((s, i) => {
      const argsText = Array.isArray(s.args) ? s.args.join(' ') : String(s.args || '');
      const count = toolNames(s.tools).length;
      const tools = mcpToolsMap.get(String(s.id)) || [];
      let detail = '';
      if (mcpToolsMap.has(String(s.id))) {
        const content = tools.length
          ? tools.map((t) => {
            const name = typeof t === 'string' ? t : (t && t.name);
            const desc = (t && t.description) || '';
            return `<span class="aa-tag" title="${esc(desc)}">${esc(name || '未命名工具')}</span>`;
          }).join('')
          : '<span style="color:var(--muted)">未发现工具</span>';
        detail = `<tr class="aa-detail-row"><td colspan="6"><div class="aa-tools">${content}</div></td></tr>`;
      }
      return `<tr>
        <td>${esc(s.name || '—')}</td>
        <td>${esc(s.command || '—')}</td>
        <td class="aa-ellipsis" title="${esc(argsText)}">${esc(argsText || '—')}</td>
        <td>${s.enabled !== false ? '<span class="aa-tag">启用</span>' : '<span class="aa-tag gray">停用</span>'}</td>
        <td>${count}</td>
        <td class="aa-ops">
          <button class="aa-btn ghost" type="button" data-mcp-edit="${i}">编辑</button>
          <button class="aa-btn ghost" type="button" data-mcp-install="${i}">安装依赖</button>
          <button class="aa-btn ghost" type="button" data-mcp-refresh="${i}">刷新工具</button>
          <button class="aa-btn danger" type="button" data-mcp-del="${i}">删除</button>
        </td>
      </tr>${detail}`;
    }).join('');
    body.querySelectorAll('[data-mcp-edit]').forEach((b) => b.addEventListener('click', () => fillMcpForm(Number(b.dataset.mcpEdit))));
    body.querySelectorAll('[data-mcp-install]').forEach((b) => b.addEventListener('click', () => {
      editingMcpId = mcpServers[Number(b.dataset.mcpInstall)]?.id ?? null;
      installMcp().catch((e) => msg(e.message, true));
    }));
    body.querySelectorAll('[data-mcp-refresh]').forEach((b) => b.addEventListener('click', () => {
      refreshMcp(Number(b.dataset.mcpRefresh)).catch((e) => msg(e.message, true));
    }));
    body.querySelectorAll('[data-mcp-del]').forEach((b) => b.addEventListener('click', () => {
      deleteMcp(Number(b.dataset.mcpDel)).catch((e) => msg(e.message, true));
    }));
  }

  function fillMcpForm(index) {
    const s = mcpServers[index];
    if (!s) return;
    editingMcpId = s.id;
    $('#aaMcpName').value = s.name || '';
    setChoosable('#aaMcpCommand', '#aaMcpCommandCustom', s.command || 'node', KNOWN_COMMANDS);
    $('#aaMcpArgs').value = arrayToLines(s.args);
    $('#aaMcpCwd').value = s.cwd || '';
    $('#aaMcpEnv').value = objectToLines(s.env);
    $('#aaMcpEnabled').checked = s.enabled !== false;
    msg(`正在编辑：${s.name || s.id}`);
    $('#aaMcpFormCard')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function resetMcpForm() {
    editingMcpId = null;
    ['#aaMcpName', '#aaMcpCwd'].forEach((s) => { $(s).value = ''; });
    setChoosable('#aaMcpCommand', '#aaMcpCommandCustom', 'node', KNOWN_COMMANDS);
    $('#aaMcpArgs').value = '';
    $('#aaMcpEnv').value = '';
    $('#aaMcpEnabled').checked = true;
  }

  async function saveMcp() {
    const name = $('#aaMcpName').value.trim();
    const command = readChoosable('#aaMcpCommand', '#aaMcpCommandCustom');
    if (!name || !command) { msg('名称与命令必填', true); return; }
    let args, env;
    try {
      args = linesToArray($('#aaMcpArgs').value);
      env = linesToObject($('#aaMcpEnv').value);
    } catch (err) { msg(err.message, true); return; }
    const body = {
      name,
      command,
      args,
      cwd: $('#aaMcpCwd').value.trim(),
      env,
      enabled: $('#aaMcpEnabled').checked,
    };
    if (editingMcpId != null) body.id = editingMcpId;
    try {
      const data = await api('/api/admin/mcp', { method: 'POST', body: JSON.stringify(body) });
      editingMcpId = data?.server?.id ?? body.id ?? null;
      if ($('#aaMcpAutoInstall')?.checked && editingMcpId) {
        await installMcp();
      } else {
        msg('MCP 服务已保存');
      }
      await loadMcp();
      renderDiscoveredTools();
    } catch (err) { msg(err.message, true); }
  }

  async function installMcp() {
    if (!editingMcpId) { msg('请先保存 MCP 服务，再安装依赖', true); return; }
    msg('正在安装依赖，请稍候（最多 2 分钟）…');
    try {
      const data = await api(`/api/admin/mcp/${encodeURIComponent(editingMcpId)}/install`, { method: 'POST' });
      msg(`依赖安装完成${data?.log ? `：${String(data.log).slice(-200)}` : ''}`);
    } catch (err) { msg(`安装失败：${err.message}`, true); }
  }

  async function refreshMcp(index) {
    const s = mcpServers[index];
    if (!s) return;
    msg(`正在刷新工具：${s.name || s.id}`);
    const data = await api(`/api/admin/mcp/${encodeURIComponent(s.id)}/refresh`, { method: 'POST' });
    const tools = Array.isArray(data.tools) ? data.tools : [];
    mcpToolsMap.set(String(s.id), tools);
    s.tools = tools;
    renderMcp();
    renderDiscoveredTools();
    msg(`已刷新工具：${tools.length} 个`);
  }

  async function deleteMcp(index) {
    const s = mcpServers[index];
    if (!s) return;
    if (!window.confirm(`确认删除 MCP 服务「${s.name || s.id}」？该操作不可恢复。`)) return;
    await api(`/api/admin/mcp?id=${encodeURIComponent(s.id)}`, { method: 'DELETE' });
    msg('MCP 服务已删除');
    if (String(editingMcpId) === String(s.id)) resetMcpForm();
    await loadMcp();
    renderDiscoveredTools();
  }

  function bind() {
    bindMemories();
    document.querySelectorAll('.aa-tab[data-tab]').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
    // 流程编排是 iframe 内的一次真实跳转：外层导航栈必须记一层，
    // 否则系统返回键/外层返回按钮会直接收起整个应用页（落到空白/应用中心）。
    document.querySelectorAll('.aa-tab[href="/flow-admin.html"]').forEach((a) => {
      a.addEventListener('click', () => {
        const nav = window.parent !== window ? window.parent.JingleiNavigation : null;
        if (nav?.enter) nav.enter('floweditor', { returnNav: 'apps' });
      });
    });
    $('#aaAgentSave')?.addEventListener('click', () => { saveAgent(); });
    $('#aaAgentTemp')?.addEventListener('input', (e) => { $('#aaAgentTempVal').textContent = e.target.value; });
    $('#aaAgentAvatarFile')?.addEventListener('change', (e) => {
      uploadAvatar(e.target.files?.[0]).catch((err) => msg(err.message, true));
      e.target.value = '';
    });
    $('#aaAgentAvatarClear')?.addEventListener('click', () => { $('#aaAgentAvatar').value = ''; showAvatar(''); });
    $('#aaAgentModel')?.addEventListener('change', (e) => {
      $('#aaAgentModelCustom')?.classList.toggle('hidden', e.target.value !== 'custom');
    });
    $('#aaMcpCommand')?.addEventListener('change', (e) => {
      $('#aaMcpCommandCustom')?.classList.toggle('hidden', e.target.value !== 'custom');
    });
    $('#aaAgentReset')?.addEventListener('click', () => { resetAgentForm(); msg(''); });
    $('#aaSkillSave')?.addEventListener('click', () => { saveSkill(); });
    $('#aaSkillReset')?.addEventListener('click', () => { resetSkillForm(); msg(''); });
    $('#aaMcpSave')?.addEventListener('click', () => { saveMcp(); });
    $('#aaMcpReset')?.addEventListener('click', () => { resetMcpForm(); msg(''); });
    $('#aaMcpInstall')?.addEventListener('click', () => { installMcp().catch((e) => msg(e.message, true)); });
    $('#aaLogout')?.addEventListener('click', () => window.jingleiChatAuth?.logout?.());
  }

  async function boot() {
    window.Theme?.apply?.('light', { persist: false });
    const auth = window.jingleiChatAuth;
    if (auth) {
      const result = await auth.bootstrap();
      if (!result.allowed) return;
    }
    if (new URLSearchParams(location.search).get('embed') === '1') {
      $('#aaLogout')?.remove();
      document.querySelector('.aa-footer')?.remove();
    }
    $('#appShell')?.classList.remove('hidden');
    bind();
    try {
      const cfg = await api('/api/duty/config');
      if (!cfg.admin) { msg('仅管理员可访问智能体管理', true); return; }
    } catch { /* 配置接口不可用时继续加载，接口自身会校验权限 */ }
    await loadModels();
    try { await loadMcp(); } catch (err) { msg(err.message, true); }
    renderDiscoveredTools();
    try { await loadAgents(); } catch (err) { msg(err.message, true); }
    try { await loadSkills(); } catch (err) { msg(err.message, true); }
  }

  boot();
})();
