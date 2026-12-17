'use strict';

/**
 * 移动端导航增强（P40）
 * ------------------------------------------------------------------
 * 1. 一级菜单（聊天 / 通讯录 / 应用中心）支持左右滑动切换；
 * 2. 下级页面（会话、联系人资料、设置、会议、聊聊、内嵌应用）支持
 *    「左边缘右滑返回」+ 安卓实体返回键 + 浏览器返回按钮；
 * 3. 通过 History API 与页面内的返回按钮保持同步，避免只靠左上角按钮返回。
 */
(() => {
  /** 真正的一级菜单：会议/聊聊已移入应用中心，不再参与一级滑动 */
  const PRIMARY_NAVS = ['chat', 'contacts', 'apps'];
  const CENTER_NAVS = ['meet', 'moments'];
  const SWIPE_MIN = 64;
  const EDGE_MAX = 40;
  const SWIPE_MAX_MS = 900;

  let stack = [];
  let lastPrimary = 'chat';
  let lastBackAt = 0;
  let lastPopAt = 0;

  const $ = (id) => document.getElementById(id);
  const client = () => window.__voiceClient;
  const isMobile = () => window.matchMedia('(max-width: 920px)').matches;
  const visible = (node) => Boolean(node && !node.classList.contains('hidden'));
  const historyOk = () => typeof history !== 'undefined' && typeof history.pushState === 'function';
  const top = () => stack[stack.length - 1] || null;

  /**
   * 内嵌应用 iframe 的统一导航入口（#12）。
   * 根因：给 iframe 赋 src= 会在浏览器的「联合会话历史」里插入一条独立记录，
   * 下一次原生 history.back() 被 iframe 消费（只回退 iframe 自身），顶层不触发
   * popstate —— 表现为第二轮返回完全无效、UI 卡在子应用页。
   * 用 iframe.contentWindow.location.replace() 导航不产生该记录；
   * 但它不会改写 iframe 的 src 属性，所以用 data-jinglei-frame-url 记录目标地址，
   * 所有原先读 frame.src 的地方改读 frameUrl()。
   */
  function frameNav(frame, url) {
    if (!frame) return;
    const target = new URL(url, location.href).href;
    try {
      frame.contentWindow.location.replace(target);
    } catch {
      frame.src = target;
    }
    frame.dataset.jingleiFrameUrl = url;
  }

  function frameUrl(frame) {
    return frame?.dataset?.jingleiFrameUrl || frame?.src || '';
  }

  function pushHistory() {
    if (!isMobile() || !historyOk()) return;
    try { history.pushState({ __jingleiNav: stack.length }, ''); } catch { /* 隐私模式忽略 */ }
  }

  function replaceHistory() {
    if (!historyOk() || !history.state?.__jingleiNav) return;
    try { history.replaceState({ __jingleiNav: stack.length }, ''); } catch { /* ignore */ }
  }

  /** 进入下级页面：push 一层；同一页面重复进入不重复计数 */
  function enter(key, options = {}) {
    if (!key) return;
    const current = top();
    if (current?.key === key) {
      if (options.returnNav) current.returnNav = options.returnNav;
      return;
    }
    stack.push({ key, ...options });
    pushHistory();
  }

  /** 由业务模块直接关闭下级页面时，同步清理栈（经由返回键关闭时栈已弹出，这里无操作） */
  function leave(key) {
    const i = stack.map((e) => e.key).lastIndexOf(key);
    if (i < 0) return;
    stack.splice(i, 1);
    replaceHistory();
  }

  function clear() {
    if (!stack.length) return;
    stack = [];
    replaceHistory();
  }

  function blockingLayerVisible() {
    return visible($('panelCall')) || visible($('incoming')) ||
      Boolean(document.querySelector('.img-lightbox:not(.hidden)'));
  }

  /** 弹窗/图片查看器优先关闭，避免返回时下层页面先跳走 */
  function closeOverlay() {
    // P28：PC 表单弹窗由 FormHost 接管；移动子页返回 false，交给 back 栈 pop。
    if (window.FormHost?.closeTop?.()) return true;
    const lightbox = document.querySelector('.img-lightbox:not(.hidden)');
    if (lightbox) { lightbox.remove(); return true; }
    for (const id of ['logoutConfirm', 'profileEditModal']) {
      const node = $(id);
      if (visible(node)) { node.classList.add('hidden'); return true; }
    }
    return false;
  }

  function subpageOpen() {
    const c = client();
    return Boolean(
      window.SettingsPanel?.isOpen?.() ||
      c?._addFriendOpen ||
      visible($('contactProfile')) ||
      visible($('chatWindow')) ||
      (c && CENTER_NAVS.includes(c.activeNav)) ||
      c?._appsSubOpen ||
      document.querySelector('.img-lightbox:not(.hidden)') ||
      visible($('profileEditModal')) || visible($('logoutConfirm')) ||
      window.FormHost?.isOpen?.()
    );
  }

  /** 真正执行「回到上一级」：按 DOM 当前状态判定，栈条目只提供来源信息 */
  function applyBack(entry) {
    if (closeOverlay()) return true;
    // 通话/来电期间不响应返回，防止手势或实体键误挂断
    if (visible($('panelCall')) || visible($('incoming'))) return true;

    // P28：移动表单子页由导航栈 pop 出来，关闭时带 fromNav 防止二次消费层级。
    if (entry?.formKey && window.FormHost?.close?.(entry.formKey, { fromNav: true })) return true;

    // P35：流程编排是智能体管理 iframe 内的下级页，返回时先回到智能体管理，
    // 而不是直接退出整个应用面板（否则表现为「不是上一个完整功能页面」）。
    if (entry?.key === 'floweditor') {
      const c = client();
      const frame = document.getElementById('appsFrame');
      if (frame) {
        frameNav(frame, '/agent-admin.html?embed=1');
        if (c?.dom?.appsViewTitle) c.dom.appsViewTitle.textContent = '智能体管理';
        // 返回后仍停留在智能体管理应用页，不恢复二级菜单、不清空 iframe。
        if (c) { c._appsSubOpen = true; c.activeApp = 'agents'; c._syncMobileMain?.(); }
      }
      return true;
    }

    const settings = window.SettingsPanel;
    if (settings?.isOpen?.()) {
      if (isMobile() && !settings.isMenu?.()) { settings.showMenu?.(true); return true; }
      settings.close?.();
      return true;
    }

    const c = client();
    if (c?._addFriendOpen) { c._onChatViewEvent?.('addfriend-close'); return true; }
    if (visible($('contactProfile'))) { c?.chat?.closeContactProfile?.(); return true; }
    if (visible($('chatWindow'))) { c?.chat?.closeDm?.(); return true; }
    if (entry?.key === 'dm' || entry?.key === 'addfriend' || entry?.key === 'contact-profile') return true;

    if (c && CENTER_NAVS.includes(c.activeNav)) {
      c._switchNav(entry?.returnNav || lastPrimary || 'apps');
      return true;
    }
    if (entry?.key === 'appframe' || (c?.activeNav === 'apps' && c?._appsSubOpen)) {
      // P19：返回应用中心二级菜单——彻底收起 iframe 视图，移动端让列表栏恢复显示。
      // 关键：必须先 _closeAppsPanel 再 _switchNav，否则 appsView 会以 apps-home 空态
      // 覆盖在二级菜单上，表现为「第一次返回是空白页」。
      if (c) {
        c._appsSubOpen = false;
        c.activeApp = 'duty';
        c._closeAppsPanel?.();
        c._switchNav('apps');
      }
      const view = document.getElementById('appsView');
      const frame = document.getElementById('appsFrame');
      if (frame) frameNav(frame, 'about:blank');
      // PC 保留 apps-home 提示态；移动端列表栏已恢复，appsView 必须彻底隐藏
      if (isMobile()) view?.classList.add('hidden');
      else if (view && !view.classList.contains('apps-home')) view.classList.add('apps-home');
      if (c?.dom?.appsViewTitle) c.dom.appsViewTitle.textContent = '应用中心';
      document.querySelectorAll('.apps-nav-item, .apps-switch-item').forEach((b) => b.classList.remove('active'));
      // 回到二级菜单：恢复手机端应用切换条（进入子应用时已隐藏）
      document.getElementById('appShell')?.classList.remove('apps-sub-open');
      c?.chat?.refresh?.();
      return true;
    }
    return false;
  }

  /**
   * 返回上一级：立即落 UI，再消费对应的 history 条目（移动端）。
   * 浏览器自带的返回按钮直接走 popstate，两条路径共用 applyBack。
   */
  /**
   * 返回上一级。两端共用同一栈/applyBack；平台分流只看调用来源：
   * - Capacitor Java 调 back({native:true})：根级返回 false → Java 2.5s 双击窗口 + 原生 Toast；
   * - Web 端调 back()：根级同样返回 false，但 JS 不拦 history、不弹任何退出提示，
   *   由浏览器自身的 history 后退语义结束。
   * options.native 仅为来源标记，不再触发任何 JS 侧退出逻辑。
   */
  function back(options = {}) {
    if (!stack.length) return applyBack(null);
    const entry = stack.pop();
    const now = Date.now();
    // 浏览器左边缘手势自带一次 history.back()，此时不能再调一次，否则会直接退出页面
    const shouldConsumeHistory = options.useHistory !== false && isMobile() && historyOk() &&
      Boolean(history.state?.__jingleiNav) && now - lastPopAt > 350;
    const handled = applyBack(entry);
    if (shouldConsumeHistory) {
      lastBackAt = now;
      try { history.back(); } catch { lastBackAt = 0; }
    } else if (options.useHistory === false) {
      // 浏览器手势会自己发 popstate，标记一下避免重复消费同一层返回
      lastBackAt = now;
    }
    return handled;
  }

  window.addEventListener('popstate', () => {
    const now = Date.now();
    if (now - lastBackAt < 700) return; // 自己触发的 history.back()，UI 已同步处理
    lastPopAt = now;
    const entry = stack.pop();
    if (entry) applyBack(entry);
  });

  /** 由 _switchNav 调用：一级菜单切换清空下级栈，应用中心入口进入时压栈 */
  function onNavChanged(name, previous) {
    if (PRIMARY_NAVS.includes(name)) {
      lastPrimary = name;
      clear();
      return;
    }
    if (CENTER_NAVS.includes(name) && PRIMARY_NAVS.includes(previous)) {
      enter(name, { returnNav: previous });
    }
  }

  /** 四个一级菜单的滑动顺序：聊天 / 通讯录 / 应用 / 设置（头像） */
  function nextPrimary(current, delta) {
    if (current === 'settings') return delta > 0 ? 'chat' : 'apps';
    const index = PRIMARY_NAVS.indexOf(current);
    if (index < 0) return null;
    const next = index + delta;
    if (next >= PRIMARY_NAVS.length) return 'settings';
    if (next < 0) return 'settings';
    return PRIMARY_NAVS[next];
  }

  function switchPrimary(delta) {
    const c = client();
    if (!c) return;
    const current = window.SettingsPanel?.isOpen?.() ? 'settings' : c.activeNav;
    const next = nextPrimary(current, delta);
    if (!next || next === current) return;
    if (next === 'settings') {
      window.SettingsPanel?.open?.();
      return;
    }
    if (current === 'settings') window.SettingsPanel?.close?.();
    c._switchNav(next, delta);
  }

  function ignoredTarget(target) {
    if (!(target instanceof Element)) return false;
    return Boolean(target.closest(
      'input, textarea, select, [contenteditable="true"], iframe, video, canvas, ' +
      '.rail, .call-layer, .meet-tools, .meet-chat-drawer, .member-filmstrip, ' +
      '.apps-switch, .settings-nav, .emoji-grid, .scroll-x'
    ));
  }

  let startPoint = null;
  function onTouchStart(e) {
    startPoint = null;
    if (!isMobile() || e.touches.length !== 1 || blockingLayerVisible()) return;
    const touch = e.touches[0];
    // 即使起点在 iframe 等忽略区，也记录边缘返回手势（只影响一级菜单滑动）
    startPoint = { x: touch.clientX, y: touch.clientY, at: Date.now(), ignored: ignoredTarget(touch.target) };
  }

  function onTouchEnd(e) {
    const start = startPoint;
    startPoint = null;
    if (!start || !isMobile() || blockingLayerVisible() || !e.changedTouches.length) return;
    const touch = e.changedTouches[0];
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    if (Date.now() - start.at > SWIPE_MAX_MS) return;
    if (Math.abs(dx) < SWIPE_MIN || Math.abs(dx) <= Math.abs(dy) * 1.4) return;

    // 设置是一级菜单，其菜单页/分区页都不再自行处理滑动，统一由这里切换四个一级菜单
    if (window.SettingsPanel?.isOpen?.()) {
      if (e.target.closest?.('input, textarea, select, [contenteditable="true"]')) return;
      switchPrimary(dx < 0 ? 1 : -1);
      return;
    }
    if (subpageOpen()) {
      // 下级页面：仅左边缘右滑返回，避免误触页面内横向滚动
      if (start.x <= EDGE_MAX && dx > 0) back({ useHistory: false });
      return;
    }
    if (start.ignored) return;
    // 一级菜单：左滑下一个、右滑上一个（含第四个「设置」）
    switchPrimary(dx < 0 ? 1 : -1);
  }

  document.addEventListener('touchstart', onTouchStart, { passive: true });
  document.addEventListener('touchend', onTouchEnd, { passive: true });
  // 原生 Activity 在 JS 未消费时自行退出；此事件供旧版壳/其他宿主复用
  window.addEventListener('jinglei-android-back', () => back());

  window.JingleiNavigation = {
    enter,
    leave,
    clear,
    back,
    isMobile,
    onNavChanged,
    frameNav,
    frameUrl,
    get stack() { return stack.slice(); },
    get lastPrimary() { return lastPrimary; },
  };
})();
