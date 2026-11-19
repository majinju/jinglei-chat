'use strict';

/**
 * 个人设置面板（public/settings.js）
 *
 * 入口：信号轨底部头像按钮。面板内容：
 *   个人信息展示/编辑（姓名，手机号/邮箱只读）
 *   主题切换（商务蓝/石墨黑/浅色，走 window.Theme）
 *   聊天记录导出（GET /api/chat/export）
 *   账号退出（POST /api/auth/logout）
 *   关于（版本 / 技术栈）
 */
(function () {
  const $ = (id) => document.getElementById(id);

  let user = null;         // 当前登录用户（由 app.js 注入）
  let onLogout = null;     // 退出回调
  let appVersion = '';     // 关于页版本号
  let bound = false;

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
    // 姓名默认只读展示，点「修改」才进入编辑态
    const nameText = $('settingsNameText');
    if (nameText) nameText.textContent = user.name || '未设置';
    const nameInput = $('settingsName');
    if (nameInput) nameInput.value = user.name || '';
    const phone = $('settingsPhone');
    if (phone) phone.textContent = user.phone || '未绑定';
    const email = $('settingsEmail');
    if (email) email.textContent = user.email || '未绑定';
    const ver = $('aboutVersion');
    if (ver) ver.textContent = appVersion ? `v${appVersion}` : '';
  }

  /** 进入姓名编辑态（只有用户主动点「修改」才会聚焦输入框） */
  function startEditName() {
    const editor = $('settingsNameEditor');
    const input = $('settingsName');
    const editBtn = $('settingsEditName');
    if (!editor || !input) return;
    input.value = user?.name || '';
    editor.classList.remove('hidden');
    editBtn?.classList.add('hidden');
    input.focus();
    input.select();
  }

  function stopEditName() {
    const editor = $('settingsNameEditor');
    const editBtn = $('settingsEditName');
    if (editor) editor.classList.add('hidden');
    editBtn?.classList.remove('hidden');
    const input = $('settingsName');
    if (input) input.value = user?.name || '';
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

  async function saveProfile() {
    const input = $('settingsName');
    if (!input) return;
    const name = input.value.trim();
    if (!name) return setHint('姓名不能为空', 'warn');
    if (name === (user.name || '')) { stopEditName(); return; }
    const btn = $('settingsSaveProfile');
    if (btn) btn.disabled = true;
    try {
      const res = await fetch('/api/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || '保存失败');
      user = { ...user, ...(data.user || {}) };
      render();
      stopEditName();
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

  function exportChat() {
    setHint('正在导出…');
    window.location.href = '/api/chat/export';
    setTimeout(() => setHint('已开始下载（JSON）', 'ok'), 600);
  }

  async function logout() {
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
    if (!supported) {
      btn.textContent = '不支持';
      btn.disabled = true;
      return;
    }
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
    const perm = Notification.permission === 'granted'
      ? 'granted'
      : await Notification.requestPermission();
    if (perm !== 'granted') {
      renderNotify();
      return setHint('浏览器未授权通知，请在地址栏权限中允许', 'warn');
    }
    try { localStorage.setItem(NOTIFY_KEY, '1'); } catch { /* ignore */ }
    renderNotify();
    setHint('已开启桌面通知', 'ok');
    // 立即弹一条示例，确认效果
    pushNotify('webth 通信工作台', '桌面通知已开启');
  }

  /** 供聊天模块调用：页面隐藏时推送系统通知 */
  function pushNotify(title, body) {
    if (!notifyEnabled()) return;
    if (typeof window.Notification === 'undefined' || Notification.permission !== 'granted') return;
    try {
      const n = new Notification(title, { body, tag: 'webth-dm', icon: '/favicon.ico' });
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
    stopEditName(); // 每次打开都是只读展示态，不抢焦点
    modal.classList.remove('hidden');
    $('settingsClose')?.focus?.({ preventScroll: true });
  }

  function close() {
    $('settingsModal')?.classList.add('hidden');
  }

  function bind() {
    if (bound) return;
    bound = true;
    $('settingsClose')?.addEventListener('click', close);
    $('settingsModal')?.addEventListener('click', (e) => {
      if (e.target.id === 'settingsModal') close(); // 点遮罩关闭
    });
    $('settingsSaveProfile')?.addEventListener('click', saveProfile);
    $('settingsEditName')?.addEventListener('click', startEditName);
    $('settingsCancelName')?.addEventListener('click', () => { stopEditName(); setHint('已取消修改', 'info'); });
    $('settingsName')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') saveProfile();
      if (e.key === 'Escape') { e.stopPropagation(); stopEditName(); }
    });
    $('exportChatBtn')?.addEventListener('click', exportChat);
    $('notifyToggle')?.addEventListener('click', toggleNotify);
    $('settingsLogout')?.addEventListener('click', logout);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') close();
    });
  }

  async function init(options = {}) {
    user = options.user || null;
    onLogout = options.onLogout || null;
    bind();
    // 版本号（关于）
    try {
      const res = await fetch('/api/config');
      const cfg = await res.json();
      appVersion = cfg.version || '';
    } catch { /* 忽略 */ }
    render();
  }

  window.SettingsPanel = { init, open, close, setUser: (u) => { user = u; render(); } };
})();
