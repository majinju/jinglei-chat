'use strict';

/**
 * 客服中心网关端引导（在 auth-ui.js 之前加载）
 * ------------------------------------------------------------------
 * 网关大屏点击「呼叫客服」后打开：
 *   /?ticket=<一次性票据>&autocall=duty
 * 这里把票据换成 静雷聊天会话 Cookie，并从地址栏移除票据（防泄露/刷新重放）。
 * 真正的呼叫由 app.js 在 WebSocket welcome 后自动发起。
 */
(function () {
  function showError(message) {
    let box = document.getElementById('dutyGatewayError');
    if (!box) {
      box = document.createElement('div');
      box.id = 'dutyGatewayError';
      box.setAttribute('role', 'alert');
      Object.assign(box.style, {
        position: 'fixed', zIndex: '9999', left: '50%', top: '24px', transform: 'translateX(-50%)',
        maxWidth: '90vw', padding: '14px 20px', borderRadius: '10px',
        background: '#fff1f0', color: '#a8071a', border: '1px solid #ffa39e',
        font: '15px/1.5 system-ui, sans-serif', boxShadow: '0 6px 24px rgba(0,0,0,.12)',
      });
      document.body.appendChild(box);
    }
    box.textContent = message;
  }

  /**
   * 跨站 iframe（网关大屏）里第三方 Cookie 会被浏览器拦掉，服务端因此同时返回 session 令牌：
   * 后续 REST 用 `x-session-token` 头、WebSocket 用 `?st=` 携带，媒体/信令都不依赖 Cookie。
   */
  function installTokenBridge(token, parentOrigins) {
    if (!token) return;
    window.__widgetSessionToken = token;
    try { sessionStorage.setItem('jinglei-chat-session-token', token); } catch { /* ignore */ }
    // 票据兑换时服务端下发可信父窗口 origin（票据声明 + FRAME_ANCESTORS）。
    // 刷新页面后从 sessionStorage 恢复，避免守卫在重进后失效。
    if (Array.isArray(parentOrigins) && parentOrigins.length) {
      window.__widgetParentOrigins = window.jingleiChatUtil?.originsOf
        ? window.jingleiChatUtil.originsOf(parentOrigins) : parentOrigins;
      try { sessionStorage.setItem('jinglei-chat-parent-origins', JSON.stringify(window.__widgetParentOrigins)); } catch { /* ignore */ }
    }
    const base = window.fetch ? window.fetch.bind(window) : null;
    if (!base || window.__widgetFetchPatched) return;
    window.__widgetFetchPatched = true;
    window.fetch = function (input, init) {
      const opts = init ? { ...init } : {};
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      const sameOrigin = !/^(https?:)?\/\//i.test(url) || url.startsWith(window.location.origin);
      if (sameOrigin) {
        const headers = new Headers(opts.headers || (typeof input !== 'string' ? input.headers : undefined) || {});
        if (!headers.has('x-session-token')) headers.set('x-session-token', window.__widgetSessionToken);
        opts.headers = headers;
      }
      return base(input, opts);
    };
  }

  let pendingExchange = null;
  /** 兑换结果里的呼叫目标（flag / 被叫 userId）；由服务端票据携带，不经过 URL 参数 */
  let exchanged = null;
  function consumeTicket() {
    if (pendingExchange) return pendingExchange;
    pendingExchange = (async () => {
      const url = new URL(window.location.href);
      const ticket = url.searchParams.get('ticket');
      if (!ticket) return;
      const res = await fetch('/api/duty/gateway/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticket }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || data.error || '网关自动登录失败');
      // 跨站 iframe 拿不到 Cookie，用令牌接续身份（同源页面 Cookie 已生效，令牌只是兜底）
      installTokenBridge(data.session, data.parentOrigins);
      exchanged = { flag: data.flag || 'duty', targetUserId: Number(data.targetUserId) || 0 };
      url.searchParams.delete('ticket');
      history.replaceState(null, '', url.pathname + url.search + url.hash);
    })();
    return pendingExchange;
  }

  // 父窗口请求挂断：校验「确实是自己的父窗口 + 来源在票据/全局白名单内」。
  // 只靠票据登录并不足以保护这条命令通道——任意页面拿到 window 引用都能 postMessage。
  window.addEventListener('message', (e) => {
    if (e?.data?.type !== 'cs-hangup') return;
    if (!window.jingleiChatUtil?.isTrustedParent?.(e)) return;
    const vc = window.__voiceClient;
    try { vc?.endCall?.(true, 'hangup'); } catch { /* ignore */ }
  });

  // 票据兑换的 Promise 暴露给 app.js：WS 首连要等令牌就绪，否则会被 401 拒绝。
  // 只有「带票据 / 内嵌组件」的入口才需要这层等待，普通登录页不能因此卡住连接。
  const bootParams = new URL(window.location.href).searchParams;
  if (bootParams.get('ticket') || bootParams.get('widget') === '1') {
    window.__widgetAuthPromise = consumeTicket().catch((err) => {
      showError(err.message || '网关自动登录失败');
    });
  }

  // 刷新/重进（iframe 内重新加载）后从本标签页会话恢复令牌，避免退回登录页
  try {
    const saved = sessionStorage.getItem('jinglei-chat-session-token');
    const savedOrigins = JSON.parse(sessionStorage.getItem('jinglei-chat-parent-origins') || '[]');
    if (saved) installTokenBridge(saved, savedOrigins);
  } catch { /* ignore */ }

  window.jingleiDutyGateway = {
    consumeTicket,
    autoFlag: () => new URL(window.location.href).searchParams.get('autocall') || '',
    // 第三方标准接入：按账号直呼（账号只是标识，真正的 userId 由服务端票据携带）
    autoUser: () => new URL(window.location.href).searchParams.get('autocallUser') || '',
    autoVideo: () => new URL(window.location.href).searchParams.get('video') || '',
    // 票据兑换后回填：内嵌组件据此知道自己要呼叫谁，浏览器侧不持有任何 API 密钥
    exchanged: () => exchanged,
    targetUserId: () => exchanged?.targetUserId || 0,
    // P29：网关内嵌呼叫组件模式，app.js 据此把通话状态回报父窗口
    widget: () => new URL(window.location.href).searchParams.get('widget') === '1',
    // P30：常驻待命模式（网关大屏保持在线，等坐席反叫），不自动发起呼叫
    standby: () => new URL(window.location.href).searchParams.get('stay') === '1',
    // 网关管理入口：大屏「会议」按钮带 from=gateway 进来，切到会议页并显示「返回大屏」
    fromGateway: () => new URL(window.location.href).searchParams.get('from') === 'gateway',
    backUrl: () => new URL(window.location.href).searchParams.get('back') || '',
    showError,
  };
})();
