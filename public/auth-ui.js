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

  async function bootstrap() {
    try {
      const cfgRes = await fetch('/api/config');
      if (cfgRes.ok) config = await cfgRes.json();
    } catch { /* 离线时用默认 */ }
    if (!config.authEnabled) return { allowed: true, user: null, config };

    try {
      const meRes = await fetch('/api/me');
      if (meRes.ok) {
        const me = await meRes.json();
        return { allowed: true, user: me.user, config };
      }
    } catch { /* 视为未登录 */ }
    showAuthPage('login');
    return { allowed: false, user: null, config };
  }

  window.jingleiChatAuth = { bootstrap, logout, showAuthPage, hideAuthPage, getConfig: () => config };
})();
