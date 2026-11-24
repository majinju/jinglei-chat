'use strict';

/**
 * 客服值守配置页
 * ------------------------------------------------------------------
 * 三层：服务单位（一个值守中心）→ 坐席（一个岗位，可多人轮班）→ 客服人员（账号）。
 * 列表全部走服务端分页 + 关键词查询，能承载上万服务单位；前端不缓存全量配置。
 *
 * 权限：管理员可改三层配置；普通客服只看到「我的值班 + 可呼叫网关」。
 */
(function () {
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
  // 提示条带超时自动消失；seq 防止旧定时器把新提示清掉
  let seq = 0;
  const msg = (text, bad = false, link = null) => {
    const box = $('#dutyMsg');
    if (!box) return;
    seq += 1;
    const mine = seq;
    box.style.color = bad ? 'var(--danger)' : 'var(--success)';
    if (!text) { box.textContent = ''; return; }
    if (link) {
      box.innerHTML = `${esc(text)} <a href="${esc(link.href)}" target="_blank" rel="noopener">${esc(link.text)}</a>`;
    } else {
      box.textContent = text;
    }
    setTimeout(() => { if (seq === mine) box.textContent = ''; }, 6000);
  };

  const state = {
    admin: false,
    unit: '',         // 当前在「坐席与人员」里选中的服务单位
    seat: '',         // 当前选中的坐席
    pages: { units: 1, callable: 1, agents: 1, devices: 1 },
    unitCache: [],    // 只是给 datalist 做候选，不参与渲染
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

  // ------------------------------------------------------------ 通用渲染

  function pager(el, data, onGo) {
    if (!el) return;
    if (!data || data.pages <= 1) { el.innerHTML = data ? `<span>共 ${data.total} 条</span>` : ''; return; }
    el.innerHTML = `<span>共 ${data.total} 条 · 第 ${data.page}/${data.pages} 页</span><span class="spacer"></span>`;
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

  function table(el, head, rows) {
    if (!el) return;
    if (!rows.length) {
      el.innerHTML = `<tbody><tr><td class="empty" colspan="${head.length}">暂无数据</td></tr></tbody>`;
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
          <span class="name"><b>${esc(u.name)}</b> <code class="mono">${esc(u.flag)}</code></span>
          <span class="duty-tag ${u.onDuty ? 'ok' : 'off'}">${u.onDuty ? '上岗中' : '已下岗'}</span>
          <span class="duty-tag off">${u.seats.map((s) => esc(s.name)).join('、')}</span>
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
        table(el, ['服务单位', '网关编号', '所属坐席', '操作'], []);
        $('#callablePager').innerHTML = '<span>你还没有值班的坐席，暂无可呼叫的网关</span>';
        return;
      }
      table(el, ['服务单位', '网关编号', '名称', '所属坐席', '操作'], data.devices.map((d) => [
        `${esc(d.unitName)} <code class="mono">${esc(d.unit)}</code>`,
        `<code class="mono">${esc(d.account)}</code>`,
        esc(d.name || '—'),
        esc(d.seat),
        `<button class="duty-btn sm" type="button" data-call="${esc(d.account)}">呼叫</button>`,
      ]));
      bindRowButtons(el, 'data-call', async (d) => {
        const account = d.call;
        try {
          msg(`正在呼叫网关 ${account}…`);
          await api('/api/duty/call-gateway', { method: 'POST', body: JSON.stringify({ account }) });
          // 通话界面在客服工作台里（本页只是配置），必须说清楚，否则坐席会在这里干等
          msg(`已向网关 ${account} 发起呼叫，通话在客服工作台中进行`, false, { href: '/', text: '打开工作台' });
        } catch (err) {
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
      table(el, ['服务标志', '名称', '坐席', '客服人数', '在岗', '设备', '状态', '操作'], data.units.map((u) => [
        `<code class="mono">${esc(u.flag)}</code>`,
        esc(u.name),
        String(u.seats),
        String(u.agents),
        u.onDuty ? `<span class="duty-tag ok">${u.onDuty}</span>` : '<span class="duty-tag off">0</span>',
        String(u.devices),
        u.enabled ? '<span class="duty-tag ok">启用</span>' : '<span class="duty-tag off">停用</span>',
        `<button class="duty-btn ghost sm" type="button" data-toggle="${esc(u.flag)}" data-enabled="${u.enabled ? 1 : 0}">${u.enabled ? '停用' : '启用'}</button>
         <button class="duty-btn ghost sm" type="button" data-goto="${esc(u.flag)}">坐席</button>
         <button class="duty-btn danger sm" type="button" data-del="${esc(u.flag)}">删除</button>`,
      ]));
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
      fillUnitOptions(data.units);
    } catch (err) {
      table(el, ['服务标志'], []);
      msg(err.message, true);
    }
  }

  function fillUnitOptions(units) {
    const list = $('#unitOptions');
    if (!list) return;
    for (const u of units) {
      if (state.unitCache.some((x) => x.flag === u.flag)) continue;
      state.unitCache.push(u);
    }
    list.innerHTML = state.unitCache.slice(0, 200)
      .map((u) => `<option value="${esc(u.flag)}">${esc(u.name)}</option>`).join('');
  }

  // ------------------------------------------------------------ ③ 坐席与人员

  async function loadSeatUnit(flag) {
    const key = String(flag || '').trim();
    if (!key) { msg('请先填写服务标志', true); return; }
    state.unit = key;
    state.seat = '';
    try {
      const unit = await api('/api/duty/unit' + qs({ unit: key }));
      $('#seatSummary').innerHTML = `<b>${esc(unit.name)}</b> <code class="mono">${esc(unit.flag)}</code>
        · 默认坐席 <b>${esc(unit.defaultSeat)}</b> · 坐席 ${unit.seats.length} 个 · 设备 ${unit.deviceCount} 台
        ${unit.enabled ? '' : '<span class="duty-tag off">已停用</span>'}`;
      const box = $('#seatList');
      box.innerHTML = unit.seats.map((s) => `
        <div class="seat-chip ${s.name === state.seat ? 'active' : ''}" data-seat="${esc(s.name)}">
          <b>${esc(s.name)}${s.isDefault ? ' · 默认' : ''}</b>
          <span>${s.agents} 人 · 在岗 ${s.onDuty} · 在线 ${s.online}</span>
        </div>`).join('') || '<p class="lead">还没有坐席，先在下面新建一个。</p>';
      bindRowButtons(box, 'data-seat', (d) => selectSeat(d.seat));
      // 默认选中第一个坐席，省一次点击
      if (!state.seat && unit.seats.length) selectSeat(unit.seats[0].name);
      else renderAgentsPlaceholder();
      $('#devUnit').value = unit.flag;
    } catch (err) {
      msg(err.message, true);
      $('#seatSummary').textContent = '加载失败：' + err.message;
    }
  }

  function renderAgentsPlaceholder() {
    table($('#agentTable'), ['姓名', '账号', '状态'], []);
    $('#agentPager').innerHTML = '';
    $('#agentSeatName').textContent = '未选坐席';
    $('#agentSeatName').className = 'duty-tag off';
    $('#agentUser').innerHTML = '';
  }

  async function selectSeat(name) {
    state.seat = name;
    document.querySelectorAll('.seat-chip').forEach((el) => {
      el.classList.toggle('active', el.dataset.seat === name);
    });
    $('#agentSeatName').textContent = name;
    $('#agentSeatName').className = 'duty-tag';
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
        `<code class="mono">${esc(a.phone || a.email || '#' + a.userId)}</code>`,
        a.onDuty ? '<span class="duty-tag ok">上岗</span>' : '<span class="duty-tag off">下岗</span>',
        a.online ? '<span class="duty-tag ok">在线</span>' : '<span class="duty-tag off">离线</span>',
        `<button class="duty-btn danger sm" type="button" data-rm="${a.userId}">移除</button>`,
      ]));
      bindRowButtons(el, 'data-rm', async (d) => {
        try {
          await api('/api/duty/agent' + qs({ unit: state.unit, seat: state.seat, userId: d.rm }), { method: 'DELETE' });
          msg('已从坐席移除');
          await loadAgents(state.pages.agents);
          await loadSeatUnit(state.unit);
        } catch (err) { msg(err.message, true); }
      });
      pager($('#agentPager'), data, loadAgents);
      await fillUserPicker();
    } catch (err) {
      table(el, ['姓名'], []);
      msg(err.message, true);
    }
  }

  async function fillUserPicker() {
    const sel = $('#agentUser');
    if (!sel) return;
    try {
      const { users = [] } = await api('/api/duty/users' + qs({ limit: 500 }));
      sel.innerHTML = users.map((u) => `<option value="${u.id}">${esc(u.name)}（${esc(u.phone || u.email || u.id)}）</option>`).join('');
    } catch { sel.innerHTML = ''; }
  }

  // ------------------------------------------------------------ ④ 设备接入

  async function loadDevices(page = 1) {
    state.pages.devices = page;
    const el = $('#devTable');
    try {
      const data = await api('/api/duty/devices' + qs({
        unit: $('#devUnit')?.value.trim() || '', q: $('#devQ')?.value.trim() || '', page, size: 20,
      }));
      table(el, ['服务单位', '网关编号', '名称', '落坐席', '操作'], data.devices.map((d) => [
        `<code class="mono">${esc(d.unit)}</code>`,
        `<code class="mono">${esc(d.account)}</code>`,
        esc(d.name || '—'),
        esc(d.seat),
        `<button class="duty-btn danger sm" type="button" data-unbind="${esc(d.account)}" data-unit="${esc(d.unit)}">解绑</button>`,
      ]));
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

  function switchTab(tab) {
    document.querySelectorAll('#dutyTabs button[data-tab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tab);
    });
    document.querySelectorAll('.duty-pane').forEach((p) => {
      p.classList.toggle('active', p.dataset.pane === tab);
    });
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
        await loadUnits(1);
      } catch (err) { msg(err.message, true); }
    });

    // 坐席与人员
    $('#seatUnitLoad')?.addEventListener('click', () => loadSeatUnit($('#seatUnit').value));
    $('#seatUnit')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') loadSeatUnit($('#seatUnit').value); });
    $('#seatSave')?.addEventListener('click', async () => {
      if (!state.unit) { msg('请先加载服务单位', true); return; }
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
      try {
        await api('/api/duty/agent', {
          method: 'POST',
          body: JSON.stringify({
            unit: state.unit, seat: state.seat, userId: Number($('#agentUser').value),
          }),
        });
        msg('已加入坐席');
        await loadAgents(1);
        await loadSeatUnit(state.unit);
      } catch (err) { msg(err.message, true); }
    });

    // 设备接入
    $('#devSearch')?.addEventListener('click', () => loadDevices(1));
    $('#devQ')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') loadDevices(1); });
    $('#devBind')?.addEventListener('click', async () => {
      const unit = $('#devUnit').value.trim();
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
    bind();
    try { await loadMine(); } catch (err) { msg(err.message, true); }
  }

  boot();
})();
