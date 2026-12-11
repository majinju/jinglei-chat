'use strict';

/**
 * 客服值守配置页
 * ------------------------------------------------------------------
 * 三层：服务单位（一个值守中心）→ 坐席（一个岗位，可多人轮班）→ 客服人员（账号）。
 * 列表全部走服务端分页 + 关键词查询，能承载上万服务单位；前端不缓存全量配置。
 *
 * 权限：管理员可改三层配置；普通客服只看到「我的值班 + 可呼叫网关」。
 * 交互：提示用右上角 toast 浮层（页内一行字太容易被忽略）；
 *       凡是"要记一个标志/编号才能填"的地方都改成可搜索选择器。
 */
(function () {
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));

  /** 浮层提示：右上角出现，带状态色左条与关闭按钮，自动消失，不挤动页面。
   *  返回 close 句柄——"正在呼叫"这类过程提示在拿到结果后要主动关掉，不能和新提示叠着误导人。 */
  function msg(text, bad = false, link = null) {
    const stack = $('#dutyToast');
    if (!stack || !text) return () => {};
    const el = document.createElement('div');
    el.className = 'duty-toast' + (bad ? ' bad' : '');
    el.innerHTML = `<span class="ticon">${bad ? '!' : 'i'}</span>
      <div class="tbody">${esc(text)}${link
        ? ` <a href="${esc(link.href)}" target="_blank" rel="noopener">${esc(link.text)}</a>` : ''}</div>
      <button class="tclose" type="button" aria-label="关闭提示">×</button>`;
    stack.appendChild(el);
    while (stack.children.length > 4) stack.firstElementChild.remove();
    let done = false;
    const close = () => {
      if (done) return;
      done = true;
      el.classList.add('out');
      setTimeout(() => el.remove(), 200);
    };
    el.querySelector('.tclose').addEventListener('click', close);
    setTimeout(close, bad ? 7000 : 4800);
    return close;
  }

  const state = {
    admin: false,
    // P29 A3-1：embed=1 时隐藏顶部页签；tab= 支持深链到指定配置分区（独立页同样可用）。
    embed: false,
    tab: 'mine',
    unit: '',         // 「坐席与人员」里选中的服务单位
    seat: '',         // 当前选中的坐席
    pages: { units: 1, callable: 1, agents: 1, devices: 1 },
    loaded: { units: false, seats: false, devices: false },
    unitCache: [],    // 给选择器 / 默认单位用，不参与全量渲染
  };

  async function api(path, options = {}) {
    const res = await fetch(path, {
      ...options,
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.message || data.error || '操作失败');
      err.code = data.error;
      err.status = res.status;
      throw err;
    }
    return data;
  }
  const qs = (obj) => '?' + new URLSearchParams(
    Object.entries(obj).filter(([, v]) => v !== '' && v !== undefined && v !== null),
  ).toString();

  // ------------------------------------------------------------ 可搜索选择器
  // 输入即查、点选即填。既能"选"又不怕上万条——服务端分页 + 关键词。

  const pickerSources = {
    units: async (q) => {
      const d = await api('/api/duty/units' + qs({ q, page: 1, size: 30 }));
      cacheUnits(d.units || []);
      return (d.units || []).map((u) => ({ value: u.flag, label: u.name, note: `${u.seats} 坐席` }));
    },
    gateways: async (q) => {
      const d = await api('/api/duty/gateways' + qs({ q, page: 1, size: 30 }));
      return (d.gateways || []).map((g) => ({
        value: g.account, label: g.name || g.account, note: g.seat || '未绑定',
      }));
    },
    users: async (q) => {
      const d = await api('/api/duty/users' + qs({ q, limit: 100 }));
      return (d.users || []).map((u) => ({
        value: String(u.id), label: `${u.name}${u.phone || u.email ? ' · ' + (u.phone || u.email) : ''}`,
      }));
    },
    seats: async (q) => {
      const unit = $('#devUnit')?.dataset.picked || $('#devUnit')?.value || state.unit;
      if (!unit) return [];
      const d = await api('/api/duty/unit' + qs({ unit }));
      return (d.seats || []).map((s) => ({
        value: s.name, label: s.isDefault ? `${s.name} · 默认` : s.name, note: `${s.agents} 人`,
      })).filter((it) => !q || it.value.includes(q) || it.label.includes(q));
    },
  };

  function attachPicker(input) {
    const kind = input.dataset.picker;
    const source = pickerSources[kind];
    const panel = input.parentElement?.querySelector('.picker-panel');
    if (!source || !panel) return;
    let items = [];
    let cursor = -1;
    let timer = 0;
    const close = () => { panel.hidden = true; cursor = -1; };

    function render() {
      if (!items.length) {
        panel.innerHTML = '<div class="picker-empty">没有匹配项，可直接输入</div>';
        panel.hidden = false;
        return;
      }
      panel.innerHTML = '<div class="picker-hint">点选即可 · ↑↓ 选择 · Enter 确认 · Esc 关闭</div>'
        + items.map((it, i) => `<button type="button" class="picker-opt${i === cursor ? ' cursor' : ''}" data-i="${i}">
            <span class="pv">${esc(it.value)}</span><span class="pl">${esc(it.label)}</span>${it.note ? `<span class="pl" style="color:var(--faint)">${esc(it.note)}</span>` : ''}
          </button>`).join('');
      panel.hidden = false;
    }
    async function refresh() {
      try {
        items = await source(input.value.trim());
        cursor = -1;
        render();
      } catch (err) {
        items = [];
        render();
      }
    }
    function pick(it) {
      input.value = it.value;
      input.dataset.picked = it.value;
      close();
      input.dispatchEvent(new CustomEvent('picked', { detail: it, bubbles: true }));
    }
    input.addEventListener('focus', refresh);
    input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(refresh, 180); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { close(); return; }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        cursor = Math.max(-1, Math.min(items.length - 1, cursor + (e.key === 'ArrowDown' ? 1 : -1)));
        render();
      } else if (e.key === 'Enter' && cursor >= 0) {
        e.preventDefault();
        pick(items[cursor]);
      }
    });
    panel.addEventListener('mousedown', (e) => {
      const opt = e.target.closest('.picker-opt');
      if (opt) { e.preventDefault(); pick(items[Number(opt.dataset.i)]); }
    });
    document.addEventListener('click', (e) => {
      if (!input.parentElement?.contains(e.target)) close();
    });
  }

  // ------------------------------------------------------------ 通用渲染

  function pager(el, data, onGo) {
    if (!el) return;
    if (!data || data.pages <= 1) { el.innerHTML = `共 <span class="metric">${data ? data.total : 0}</span> 条`; return; }
    el.innerHTML = `共 <span class="metric">${data.total}</span> 条 · 第 <span class="metric">${data.page}/${data.pages}</span> 页<span class="spacer"></span>`;
    const prev = document.createElement('button');
    prev.type = 'button'; prev.className = 'duty-btn ghost sm'; prev.textContent = '上一页';
    prev.disabled = data.page <= 1;
    prev.addEventListener('click', () => onGo(data.page - 1));
    const next = document.createElement('button');
    next.type = 'button'; next.className = 'duty-btn ghost sm'; next.textContent = '下一页';
    next.disabled = data.page >= data.pages;
    next.addEventListener('click', () => onGo(data.page + 1));
    el.append(prev, next);
  }

  function table(el, head, rows, emptyTitle = '暂无数据', emptyHint = '') {
    if (!el) return;
    if (!rows.length) {
      el.innerHTML = `<tbody><tr><td class="empty" colspan="${head.length}"><b>${esc(emptyTitle)}</b>${esc(emptyHint)}</td></tr></tbody>`;
      return;
    }
    el.innerHTML = `<thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${
      rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')
    }</tbody>`;
  }

  function bindRowButtons(el, attr, handler) {
    el.querySelectorAll(`[${attr}]`).forEach((btn) => {
      btn.addEventListener('click', () => handler(btn.dataset));
    });
  }

  function cacheUnits(units) {
    for (const u of units) {
      if (!state.unitCache.some((x) => x.flag === u.flag)) state.unitCache.push(u);
    }
  }

  // ------------------------------------------------------------ ① 我的值班

  async function loadMine() {
    const cfg = await api('/api/duty/config');
    state.admin = Boolean(cfg.admin);
    ['#tabUnits', '#tabSeats', '#tabDevices'].forEach((id) => {
      $(id)?.classList.toggle('hidden', !state.admin);
    });

    const box = $('#mySeats');
    const units = cfg.myUnits || [];
    if (!units.length) {
      box.innerHTML = '<p class="lead">你还没有被安排到坐席。请联系管理员把账号加入某个服务单位的坐席。</p>';
    } else {
      box.innerHTML = units.map((u) => `
        <div class="my-seat" data-unit="${esc(u.flag)}">
          <span class="name"><b>${esc(u.name)}</b> <span class="mono">${esc(u.flag)}</span></span>
          <span class="pill ${u.onDuty ? 'ok' : 'off'}"><span class="led"></span>${u.onDuty ? '上岗中' : '已下岗'}</span>
          <span class="seat-names">坐席 ${u.seats.map((s) => esc(s.name)).join('、')}</span>
          <span class="spacer"></span>
          <button class="duty-btn ${u.onDuty ? 'ghost' : 'on'} sm" type="button"
            data-duty="${esc(u.flag)}" data-on="${u.onDuty ? 0 : 1}">${u.onDuty ? '下岗' : '上岗'}</button>
        </div>`).join('');
      bindRowButtons(box, 'data-duty', async (d) => {
        try {
          await api('/api/duty/duty-status', {
            method: 'POST', body: JSON.stringify({ unit: d.duty, onDuty: d.on === '1' }),
          });
          msg(d.on === '1' ? '已上岗，网关呼入会振铃到你' : '已下岗，不再接听');
          await loadMine();
        } catch (err) { msg(err.message, true); }
      });
    }
    await loadCallable(1);
  }

  async function loadCallable(page = 1) {
    state.pages.callable = page;
    const el = $('#callableTable');
    try {
      const data = await api('/api/duty/callable' + qs({ q: $('#callQ')?.value.trim() || '', page, size: 20 }));
      if (!data.scoped) {
        table(el, ['服务单位', '网关编号', '所属坐席', '操作'], [], '还没有值班的坐席', '上岗后这里会列出你能呼叫的网关');
        $('#callablePager').innerHTML = '';
        return;
      }
      table(el, ['服务单位', '网关编号', '名称', '所属坐席', '操作'], data.devices.map((d) => [
        `${esc(d.unitName)} <span class="mono">${esc(d.unit)}</span>`,
        `<span class="mono">${esc(d.account)}</span>`,
        esc(d.name || '—'),
        esc(d.seat),
        `<button class="duty-btn sm" type="button" data-call="${esc(d.account)}">呼叫</button>`,
      ]), '还没有可呼叫的网关', '把网关绑定到你的坐席后会出现在这里');
      bindRowButtons(el, 'data-call', async (d) => {
        const account = d.call;
        const closeProgress = msg(`正在呼叫网关 ${account}…`);
        try {
          await api('/api/duty/call-gateway', { method: 'POST', body: JSON.stringify({ account }) });
          closeProgress();
          // 通话界面在客服工作台里（本页只是配置），必须说清楚，否则坐席会在这里干等
          msg(`已向网关 ${account} 发起呼叫，通话在客服工作台中进行`, false, { href: '/', text: '打开工作台' });
        } catch (err) {
          closeProgress();
          if (err.code === 'CALLER_OFFLINE') {
            msg(err.message, true, { href: '/', text: '打开工作台' });
          } else {
            msg(err.message, true);
          }
        }
      });
      pager($('#callablePager'), data, loadCallable);
    } catch (err) {
      table(el, ['服务单位', '网关编号'], []);
      msg(err.message, true);
    }
  }

  // ------------------------------------------------------------ ② 服务单位

  async function loadUnits(page = 1) {
    state.pages.units = page;
    const el = $('#unitTable');
    try {
      const data = await api('/api/duty/units' + qs({ q: $('#unitQ')?.value.trim() || '', page, size: 20 }));
      cacheUnits(data.units || []);
      state.loaded.units = true;
      table(el, ['服务标志', '名称', '坐席', '客服', '在岗', '设备', '状态', '操作'], data.units.map((u) => [
        `<span class="mono">${esc(u.flag)}</span>`,
        esc(u.name),
        `<span class="mono">${u.seats}</span>`,
        `<span class="mono">${u.agents}</span>`,
        u.onDuty ? `<span class="pill ok"><span class="led"></span>${u.onDuty}</span>` : '<span class="pill off">0</span>',
        `<span class="mono">${u.devices}</span>`,
        u.enabled ? '<span class="pill ok"><span class="led"></span>启用</span>' : '<span class="pill warn">停用</span>',
        `<button class="duty-btn ghost sm" type="button" data-toggle="${esc(u.flag)}" data-enabled="${u.enabled ? 1 : 0}">${u.enabled ? '停用' : '启用'}</button>
         <button class="duty-btn ghost sm" type="button" data-goto="${esc(u.flag)}">坐席</button>
         <button class="duty-btn danger sm" type="button" data-del="${esc(u.flag)}">删除</button>`,
      ]), '还没有服务单位', '新建一个，或在右上角搜索已有的');
      bindRowButtons(el, 'data-toggle', async (d) => {
        const u = data.units.find((x) => x.flag === d.toggle);
        try {
          await api('/api/duty/unit', {
            method: 'POST',
            body: JSON.stringify({ flag: u.flag, name: u.name, defaultSeat: u.defaultSeat, enabled: d.enabled !== '1' }),
          });
          msg(d.enabled === '1' ? '已停用：网关呼入会被直接拒绝' : '已启用');
          await loadUnits(state.pages.units);
        } catch (err) { msg(err.message, true); }
      });
      bindRowButtons(el, 'data-goto', (d) => {
        $('#seatUnit').value = d.goto;
        $('#seatUnit').dataset.picked = d.goto;
        switchTab('seats');
        loadSeatUnit(d.goto);
      });
      bindRowButtons(el, 'data-del', async (d) => {
        try {
          await api('/api/duty/unit' + qs({ flag: d.del }), { method: 'DELETE' });
          msg('服务单位已删除');
          await loadUnits(state.pages.units);
        } catch (err) { msg(err.message, true); }
      });
      pager($('#unitPager'), data, loadUnits);
    } catch (err) {
      table(el, ['服务标志'], []);
      msg(err.message, true);
    }
  }

  // ------------------------------------------------------------ ③ 坐席与人员

  async function loadSeatUnit(flag) {
    const key = String(flag || '').trim();
    if (!key) { msg('请先选择服务单位', true); return; }
    state.unit = key;
    state.seat = '';
    try {
      const unit = await api('/api/duty/unit' + qs({ unit: key }));
      $('#seatSummary').innerHTML = `<b>${esc(unit.name)}</b> <span class="mono">${esc(unit.flag)}</span>
        · 默认坐席 <b>${esc(unit.defaultSeat)}</b>
        · 坐席 <span class="metric">${unit.seats.length}</span> 个
        · 设备 <span class="metric">${unit.deviceCount}</span> 台
        ${unit.enabled ? '' : '<span class="pill warn">已停用</span>'}`;
      const box = $('#seatList');
      box.innerHTML = unit.seats.map((s) => `
        <button type="button" class="seat-chip${s.name === state.seat ? ' active' : ''}" data-seat="${esc(s.name)}">
          <b>${esc(s.name)}${s.isDefault ? ' · 默认' : ''}</b>
          <span>${s.agents} 人 · 在岗 ${s.onDuty} · 在线 ${s.online}</span>
        </button>`).join('') || '<p class="lead">还没有坐席，先在下面新建一个。</p>';
      bindRowButtons(box, 'data-seat', (d) => selectSeat(d.seat));
      state.loaded.seats = true;
      // 默认选中第一个坐席，省一次点击
      if (!state.seat && unit.seats.length) selectSeat(unit.seats[0].name);
      else renderAgentsPlaceholder();
      const devUnit = $('#devUnit');
      if (devUnit && !devUnit.value.trim()) { devUnit.value = unit.flag; devUnit.dataset.picked = unit.flag; }
    } catch (err) {
      msg(err.message, true);
      $('#seatSummary').textContent = '加载失败：' + err.message;
    }
  }

  function renderAgentsPlaceholder() {
    table($('#agentTable'), ['姓名', '账号', '值班状态', '在线', '操作'], [], '先选一个坐席', '选中坐席后这里列出它的人员');
    $('#agentPager').innerHTML = '';
    $('#agentSeatName').textContent = '未选坐席';
    $('#agentSeatName').className = 'pill off';
  }

  async function selectSeat(name) {
    state.seat = name;
    document.querySelectorAll('.seat-chip').forEach((el) => {
      el.classList.toggle('active', el.dataset.seat === name);
    });
    $('#agentSeatName').textContent = name;
    $('#agentSeatName').className = 'pill';
    await loadAgents(1);
  }

  async function loadAgents(page = 1) {
    state.pages.agents = page;
    if (!state.unit || !state.seat) return;
    const el = $('#agentTable');
    try {
      const data = await api('/api/duty/agents' + qs({
        unit: state.unit, seat: state.seat, q: $('#agentQ')?.value.trim() || '', page, size: 20,
      }));
      table(el, ['姓名', '账号', '值班状态', '在线', '操作'], data.agents.map((a) => [
        esc(a.name),
        `<span class="mono">${esc(a.phone || a.email || '#' + a.userId)}</span>`,
        a.onDuty ? '<span class="pill ok"><span class="led"></span>上岗</span>' : '<span class="pill off">下岗</span>',
        a.online ? '<span class="pill ok"><span class="led"></span>在线</span>' : '<span class="pill off">离线</span>',
        `<button class="duty-btn danger sm" type="button" data-rm="${a.userId}">移除</button>`,
      ]), '这个坐席还没有人', '从上方「添加人员」选一个客服账号加入');
      bindRowButtons(el, 'data-rm', async (d) => {
        try {
          await api('/api/duty/agent' + qs({ unit: state.unit, seat: state.seat, userId: d.rm }), { method: 'DELETE' });
          msg('已从坐席移除');
          await loadAgents(state.pages.agents);
          await loadSeatUnit(state.unit);
        } catch (err) { msg(err.message, true); }
      });
      pager($('#agentPager'), data, loadAgents);
    } catch (err) {
      table(el, ['姓名'], []);
      msg(err.message, true);
    }
  }

  // ------------------------------------------------------------ ④ 设备接入

  async function loadDevices(page = 1) {
    state.pages.devices = page;
    const el = $('#devTable');
    try {
      const data = await api('/api/duty/devices' + qs({
        unit: $('#devUnit')?.dataset.picked || $('#devUnit')?.value.trim() || '',
        q: $('#devQ')?.value.trim() || '', page, size: 20,
      }));
      state.loaded.devices = true;
      table(el, ['服务单位', '网关编号', '名称', '落坐席', '操作'], data.devices.map((d) => [
        `<span class="mono">${esc(d.unit)}</span>`,
        `<span class="mono">${esc(d.account)}</span>`,
        esc(d.name || '—'),
        esc(d.seat),
        `<button class="duty-btn danger sm" type="button" data-unbind="${esc(d.account)}" data-unit="${esc(d.unit)}">解绑</button>`,
      ]), '还没有绑定的网关', '网关首次接入登记后，在上方选账号绑定');
      bindRowButtons(el, 'data-unbind', async (d) => {
        try {
          await api('/api/duty/device' + qs({ unit: d.unit, account: d.unbind }), { method: 'DELETE' });
          msg('已解绑');
          await loadDevices(state.pages.devices);
        } catch (err) { msg(err.message, true); }
      });
      pager($('#devPager'), data, loadDevices);
    } catch (err) {
      table(el, ['服务单位'], []);
      msg(err.message, true);
    }
  }

  // ------------------------------------------------------------ 交互

  // 路径定位器只标"人员配置"三步；我的值班/设备接入不属于这条链，不高亮
  const paneNode = { units: 'units', seats: 'seats' };
  function switchTab(tab) {
    document.querySelectorAll('#dutyTabs button[data-tab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tab);
    });
    document.querySelectorAll('.duty-pane').forEach((p) => {
      p.classList.toggle('active', p.dataset.pane === tab);
    });
    // 三层路径定位器：当前层点亮，前置层标绿
    document.querySelectorAll('#pathMap .node').forEach((n) => {
      const order = ['units', 'seats', 'agents'];
      const cur = order.indexOf(paneNode[tab]);
      const idx = order.indexOf(n.dataset.node);
      n.classList.toggle('on', paneNode[tab] === n.dataset.node);
      n.classList.toggle('done', cur > 0 && idx < cur);
    });
    // 进入页签即加载（首次），不再要点一次「查询」才有内容
    if (tab === 'units' && !state.loaded.units) loadUnits(1);
    else if (tab === 'devices' && !state.loaded.devices) loadDevices(1);
    else if (tab === 'seats' && !state.loaded.seats) {
      const first = $('#seatUnit')?.dataset.picked || state.unitCache[0]?.flag || '';
      if (first) { $('#seatUnit').value = first; $('#seatUnit').dataset.picked = first; loadSeatUnit(first); }
      else loadUnits(1);
    }
  }

  /** P29：读取 ?embed=1 / ?tab=mine|units|seats|devices，默认「我的值班」。 */
  function bootFromQuery() {
    const params = new URLSearchParams(location.search);
    state.embed = params.get('embed') === '1';
    const wanted = String(params.get('tab') || 'mine');
    state.tab = ['mine', 'units', 'seats', 'devices'].includes(wanted) ? wanted : 'mine';
    if (state.embed) {
      document.getElementById('dutyTabs')?.setAttribute('hidden', '');
      document.getElementById('pathMap')?.setAttribute('hidden', '');
      document.querySelectorAll('.tabs-note').forEach((el) => el.setAttribute('hidden', ''));
    }
    switchTab(state.tab);
  }

  function bind() {
    $('#dutyLogout')?.addEventListener('click', () => window.jingleiChatAuth?.logout?.());
    document.querySelectorAll('#dutyTabs button[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // 我的值班
    $('#callSearch')?.addEventListener('click', () => loadCallable(1));
    $('#callQ')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') loadCallable(1); });

    // 服务单位
    $('#unitSearch')?.addEventListener('click', () => loadUnits(1));
    $('#unitQ')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') loadUnits(1); });
    $('#unitNew')?.addEventListener('click', () => $('#unitForm')?.classList.toggle('hidden'));
    $('#unitCancel')?.addEventListener('click', () => $('#unitForm')?.classList.add('hidden'));
    $('#unitSave')?.addEventListener('click', async () => {
      try {
        await api('/api/duty/unit', {
          method: 'POST',
          body: JSON.stringify({
            flag: $('#unitFlag').value.trim(),
            name: $('#unitName').value.trim(),
            defaultSeat: $('#unitSeat').value.trim() || 'default',
          }),
        });
        msg('服务单位已保存');
        $('#unitForm')?.classList.add('hidden');
        state.loaded.units = false;
        await loadUnits(1);
      } catch (err) { msg(err.message, true); }
    });

    // 坐席与人员
    $('#seatUnit')?.addEventListener('picked', (e) => loadSeatUnit(e.detail.value));
    $('#seatUnit')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && $('#seatUnit').dataset.picked) loadSeatUnit($('#seatUnit').value);
    });
    $('#seatSave')?.addEventListener('click', async () => {
      if (!state.unit) { msg('请先选择服务单位', true); return; }
      try {
        await api('/api/duty/seat', {
          method: 'POST',
          body: JSON.stringify({
            unit: state.unit, seat: $('#seatName').value.trim(),
            priority: Number($('#seatPriority').value) || 0,
          }),
        });
        msg('坐席已保存');
        $('#seatName').value = '';
        await loadSeatUnit(state.unit);
      } catch (err) { msg(err.message, true); }
    });
    $('#agentSearch')?.addEventListener('click', () => loadAgents(1));
    $('#agentQ')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') loadAgents(1); });
    $('#agentAdd')?.addEventListener('click', async () => {
      if (!state.unit || !state.seat) { msg('请先选择坐席', true); return; }
      const input = $('#agentUser');
      if (!input.dataset.picked) { msg('请从列表点选一个客服账号', true); return; }
      try {
        await api('/api/duty/agent', {
          method: 'POST',
          body: JSON.stringify({
            unit: state.unit, seat: state.seat, userId: Number(input.value),
          }),
        });
        msg('已加入坐席');
        input.value = ''; delete input.dataset.picked;
        await loadAgents(1);
        await loadSeatUnit(state.unit);
      } catch (err) { msg(err.message, true); }
    });

    // 设备接入
    $('#devUnit')?.addEventListener('picked', (e) => {
      $('#devSeat').value = ''; delete $('#devSeat').dataset.picked;
      state.loaded.devices = false;
      loadDevices(1);
    });
    $('#devSearch')?.addEventListener('click', () => loadDevices(1));
    $('#devQ')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') loadDevices(1); });
    $('#devBind')?.addEventListener('click', async () => {
      const unit = $('#devUnit')?.dataset.picked || $('#devUnit')?.value.trim() || '';
      if (!unit) { msg('请先选择服务单位', true); return; }
      if (!$('#devAccount').dataset.picked) { msg('请从列表点选已登记的网关账号', true); return; }
      try {
        await api('/api/duty/device', {
          method: 'POST',
          body: JSON.stringify({
            unit, account: $('#devAccount').value.trim(), seat: $('#devSeat').value.trim() || 'default',
          }),
        });
        msg('绑定成功：网关呼入将落到该坐席');
        await loadDevices(1);
      } catch (err) { msg(err.message, true); }
    });
  }

  async function boot() {
    window.Theme?.init?.();
    const auth = window.jingleiChatAuth;
    const result = await auth.bootstrap();
    if (!result.allowed) return;
    $('#appShell')?.classList.remove('hidden');
    document.querySelectorAll('input[data-picker]').forEach(attachPicker);
    bind();
    try {
      await loadMine();
      // 管理员：预取单位第一页，页签里立刻有内容、选择器也有候选
      if (state.admin) await loadUnits(1);
      // P29：深链分区在首屏数据就绪后切换，embed 模式默认停在「我的值班」。
      bootFromQuery();
    } catch (err) { msg(err.message, true); }
  }

  boot();
})();
