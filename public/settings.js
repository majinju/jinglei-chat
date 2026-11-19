'use strict';

/**
 * 个人设置面板（public/settings.js）
 *
 * 入口：信号轨底部头像按钮。面板内容：
 *   个人资料（姓名/手机/邮箱全字段可改；手机/邮箱需邮箱验证码核验）
 *   主题切换（商务蓝/石墨黑/浅色，走 window.Theme）
 *   录音/录像记录（时间/时长/对象、搜索、播放、导出）
 *   消息通知、聊天记录导出、账号退出（二次确认）、关于
 */
(function () {
  const $ = (id) => document.getElementById(id);

  let user = null;         // 当前登录用户（由 app.js 注入）
  let onLogout = null;     // 退出回调
  let appVersion = '';     // 关于页版本号
  let bound = false;
  let pendingField = null; // 正在编辑的字段：name | phone | email

  function avatarChar(u) {
    const base = (u && (u.name || u.phone || u.email)) || '用';
    return String(base).trim().charAt(0).toUpperCase();
  }

  function accountOf(u) {
    if (!u) return '';
    return u.phone || u.email || '';
  }

  function render() {
    if (!user) return;
    const avatar = $('settingsAvatar');
    if (avatar) avatar.textContent = avatarChar(user);
    const nameText = $('settingsNameText');
    if (nameText) nameText.textContent = user.name || '未设置';
    const phone = $('settingsPhone');
    if (phone) phone.textContent = user.phone || '未绑定';
    const email = $('settingsEmail');
    if (email) email.textContent = user.email || '未绑定';
    const ver = $('aboutVersion');
    if (ver) ver.textContent = appVersion ? `v${appVersion}` : '';
  }

  // ---------- 全字段编辑 ----------
  const EDIT_INPUTS = { name: 'settingsName', phone: 'settingsPhoneInput', email: 'settingsEmailInput' };
  const EDIT_PANELS = { name: 'settingsNameEditor', phone: 'editor-phone', email: 'editor-email' };
  const FIELD_VALUES = { name: (u) => u?.name, phone: (u) => u?.phone, email: (u) => u?.email };

  function startEdit(field) {
    // 先收起其他编辑态
    ['name', 'phone', 'email'].forEach((f) => stopEdit(f, true));
    pendingField = field;
    const editor = $(EDIT_PANELS[field]);
    const input = $(EDIT_INPUTS[field]);
    const row = document.querySelector(`.settings-field[data-field="${field}"]`);
    if (!editor || !input) return;
    input.value = FIELD_VALUES[field](user) || '';
    editor.classList.remove('hidden');
    row?.classList.add('hidden');
    // 手机/邮箱需验证码：展示验证码区（姓名不需要）
    const verify = $('profileVerify');
    if (verify) verify.classList.toggle('hidden', field === 'name');
    if (field !== 'name') {
      const label = $('verifyEmailLabel');
      if (label) label.textContent = user?.email || '';
      const dev = $('profileDevCode');
      if (dev) dev.classList.add('hidden');
    }
    input.focus();
    input.select();
  }

  function stopEdit(field, silent) {
    const editor = $(EDIT_PANELS[field]);
    const row = document.querySelector(`.settings-field[data-field="${field}"]`);
    if (editor) editor.classList.add('hidden');
    row?.classList.remove('hidden');
    const input = $(EDIT_INPUTS[field]);
    if (input) input.value = FIELD_VALUES[field](user) || '';
    if (pendingField === field) pendingField = null;
    if (!silent) $('profileVerify')?.classList.add('hidden');
  }

  function stopAllEdit() {
    ['name', 'phone', 'email'].forEach((f) => stopEdit(f, true));
    pendingField = null;
    $('profileVerify')?.classList.add('hidden');
  }

  async function sendVerifyCode() {
    const btn = $('profileSendCode');
    if (btn) btn.disabled = true;
    try {
      const res = await fetch('/api/me/send-code', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || '发送失败');
      if (data.devCode) {
        const dev = $('profileDevCode');
        if (dev) {
          dev.textContent = `演示验证码：${data.devCode}`;
          dev.classList.remove('hidden');
        }
      }
      setHint('验证码已发送到当前绑定邮箱', 'ok');
      $('profileCode')?.focus();
    } catch (err) {
      setHint(err.message || '发送失败', 'warn');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function saveField(field) {
    if (!pendingField && !field) return;
    field = field || pendingField;
    const input = $(EDIT_INPUTS[field]);
    if (!input) return;
    const value = input.value.trim();
    if (!value) return setHint('内容不能为空', 'warn');
    if (value === FIELD_VALUES[field](user)) { stopEdit(field); return; }

    const body = { [field]: value };
    if (field === 'phone' || field === 'email') {
      const code = String($('profileCode')?.value || '').trim();
      if (!code) return setHint('请先获取并填写邮箱验证码', 'warn');
      body.code = code;
    }
    const btn = document.querySelector(`[data-save="${field}"]`);
    if (btn) btn.disabled = true;
    try {
      const res = await fetch('/api/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || '保存失败');
      user = { ...user, ...(data.user || {}) };
      render();
      stopEdit(field);
      setHint('资料已保存', 'ok');
      // 同步 rail 头像与聊天侧显示名
      const railAvatar = document.getElementById('authUserInfo');
      if (railAvatar) {
        railAvatar.textContent = avatarChar(user);
        railAvatar.title = `${user.name || ''}（${accountOf(user)}）`;
      }
      window.dispatchEvent(new CustomEvent('webth:profile', { detail: { user } }));
    } catch (err) {
      setHint(err.message || '保存失败', 'warn');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function renderThemes() {
    const box = $('themeOptions');
    if (!box || !window.Theme) return;
    const active = window.Theme.current();
    box.innerHTML = window.Theme.THEMES.map((t) => `
      <button class="theme-option${t.id === active ? ' active' : ''}" type="button" data-theme-id="${t.id}">
        <span class="theme-swatch" aria-hidden="true">
          ${t.swatch.map((c) => `<i style="background:${c}"></i>`).join('')}
        </span>
        <span class="theme-name">${t.name}</span>
        <span class="theme-desc">${t.desc}</span>
      </button>
    `).join('');
    box.querySelectorAll('[data-theme-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        window.Theme.apply(btn.dataset.themeId);
        box.querySelectorAll('.theme-option').forEach((b) => b.classList.toggle('active', b === btn));
      });
    });
  }

  function setHint(text, tone = 'info') {
    const el = $('settingsHint');
    if (!el) return;
    el.textContent = text;
    el.dataset.tone = tone;
    el.classList.toggle('hidden', !text);
    if (text) {
      clearTimeout(setHint._timer);
      setHint._timer = setTimeout(() => el.classList.add('hidden'), 4000);
    }
  }

  // ---------- 录音/录像记录 ----------
  function fmtDuration(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const m = Math.floor(s / 60);
    return `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }

  async function refreshRecords() {
    const box = $('recordList');
    if (!box) return;
    const q = String($('recordSearch')?.value || '').trim();
    try {
      const res = await fetch(`/api/records?q=${encodeURIComponent(q)}`);
      const data = await res.json();
      const records = data.records || [];
      if (!records.length) {
        box.innerHTML = `<p class="hint">${q ? '没有匹配的记录' : '暂无录音/录像记录'}</p>`;
        return;
      }
      box.innerHTML = records.map((r) => {
        const isMeeting = r.scope === 'meeting';
        const who = isMeeting ? `会议 ${r.roomId || ''}` : (r.peerName || '私聊');
        const kindName = (r.kind || '').includes('video') ? '录像' : '录音';
        const time = new Date(r.startedAt).toLocaleString('zh-CN', { hour12: false });
        const icon = kindName === '录像' ? '🎬' : '🎙️';
        return `<div class="record-row" data-id="${r.id}">
          <span class="record-row-icon">${icon}</span>
          <span class="record-row-info">
            <b>${kindName} · ${escapeHtml(who)}</b>
            <small>${escapeHtml(time)} · 时长 ${fmtDuration(r.durationSec)}${r.hasFile ? '' : ' · 无文件'}</small>
          </span>
          ${r.hasFile ? `<audio controls preload="none" src="/api/records/${r.id}/media"></audio>
            <a class="btn btn-ghost btn-xs" href="/api/records/${r.id}/download" download>导出</a>` : ''}
          <button class="btn btn-ghost btn-xs record-del" data-del="${r.id}" type="button">删除</button>
        </div>`;
      }).join('');
      box.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
        const id = b.dataset.del;
        const res = await fetch(`/api/records?id=${id}`, { method: 'DELETE' });
        if (res.ok) { setHint('记录已删除', 'ok'); refreshRecords(); }
      }));
    } catch {
      box.innerHTML = '<p class="hint">记录加载失败</p>';
    }
  }

  function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function exportChat() {
    setHint('正在导出…');
    window.location.href = '/api/chat/export';
    setTimeout(() => setHint('已开始下载（JSON）', 'ok'), 600);
  }

  // ---------- 退出确认 ----------
  function askLogout() { $('logoutConfirm')?.classList.remove('hidden'); }
  function hideLogout() { $('logoutConfirm')?.classList.add('hidden'); }
  async function doLogout() {
    hideLogout();
    try {
      await fetch('/api/auth/logout', { method: 'POST' });
    } catch { /* 忽略网络错误，仍然回到登录页 */ }
    if (typeof onLogout === 'function') onLogout();
    else window.location.reload();
  }

  // ---------------- 桌面通知 ----------------
  const NOTIFY_KEY = 'webth-notify';

  function notifyEnabled() {
    try { return localStorage.getItem(NOTIFY_KEY) === '1'; } catch { return false; }
  }

  function renderNotify() {
    const btn = $('notifyToggle');
    if (!btn) return;
    const supported = typeof window.Notification !== 'undefined';
    const granted = supported && Notification.permission === 'granted';
    if (!supported) { btn.textContent = '不支持'; btn.disabled = true; return; }
    const on = notifyEnabled() && granted;
    btn.textContent = on ? '已开启' : '开启';
    btn.classList.toggle('on', on);
    btn.dataset.state = on ? 'on' : 'off';
  }

  async function toggleNotify() {
    if (typeof window.Notification === 'undefined') return;
    if (notifyEnabled() && Notification.permission === 'granted') {
      try { localStorage.setItem(NOTIFY_KEY, '0'); } catch { /* ignore */ }
      renderNotify();
      return setHint('已关闭桌面通知', 'ok');
    }
    const perm = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
    if (perm !== 'granted') { renderNotify(); return setHint('浏览器未授权通知，请在地址栏权限中允许', 'warn'); }
    try { localStorage.setItem(NOTIFY_KEY, '1'); } catch { /* ignore */ }
    renderNotify();
    setHint('已开启桌面通知', 'ok');
    pushNotify('静雷聊天', '桌面通知已开启');
  }

  function pushNotify(title, body) {
    if (!notifyEnabled()) return;
    if (typeof window.Notification === 'undefined' || Notification.permission !== 'granted') return;
    try {
      const n = new Notification(title, { body, tag: 'webth-dm', icon: '/logo.svg' });
      n.onclick = () => { window.focus(); n.close(); };
    } catch { /* 部分环境禁止直接构造 */ }
  }

  window.WebthNotify = { push: pushNotify, enabled: notifyEnabled };

  function open() {
    const modal = $('settingsModal');
    if (!modal) return;
    render();
    renderThemes();
    renderNotify();
    stopAllEdit(); // 每次打开都是只读展示态，不抢焦点
    refreshRecords();
    modal.classList.remove('hidden');
    $('settingsClose')?.focus?.({ preventScroll: true });
  }

  function close() {
    $('settingsModal')?.classList.add('hidden');
    hideLogout();
  }

  function bind() {
    if (bound) return;
    bound = true;
    $('settingsClose')?.addEventListener('click', close);
    $('settingsModal')?.addEventListener('click', (e) => {
      if (e.target.id === 'settingsModal') close();
    });
    // 全字段编辑：委托点击「修改」「保存」「取消」
    document.querySelectorAll('.edit-field').forEach((b) => b.addEventListener('click', () => startEdit(b.dataset.edit)));
    document.querySelectorAll('.save-field').forEach((b) => b.addEventListener('click', () => saveField(b.dataset.save)));
    document.querySelectorAll('.cancel-field').forEach((b) => b.addEventListener('click', () => { stopAllEdit(); setHint('已取消修改', 'info'); }));
    // 兼容旧 id
    $('settingsSaveProfile')?.addEventListener('click', () => saveField('name'));
    $('settingsEditName')?.addEventListener('click', () => startEdit('name'));
    Object.values(EDIT_INPUTS).forEach((id) => $(id)?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') saveField(pendingField);
      if (e.key === 'Escape') { e.stopPropagation(); stopAllEdit(); }
    }));
    $('profileSendCode')?.addEventListener('click', sendVerifyCode);
    $('recordRefresh')?.addEventListener('click', refreshRecords);
    $('recordSearch')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') refreshRecords(); });
    $('exportChatBtn')?.addEventListener('click', exportChat);
    $('notifyToggle')?.addEventListener('click', toggleNotify);
    $('settingsLogout')?.addEventListener('click', askLogout);
    $('logoutCancel')?.addEventListener('click', hideLogout);
    $('logoutConfirmBtn')?.addEventListener('click', doLogout);
    $('logoutConfirm')?.addEventListener('click', (e) => { if (e.target.id === 'logoutConfirm') hideLogout(); });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { if (!$('logoutConfirm')?.classList.contains('hidden')) hideLogout(); else close(); }
    });
  }

  async function init(options = {}) {
    user = options.user || null;
    onLogout = options.onLogout || null;
    bind();
    try {
      const res = await fetch('/api/config');
      const cfg = await res.json();
      appVersion = cfg.version || '';
    } catch { /* 忽略 */ }
    render();
  }

  window.SettingsPanel = {
    init, open, close,
    setUser: (u) => { user = u; render(); },
    refreshRecords,
  };
})();
