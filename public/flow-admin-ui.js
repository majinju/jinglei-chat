'use strict';

/**
 * 管理员流程编排页：纯前端拖拽，节点/边以 JSON 存库，执行端由 flow-engine 编译成 LangGraph。
 * 不依赖第三方拖拽库；只操作本页自己的 DOM。
 */
(function () {
  const $ = (id) => document.getElementById(id);
  const canvas = $('canvas');
  const svg = $('links');
  const state = { flowId: null, nodes: [], edges: [], selected: null, linkSource: null, flows: [] };

  const LABELS = {
    start: '开始', context: '准备上下文', model: '调用模型', tools: '执行待调用工具',
    tool: '指定工具', condition: '条件分支', reply: '固定回复', approval: '人工确认', end: '结束',
  };
  const DEFAULT_PARAMS = {
    start: {}, context: {}, model: { temperature: 0.7, executeTools: true },
    tools: {}, tool: { name: 'fan.set', args: { action: 'on' }, approval: true },
    condition: { field: 'lastText', op: 'contains', value: '风扇' },
    reply: { text: '好的，我已经处理。' }, approval: { reason: '这一步需要你确认后再继续。' }, end: {},
  };

  async function api(path, options = {}) {
    const res = await fetch(path, {
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      ...options,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
    return data;
  }

  function say(text, error = false) {
    const box = $('msg');
    box.textContent = text;
    box.style.color = error ? '#d33' : '#315efb';
  }

  function nodeOf(id) { return state.nodes.find((n) => String(n.id) === String(id)); }

  function desc(node) {
    const p = node.params || {};
    if (node.type === 'model') return `${p.temperature ?? 0.7}${p.executeTools === false ? ' · 不自动执行工具' : ''}`;
    if (node.type === 'tool') return `${p.name || '(未设置)'} · ${JSON.stringify(p.args || {})}`;
    if (node.type === 'condition') return `${p.field || 'lastText'} ${p.op || 'contains'} ${p.value || ''}`;
    if (node.type === 'reply') return String(p.text || '').slice(0, 40);
    if (node.type === 'approval') return String(p.reason || '').slice(0, 40);
    return '';
  }

  function render() {
    canvas.innerHTML = '';
    for (const node of state.nodes) {
      const div = document.createElement('div');
      div.className = `node${state.selected === node.id ? ' selected' : ''}${state.linkSource === node.id ? ' link-source' : ''}`;
      div.dataset.id = node.id;
      div.dataset.type = node.type;
      div.style.left = `${node.x || 0}px`;
      div.style.top = `${node.y || 0}px`;
      div.innerHTML = `<div class="title">${LABELS[node.type] || node.type}</div>`
        + `<div class="desc">${escapeHtml(desc(node))}</div>`
        + (node.type === 'end' ? '' : '<div class="port" title="点击后选择目标节点">○</div>');
      canvas.appendChild(div);
    }
    requestAnimationFrame(drawLinks);
    renderProps();
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function centerOf(id) {
    const el = canvas.querySelector(`.node[data-id="${CSS.escape(String(id))}"]`);
    if (!el) return null;
    return { x: el.offsetLeft + el.offsetWidth, y: el.offsetTop + 28 };
  }

  function drawLinks() {
    svg.innerHTML = '';
    for (const edge of state.edges) {
      const a = centerOf(edge.from);
      const b = centerOf(edge.to);
      if (!a || !b) continue;
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      const mid = (a.x + b.x) / 2;
      path.setAttribute('d', `M ${a.x} ${a.y} C ${mid} ${a.y}, ${mid} ${b.y}, ${b.x - 8} ${b.y}`);
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', edge.label === 'reject' || edge.label === 'else' ? '#d33' : '#315efb');
      path.setAttribute('stroke-width', '2');
      svg.appendChild(path);
      if (edge.label) {
        const text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        text.setAttribute('x', String(mid));
        text.setAttribute('y', String((a.y + b.y) / 2 - 6));
        text.setAttribute('font-size', '11');
        text.setAttribute('fill', '#68718a');
        text.textContent = edge.label;
        svg.appendChild(text);
      }
    }
  }

  function renderProps() {
    const box = $('propsBody');
    const node = nodeOf(state.selected);
    if (!node) { box.innerHTML = '<p style="font-size:12px;color:var(--muted)">选中节点后可编辑。</p>'; return; }
    const p = node.params || {};
    const input = (key, label, value, type = 'text') => `<label>${label}</label><input data-key="${key}" type="${type}" value="${escapeHtml(value ?? '')}">`;
    const textarea = (key, label, value) => `<label>${label}</label><textarea data-key="${key}">${escapeHtml(value ?? '')}</textarea>`;
    let html = `<h2>${LABELS[node.type] || node.type}</h2>`;
    if (node.type === 'model') {
      html += input('temperature', '温度', p.temperature ?? 0.7, 'number');
      html += input('maxTokens', '最大 Token', p.maxTokens ?? 1024, 'number');
      html += `<label>模型发起工具调用后</label><select data-key="executeTools"><option value="1"${p.executeTools !== false ? ' selected' : ''}>自动执行工具</option><option value="0"${p.executeTools === false ? ' selected' : ''}>交给后续节点</option></select>`;
    } else if (node.type === 'tool') {
      html += input('name', '工具名', p.name || 'fan.set');
      html += textarea('args', '参数 JSON', JSON.stringify(p.args || {}, null, 2));
      html += `<label>审批</label><select data-key="approval"><option value="1"${p.approval !== false ? ' selected' : ''}>需要人工确认</option><option value="0"${p.approval === false ? ' selected' : ''}>直接执行</option></select>`;
    } else if (node.type === 'condition') {
      html += `<label>判断字段</label><select data-key="field">${['lastText', 'toolResult', 'round'].map((v) => `<option value="${v}"${p.field === v ? ' selected' : ''}>${v}</option>`).join('')}</select>`;
      html += `<label>运算符</label><select data-key="op">${[['contains', '包含'], ['equals', '等于'], ['regex', '正则'], ['empty', '为空']].map(([v, t]) => `<option value="${v}"${p.op === v ? ' selected' : ''}>${t}</option>`).join('')}</select>`;
      html += input('value', '比较值', p.value || '');
      html += '<p style="font-size:11px;color:var(--muted)">连线标签填 match / else，分别对应命中与未命中。</p>';
    } else if (node.type === 'reply') {
      html += textarea('text', '回复文本（支持 ${lastText} / ${toolResult}）', p.text || '');
    } else if (node.type === 'approval') {
      html += textarea('reason', '确认提示文案', p.reason || '');
      html += '<p style="font-size:11px;color:var(--muted)">连线标签填 approved / rejected。</p>';
    } else {
      html += '<p style="font-size:12px;color:var(--muted)">此节点无需额外参数。</p>';
    }
    html += `<div class="row"><button id="btnDelNode" class="danger">删除节点</button></div>`;
    box.innerHTML = html;
    box.querySelectorAll('[data-key]').forEach((field) => {
      field.addEventListener('change', () => {
        let value = field.value;
        if (field.dataset.key === 'args') {
          try { value = JSON.parse(value); } catch { say('参数不是合法 JSON', true); return; }
        } else if (field.dataset.key === 'temperature' || field.dataset.key === 'maxTokens') value = Number(value);
        else if (field.type === 'checkbox') value = field.checked;
        node.params[field.dataset.key] = value;
        render();
      });
    });
    $('btnDelNode').addEventListener('click', () => {
      state.nodes = state.nodes.filter((n) => n.id !== node.id);
      state.edges = state.edges.filter((e) => e.from !== node.id && e.to !== node.id);
      state.selected = null;
      render();
    });
  }

  function addNode(type, x, y) {
    const node = {
      id: `n${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
      type, x: Math.max(0, x), y: Math.max(0, y),
      params: JSON.parse(JSON.stringify(DEFAULT_PARAMS[type] || {})),
    };
    state.nodes.push(node);
    state.selected = node.id;
    render();
    return node;
  }

  function template() {
    state.nodes = [
      { id: 'start', type: 'start', x: 60, y: 80, params: {} },
      { id: 'context', type: 'context', x: 280, y: 80, params: {} },
      { id: 'model', type: 'model', x: 500, y: 80, params: { temperature: 0.7, executeTools: true } },
      { id: 'end', type: 'end', x: 740, y: 80, params: {} },
    ];
    state.edges = [
      { from: 'start', to: 'context', label: '' },
      { from: 'context', to: 'model', label: '' },
      { from: 'model', to: 'end', label: '' },
    ];
    state.selected = 'model';
    render();
    say('已载入示例：开始 → 准备上下文 → 调用模型 → 结束');
  }

  async function loadFlows() {
    const [flows, agents] = await Promise.all([api('/api/admin/flows'), api('/api/admin/agents')]);
    state.flows = flows.flows || [];
    const sel = $('flowSel');
    sel.innerHTML = '<option value="">— 新建流程 —</option>'
      + state.flows.map((f) => `<option value="${f.id}">${escapeHtml(f.name)}</option>`).join('');
    const asel = $('agentSel');
    asel.innerHTML = '<option value="0">— 不绑定 —</option>'
      + (agents.agents || []).map((a) => `<option value="${a.userId}">${escapeHtml(a.name)} (#${a.userId})</option>`).join('');
  }

  function loadFlow(id) {
    const flow = state.flows.find((f) => String(f.id) === String(id));
    state.flowId = flow ? flow.id : null;
    $('flowName').value = flow?.name || '';
    $('agentSel').value = String(flow?.agentUserId || 0);
    state.nodes = JSON.parse(JSON.stringify(flow?.definition?.nodes || []));
    state.edges = JSON.parse(JSON.stringify(flow?.definition?.edges || []));
    state.selected = null;
    state.linkSource = null;
    render();
  }

  // ---------- 交互 ----------
  $('palette').addEventListener('dragstart', (e) => {
    const item = e.target.closest('.pal-item');
    if (item) e.dataTransfer.setData('text/flow-node', item.dataset.type);
  });
  $('canvas-wrap').addEventListener('dragover', (e) => e.preventDefault());
  $('canvas-wrap').addEventListener('drop', (e) => {
    e.preventDefault();
    const type = e.dataTransfer.getData('text/flow-node');
    if (!type) return;
    const rect = canvas.getBoundingClientRect();
    addNode(type, e.clientX - rect.left - 70, e.clientY - rect.top - 20);
  });

  canvas.addEventListener('pointerdown', (e) => {
    const port = e.target.closest('.port');
    const el = e.target.closest('.node');
    if (!el) return;
    if (port) {
      if (!state.linkSource) { state.linkSource = el.dataset.id; render(); return; }
      if (state.linkSource !== el.dataset.id) {
        const label = state.nodes.find((n) => n.id === state.linkSource)?.type;
        state.edges.push({
          from: state.linkSource, to: el.dataset.id,
          label: label === 'condition' ? 'match' : label === 'approval' ? 'approved' : '',
        });
      }
      state.linkSource = null;
      render();
      return;
    }
    state.selected = el.dataset.id;
    render();
    const startX = e.clientX, startY = e.clientY;
    const node = nodeOf(el.dataset.id);
    const ox = node.x || 0, oy = node.y || 0;
    const move = (ev) => {
      node.x = Math.max(0, ox + ev.clientX - startX);
      node.y = Math.max(0, oy + ev.clientY - startY);
      el.style.left = `${node.x}px`;
      el.style.top = `${node.y}px`;
      drawLinks();
    };
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });

  // 内嵌在应用壳里时，「返回智能体管理」必须走父页返回栈回到上一个完整功能页；
  // 独立打开（顶层页面）时才用 href 直接跳回管理页。
  $('flowBack')?.addEventListener('click', (e) => {
    const nav = window.parent !== window ? window.parent.JingleiNavigation : null;
    if (nav?.back) { e.preventDefault(); nav.back(); }
  });
  $('btnNew').addEventListener('click', () => { state.flowId = null; $('flowSel').value = ''; $('flowName').value = ''; state.nodes = []; state.edges = []; render(); });
  $('btnTemplate').addEventListener('click', template);
  $('flowSel').addEventListener('change', (e) => loadFlow(e.target.value));
  $('btnSave').addEventListener('click', async () => {
    if (!state.nodes.length) { say('画布为空，请先添加节点', true); return; }
    const payload = {
      name: $('flowName').value.trim() || '未命名流程',
      agentUserId: Number($('agentSel').value) || 0,
      definition: { nodes: state.nodes, edges: state.edges },
    };
    try {
      const data = await api(state.flowId ? '/api/admin/flows/update' : '/api/admin/flows', {
        method: 'POST', body: JSON.stringify({ ...payload, id: state.flowId }),
      });
      state.flowId = data.flow.id;
      await loadFlows();
      $('flowSel').value = String(state.flowId);
      say(`已保存流程 #${state.flowId}，绑定智能体：${payload.agentUserId || '无'}`);
    } catch (err) { say(err.message, true); }
  });
  $('btnDelete').addEventListener('click', async () => {
    if (!state.flowId || !confirm('确认删除这条流程？')) return;
    try {
      await api('/api/admin/flows/delete', { method: 'POST', body: JSON.stringify({ id: state.flowId }) });
      await loadFlows();
      $('btnNew').click();
      say('已删除');
    } catch (err) { say(err.message, true); }
  });

  loadFlows().then(() => { if (state.flows.length) loadFlow(state.flows[0].id); else template(); })
    .catch((err) => say(err.message, true));
})();
