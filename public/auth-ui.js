'use strict';

/**
 * P2 认证 UI（登录 / 注册 / 门禁）
 * ------------------------------------------------------------------
 * - 与后端 /api/auth/* 交互，fetch 自动带 cookie（same-origin）。
 * - bootstrap()：先取 /api/config 与 /api/me；
 *   · authEnabled=false → 直接放行（开发/现有测试兼容）；
 *   · 已登录 → 放行；
 *   · 未登录 → 显示认证页，阻断主程序。
 * - 演示模式（demoShowCode）在验证码框旁显示下发的 devCode。
 */

(function () {
  const qs = (s, r = document) => r.querySelector(s);
  // 应用显示名由服务端注入（APP_NAME 环境变量），前端只读 meta，避免多处硬编码
  const APP_NAME = qs('meta[name="app-name"]')?.content || '静雷聊天';

  // 桌面端由 preload 注入 serverConfig；浏览器里为 undefined，登录页不显示服务器设置
  const serverConfig = window.serverConfig?.isDesktop ? window.serverConfig : null;
  let currentServerUrl = '';

  let config = { authEnabled: false, allowSignup: true, demoShowCode: false };
  let devCode = '';

  /** 主界面外壳显隐（P6 重构后容器为 #appShell，.page 仅作兼容兜底） */
  function setShellVisible(visible) {
    const shell = qs('#appShell') || qs('.page');
    if (shell) shell.classList.toggle('hidden', !visible);
  }

  function showAuthPage(mode) {
    const app = qs('#authPage');
    if (!app) return;
    app.classList.remove('hidden');
    setShellVisible(false);
    renderForm(mode || 'login');
  }

  function hideAuthPage() {
    const app = qs('#authPage');
    if (app) app.classList.add('hidden');
    setShellVisible(true);
  }

  function renderForm(mode) {
    const box = qs('#authCard');
    if (!box) return;
    box.dataset.mode = mode || 'login';
    const signup = mode === 'register';
    const forgot = mode === 'forgot';
    box.innerHTML = `
      <div class="auth-head">
        <img class="auth-logo" src="/logo.svg" alt="${APP_NAME}">
        <h2>${signup ? '创建账号' : forgot ? '重置密码' : `登录${APP_NAME}`}</h2>
        <p class="auth-sub">${signup ? '注册后即可使用语音/会议/聊天' : forgot ? '通过注册邮箱验证码设置新密码' : `${APP_NAME} · 随时沟通`}</p>
      </div>
      ${forgot ? '' : `
      <div class="auth-tabs">
        <button type="button" class="auth-tab ${signup ? '' : 'active'}" data-auth-tab="login">登录</button>
        <button type="button" class="auth-tab ${signup ? 'active' : ''}" data-auth-tab="register">注册</button>
      </div>`}
      <form id="authForm" class="auth-form">
        ${signup ? `
          <label>手机号<input id="authPhone" name="phone" inputmode="numeric" maxlength="20" placeholder="13800000000" required></label>
        ` : ''}
        <label>${signup ? '邮箱' : forgot ? '注册邮箱' : '账号（手机号或邮箱）'}
          <input id="authEmail" name="account" ${signup || forgot ? 'type="email" placeholder="you@example.com"' : 'placeholder="手机号或邮箱"'} required>
        </label>
        <label>${forgot ? '新密码' : '密码'}<input id="authPassword" name="password" type="password" minlength="6" placeholder="至少 6 位" required></label>
        ${signup ? `
          <label>姓名<input id="authName" name="name" placeholder="你的昵称"></label>
        ` : ''}
        ${signup || forgot ? `
          <div class="auth-code-row">
            <label>邮箱验证码<input id="authCode" name="code" inputmode="numeric" maxlength="6" placeholder="6 位验证码" required></label>
            <button id="sendCodeBtn" type="button" class="btn btn-secondary auth-send">发送验证码</button>
          </div>
          <div id="devCodeHint" class="auth-devcode hidden"></div>
        ` : ''}
        <div id="authError" class="auth-error hidden" role="alert"></div>
        <button id="authSubmit" type="submit" class="btn btn-primary auth-submit">${signup ? '注册并登录' : forgot ? '重置密码' : '登录'}</button>
        ${forgot ? '<button type="button" id="backLoginBtn" class="btn btn-ghost auth-back">返回登录</button>' : ''}
        ${!signup && !forgot ? '<button type="button" id="forgotBtn" class="btn btn-ghost auth-back">忘记密码？</button>' : ''}
        ${serverConfig ? `
        <div class="auth-server">
          <button type="button" id="serverToggle" class="auth-server-toggle">服务器设置 ${currentServerUrl ? `· ${escapeHtml(currentServerUrl)}` : ''} <span id="serverArrow">▼</span></button>
          <div id="serverBox" class="auth-server-box hidden">
            <input id="serverUrl" type="text" value="${escapeHtml(currentServerUrl)}" placeholder="https://example.com:2006" autocomplete="off" spellcheck="false">
            <div class="auth-server-actions">
              <button type="button" id="serverOnline" class="btn btn-ghost btn-xs">线上体验环境</button>
              <button type="button" id="serverLocal" class="btn btn-ghost btn-xs">本机服务</button>
              <button type="button" id="serverApply" class="btn btn-primary btn-xs">切换</button>
            </div>
            <p class="auth-server-tip">默认连接公开体验环境；本机开发可选「本机服务」（需先 npm start）。切换后自动重新加载。</p>
          </div>
        </div>` : ''}
      </form>
    `;
    box.querySelectorAll('[data-auth-tab]').forEach((btn) => {
      btn.addEventListener('click', () => renderForm(btn.dataset.authTab));
    });
    qs('#authForm').addEventListener('submit', onSubmit);
    const sendBtn = qs('#sendCodeBtn');
    if (sendBtn) sendBtn.addEventListener('click', onSendCode);
    qs('#forgotBtn')?.addEventListener('click', () => renderForm('forgot'));
    qs('#backLoginBtn')?.addEventListener('click', () => renderForm('login'));
    if (serverConfig) bindServerSettings();
  }

  function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function bindServerSettings() {
    const toggle = qs('#serverToggle');
    const box = qs('#serverBox');
    const input = qs('#serverUrl');
    toggle?.addEventListener('click', () => {
      box.classList.toggle('hidden');
      const arrow = qs('#serverArrow');
      if (arrow) arrow.textContent = box.classList.contains('hidden') ? '▼' : '▲';
    });
    qs('#serverOnline')?.addEventListener('click', () => { input.value = 'https://trimdata.cn:2006'; });
    qs('#serverLocal')?.addEventListener('click', () => { input.value = 'http://127.0.0.1:3000'; });
    qs('#serverApply')?.addEventListener('click', async () => {
      const btn = qs('#serverApply');
      const url = input.value.trim();
      btn.disabled = true;
      btn.textContent = '连接中…';
      try {
        currentServerUrl = await serverConfig.set(url);
        // 主进程已触发 loadURL 重新加载，这里不再处理
      } catch (err) {
        showError(`服务器切换失败：${err.message || err}`);
        btn.disabled = false;
        btn.textContent = '切换';
      }
    });
  }

  function showError(msg) {
    const el = qs('#authError');
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden');
  }

  async function onSendCode() {
    const email = qs('#authEmail')?.value.trim();
    const btn = qs('#sendCodeBtn');
    if (!email || !/^\S+@\S+\.\S+$/.test(email)) return showError('请先填写正确的邮箱');
    btn.disabled = true;
    btn.textContent = '发送中…';
    // 注册走通用 send-code；忘记密码走 forgot（服务端会校验邮箱已注册）
    const url = qs('#authCard')?.dataset.mode === 'forgot' ? '/api/auth/forgot' : '/api/auth/send-code';
    try {
      const res = await fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || data.error || '发送失败');
      if (data.devCode) {
        devCode = data.devCode;
        const hint = qs('#devCodeHint');
        if (hint) {
          hint.textContent = `演示模式验证码：${data.devCode}`;
          hint.classList.remove('hidden');
        }
      }
      btn.textContent = '已发送';
      setTimeout(() => { btn.disabled = false; btn.textContent = '重新发送'; }, 60000);
    } catch (err) {
      showError(err.message);
      btn.disabled = false;
      btn.textContent = '发送验证码';
    }
  }

  async function onSubmit(e) {
    e.preventDefault();
    const submit = qs('#authSubmit');
    submit.disabled = true;
    submit.textContent = '请稍候…';
    try {
      const mode = qs('#authCard')?.dataset.mode || 'login';
      if (mode === 'forgot') {
        // 忘记密码：重置成功后回到登录页提示
        const res = await fetch('/api/auth/reset', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: qs('#authEmail').value.trim(),
            code: qs('#authCode').value.trim(),
            password: qs('#authPassword').value,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.message || data.error || '重置失败');
        renderForm('login');
        const hint = qs('#authError');
        if (hint) { hint.textContent = '密码已重置，请用新密码登录'; hint.classList.remove('hidden'); hint.classList.add('auth-ok'); }
        return;
      }
      const isRegister = mode === 'register';
      const body = isRegister ? {
        phone: qs('#authPhone').value.trim(),
        email: qs('#authEmail').value.trim(),
        password: qs('#authPassword').value,
        name: qs('#authName')?.value.trim() || '用户',
        code: qs('#authCode').value.trim(),
      } : {
        account: qs('#authEmail').value.trim(),
        password: qs('#authPassword').value,
      };
      const url = isRegister ? '/api/auth/register' : '/api/auth/login';
      const res = await fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || data.error || '操作失败');
      // P19：保存 sessionToken 供 Capacitor 原生后台信使服务复用登录态建立 WS 长连接。
      // 该 token 与 HttpOnly Cookie 指向同一会话，仅存本地、不参与任何业务逻辑。
      if (data.sessionToken) {
        try { localStorage.setItem('jinglei-session-token', data.sessionToken); } catch { /* ignore */ }
      }
      window.location.reload();
    } catch (err) {
      showError(err.message);
      submit.disabled = false;
      submit.textContent = qs('#authPhone') ? '注册并登录' : (qs('#authCard')?.dataset.mode === 'forgot' ? '重置密码' : '登录');
    }
  }

  async function logout() {
    await fetch('/api/auth/logout', { method: 'POST' });
    window.location.reload();
  }

  /**
   * P29：会话有效性运行时校验。App 久置后 WebView 仍在内存里、Cookie/会话已过期，
   * 但 bootstrap() 只在首屏跑一次，用户回到前台会停在「半登录」的尴尬态。
   * 返回 false 表示会话确实失效（明确的 401/403）；网络抖动/5xx 不当作失效，避免误踢。
   */
  async function checkSession(options = {}) {
    if (!config.authEnabled) return true;
    // App 从后台冻结恢复时，首个请求常因网络尚未就绪而失败。明确 401/403
    // 才是会话失效；网络异常默认放行（避免误踢），但原生 resume 场景可要求
    // 短暂延迟后重试一次，避免把「过期会话」当成「网络抖动」放过。
    const attempts = options.retryOnNetworkError ? 2 : 1;
    for (let i = 0; i < attempts; i += 1) {
      try {
        const res = await fetch('/api/me', { credentials: 'same-origin', cache: 'no-store' });
        if (res.status === 401 || res.status === 403) return false;
        if (res.ok) return true;
      } catch { /* 网络异常，下面决定是否重试 */ }
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, 800));
    }
    return true; // 网络异常不误判为会话失效
  }

  async function bootstrap() {
    // 值守中心网关：一次性票据换会话（必须在 /api/me 之前完成）
    if (window.jingleiDutyGateway?.consumeTicket) {
      try { await window.jingleiDutyGateway.consumeTicket(); }
      catch (err) { window.jingleiDutyGateway.showError?.(err.message || '网关自动登录失败'); }
    }
    if (serverConfig) {
      try { currentServerUrl = await serverConfig.get(); } catch { /* 用空值兜底 */ }
    }
    try {
      const cfgRes = await fetch('/api/config');
      if (cfgRes.ok) config = await cfgRes.json();
    } catch { /* 离线时用默认 */ }
    if (!config.authEnabled) return { allowed: true, user: null, config };

    try {
      const meRes = await fetch('/api/me');
      if (meRes.ok) {
        const me = await meRes.json();
        // P19：Cookie 恢复登录时同样保存 token，供原生后台信使使用
        if (me.sessionToken) {
          try { localStorage.setItem('jinglei-session-token', me.sessionToken); } catch { /* ignore */ }
        }
        return { allowed: true, user: me.user, config };
      }
    } catch { /* 视为未登录 */ }
    showAuthPage('login');
    return { allowed: false, user: null, config };
  }

  window.jingleiChatAuth = { bootstrap, logout, checkSession, showAuthPage, hideAuthPage, getConfig: () => config };
})();
