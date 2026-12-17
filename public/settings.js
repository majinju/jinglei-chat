'use strict';

/**
 * 个人设置（P8 二级菜单版）
 * 入口：rail 底部头像 → 打开 #settingsPage（覆盖三栏），左侧四个分区：
 *   个人资料 / 系统设置（主题+通知）/ 录音录像记录 / 关于
 * 手机号与邮箱修改走独立弹窗 #profileEditModal：先验证邮箱验证码 → 新信息 → 确认。
 * 对外接口保持 window.SettingsPanel = { init, open, close, setUser, refreshRecords }
 * 与 window.JingleiChatNotify 不变，app.js 无需改动调用方式。
 */
(function () {
  const $ = (id) => document.getElementById(id);
  const visible = (node) => Boolean(node && !node.classList.contains('hidden'));
  const APP_NAME = document.querySelector('meta[name="app-name"]')?.content || '静雷聊天';

  let user = null;
  let onLogout = null;
  let appVersion = '';
  let bound = false;
  let currentPane = 'profile';
  let editingField = null; // name | phone | email（phone/email 用弹窗）
  const RECORD_PAGE_SIZE = 10;
  let recordPage = 1;
  let recordPages = 1;
  let recordTotal = 0;

  function avatarChar(u) {
    const base = (u && (u.name || u.phone || u.email)) || '用';
    return String(base).trim().charAt(0).toUpperCase();
  }

  function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // a11y：弹窗打开时记住触发元素，关闭后焦点归位（元素仍可见才归位，避免聚焦隐藏节点）
  let modalReturnFocus = null;
  function captureFocus() {
    const el = document.activeElement;
    modalReturnFocus = el && el !== document.body ? el : null;
  }
  function restoreFocus() {
    const el = modalReturnFocus;
    modalReturnFocus = null;
    if (el?.isConnected && el.getClientRects?.().length) el.focus({ preventScroll: true });
  }

  function setHint(text, tone = 'info') {
    const el = $('settingsHint');
    if (!el) return;
    el.textContent = text;
    el.dataset.tone = tone;
    // a11y：错误/警告用 role=alert 立即播报，普通提示保持 role=status
    el.setAttribute('role', tone === 'err' || tone === 'warn' ? 'alert' : 'status');
    el.classList.toggle('hidden', !text);
    if (text) {
      clearTimeout(setHint._timer);
      setHint._timer = setTimeout(() => el.classList.add('hidden'), 4000);
    }
  }

  // ---------- 渲染 ----------
  function render() {
    if (!user) return;
    const avatar = $('settingsAvatar');
    if (avatar) {
      if (window.jingleiChatUtil?.setAvatar) window.jingleiChatUtil.setAvatar(avatar, user, avatarChar(user));
      else avatar.textContent = avatarChar(user);
    }
    const nameText = $('settingsNameText');
    if (nameText) nameText.textContent = user.name || '未设置';
    const phone = $('settingsPhone');
    if (phone) phone.textContent = user.phone || '未绑定';
    const email = $('settingsEmail');
    if (email) email.textContent = user.email || '未绑定';
    const ver = $('aboutVersion');
    if (ver) ver.textContent = appVersion ? `v${appVersion}` : '';
  }

  // ---------- P21：我的智能体记忆（按用户独立） ----------
  async function myMemFetch(path, options = {}) {
    const res = await fetch(path, {
      ...options,
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error || '操作失败');
    return data;
  }
  let myMemAgentsLoaded = false;
  async function loadMyMemAgents() {
    const sel = $('myMemAgent');
    if (!sel || myMemAgentsLoaded) return;
    const data = await myMemFetch('/api/agents');
    const agents = data.agents || [];
    sel.innerHTML = '<option value="">— 选择智能体 —</option>'
      + agents.map((a) => `<option value="${Number(a.userId)}">${escapeHtml(a.name || ('智能体' + a.userId))}</option>`).join('');
    myMemAgentsLoaded = true;
  }
  async function loadMyMemories() {
    const box = $('myMemList');
    if (!box) return;
    try {
      await loadMyMemAgents();
      const agentUserId = $('myMemAgent')?.value || '';
      if (!agentUserId) { box.innerHTML = '<p class="settings-note">请先选择一个智能体。</p>'; return; }
      const data = await myMemFetch(`/api/memory?agentUserId=${encodeURIComponent(agentUserId)}`);
      const rows = data.memories || [];
      box.innerHTML = rows.length
        ? rows.map((m) => `<div class="aa-mem-row">
          <span class="aa-mem-text">${escapeHtml(m.content)}</span>
          <button class="btn btn-ghost btn-sm my-mem-edit" type="button" data-id="${Number(m.id)}">编辑</button>
          <button class="btn btn-ghost btn-sm my-mem-del" type="button" data-id="${Number(m.id)}">删除</button>
        </div>`).join('')
        : '<p class="settings-note">你还没有让该智能体记住任何信息。</p>';
      box.querySelectorAll('.my-mem-edit').forEach((b) => b.addEventListener('click', () => {
        const row = rows.find((m) => Number(m.id) === Number(b.dataset.id));
        const input = $('myMemContent');
        if (row && input) { input.value = row.content; input.dataset.editId = String(row.id); input.focus(); }
        const add = $('myMemAdd'); if (add) add.textContent = '保存修改';
      }));
      box.querySelectorAll('.my-mem-del').forEach((b) => b.addEventListener('click', async () => {
        if (!window.confirm('删除这条记忆？')) return;
        try {
          await myMemFetch('/api/memory/delete', { method: 'POST', body: JSON.stringify({ id: Number(b.dataset.id) }) });
          setHint('已删除记忆', 'ok');
          await loadMyMemories();
        } catch (err) { setHint(err.message, 'err'); }
      }));
    } catch (err) { setHint(err.message, 'err'); }
  }
  function bindMyMemories() {
    $('myMemAgent')?.addEventListener('change', () => { void loadMyMemories(); });
    $('myMemAdd')?.addEventListener('click', async () => {
      const input = $('myMemContent');
      const content = input?.value?.trim();
      const agentUserId = $('myMemAgent')?.value;
      if (!agentUserId) { setHint('请选择智能体', 'err'); return; }
      if (!content) { setHint('请输入记忆内容', 'err'); return; }
      try {
        const editId = input.dataset.editId;
        if (editId) {
          await myMemFetch('/api/memory/update', { method: 'POST', body: JSON.stringify({ id: Number(editId), content }) });
          delete input.dataset.editId;
          const add = $('myMemAdd'); if (add) add.textContent = '添加记忆';
          setHint('已更新记忆', 'ok');
        } else {
          await myMemFetch('/api/memory', { method: 'POST', body: JSON.stringify({ agentUserId, content }) });
          setHint('已添加记忆', 'ok');
        }
        input.value = '';
        await loadMyMemories();
      } catch (err) { setHint(err.message, 'err'); }
    });
  }

  function switchPane(name) {
    currentPane = name;
    // a11y：tablist/tab 选中态与视觉态同步（侧栏 + 移动端菜单）
    document.querySelectorAll('.settings-nav-item').forEach((b) => {
      const on = b.dataset.settings === name;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    document.querySelectorAll('.settings-menu-item').forEach((b) => {
      const on = b.dataset.menu === name;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    document.querySelectorAll('[data-settings-pane]').forEach((p) => p.classList.toggle('hidden', p.dataset.settingsPane !== name));
    if (name === 'records') refreshRecords(1);
    if (name === 'system') { renderThemes(); renderNativePanel(); runKeepAliveCheck(); }
    if (name === 'memory') void loadMyMemories();
  }

  // ---------- 姓名行内编辑 ----------
  function startNameEdit() {
    const editor = $('settingsNameEditor');
    const row = document.querySelector('.settings-field[data-field="name"]');
    const input = $('settingsName');
    if (!editor || !input) return;
    input.value = user?.name || '';
    editor.classList.remove('hidden');
    row?.classList.add('hidden');
    input.focus();
    input.select();
  }
  function stopNameEdit() {
    const editor = $('settingsNameEditor');
    const row = document.querySelector('.settings-field[data-field="name"]');
    editor?.classList.add('hidden');
    row?.classList.remove('hidden');
  }
  async function saveName() {
    const input = $('settingsName');
    if (!input) return;
    const value = input.value.trim();
    if (!value) return setHint('姓名不能为空', 'warn');
    if (value === user?.name) { stopNameEdit(); return; }
    try {
      const res = await fetch('/api/me', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: value }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || '保存失败');
      user = { ...user, ...(data.user || {}) };
      render();
      stopNameEdit();
      setHint('姓名已保存', 'ok');
      syncRailAvatar();
    } catch (err) { setHint(err.message || '保存失败', 'warn'); }
  }

  function syncRailAvatar() {
    const railAvatar = document.getElementById('authUserInfo');
    if (railAvatar) {
      if (window.jingleiChatUtil?.setAvatar) window.jingleiChatUtil.setAvatar(railAvatar, user, avatarChar(user));
      else railAvatar.textContent = avatarChar(user);
      railAvatar.title = `${user.name || ''}（${user.phone || user.email || ''}）`;
    }
  }

  /** P11：上传头像并同步全站显示；用自定义事件通知 app.js 更新内存用户 */
  async function uploadAvatar(file) {
    if (!file) return;
    if (!/^image\/(jpeg|png|gif|webp)$/i.test(file.type)) return setHint('仅支持 jpg/png/gif/webp 图片', 'warn');
    if (file.size > 5 * 1024 * 1024) return setHint('头像不能超过 5MB', 'warn');
    setHint('正在上传头像…', 'info');
    try {
      const res = await fetch('/api/me/avatar', {
        method: 'POST',
        headers: { 'Content-Type': file.type },
        body: await file.arrayBuffer(),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || '头像上传失败');
      user = { ...user, ...(data.user || {}) };
      render();
      syncRailAvatar();
      window.dispatchEvent(new CustomEvent('jinglei-chat:user-updated', { detail: user }));
      setHint('头像已更新', 'ok');
    } catch (err) {
      setHint(err.message || '头像上传失败', 'warn');
    }
  }

  // ---------- 手机/邮箱修改弹窗（需求4：验证码 → 信息 → 按钮）----------
  function openProfileEdit(field) {
    captureFocus();
    editingField = field;
    const title = $('profileEditTitle');
    const input = $('profileEditInput');
    if (title) title.textContent = field === 'phone' ? '修改手机号' : '修改邮箱';
    if (input) {
      input.value = '';
      input.placeholder = field === 'phone' ? '输入新手机号' : '输入新邮箱';
      input.type = field === 'phone' ? 'tel' : 'email';
      input.maxLength = field === 'phone' ? 20 : 60;
    }
    const label = $('verifyEmailLabel');
    if (label) label.textContent = user?.email || '';
    const code = $('profileCode');
    if (code) code.value = '';
    $('profileDevCode')?.classList.add('hidden');
    const labelText = field === 'phone' ? '修改手机号' : '修改邮箱';
    const modal = $('profileEditModal');
    const card = modal?.querySelector('.modal-card');
    // P28：移动端个人资料修改进 form-host 子页；PC 保留 #profileEditModal。
    if (card && window.FormHost && window.JingleiNavigation?.isMobile?.()) {
      window.FormHost.openExisting({
        key: 'profile-edit', title: labelText, node: card,
        onClose: () => { editingField = null; restoreFocus(); },
      });
    } else {
      modal?.classList.remove('hidden');
    }
    setTimeout(() => $('profileCode')?.focus?.({ preventScroll: true }), 30);
  }
  function closeProfileEdit() {
    $('profileEditModal')?.classList.add('hidden');
    window.FormHost?.close?.('profile-edit');
    editingField = null;
    restoreFocus();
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
        if (dev) { dev.textContent = `演示验证码：${data.devCode}`; dev.classList.remove('hidden'); }
      }
      setHint('验证码已发送到当前绑定邮箱', 'ok');
      $('profileCode')?.focus();
    } catch (err) {
      setHint(err.message || '发送失败', 'warn');
    } finally { if (btn) btn.disabled = false; }
  }

  async function saveProfileField() {
    if (!editingField) return;
    const field = editingField;
    const input = $('profileEditInput');
    const value = String(input?.value || '').trim();
    if (!value) return setHint('内容不能为空', 'warn');
    if (value === user?.[field]) { closeProfileEdit(); return; }
    const code = String($('profileCode')?.value || '').trim();
    if (!/^\d{6}$/.test(code)) return setHint('请先获取并填写 6 位邮箱验证码', 'warn');
    const btn = $('profileEditSave');
    if (btn) btn.disabled = true;
    try {
      const res = await fetch('/api/me', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ [field]: value, code }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || '保存失败');
      user = { ...user, ...(data.user || {}) };
      render();
      setHint('资料已保存', 'ok');
      syncRailAvatar();
      window.dispatchEvent(new CustomEvent('jinglei-chat:profile', { detail: { user } }));
      closeProfileEdit();
    } catch (err) { setHint(err.message || '保存失败', 'warn'); }
    finally { if (btn) btn.disabled = false; }
  }

  // ---------- 主题 ----------
  function renderThemes() {
    const box = $('themeOptions');
    if (!box || !window.Theme) return;
    const active = window.Theme.current();
    box.innerHTML = window.Theme.THEMES.map((t) => `
      <button class="theme-option${t.id === active ? ' active' : ''}" type="button" data-theme-id="${t.id}">
        <span class="theme-swatch" aria-hidden="true">${t.swatch.map((c) => `<i style="background:${c}"></i>`).join('')}</span>
        <span class="theme-name">${t.name}</span>
        <span class="theme-desc">${t.desc}</span>
      </button>`).join('');
    box.querySelectorAll('[data-theme-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        window.Theme.apply(btn.dataset.themeId);
        box.querySelectorAll('.theme-option').forEach((b) => b.classList.toggle('active', b === btn));
      });
    });
  }

  // ---------- P17：原生能力 / 本地存储 ----------
  async function renderNativePanel() {
    const bridge = window.JingleiNativeBridge;
    const isNative = Boolean(bridge?.isNative);
    // P43：原生能力与后台保活只对 APP 有意义；浏览器只保留安装客户端入口
    $('nativeSettingsGroup')?.classList.toggle('hidden', !isNative);
    $('browserInstallGroup')?.classList.toggle('hidden', isNative);
    const installBtn = $('installClientBtn');
    installBtn?.classList.toggle('hidden', !isNative);
    const title = $('nativeModeTitle');
    const note = $('nativeModeNote');
    const permBtn = $('nativePermBtn');
    const statsEl = $('localStoreStats');
    const notifyTitle = $('notifyTitle');
    const notifyNote = $('notifyNote');
    if (notifyTitle) notifyTitle.textContent = bridge?.isNative ? '系统消息通知' : '浏览器消息通知';
    if (notifyNote) notifyNote.textContent = bridge?.isNative
      ? '使用安卓系统通知通道，应用退到后台或锁屏也能收到；关闭后不弹消息提示，未读数仍保留。'
      : '开启后，每条新消息只弹一次系统通知；关闭后不弹消息提示，未读数仍保留。';
    if (title) title.textContent = bridge?.isNative ? `安卓原生客户端 · ${bridge.platform}` : '浏览器模式';
    if (note) note.textContent = bridge?.isNative
      ? '摄像头/麦克风权限、系统通知、本地文件存储已启用；Web 功能与浏览器完全一致。'
      : '网页版功能完整可用；安装安卓客户端可使用摄像头/麦克风授权、系统通知与本地文件存储。';
    if (permBtn) {
      permBtn.classList.remove('hidden');
      permBtn.textContent = bridge?.isNative ? '授权' : '浏览器授权';
    }
    renderGuardian();
    if (statsEl && window.JingleiLocal?.stats) {
      try {
        const s = await window.JingleiLocal.stats();
        const mb = (s.bytes / 1024 / 1024).toFixed(1);
        statsEl.textContent = `已缓存 ${s.messages} 条消息、${s.assets} 个图片/文件（约 ${mb} MB）${s.native ? '，文件同时存到安卓本地目录' : ''}`;
      } catch { statsEl.textContent = '暂不可用'; }
    }
  }

  // ---------- P38：后台保活自检 ----------
  function ageText(ms) {
    if (ms == null || ms < 0) return '未知';
    if (ms < 1500) return '刚刚';
    if (ms < 60_000) return `${Math.floor(ms / 1000)} 秒前`;
    return `${Math.floor(ms / 60_000)} 分钟前`;
  }
  function metric(label, value, tone) {
    const cls = tone ? ` ${tone}` : '';
    return `<div class="keepalive-metric${cls}"><b>${escapeHtml(value)}</b><span>${escapeHtml(label)}</span></div>`;
  }

  async function runKeepAliveCheck() {
    const badge = $('keepAliveBadge');
    const summary = $('keepAliveSummary');
    const metrics = $('keepAliveMetrics');
    const issues = $('keepAliveIssues');
    const guide = $('keepAliveGuide');
    const batteryBtn = $('keepAliveBatteryBtn');
    const notifyBtn = $('keepAliveNotifyBtn');
    const fixBtn = $('keepAliveFixBtn');
    const bridge = window.JingleiNativeBridge;
    if (!bridge?.isNative || !bridge.getKeepAliveStatus) return;
    if (badge) { badge.dataset.level = 'idle'; badge.textContent = '检测中…'; }
    if (summary) summary.textContent = '正在读取后台守护状态…';
    const s = await bridge.getKeepAliveStatus();
    if (!s) {
      if (badge) { badge.dataset.level = 'bad'; badge.textContent = '不可用'; }
      if (summary) summary.textContent = '当前客户端不支持保活自检，请确认使用最新版安卓客户端。';
      return;
    }
    const level = s.level || 'warn';
    const levelText = level === 'ok' ? '正常' : level === 'warn' ? '需设置' : '异常';
    if (badge) { badge.dataset.level = level; badge.textContent = levelText; }
    if (summary) summary.textContent = level === 'ok'
      ? '后台保活正常，退到后台后消息和来电可实时到达。'
      : '检测到以下问题会影响后台接听，建议按提示修复。';
    if (metrics) {
      metrics.innerHTML = [
        metric('守护服务', s.enabled ? '已开启' : '已关闭', s.enabled ? 'good' : 'bad'),
        metric('长连接', s.wsConnected ? '在线' : '断开/重连中', s.wsConnected ? 'good' : 'bad'),
        metric('最近心跳', ageText(s.writeAgeMs), s.writeAgeMs >= 0 && s.writeAgeMs < 30_000 ? 'good' : 'bad'),
        metric('服务端应答', ageText(s.ackAgeMs), s.ackAgeMs >= 0 && s.ackAgeMs < 30_000 ? 'good' : 'bad'),
        metric('后台耗电', s.batteryIgnored ? '已允许' : '受限制', s.batteryIgnored ? 'good' : 'bad'),
        metric('系统通知', s.notificationsOn ? '已开启' : '已关闭', s.notificationsOn ? 'good' : 'bad'),
      ].join('');
      metrics.classList.remove('hidden');
    }
    if (issues) { issues.textContent = s.issues || ''; issues.classList.remove('hidden'); }
    if (guide) {
      guide.textContent = s.guide ? `机型设置路径：${s.guide}` : '';
      guide.classList.toggle('hidden', !s.guide);
    }
    batteryBtn?.classList.toggle('hidden', Boolean(s.batteryIgnored));
    notifyBtn?.classList.toggle('hidden', Boolean(s.notificationsOn));
    fixBtn?.classList.toggle('hidden', level === 'ok');
  }

  async function requestNativePermissions() {
    const bridge = window.JingleiNativeBridge;
    try {
      const res = await bridge?.requestPermissions?.();
      const granted = Object.entries(res || {}).filter(([, v]) => /granted/i.test(String(v))).length;
      setHint(granted ? `已授权 ${granted} 项权限` : '未获得权限，请在系统或浏览器设置里手动允许', granted ? 'ok' : 'warn');
    } catch (e) {
      setHint(`授权失败：${e?.message || e}`, 'warn');
    }
    renderNativePanel();
  }

  async function clearLocalStore() {
    if (!window.confirm('清理本机的聊天记录与文件缓存？服务端数据不会受影响。')) return;
    try {
      await window.JingleiLocal?.clear?.();
      setHint('本地缓存已清理', 'ok');
      renderNativePanel();
    } catch { setHint('清理失败', 'warn'); }
  }

  // ---------- 通知 ----------
  const NOTIFY_KEY = 'jinglei-chat-notify';
  function notifyEnabled() { try { return localStorage.getItem(NOTIFY_KEY) === '1'; } catch { return false; } }
  function renderNotify() {
    const btn = $('notifyToggle');
    if (!btn) return;
    const bridge = window.JingleiNativeBridge;
    const supported = bridge?.isNative || typeof window.Notification !== 'undefined';
    if (!supported) { btn.disabled = true; btn.setAttribute('aria-label', '当前环境不支持消息通知'); return; }
    btn.disabled = false;
    const on = notifyEnabled();
    btn.setAttribute('aria-checked', on ? 'true' : 'false');
    btn.setAttribute('aria-label', on ? '关闭消息通知' : '开启消息通知');
    btn.classList.toggle('on', on);
    btn.dataset.state = on ? 'on' : 'off';
  }
  async function toggleNotify() {
    const bridge = window.JingleiNativeBridge;
    if (!bridge?.isNative && typeof window.Notification === 'undefined') return;
    if (notifyEnabled()) {
      // 先成功后切换：写入失败时 renderNotify 从存储重读，自动回滚为开启态
      try { localStorage.setItem(NOTIFY_KEY, '0'); }
      catch { renderNotify(); return setHint('关闭失败，请重试', 'warn'); }
      renderNotify(); return setHint('已关闭消息通知', 'ok');
    }
    // 权限类开关：先申请权限，拿到授权后才落状态
    let granted = true;
    if (bridge?.isNative) {
      const res = await bridge.requestPermissions();
      granted = Object.values(res || {}).some((v) => /granted/i.test(String(v)));
    } else if (Notification.permission !== 'granted') {
      granted = (await Notification.requestPermission()) === 'granted';
    }
    if (!granted) { renderNotify(); return setHint('未获得通知权限，请到浏览器/系统设置中允许', 'warn'); }
    try { localStorage.setItem(NOTIFY_KEY, '1'); }
    catch { renderNotify(); return setHint('开启失败，请重试', 'warn'); }
    renderNotify(); setHint('已开启消息通知', 'ok');
    pushNotify(APP_NAME, '消息通知已开启');
  }
  // ---------- P27：后台守护开关（微信靠厂商系统推送，本应用没有该通道，只能靠前台服务长连接）----------
  const GUARDIAN_KEY = 'jinglei-chat-guardian';
  function guardianEnabled() { try { return localStorage.getItem(GUARDIAN_KEY) !== '0'; } catch { return true; } }
  function renderGuardian() {
    const btn = $('guardianToggle');
    if (!btn) return;
    const bridge = window.JingleiNativeBridge;
    btn.classList.toggle('hidden', !bridge?.isNative);
    const on = guardianEnabled();
    btn.setAttribute('aria-checked', on ? 'true' : 'false');
    btn.setAttribute('aria-label', on ? '关闭后台守护' : '开启后台守护');
    btn.classList.toggle('on', on);
    const note = $('guardianNote');
    if (note) note.textContent = on
      ? '保持后台长连接，消息和来电及时到达；系统通知栏会显示一条低优先级常驻通知。'
      : '已关闭：通知栏不再常驻，但系统可能冻结后台连接，消息与来电延迟或漏掉。';
  }
  async function toggleGuardian() {
    const bridge = window.JingleiNativeBridge;
    if (!bridge?.isNative) return;
    const enable = !guardianEnabled();
    // 先成功后切换：关闭先停原生服务，任一步失败都从存储重读回滚 UI
    if (!enable) {
      try { await bridge.stopMessenger?.(); }
      catch { renderGuardian(); return setHint('关闭失败，请稍后重试', 'warn'); }
    }
    try { localStorage.setItem(GUARDIAN_KEY, enable ? '1' : '0'); }
    catch { renderGuardian(); return setHint('设置保存失败，请重试', 'warn'); }
    if (enable) {
      window.dispatchEvent(new CustomEvent('jinglei-guardian-change', { detail: { enabled: true } }));
      setHint('后台守护已开启，消息和来电恢复实时提醒', 'ok');
    } else {
      setHint('后台守护已关闭；后台消息和来电可能延迟', 'warn');
    }
    renderGuardian();
  }

  /**
   * P10：返回是否真的弹出了系统通知，调用方据此决定是否回退到页面提示，
   * 避免「同一条消息同时弹系统通知 + 系统提示」。
   */
  function pushNotify(title, body, options = {}) {
    if (!notifyEnabled()) return false;
    const payload = { title, body, tag: options.tag || 'jinglei-chat-dm' };
    const bridge = window.JingleiNativeBridge;
    if (bridge?.isNative) {
      // 原生通知在后台/锁屏仍可见；bridge 内部自带浏览器通知兜底。
      bridge.notify(payload).catch(() => {});
      return true;
    }
    if (typeof window.Notification === 'undefined' || Notification.permission !== 'granted') return false;
    try {
      const n = new Notification(title, {
        body,
        tag: payload.tag,
        icon: '/logo.svg',
      });
      n.onclick = () => { window.focus(); n.close(); };
      setTimeout(() => { try { n.close(); } catch { /* ignore */ } }, 6000);
      return true;
    } catch { return false; }
  }
  window.JingleiChatNotify = { push: pushNotify, enabled: notifyEnabled };

  // ---------- 录音录像记录（需求5：分页 + 播放 + 下载 + 批量下载）----------
  function fmtDuration(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const m = Math.floor(s / 60);
    return `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }
  async function refreshRecords(page = recordPage) {
    const box = $('recordList');
    if (!box) return;
    const q = String($('recordSearch')?.value || '').trim();
    try {
      const res = await fetch(`/api/records?q=${encodeURIComponent(q)}&page=${page}&pageSize=${RECORD_PAGE_SIZE}`);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      const records = data.records || [];
      recordPage = data.page || 1;
      recordPages = data.pages || 1;
      recordTotal = data.total || 0;
      if (!records.length) {
        box.innerHTML = `<p class="hint">${q ? '没有匹配的记录' : '暂无录音/录像记录'}</p>`;
      } else {
        box.innerHTML = records.map((r) => {
          const isMeeting = r.scope === 'meeting';
          const who = isMeeting ? `会议 ${r.roomId || ''}` : (r.peerName || '私聊');
          const kindName = (r.kind || '').includes('video') ? '录像' : '录音';
          const time = new Date(r.startedAt).toLocaleString('zh-CN', { hour12: false });
          const icon = kindName === '录像' ? '🎬' : '🎙️';
          return `<div class="record-row" data-id="${r.id}">
            <input type="checkbox" class="record-check" data-check="${r.id}" ${r.hasFile ? '' : 'disabled'} aria-label="选择该记录">
            <span class="record-row-icon">${icon}</span>
            <span class="record-row-info">
              <b>${kindName} · ${escapeHtml(who)}</b>
              <small>${escapeHtml(time)} · 时长 ${fmtDuration(r.durationSec)}${r.hasFile ? '' : ' · 无文件'}</small>
            </span>
            ${r.hasFile ? `${isMeeting
              ? `<video controls preload="none" src="/api/records/${r.id}/media"></video>`
              : `<audio controls preload="none" src="/api/records/${r.id}/media"></audio>`}
              <a class="btn btn-ghost btn-xs" href="/api/records/${r.id}/download" download>下载</a>` : ''}
            <button class="btn btn-ghost btn-xs record-del" data-del="${r.id}" type="button">删除</button>
          </div>`;
        }).join('');
        box.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
          const id = b.dataset.del;
          const res = await fetch(`/api/records?id=${id}`, { method: 'DELETE' });
          if (res.ok) { setHint('记录已删除', 'ok'); refreshRecords(recordPage); }
        }));
      }
      const pager = $('recordPager');
      if (pager) {
        pager.innerHTML = recordPages > 1
          ? `<button class="btn btn-ghost btn-xs" data-page="prev" ${recordPage <= 1 ? 'disabled' : ''}>上一页</button>
             <span>第 ${recordPage} / ${recordPages} 页 · 共 ${recordTotal} 条</span>
             <button class="btn btn-ghost btn-xs" data-page="next" ${recordPage >= recordPages ? 'disabled' : ''}>下一页</button>`
          : `<span>共 ${recordTotal} 条</span>`;
        pager.querySelectorAll('[data-page]').forEach((b) => b.addEventListener('click', () => {
          const p = b.dataset.page === 'prev' ? recordPage - 1 : recordPage + 1;
          if (p >= 1 && p <= recordPages) refreshRecords(p);
        }));
      }
    } catch { box.innerHTML = '<p class="hint">记录加载失败</p>'; }
  }

  function batchDownload() {
    const ids = [...document.querySelectorAll('.record-check:checked')].map((c) => Number(c.dataset.check));
    if (!ids.length) return setHint('请先勾选要下载的记录', 'warn');
    // 逐个触发浏览器下载（后端已有鉴权 /download 路由，避免引入 zip 依赖）
    ids.forEach((id, i) => setTimeout(() => {
      const a = document.createElement('a');
      a.href = `/api/records/${id}/download`;
      a.download = '';
      document.body.appendChild(a); a.click(); a.remove();
    }, i * 250));
    setHint(`已开始下载 ${ids.length} 个文件`, 'ok');
  }

  function exportChat() { setHint('正在导出…'); window.location.href = '/api/chat/export'; setTimeout(() => setHint('已开始下载（JSON）', 'ok'), 600); }

  // ---------- 退出确认 ----------
  function askLogout() { captureFocus(); $('logoutConfirm')?.classList.remove('hidden'); }
  function hideLogout() { $('logoutConfirm')?.classList.add('hidden'); restoreFocus(); }
  async function doLogout() {
    hideLogout();
    try { await fetch('/api/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
    if (typeof onLogout === 'function') onLogout(); else window.location.reload();
  }

  // ---------- 打开/关闭 ----------
  // 与 styles.css / core/navigation.js 的 920px 断点保持一致（原 720px 会在 ~763px 视口错位）
  const isMobile = () => window.matchMedia('(max-width: 920px)').matches;
  /** 移动端：头像先进入二级菜单页；选中项后才进入对应分区 */
  function showMenu(show) {
    const page = $('settingsPage');
    const menu = $('settingsMenu');
    if (!page || !menu) return;
    page.classList.toggle('in-menu', show);
    menu.classList.toggle('hidden', !show);
    if (show && !menu.querySelector('.settings-menu-item.active')) {
      const first = menu.querySelector('.settings-menu-item');
      first?.classList.add('active');
      first?.setAttribute('aria-selected', 'true');
    }
    window.__voiceClient?._syncRail?.();
  }
  function open() {
    const page = $('settingsPage');
    if (!page) return;
    render(); renderThemes(); renderNotify();
    stopNameEdit();
    switchPane('profile');
    page.classList.remove('hidden');
    if (currentPane === 'records') refreshRecords(1);
    // 移动端先展示二级菜单，桌面端保持左右两栏直达个人资料
    showMenu(isMobile());
    $('settingsBack')?.focus?.({ preventScroll: true });
    window.JingleiNavigation?.enter?.('settings');
    window.__voiceClient?._syncRail?.();
  }
  function close() {
    $('settingsPage')?.classList.add('hidden');
    showMenu(false);
    closeProfileEdit();
    hideLogout();
    window.JingleiNavigation?.leave?.('settings-pane');
    window.JingleiNavigation?.leave?.('settings');
    window.__voiceClient?._syncRail?.();
    // a11y：关闭设置页后焦点回到入口头像
    document.getElementById('authUserInfo')?.focus?.({ preventScroll: true });
  }

  function bind() {
    if (bound) return;
    bound = true;
    // 左上角返回：优先走统一返回栈（移动端分区→菜单），无栈则关闭设置页
    document.querySelectorAll('.settings-back').forEach((b) => b.addEventListener('click', () => {
      if (window.JingleiNavigation?.back?.()) return;
      close();
    }));
    $('settingsMenu')?.querySelectorAll('[data-menu]').forEach((b) => {
      b.addEventListener('click', () => {
        showMenu(false);
        switchPane(b.dataset.menu);
        window.JingleiNavigation?.enter?.('settings-pane', { menu: b.dataset.menu });
      });
    });
    document.querySelectorAll('.settings-nav-item').forEach((b) => b.addEventListener('click', () => switchPane(b.dataset.settings)));
    bindMyMemories();
    // P11：头像上传（点击头像或按钮都可选图）
    $('avatarEditBtn')?.addEventListener('click', () => $('avatarFileInput')?.click());
    $('settingsAvatar')?.addEventListener('click', () => $('avatarFileInput')?.click());
    $('avatarFileInput')?.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      uploadAvatar(file).finally(() => { e.target.value = ''; });
    });
    // 姓名行内编辑
    document.querySelectorAll('.edit-field[data-edit="name"]').forEach((b) => b.addEventListener('click', startNameEdit));
    $('settingsSaveProfile')?.addEventListener('click', saveName);
    document.querySelectorAll('.settings-pane [data-save="name"]').forEach((b) => b.addEventListener('click', saveName));
    document.querySelectorAll('.cancel-field').forEach((b) => b.addEventListener('click', stopNameEdit));
    $('settingsName')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') saveName();
      if (e.key === 'Escape') stopNameEdit();
    });
    // 手机/邮箱 → 弹窗
    document.querySelectorAll('.edit-field[data-edit="phone"]').forEach((b) => b.addEventListener('click', () => openProfileEdit('phone')));
    document.querySelectorAll('.edit-field[data-edit="email"]').forEach((b) => b.addEventListener('click', () => openProfileEdit('email')));
    $('profileEditClose')?.addEventListener('click', closeProfileEdit);
    $('profileEditCancel')?.addEventListener('click', closeProfileEdit);
    $('profileEditModal')?.addEventListener('click', (e) => { if (e.target.id === 'profileEditModal') closeProfileEdit(); });
    $('profileSendCode')?.addEventListener('click', sendVerifyCode);
    $('profileEditSave')?.addEventListener('click', saveProfileField);
    $('profileEditInput')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') saveProfileField(); });
    // 记录
    $('recordRefresh')?.addEventListener('click', () => refreshRecords(1));
    $('recordSearch')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') refreshRecords(1); });
    $('recordBatchDownload')?.addEventListener('click', batchDownload);
    $('exportChatBtn')?.addEventListener('click', exportChat);
    $('notifyToggle')?.addEventListener('click', toggleNotify);
    $('guardianToggle')?.addEventListener('click', toggleGuardian);
    $('keepAliveCheckBtn')?.addEventListener('click', runKeepAliveCheck);
    $('keepAliveBadge')?.addEventListener('click', () => {
      setHint('正在重新检测后台保活状态…', 'info');
      runKeepAliveCheck();
    });
    $('keepAliveBatteryBtn')?.addEventListener('click', async () => {
      const bridge = window.JingleiNativeBridge;
      const ok = await bridge?.openKeepAliveSettings?.('battery');
      setHint(ok ? '请在系统设置中允许后台运行/忽略电池优化' : '无法打开设置页，请按下方路径手动设置', ok ? 'info' : 'warn');
    });
    $('keepAliveNotifyBtn')?.addEventListener('click', async () => {
      const bridge = window.JingleiNativeBridge;
      const ok = await bridge?.openKeepAliveSettings?.('notification');
      setHint(ok ? '请在系统设置中开启通知' : '无法打开设置页，请手动开启通知', ok ? 'info' : 'warn');
    });
    $('keepAliveFixBtn')?.addEventListener('click', async () => {
      const bridge = window.JingleiNativeBridge;
      const toast = window.__voiceClient?.showToast?.bind(window.__voiceClient);
      setHint('正在重启后台守护…', 'info');
      toast?.('正在重启后台守护…');
      let ok = false;
      try { ok = Boolean(await bridge?.restartKeepAlive?.()); } catch { ok = false; }
      setHint(ok ? '已发送重启指令，请稍后重新检测' : '重启失败，请切换后台守护开关重试', ok ? 'ok' : 'warn');
      toast?.(ok ? '后台守护已重启' : '后台守护重启失败');
      setTimeout(runKeepAliveCheck, 1500);
    });
    $('nativePermBtn')?.addEventListener('click', requestNativePermissions);
    const downloadClient = () => { window.location.href = '/downloads/jinglei-chat.apk'; };
    $('installClientBtn')?.addEventListener('click', downloadClient);
    $('browserInstallBtn')?.addEventListener('click', downloadClient);

    // 设置菜单页/分区页不处理任何滑动手势：四个一级菜单的切换统一由 navigation.js 负责
    $('localClearBtn')?.addEventListener('click', clearLocalStore);
    // 退出
    $('settingsLogout')?.addEventListener('click', askLogout);
    $('logoutCancel')?.addEventListener('click', hideLogout);
    $('logoutConfirmBtn')?.addEventListener('click', doLogout);
    $('logoutConfirm')?.addEventListener('click', (e) => { if (e.target.id === 'logoutConfirm') hideLogout(); });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (window.JingleiNavigation?.back?.()) return;
      if (!$('logoutConfirm')?.classList.contains('hidden')) hideLogout();
      else if (!$('profileEditModal')?.classList.contains('hidden')) closeProfileEdit();
      else if (!$('settingsPage')?.classList.contains('hidden')) close();
    });
  }

  async function init(options = {}) {
    user = options.user || null;
    onLogout = options.onLogout || null;
    bind();
    try { const cfg = await (await fetch('/api/config')).json(); appVersion = cfg.version || ''; } catch { /* ignore */ }
    render();
    // P29 A2-2：告诉头像入口「面板已就绪」，此前排队的点击在这里补开，不吞用户操作。
    window.dispatchEvent(new CustomEvent('jinglei-chat:settings-ready'));
  }

  window.SettingsPanel = {
    init, open, close,
    showMenu,
    isOpen: () => visible($('settingsPage')),
    isMenu: () => visible($('settingsMenu')),
    setUser: (u) => { user = u; render(); },
    refreshRecords: () => refreshRecords(recordPage),
  };
})();
