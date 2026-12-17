/**
 * 完整首页启动逻辑。
 * VoiceClient 类本体在 core/voice-client.js；首页专属的导航/会议方法
 * 分别在 core/client-shell.js 与 core/client-meeting.js（原型注入）。
 * 本文件只做鉴权门禁、用户信息注入与实例化，供完整首页 index.html 加载。
 */
(async function bootstrapApp() {
  // 主题：首屏已由内联脚本预应用，这里统一 meta 与默认值
  window.Theme?.init?.();

  // P46：应用中心分组折叠——独立多开、状态持久化、与权限/导航彻底解耦
  const appsGroupFold = (function () {
    const KEY = 'jinglei-chat.apps.groupsExpanded';
    const DEFAULTS = { collab: true, business: false, admin: false };
    const nav = document.getElementById('appsNav');
    const groups = {};
    if (nav) {
      Object.keys(DEFAULTS).forEach((id) => {
        const section = nav.querySelector(`.apps-group[data-group="${id}"]`);
        if (!section) return;
        groups[id] = {
          section,
          toggle: section.querySelector('.apps-group-toggle'),
          panel: section.querySelector('.apps-group-panel'),
        };
      });
    }

    // 只认已知三组的 boolean；损坏/非对象/未知键一律回退默认值，且不把坏值写回
    function readState() {
      const out = { ...DEFAULTS };
      let raw = null;
      try { raw = localStorage.getItem(KEY); } catch { return out; }
      if (!raw) return out;
      let parsed;
      try { parsed = JSON.parse(raw); } catch { return out; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
      Object.keys(DEFAULTS).forEach((id) => {
        if (typeof parsed[id] === 'boolean') out[id] = parsed[id];
      });
      return out;
    }
    let state = readState();

    function visibleItems(id) {
      const panel = groups[id]?.panel;
      if (!panel) return [];
      return Array.prototype.filter.call(
        panel.querySelectorAll('.apps-nav-item'), (el) => !el.classList.contains('hidden'),
      );
    }

    // 写入时剔除当前不可见组（例如非管理员不保存 admin 键）；不主动写首次进入
    function persist() {
      const payload = {};
      Object.keys(DEFAULTS).forEach((id) => {
        if (!groups[id] || groups[id].section.classList.contains('hidden')) return;
        payload[id] = Boolean(state[id]);
      });
      try { localStorage.setItem(KEY, JSON.stringify(payload)); } catch { /* 隐私模式忽略 */ }
    }

    // inert 兼容回退：aria-hidden + 后代 tabindex=-1；visibility:hidden 由 CSS 过渡延迟负责
    function setPanelInert(panel, on) {
      if (!panel) return;
      if (on) {
        panel.setAttribute('inert', '');
        panel.setAttribute('aria-hidden', 'true');
        panel.querySelectorAll('button, [href], input, select, textarea, [tabindex]').forEach((el) => {
          if (!Object.prototype.hasOwnProperty.call(el.dataset, 'appsPrevTabindex')) {
            const prev = el.getAttribute('tabindex');
            el.dataset.appsPrevTabindex = prev === null ? '__none__' : prev;
          }
          el.setAttribute('tabindex', '-1');
        });
      } else {
        panel.removeAttribute('inert');
        panel.removeAttribute('aria-hidden');
        panel.querySelectorAll('[data-apps-prev-tabindex]').forEach((el) => {
          const prev = el.dataset.appsPrevTabindex;
          delete el.dataset.appsPrevTabindex;
          if (prev === '__none__') el.removeAttribute('tabindex');
          else el.setAttribute('tabindex', prev);
        });
      }
    }

    // 程序化折叠 / 隐藏前先把焦点从 panel 内救到 toggle，避免焦点落进不可见区域
    function rescue(id) {
      const group = groups[id];
      const active = document.activeElement;
      if (!group || !active || active === document.body || !group.panel?.contains(active)) return;
      group.toggle?.focus({ preventScroll: true });
    }

    function apply(id) {
      const group = groups[id];
      if (!group) return;
      const visible = !group.section.classList.contains('hidden');
      const hasItems = visibleItems(id).length > 0;
      const expanded = visible && hasItems && state[id] === true;
      if (!expanded) rescue(id);
      group.section.setAttribute('data-expanded', expanded ? 'true' : 'false');
      group.toggle?.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      if (group.toggle) group.toggle.setAttribute('data-expanded', expanded ? 'true' : 'false');
      // 权限过滤后组内 0 个可见项：禁用 toggle 并强制折叠（内存态不写回存储）
      if (group.toggle) {
        group.toggle.disabled = !hasItems;
        group.toggle.setAttribute('aria-disabled', hasItems ? 'false' : 'true');
      }
      if (!hasItems) state[id] = false;
      setPanelInert(group.panel, !expanded);
    }

    function sync() { Object.keys(groups).forEach((id) => apply(id)); }

    Object.keys(groups).forEach((id) => {
      const { section, toggle } = groups[id];
      if (!toggle) return;
      // 只绑 click：原生 button 自带 Enter/Space 激活，额外绑 keydown 会双触发
      toggle.addEventListener('click', () => {
        if (section.classList.contains('hidden') || toggle.disabled) return;
        state[id] = state[id] !== true;
        apply(id);
        persist();
      });
      apply(id);
    });
    if (nav) requestAnimationFrame(() => nav.classList.remove('no-transition'));

    return { state: () => ({ ...state }), sync, rescue };
  })();
  window.__appsGroupFold = appsGroupFold;

  // P27：vivo/Android 16 的 env(safe-area-inset-top) 在 WebView 里可能恒为 0，
  // 直接用原生 WindowInsets 的真实状态栏高度写入 CSS 变量，所有全屏面板统一消费。
  try {
    const bridge = window.JingleiNativeBridge;
    if (bridge?.isNative && bridge.getSafeInsets) {
      const insets = await bridge.getSafeInsets();
      const root = document.documentElement;
      if (Number(insets?.top) > 0) root.style.setProperty('--safe-top', `${Number(insets.top)}px`);
      if (Number(insets?.bottom) > 0) root.style.setProperty('--safe-bottom', `${Number(insets.bottom)}px`);
    }
  } catch { /* 浏览器端或旧壳不支持时继续用 env() */ }

  // P22：通知点击回跳——尽早注册监听并暂存，避免冷启动时事件早于主程序就绪而丢失。
  window.__pendingNotificationPeer = null;
  window.__pendingCallTap = null;
  window.addEventListener('jinglei-notification-tap', (e) => {
    const detail = e.detail || {};
    const m = /^jinglei-dm-(\d+)$/.exec(String(detail.tag || ''));
    if (m) window.__pendingNotificationPeer = { peerId: Number(m[1]), title: detail.title || '' };
    if (/^jinglei-call-/.test(String(detail.tag || ''))) window.__pendingCallTap = detail;
    // 主程序已就绪则直接跳转/重连
    if (window.__voiceClient?._handleNotificationTap) window.__voiceClient._handleNotificationTap(detail);
  });
  const auth = window.jingleiChatAuth;
  let allowed = true;
  let user = null;
  if (auth && typeof auth.bootstrap === 'function') {
    const result = await auth.bootstrap();
    allowed = result.allowed;
    user = result.user;
  }
  if (!allowed) return; // 未登录：auth-ui 已显示登录页

  // 显示当前用户与登出入口
  if (user) {
    const info = document.getElementById('authUserInfo');
    const logoutBtn = document.getElementById('logoutBtn');
    if (info) {
      if (window.jingleiChatUtil?.setAvatar) window.jingleiChatUtil.setAvatar(info, user, (user.name || user.phone || user.email || '用户')[0]);
      else info.textContent = (user.name || user.phone || user.email || '用户')[0];
      info.title = `${user.name || ''}（${user.phone || user.email || ''}）`;
      info.setAttribute('aria-label', '账号与资料');
      info.classList.remove('hidden');
      // P29 A2-2：头像 → 个人设置面板。移动端 SettingsPanel.open() 会先出 #settingsMenu。
      // 若面板尚未 init（脚本加载/初始化时序竞态），排队到 settings-ready 后补开，不丢点击。
      window.__pendingSettingsOpen = false;
      info.addEventListener('click', () => {
        if (window.SettingsPanel?.open) {
          window.SettingsPanel.open();
          return;
        }
        window.__pendingSettingsOpen = true;
      });
      window.addEventListener('jinglei-chat:settings-ready', () => {
        if (!window.__pendingSettingsOpen) return;
        window.__pendingSettingsOpen = false;
        window.SettingsPanel?.open?.();
      });
    }
    if (logoutBtn && auth) {
      logoutBtn.classList.remove('hidden');
      logoutBtn.addEventListener('click', () => auth.logout());
    }
    // 个人设置面板（资料/主题/导出/退出/关于）
    window.SettingsPanel?.init?.({
      user,
      onLogout: () => auth.logout(),
    });
    // 资料更新后刷新好友列表，让通讯录显示新姓名
    window.addEventListener('jinglei-chat:profile', () => client.chat?.refresh?.());
    // 终端编号退居内部（隐藏节点），界面不再显示
    const myAccount = document.getElementById('myAccount');
    if (myAccount) {
      const account = user.phone || user.email || '';
      myAccount.textContent = account ? `${user.name || '用户'}（${account}）` : (user.name || '用户');
    }
    // 应用菜单：C 管理后台整组按管理员显隐；第三方对接保留原有单项权限门槛
    fetch('/api/duty/config').then((r) => r.ok ? r.json() : null).then((cfg) => {
      const admin = Boolean(cfg && cfg.admin);
      // 隐藏前先把焦点从即将不可见的 panel 救回标题行，再切显隐；展开态由折叠模块按存储值重算
      appsGroupFold.rescue('admin');
      // C 组（智能体管理 / 用户管理 / 知识库）整组显隐，不再逐项 toggle
      document.getElementById('appsGroupAdmin')?.classList.toggle('hidden', !admin);
      document.getElementById('appsSwitchGroupAdmin')?.classList.toggle('hidden', !admin);
      // 对接规范是对第三方的承诺，只给管理员看；普通客服不需要也不该看到
      appsGroupFold.rescue('business');
      document.getElementById('appOpenapi')?.classList.toggle('hidden', !admin);
      document.getElementById('appsSwitchOpenapi')?.classList.toggle('hidden', !admin);
      // 只切 .hidden，不改用户已切换的展开态；隐藏组会被强制折叠 + inert
      appsGroupFold.sync();
    }).catch(() => {});
  } else {
    // 开发模式（未开启鉴权）下没有账号信息
    const myAccount = document.getElementById('myAccount');
    if (myAccount) myAccount.textContent = '未登录（开发模式）';
  }

  const client = new VoiceClient();
  // P3：把当前登录用户注入聊天模块（用于区分自己的消息）
  client.authUser = user;
  if (user && client.chat) {
    client.chat.setMyUserId(user.id);
    client.chat.setMe?.(user);
  }

  // P29：会话过期的运行时自愈。App 久置后 WebView 仍在内存、会话已过期，
  // bootstrap 只在首屏校验一次，回到前台会停在「半登录」界面。这里在
  // 原生 resume / 页面重新可见 / 定时兜底三处校验，失效就停通话+跳登录页。
  if (user && auth?.checkSession) {
    let checking = false;
    const guardSession = (opts = {}) => {
      if (checking) return;
      // 不再因 navigator.onLine 误报（App 冻结恢复常见）直接跳过；交给 checkSession 判断。
      checking = true;
      // 原生 resume 是会话过期的核心触发点，网络异常时重试一次，避免漏检。
      auth.checkSession({ retryOnNetworkError: !!opts.fromNative }).then((valid) => {
        if (valid === false) {
          // 重载让 bootstrap 统一判定并停掉 WS/通话/定时器，避免留半登录残留态；
          // 本地 token 一并清掉，原生后台信使不会再拿旧凭据重试。
          try { localStorage.removeItem('jinglei-session-token'); } catch { /* ignore */ }
          window.location.reload();
        }
      }).catch(() => {}).finally(() => { checking = false; });
    };
    // 原生权威 resume 事件：带重试参数
    window.addEventListener('jinglei-app-resume', () => guardSession({ fromNative: true }));
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') guardSession();
    });
    // 定时兜底：前台久置（如一直亮屏）也能发现过期，5 分钟一次。
    setInterval(guardSession, 5 * 60 * 1000);
  }
  // P8：聊聊（朋友圈式动态）
  client.moments = window.createMoments?.({ myUserId: user?.id, myName: user?.name });

  // P19：Capacitor 原生壳启动后台信使。WebView 退到后台被冻结后，
  // 由原生长连接继续接收私聊消息并弹系统通知；好友名映射用于通知标题。
  const startNativeMessenger = () => {
    const bridge = window.JingleiNativeBridge;
    if (!bridge?.isNative || !user?.id) return;
    // P27：用户可在设置里关闭后台守护；关闭后不再启动前台服务/常驻通知。
    try { if (localStorage.getItem('jinglei-chat-guardian') === '0') return; } catch { /* ignore */ }
    const friends = client.chat?.getState?.()?.friends || [];
    const contacts = {};
    friends.forEach((f) => { if (f?.id != null) contacts[f.id] = f.remark || f.name || String(f.id); });
    bridge.startMessenger?.(user.id, contacts, client.clientKey);
  };
  if (user?.id) {
    // 好友列表拉到后再同步一次联系人名，让后台通知显示正确昵称
    window.addEventListener('jinglei-chat:friends', startNativeMessenger);
    setTimeout(startNativeMessenger, 1500);
    window.addEventListener('jinglei-guardian-change', (e) => {
      if (e.detail?.enabled) startNativeMessenger();
    });
  }

  // 供自动化测试读取内部状态
  window.__voiceClient = client;

  // 网关管理入口（大屏「会议」按钮）：自动进会议「加入会议」标签 +
  // 左侧一级菜单显示「返回大屏」。会议只是培训/开会的非核心功能，票据来自
  // 网关且不预检坐席在线；返回时跳回网关传来的 back 地址（大屏 alarm 页）。
  try {
    if (window.jingleiDutyGateway?.fromGateway?.()) {
      const back = window.jingleiDutyGateway.backUrl?.() || '';
      const backBtn = document.getElementById('navBackToScreen');
      if (backBtn) {
        backBtn.classList.remove('hidden');
        backBtn.addEventListener('click', () => {
          // 只允许 http(s) 或站内相对地址，避免被当作开放重定向跳板
          if (/^https?:\/\//i.test(back) || /^\/(?!\/)/.test(back)) window.location.href = back;
        });
      }
      // 切到会议应用并停在「加入会议」标签。延迟一拍确保 client 绑定完成。
      setTimeout(() => {
        try {
          client._switchNav('apps');
          client._openApp?.('meet');
          client._showMeetTab?.('join');
        } catch { /* 会议模块未就绪时保持默认视图，不影响登录 */ }
      }, 50);
    }
  } catch { /* 来源识别失败时按普通首页使用 */ }

  // P22：消费冷启动期间暂存的"点通知进来"意图，打开对应会话
  const pending = window.__pendingNotificationPeer;
  if (pending?.peerId) {
    window.__pendingNotificationPeer = null;
    setTimeout(() => client._handleNotificationTap({ tag: `jinglei-dm-${pending.peerId}`, title: pending.title }), 200);
  }
  const pendingCall = window.__pendingCallTap;
  if (pendingCall) {
    window.__pendingCallTap = null;
    setTimeout(() => client._handleNotificationTap(pendingCall), 200);
  }
})();
