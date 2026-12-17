/**
 * 首页外壳：导航/布局/应用页/联系人发起呼叫
 *
 * 从原 app.js 拆出的首页专属方法：以原型注入的方式挂回 VoiceClient，
 * 方法体逐字保留、零逻辑改动。轻量通话页（/widget.html）不加载本文件。
 */
(() => {
  const { prototype } = VoiceClient;

  // #12：内嵌 iframe 必须走统一导航入口，避免 src= 污染联合会话历史；
  // navigation.js 在 client-shell.js 之后加载，因此运行时按需取用并保留兜底。
  const frameNav = (frame, url) => {
    const nav = window.JingleiNavigation;
    if (nav?.frameNav) nav.frameNav(frame, url);
    else if (frame) frame.src = new URL(url, location.href).href;
  };
  const frameUrl = (frame) => window.JingleiNavigation?.frameUrl?.(frame) || frame?.src || '';


  // ---------------- UI ----------------

  // ---------------- 导航与视图 ----------------

  /**
   * 切换主导航：chat（聊天）/ contacts（通讯录）/ meet（会议）。
   * 只切换列表页与主区域视图，绝不中断进行中的通话或会议。
   * @param {'chat'|'contacts'|'meet'} name
   */
  prototype._switchNav = function (name, direction) {
    const previousNav = this.activeNav;
    this.activeNav = name;
    // P42：一级切换带方向感，左右滑动尤其需要过渡反馈
    const order = ['chat', 'contacts', 'apps', 'meet', 'moments'];
    const prevIndex = order.indexOf(previousNav);
    const nextIndex = order.indexOf(name);
    const slideDir = direction || ((nextIndex >= prevIndex || prevIndex < 0) ? 1 : -1);
    const shell = this.dom.appShell;
    if (shell && previousNav && previousNav !== name) {
      shell.classList.remove('nav-slide-left', 'nav-slide-right');
      void shell.offsetWidth;
      shell.classList.add(slideDir > 0 ? 'nav-slide-left' : 'nav-slide-right');
      setTimeout(() => shell.classList.remove('nav-slide-left', 'nav-slide-right'), 480);
    }
    // P9：一级菜单常驻——点任意导航项时关闭设置页/二级菜单，避免其全屏层盖住新视图
    window.SettingsPanel?.close?.();
    const isChat = name === 'chat';
    const isContacts = name === 'contacts';
    const isMeet = name === 'meet';
    const isMoments = name === 'moments';
    const isApps = name === 'apps';
    // P41/P42：切走应用中心即清空下级页状态，避免切回来仍停在会议/聊聊
    if (!isApps) {
      this._appsSubOpen = false;
      this.activeApp = 'duty';
      this.dom.appShell?.classList.remove('apps-meet', 'apps-moments');
    } else if (previousNav === 'apps') {
      // 已在此页再点应用中心：回到不带任何选中态的入口首页
      this._appsSubOpen = false;
      this._closeAppsPanel?.();
      window.JingleiNavigation?.clear?.();
    }
    // 离开通讯录时强制收起「添加好友」页，避免与列表页叠加导致布局变形
    if (!isContacts && this._addFriendOpen) {
      this._addFriendOpen = false;
      this.chat?.closeAddFriend?.();
    }
    if (!isContacts) this.chat?.closeContactProfile?.();
    this.dom.navChat.classList.toggle('active', isChat);
    this.dom.navContacts.classList.toggle('active', isContacts);
    this.dom.navMeet.classList.toggle('active', isMeet);
    this.dom.navMoments?.classList.toggle('active', isMoments);
    this.dom.navApps?.classList.toggle('active', isApps);
    // 聊聊：列表栏收起，主区域全宽展示动态流
    this.dom.appShell?.classList.toggle('moments-mode', isMoments);
    this.dom.viewChatList.classList.toggle('hidden', !isChat);
    this.dom.viewContacts.classList.toggle('hidden', !isContacts);
    // P41：应用中心的会议入口也用 #viewMeet，但保留左侧二级菜单；入会后由舞台替换
    this.dom.viewMeet.classList.toggle('hidden', !((isMeet && !this.meetingActive) || (isApps && this.activeApp === 'meet')));
    this.dom.appShell?.classList.toggle('apps-meet', isApps && this.activeApp === 'meet');
    this.dom.appShell?.classList.toggle('apps-moments', isApps && this.activeApp === 'moments');
    this.dom.viewApps?.classList.toggle('hidden', !isApps);
    // 应用页（客服/第三方对接/用户管理）占满主区域：离开 apps 必须收起并卸载 iframe，
    // 否则会与聊天窗口/会议舞台叠加（切回聊天时右侧残留用户管理页）。
    if (!isApps) this._closeAppsPanel();
    // 主区域：聊天视图显示窗口/空态；会议视图显示舞台/空态；通讯录不占用主区域
    if (isChat) {
      const cs = this.chat?.getState() || {};
      const dmOpen = cs.currentDm || cs.currentGroupId;
      this.dom.chatWindow.classList.toggle('hidden', !dmOpen);
      this.dom.chatEmpty.classList.toggle('hidden', Boolean(dmOpen));
      this.dom.groupInfoBtn?.classList.toggle('hidden', !cs.currentGroupId);
      this.dom.meetStage.classList.add('hidden');
      this.dom.meetEmpty.classList.add('hidden');
      this.dom.momentsView?.classList.add('hidden');
      this._onChatViewEvent('chat-nav');
    } else if (isMeet) {
      this.dom.chatWindow.classList.add('hidden');
      this.dom.chatEmpty.classList.add('hidden');
      this.dom.meetStage.classList.toggle('hidden', !this.meetingActive);
      this.dom.meetEmpty.classList.toggle('hidden', this.meetingActive);
      this.dom.momentsView?.classList.add('hidden');
      // 进入会议入口时刷新预定会议列表
      this._loadMyMeetings();
    } else if (isMoments) {
      this.dom.chatWindow.classList.add('hidden');
      this.dom.chatEmpty.classList.add('hidden');
      this.dom.meetStage.classList.add('hidden');
      this.dom.meetEmpty.classList.add('hidden');
      this.dom.momentsView?.classList.remove('hidden');
      this.moments?.load();
    } else if (isApps) {
      this.dom.chatWindow.classList.add('hidden');
      this.dom.chatEmpty.classList.add('hidden');
      this.dom.meetStage.classList.add('hidden');
      this.dom.meetEmpty.classList.add('hidden');
      this.dom.momentsView?.classList.add('hidden');
      this.dom.contactsEmpty?.classList.add('hidden');
      this.dom.appsView?.classList.remove('hidden');
      if (this._appsSubOpen) {
        this._openApp(this.activeApp || 'duty');
      } else {
        // 应用中心首页不高亮任何应用；点选某项才直接进入对应下级页
        this.dom.appsView?.classList.add('apps-home');
        if (this.dom.appsViewTitle) this.dom.appsViewTitle.textContent = '应用中心';
        document.querySelectorAll('.apps-nav-item, .apps-switch-item').forEach((b) => b.classList.remove('active'));
        this.dom.appShell?.classList.remove('apps-sub-open');
      }
    } else {
      this.dom.chatWindow.classList.add('hidden');
      this.dom.chatEmpty.classList.add('hidden');
      this.dom.meetStage.classList.add('hidden');
      this.dom.meetEmpty.classList.add('hidden');
      this.dom.momentsView?.classList.add('hidden');
    }
    this.dom.contactsPanel.classList.toggle('hidden', !(isContacts && this._addFriendOpen));
    // 通讯录不占用主区域内容，给一块说明空态，避免大屏右侧大片留白
    this.dom.contactsEmpty?.classList.toggle('hidden', !isContacts);
    this._syncMobileMain();
    // 会议菜单收起只影响会议视图：切到聊天/通讯录必须把列表列还原
    this._syncMeetFocus();
    // P40：一级菜单滑动 / 下级返回栈同步
    window.JingleiNavigation?.onNavChanged?.(name, previousNav);
    this._syncRail();
  };

  /** P44：设置页打开时头像高亮，关闭后按当前一级菜单恢复 */
  prototype._syncRail = function () {
    const settingsOpen = Boolean(window.SettingsPanel?.isOpen?.());
    this.dom.navChat?.classList.toggle('active', !settingsOpen && this.activeNav === 'chat');
    this.dom.navContacts?.classList.toggle('active', !settingsOpen && this.activeNav === 'contacts');
    this.dom.navMeet?.classList.toggle('active', !settingsOpen && this.activeNav === 'meet');
    this.dom.navMoments?.classList.toggle('active', !settingsOpen && this.activeNav === 'moments');
    this.dom.navApps?.classList.toggle('active', !settingsOpen && this.activeNav === 'apps');
    document.getElementById('authUserInfo')?.classList.toggle('active', settingsOpen);
  };

  /**
   * 收起应用页（客服 / 第三方对接 / 用户管理）。
   *
   * 这三块都渲染在同一个 `#appsView` 容器里（iframe 内嵌独立页面），
   * 它铺满主区域。任何切到聊天/会议/通讯录/动态的导航都必须收起它，
   * 否则两个视图会同时占位、右侧出现重叠。顺带卸载 iframe，
   * 避免配置页脚本与音频在后台继续运行。
   */
  prototype._closeAppsPanel = function () {
    this.dom.appsView?.classList.add('hidden');
    this.dom.appsViewBack?.classList.add('hidden');
    const frame = this.dom.appsFrame;
    if (!frame) return;
    // 通话中（应用页里正与客服通话）不能卸载 iframe，也不能让它被 display:none 冻结：
    // 挪到视口内的 1px 透明浮层继续承载媒体，通话不中断，界面看不到。
    const busy = ['calling', 'connecting', 'connected', 'incoming'].includes(this._appsCallState);
    if (busy) {
      frame.classList.add('apps-frame-float');
      if (frame.parentElement !== document.body) document.body.appendChild(frame);
      return;
    }
    if (frameUrl(frame) && frameUrl(frame) !== 'about:blank') frameNav(frame, 'about:blank');
  };


  /**
   * 移动端主区域（聊天窗口/会议舞台）是否覆盖列表栏。
   *
   * 移动端 .mainarea 默认 display:none，必须由 .app.mobile-main 打开。
   * 判据只看"当前导航 + 是否有内容"，否则会出现：入会成功但屏幕还停在会议入口。
   */
  prototype._syncMobileMain = function () {
    const mobile = window.matchMedia('(max-width: 920px)').matches;
    const nav = this.activeNav;
    const chatState = this.chat?.getState?.() || {};
    const dmOpen = Boolean(chatState.currentDm || chatState.currentGroupId);
    // P41：进入应用中心只显示二级菜单；只有点开内嵌应用（客服等）才让主区域覆盖
    const appFrameOpen = nav === 'apps' && this._appsSubOpen && !['meet', 'moments'].includes(this.activeApp);
    const show = mobile && (
      (nav === 'meet' && this.meetingActive) ||
      (nav === 'chat' && dmOpen) ||
      nav === 'moments' ||
      appFrameOpen
    );
    this.dom.appShell?.classList.toggle('mobile-main', show);
  };


  /** ChatUI 的视图事件：添加好友页开关、私聊窗口开关（移动端联动布局） */
  prototype._onChatViewEvent = function (event) {
    if (event === 'addfriend-open') {
      this._addFriendOpen = true;
      this._switchNav('contacts');
      this.dom.contactsPanel.classList.remove('hidden');
      this.dom.viewContacts.classList.add('hidden');
      window.JingleiNavigation?.enter?.('addfriend');
    } else if (event === 'addfriend-close') {
      this._addFriendOpen = false;
      this.dom.contactsPanel.classList.add('hidden');
      this.dom.viewContacts.classList.remove('hidden');
      window.JingleiNavigation?.leave?.('addfriend');
    } else if (event === 'chat-open') {
      this._switchNav('chat');
    }
    // 移动端：打开会话/入会时主区域覆盖列表栏（统一由 _syncMobileMain 判定）
    this._syncMobileMain();
  };


  /** 首页专属：三栏导航、应用页与同源 iframe 通话状态回报 */
  prototype._bindAppChrome = function () {
    this.dom.navChat.addEventListener('click', () => this._switchNav('chat'));
    this.dom.navContacts.addEventListener('click', () => this._switchNav('contacts'));
    this.dom.navMoments?.addEventListener('click', () => this._switchNav('moments'));
    this.dom.navApps?.addEventListener('click', () => this._switchNav('apps'));
    // P41：会议/聊聊/内嵌应用都是应用中心的下级页，一级导航保持 apps
    const openAppEntry = (app) => {
      window.JingleiNavigation?.enter?.('appframe', { returnNav: 'apps' });
      this._appsSubOpen = true;
      this._openApp(app);
    };
    document.querySelectorAll('.apps-nav-item').forEach((btn) => {
      btn.addEventListener('click', () => openAppEntry(btn.dataset.app));
    });
    // P29：手机端主区域内的应用切换条（.listpanel 在手机端被隐藏）
    document.querySelectorAll('.apps-switch-item').forEach((btn) => {
      btn.addEventListener('click', () => openAppEntry(btn.dataset.app));
    });
    document.getElementById('appsRefresh')?.addEventListener('click', () => {
      const frame = this.dom.appsFrame;
      const current = frameUrl(frame);
      if (current && current !== 'about:blank') frameNav(frame, current);
    });
    // 应用中心下级页的返回按钮：统一走返回栈，回到二级菜单
    document.getElementById('meetEntryBack')?.addEventListener('click', () => {
      if (!window.JingleiNavigation?.back?.()) this._switchNav('apps');
    });
    document.getElementById('momentsBack')?.addEventListener('click', () => {
      if (!window.JingleiNavigation?.back?.()) this._switchNav('apps');
    });
    // P19：所有应用子功能页左上角返回按钮（客服/对接/智能体/知识库/用户管理）
    this.dom.appsViewBack?.addEventListener('click', () => {
      if (!window.JingleiNavigation?.back?.()) {
        this._appsSubOpen = false;
        this._closeAppsPanel();
        this._switchNav('apps');
      }
    });
    this.dom.navMeet.addEventListener('click', () => this._switchNav('meet'));
    // 兼容钩子：旧测试/快捷键用 tabCall/tabMeeting 触发，映射到新导航
    this.dom.tabCall.addEventListener('click', () => this._switchNav('chat'));
    document.getElementById('tabMeeting')?.addEventListener('click', () => this._switchNav('meet'));
    this._switchNav('chat'); // 初始化默认视图（聊天）
    // 视口宽度变化（旋转屏幕 / 拖动窗口）时重新判定移动端单栏覆盖
    window.addEventListener('resize', () => this._syncMobileMain());
    // 应用页（客服中心）iframe 回报通话状态：切页时据此决定能否卸载 iframe
    window.addEventListener('message', (e) => {
      if (!e?.data || e.data.type !== 'cs-call-state') return;
      if (this.dom.appsFrame?.contentWindow && e.source !== this.dom.appsFrame.contentWindow) return;
      // 应用页是本站相对地址加载的，只接受同源回报
      if (e.origin !== window.location.origin) return;
      this._appsCallState = e.data.state;
    });
  };




  /**
   * 打开应用中心的二级应用：会议 / 聊聊直接在主区域展示，其余用 iframe 内嵌。
   * 一级导航始终是 apps，返回时由 JingleiNavigation 回到二级菜单。
   */
  prototype._openApp = function (app) {
    const name = ['meet', 'moments', 'users', 'openapi', 'agents', 'knowledge'].includes(app) ? app : 'duty';
    this.activeApp = name;
    const isMeet = name === 'meet';
    const isMoments = name === 'moments';
    // 进入任一应用后，手机端应用切换条（会议/聊聊/客服中心…）不再需要：
    // 页面已有自己的返回按钮回二级菜单，留着这排二级菜单纯属多余。
    this.dom.appShell?.classList.add('apps-sub-open');
    document.querySelectorAll('.apps-nav-item').forEach((b) => {
      b.classList.toggle('active', b.dataset.app === name);
    });
    document.querySelectorAll('.apps-switch-item').forEach((b) => {
      b.classList.toggle('active', b.dataset.app === name);
    });
    this.dom.appShell?.classList.toggle('apps-meet', isMeet);
    this.dom.appShell?.classList.toggle('apps-moments', isMoments);
    // P19：会议/聊聊有各自的返回按钮；iframe 类子功能用 appsViewBack
    this.dom.appsViewBack?.classList.toggle('hidden', isMeet || isMoments);
    this.dom.viewMeet?.classList.toggle('hidden', !isMeet);
    this.dom.momentsView?.classList.toggle('hidden', !isMoments);
    this.dom.appsView?.classList.toggle('hidden', isMeet || isMoments);
    this.dom.meetStage.classList.add('hidden');
    this.dom.meetEmpty.classList.add('hidden');
    if (isMeet) {
      this._loadMyMeetings?.();
      this._syncMobileMain();
      return;
    }
    if (isMoments) {
      this.moments?.load?.();
      this._syncMobileMain();
      return;
    }
    const title = name === 'users' ? '用户管理'
      : (name === 'agents' ? '智能体管理'
      : (name === 'knowledge' ? '知识库'
        : (name === 'openapi' ? '第三方对接' : '客服中心')));
    if (this.dom.appsViewTitle) this.dom.appsViewTitle.textContent = title;
    // a11y：iframe 标题用具体应用名，读屏用户可区分内嵌面板
    if (this.dom.appsFrame) this.dom.appsFrame.title = title;
    this.dom.appsView?.classList.remove('hidden');
    this.dom.appsView?.classList.remove('apps-home');
    if (!this.dom.appsFrame) return;
    // 通话中被移出到浮层的 iframe，进入应用页时放回容器并恢复样式
    const frame = this.dom.appsFrame;
    if (frame.parentElement !== this.dom.appsView && this.dom.appsView) {
      frame.classList.remove('apps-frame-float');
      this.dom.appsView.appendChild(frame);
    }
    const url = name === 'users' ? '/user-admin.html?embed=1'
      : (name === 'agents' ? '/agent-admin.html?embed=1'
      : (name === 'knowledge' ? '/knowledge-admin.html?embed=1'
        // P29 A3-1：embed 模式显式带 tab=mine，进入客服中心直接是「我的值班」；
        // 管理员需要配置时在独立页 duty.html 用顶部页签或 ?tab= 深链进入。
        : (name === 'openapi' ? '/openapi.html?embed=1' : '/duty.html?embed=1&tab=mine')));
    if (!frameUrl(frame).endsWith(url)) frameNav(frame, url);
    this._syncMobileMain();
    // P28：移动端知识库/智能体编排入口进 form-host 子页面。
    // iframe 原样搬入子页（不复制表单/提交逻辑），返回时原位还原，系统返回键走同一 back 栈。
    if (window.FormHost && window.JingleiNavigation?.isMobile?.() && (name === 'knowledge' || name === 'agents')) {
      const key = name === 'knowledge' ? 'knowledge-admin' : 'agent-admin';
      const title = name === 'knowledge' ? '知识库' : '智能体编排';
      const parent = this.dom.appsView;
      const next = frame.nextSibling;
      window.FormHost.open({
        key, title,
        mount(bodyEl) {
          bodyEl.appendChild(frame);
          return () => { if (parent) parent.insertBefore(frame, next); };
        },
      });
    }
  };

})();
