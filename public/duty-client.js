'use strict';

/**
 * 客服中心网关端引导（在 auth-ui.js 之前加载）
 * ------------------------------------------------------------------
 * 网关大屏点击「呼叫客服」后打开：
 *   /?ticket=<一次性票据>&autocall=duty
 * 这里把票据换成 webth 会话 Cookie，并从地址栏移除票据（防泄露/刷新重放）。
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

  async function consumeTicket() {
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
    url.searchParams.delete('ticket');
    history.replaceState(null, '', url.pathname + url.search + url.hash);
  }

  // P29：父窗口（网关大屏）点击通话中的按钮请求挂断
  window.addEventListener('message', (e) => {
    if (e?.data && e.data.type === 'cs-hangup') {
      const vc = window.__voiceClient;
      try { vc?.endCall?.(true, 'hangup'); } catch { /* ignore */ }
    }
  });

  window.webthDutyGateway = {
    consumeTicket,
    autoFlag: () => new URL(window.location.href).searchParams.get('autocall') || '',
    // 第三方标准接入：按账号直呼 / 视频呼叫 / API 密钥（仅本页读取，不落存储）
    autoUser: () => new URL(window.location.href).searchParams.get('autocallUser') || '',
    autoVideo: () => new URL(window.location.href).searchParams.get('video') || '',
    apiKey: () => new URL(window.location.href).searchParams.get('apiKey') || '',
    // P29：网关内嵌呼叫组件模式，app.js 据此把通话状态回报父窗口
    widget: () => new URL(window.location.href).searchParams.get('widget') === '1',
    showError,
  };
})();
