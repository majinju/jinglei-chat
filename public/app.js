/**
 * 完整首页启动逻辑。
 * VoiceClient 类本体在 core/voice-client.js；首页专属的导航/会议方法
 * 分别在 core/client-shell.js 与 core/client-meeting.js（原型注入）。
 * 本文件只做鉴权门禁、用户信息注入与实例化，供完整首页 index.html 加载。
 */
(async function bootstrapApp() {
  // 主题：首屏已由内联脚本预应用，这里统一 meta 与默认值
  window.Theme?.init?.();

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
      info.classList.remove('hidden');
      // 头像 → 个人设置面板
      info.addEventListener('click', () => window.SettingsPanel?.open?.());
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
    // 应用菜单：「用户管理」「第三方对接」仅管理员可见（以服务端判定为准）
    fetch('/api/duty/config').then((r) => r.ok ? r.json() : null).then((cfg) => {
      const admin = Boolean(cfg && cfg.admin);
      const btn = document.getElementById('appUsers');
      if (btn) btn.classList.toggle('hidden', !admin);
      const sw = document.getElementById('appsSwitchUsers');
      if (sw) sw.classList.toggle('hidden', !admin);
      // 对接规范是对第三方的承诺，只给管理员看；普通客服不需要也不该看到
      const apiBtn = document.getElementById('appOpenapi');
      if (apiBtn) apiBtn.classList.toggle('hidden', !admin);
      const apiSw = document.querySelector('#appsSwitch [data-app="openapi"]');
      if (apiSw) apiSw.classList.toggle('hidden', !admin);
      const agentBtn = document.getElementById('appAgents');
      if (agentBtn) agentBtn.classList.toggle('hidden', !admin);
      const agentSw = document.getElementById('appsSwitchAgents');
      if (agentSw) agentSw.classList.toggle('hidden', !admin);
      const kbBtn = document.getElementById('appKnowledge');
      if (kbBtn) kbBtn.classList.toggle('hidden', !admin);
      const kbSw = document.getElementById('appsSwitchKnowledge');
      if (kbSw) kbSw.classList.toggle('hidden', !admin);
      const modelBtn = document.getElementById('appModels');
      if (modelBtn) modelBtn.classList.toggle('hidden', !admin);
      const modelSw = document.getElementById('appsSwitchModels');
      if (modelSw) modelSw.classList.toggle('hidden', !admin);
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
    if (window.webthDutyGateway?.fromGateway?.()) {
      const back = window.webthDutyGateway.backUrl?.() || '';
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
