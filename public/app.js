'use strict';

const APP_NAME = document.querySelector('meta[name="app-name"]')?.content || '静雷聊天';

const DEFAULT_ICE_SERVERS = [
  { urls: ['stun:stun.miwifi.com:3478', 'stun:stun.l.google.com:19302'] },
];

/** 终端持久标识：同一标签页重连后编号保持不变（不同标签页各自独立） */
function getClientKey() {
  const STORAGE_KEY = 'voice-call-client-key';
  try {
    let key = sessionStorage.getItem(STORAGE_KEY);
    if (!key) {
      key = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      sessionStorage.setItem(STORAGE_KEY, key);
    }
    return key;
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
}

/** HTML 转义：渲染成员昵称等不可信文本时防止注入 */
function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[ch]);
}

const STATUS_TEXT = {
  offline: '连接已断开，正在重连…',
  calling: '正在呼叫…',
  connecting: '正在建立语音连接…',
  connected: '通话中',
};

/** 对端挂断时的原因文案：让用户看到真实原因，而不是笼统的"对方已挂断" */
const HANGUP_TEXT = {
  hangup: '对方已挂断',
  'mic-unavailable': '对方设备无法使用麦克风（需通过 HTTPS 或 localhost 访问）',
  'peer-left': '对方已离线',
  'signal-lost': '对方信令中断，通话已结束',
  stale: '对方通话已结束',
  'answered-elsewhere': '对方已在其他设备接听',
  'no-answer': '对方未接听来电',
  failed: '对方通话失败',
};

class VoiceClient {
  constructor() {
    /**
     * 轻量内嵌模式：专用通话页（/widget.html）只加载认证与呼叫所需脚本，
     * 不带聊天/会议/白板/文件/录音等模块。通话状态机、信令、WebRTC、来源
     * 守卫全部沿用同一份实现，避免两套逻辑各自演进。由 HTML 根节点
     * data-widget="call" 标记，完整首页不受影响。
     */
    this.lightMode = document.documentElement.dataset.widget === 'call';
    this.dom = {
      badge: document.getElementById('connBadge'),
      myId: document.getElementById('myId'),
      statusCard: document.getElementById('statusCard'),
      statusText: document.getElementById('statusText'),
      statusPeer: document.getElementById('statusPeer'),
      statusDot: document.getElementById('statusDot'),
      timer: document.getElementById('timer'),
      muteBtn: document.getElementById('muteBtn'),
      hangupBtn: document.getElementById('hangupBtn'),
      incoming: document.getElementById('incoming'),
      incomingFrom: document.getElementById('incomingFrom'),
      acceptBtn: document.getElementById('acceptBtn'),
      rejectBtn: document.getElementById('rejectBtn'),
      toast: document.getElementById('toast'),
      remoteAudio: document.getElementById('remoteAudio'),
      meetMixAudio: document.getElementById('meetMixAudio'),
      playHint: document.getElementById('playHint'),
      resetBtn: document.getElementById('resetBtn'),
      formHint: document.getElementById('formHint'),
      mediaWarn: document.getElementById('mediaWarn'),
      mediaWarnText: document.getElementById('mediaWarnText'),
      bgHint: document.getElementById('bgHint'),
      // 视频通话
      camBtn: document.getElementById('camBtn'),
      videoPanel: document.getElementById('videoPanel'),
      remoteVideo: document.getElementById('remoteVideo'),
      localVideo: document.getElementById('localVideo'),
      videoWaiting: document.getElementById('videoWaiting'),
      incomingBadge: document.getElementById('incomingBadge'),
      // 录音
      recordDefault: document.getElementById('recordDefault'),
      recordBtn: document.getElementById('recordBtn'),
      recBadge: document.getElementById('recBadge'),
      recTime: document.getElementById('recTime'),
      recordCard: null,
      recordings: null,
      // 多人会议
      meetForm: document.getElementById('meetForm'),
      meetRoomInput: document.getElementById('meetRoomInput'),
      meetJoinBtn: document.getElementById('meetJoinBtn'),
      meetLeaveBtn: document.getElementById('meetLeaveBtn'),
      meetLeaveBtn2: document.getElementById('meetLeaveBtn2'),
      meetTabs: document.getElementById('meetTabs'),
      meetNewTopic: document.getElementById('meetNewTopic'),
      meetNewPassword: document.getElementById('meetNewPassword'),
      meetStartBtn: document.getElementById('meetStartBtn'),
      joinMeetAudio: document.getElementById('joinMeetAudio'),
      joinMeetVideo: document.getElementById('joinMeetVideo'),
      meetAudio: document.getElementById('meetAudio'),
      meetPassword: document.getElementById('meetPassword'),
      meetCheckHint: document.getElementById('meetCheckHint'),
      schedTopic: document.getElementById('schedTopic'),
      schedStart: document.getElementById('schedStart'),
      schedEnd: document.getElementById('schedEnd'),
      schedPassword: document.getElementById('schedPassword'),
      schedSubmit: document.getElementById('schedSubmit'),
      schedCancel: document.getElementById('schedCancel'),
      myMeetingList: document.getElementById('myMeetingList'),
      meetVideo: document.getElementById('meetVideo'),
      meetMode: document.getElementById('meetMode'),
      meetName: document.getElementById('meetName'),
      meetHint: document.getElementById('meetHint'),
      meetStage: document.getElementById('meetStage'),
      meetEmpty: document.getElementById('meetEmpty'),
      meetRoomLabel: document.getElementById('meetRoomLabel'),
      meetModeLabel: document.getElementById('meetModeLabel'),
      meetCount: document.getElementById('meetCount'),
      meetGrid: document.getElementById('meetGrid'),
      meetMicBtn: document.getElementById('meetMicBtn'),
      meetCamBtn: document.getElementById('meetCamBtn'),
      meetRecordBtn: document.getElementById('meetRecordBtn'),
      meetLayoutBtn: document.getElementById('meetLayoutBtn'),
      meetMembersBtn: document.getElementById('meetMembersBtn'),
      meetFullBtn: document.getElementById('meetFullBtn'),
      shareBtn: document.getElementById('shareBtn'),
      boardBtn: document.getElementById('boardBtn'),
      fileBtn: document.getElementById('fileBtn'),
      chatBtn: document.getElementById('meetChatBtn') || document.getElementById('chatBtn'),
      pipBtn: document.getElementById('pipBtn'),
      boardPanel: document.getElementById('boardPanel'),
      boardCanvas: document.getElementById('boardCanvas'),
      boardColor: document.getElementById('boardColor'),
      boardWidth: document.getElementById('boardWidth'),
      boardUndo: document.getElementById('boardUndo'),
      boardRedo: document.getElementById('boardRedo'),
      boardClear: document.getElementById('boardClear'),
      boardClose: document.getElementById('boardClose'),
      filePanel: document.getElementById('filePanel'),
      fileInput: document.getElementById('fileInput'),
      filePick: document.getElementById('filePick'),
      fileTarget: document.getElementById('fileTarget'),
      fileList: document.getElementById('fileList'),
      fileIncoming: document.getElementById('fileIncoming'),
      // 导航与视图
      appShell: document.getElementById('appShell'),
      navChat: document.getElementById('navChat'),
      navContacts: document.getElementById('navContacts'),
      navMoments: document.getElementById('navMoments'),
      navMeet: document.getElementById('navMeet'),
      navApps: document.getElementById('navApps'),
      viewApps: document.getElementById('viewApps'),
      appsView: document.getElementById('appsView'),
      appsFrame: document.getElementById('appsFrame'),
      appsViewTitle: document.getElementById('appsViewTitle'),
      tabCall: document.getElementById('tabCall'),
      panelCall: document.getElementById('panelCall'),
      viewChatList: document.getElementById('viewChatList'),
      viewContacts: document.getElementById('viewContacts'),
      viewMeet: document.getElementById('viewMeet'),
      momentsView: document.getElementById('momentsView'),
      contactsPanel: document.getElementById('contactsPanel'),
      chatWindow: document.getElementById('chatWindow'),
      chatEmpty: document.getElementById('chatEmpty'),
      contactsEmpty: document.getElementById('contactsEmpty'),
    };

    this.ws = null;
    this.id = null;
    this.pc = null;
    this.localStream = null;
    this.remoteStream = null;
    this.peerId = null;
    this.peerUserId = null;
    this.state = 'offline';
    this.iceServers = DEFAULT_ICE_SERVERS;
    this.iceQueue = [];
    this.timerId = null;
    this.startedAt = null;
    this.muted = false;
    this.toastId = null;
    this.hidden = false;
    this.ringTimeoutId = null;
    this.connectTimeoutId = null;
    this.connectTimeoutMs = 25_000;
    this.reconnectTimer = null;
    this.clientKey = getClientKey();
    /** 媒体（麦克风）是否可用：非安全上下文下浏览器会禁用麦克风 */
    this.mediaOk = false;
    /** 后台通知句柄 */
    this.bgNotification = null;
    /** 屏幕常亮句柄 */
    this.wakeLock = null;
    // ---- 视频通话 ----
    this.wantVideo = false;
    this.videoAvailable = false;
    this.cameraOn = true;
    // ---- 录音 ----
    /** @type {MediaRecorder|null} */
    this.recorder = null;
    this.recordChunks = [];
    this.recordStartAt = null;
    this.recordCtx = null;
    this.recordStopped = false;
    /** ICE 信令链路计数：sent=本端发出 recv=本端收到 added=成功添加 queued=排队中 */
    this.iceStats = { sent: 0, recv: 0, added: 0, queued: 0, errors: [] };
    this._lastLocalSummary = '?';
    this._lastRemoteSummary = '?';
    this._lastPairSummary = '?';
    this._initiator = false;
    this._failedWhileHidden = false;
    this._recoverTimer = null;
    // ---- P29：网关内嵌呼叫组件（widget=1），把通话状态回报父窗口做按钮状态机 ----
    this.widgetMode = typeof window.webthDutyGateway?.widget === 'function'
      ? window.webthDutyGateway.widget() : false;
    // ---- 客服中心：网关/第三方页面带 ?autocall=<标志> 打开时，连接就绪后自动发起呼叫 ----
    this.autoDutyFlag = window.webthDutyGateway?.autoFlag?.() || '';
    // 第三方标准接入：?autocallUser=<账号> 连接就绪后按账号直呼
    this.autoCallUser = window.webthDutyGateway?.autoUser?.() || '';
    this.autoCallVideo = window.webthDutyGateway?.autoVideo?.() === '1';
    this.autoDutyStarted = false;

    // ---- 多人会议 ----
    /** @type {MeetingSession|null} 会议会话（与 1:1 通话互斥） */
    this.meeting = null;
    this.meetingActive = false;
    /** P12：会议菜单是否收起（收起 = 整个列表列隐藏，舞台铺满剩余宽度） */
    this._meetMenuCollapsed = false;
    /** P10：会议 tile 增量渲染缓存，避免每次 onChange 重建 video 导致手机画面冻结 */
    this._meetTiles = new Map();
    this._meetMemberStrip = null;
    this._meetFrameTimer = null;
    this._meetAudioKey = '';
    /** 当前导航视图：'chat' | 'contacts' | 'meet' */
    this.activeNav = 'chat';
    /** 添加好友页是否展开 */
    this._addFriendOpen = false;
    /** 应用页 iframe 回报的通话状态（calling/connected/…），决定切页时能否卸载 iframe */
    this._appsCallState = '';
    /** 当前正在共享屏幕的成员编号（自己或对方），null 表示无人共享 */
    this.sharerId = null;

    // 恢复上次记住的默认值：接通自动录音（轻量页无录音控件）
    try {
      if (this.dom.recordDefault) {
        this.dom.recordDefault.checked = localStorage.getItem('voice-call-record-default') === '1';
      }
    } catch {
      // localStorage 不可用（隐私模式等）时使用界面默认值
    }

    // Electron 桌面壳的悬浮窗按钮回调（轻量页是浏览器 iframe，无桌面壳）
    if (!this.lightMode && window.desktopFloat?.onControl) {
      window.desktopFloat.onControl((action) => {
        if (action === 'float-mic') { this.meeting?.toggleMic(); this._renderMeeting(); }
        else if (action === 'float-cam') { this.meeting?.toggleCamera()?.then(() => this._renderMeeting()); }
        else if (action === 'float-leave') this._leaveMeeting();
        else if (action === 'float-close-toggle') {
          // 悬浮窗自己点了关闭：同步主窗口状态，避免再次点击时状态错乱
          this._desktopPipOpen = false;
          clearInterval(this._pipStreamUpdater);
          window.desktopFloat?.close();
          this._setToolText(this.dom.pipBtn, '悬浮窗');
        }
      });
    }

    // P6：聊天与关系 UI（门面不变，挂在 this.chat）——轻量页不加载该模块
    if (!this.lightMode && window.createChatUI) {
      this.chat = window.createChatUI({
        send: (msg) => this.send(msg),
        sendQuiet: (msg) => this.sendQuiet(msg),
        getRoomId: () => this.meeting?.roomId || null,
        escapeHtml,
        notify: (msg) => this.showToast(msg),
        notifyMessage: ({ title, body, text, peerId }) => this._notifyMessage({ title, body, text, peerId }),
        onCallFriend: (userId, video) => this._callFriend(userId, video),
        onViewChanged: (v) => this._onChatViewEvent(v),
      });
      this.chat.bindUI();
    }

    // P11：设置页更换头像后同步内存用户、聊天自己和一级菜单头像
    // P11：通话界面轻触显示控件，5 秒无操作自动隐藏（微信式）
    const callPanel = document.getElementById('panelCall');
    for (const evt of ['click', 'touchstart', 'mousemove']) {
      callPanel?.addEventListener(evt, () => this._showCallUi(), { passive: true });
    }

    window.addEventListener('jinglei-chat:user-updated', (e) => {
      const u = e.detail;
      this.authUser = u;
      this.chat?.setMe?.(u);
      const info = document.getElementById('authUserInfo');
      if (info && window.jingleiChatUtil?.setAvatar) {
        window.jingleiChatUtil.setAvatar(info, u, (u?.name || u?.phone || u?.email || '用')[0]);
      }
    });

    this._bindUI();
    this._bindLifecycle();
    this._startHeartbeat();
    this._startHealthCheck();
    this._checkMediaSupport();
    this._setupAudioSession();
    this.connect();
  }

  /**
   * AudioSession：告诉系统这是"通话"音频。
   * 否则手机上可能因为其它应用播放音频、或系统判定为背景音而暂停/压低通话声音。
   */
  _setupAudioSession() {
    try {
      if ('audioSession' in navigator) {
        navigator.audioSession.type = 'voice-communication';
      }
    } catch (err) {
      console.warn('AudioSession 不可用', err);
    }
  }

  /** 通话中申请屏幕常亮，避免手机锁屏导致音频断流（浏览器支持时生效） */
  async _acquireWakeLock() {
    try {
      if (!('wakeLock' in navigator) || this.wakeLock) return;
      this.wakeLock = await navigator.wakeLock.request('screen');
      this.wakeLock.addEventListener('release', () => {
        this.wakeLock = null;
      });
    } catch (err) {
      console.warn('屏幕常亮不可用', err);
    }
  }

  _releaseWakeLock() {
    try {
      this.wakeLock?.release();
    } catch {
      // 忽略
    }
    this.wakeLock = null;
  }

  /**
   * 媒体能力检测：浏览器只在「安全上下文」（https 或 localhost）提供麦克风。
   * 任何检测异常都绝不能中断初始化——否则整个客户端不会被创建，页面完全不可用。
   */
  _checkMediaSupport() {
    let ok = false;
    let reason = '';
    try {
      const secure = window.isSecureContext === true;
      const hasApi = Boolean(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
      if (secure && hasApi) {
        ok = true;
      } else if (!secure) {
        reason = '浏览器只在 HTTPS 或 localhost 下开放麦克风，当前是普通 HTTP 访问，麦克风被禁用。';
      } else {
        reason = '当前浏览器没有提供麦克风接口（navigator.mediaDevices 不可用）。';
      }
    } catch (err) {
      reason = `媒体能力检测异常：${err.message}`;
    }

    this.mediaOk = ok;
    try {
      if (ok) {
        this.dom.mediaWarn?.classList.add('hidden');
      } else {
        if (this.dom.mediaWarnText) this.dom.mediaWarnText.textContent = reason;
        this.dom.mediaWarn?.classList.remove('hidden');
      }
    } catch (err) {
      console.warn('媒体提示渲染失败', err);
    }
    return ok;
  }

  // ---------------- 连接与信令 ----------------

  connect() {
    // 防止重复连接：已有连接在建立中或已连接时直接返回
    if (this.ws && this.ws.readyState !== WebSocket.CLOSED) return;
    // 内嵌通话组件：票据兑换还没拿到会话令牌时先等它，否则首次握手会因无 Cookie/无令牌 401。
    // 只等一次：widget 模式下 __widgetAuthPromise 常驻（无 ticket 时立即 resolve），
    // 若每次 connect 都等会形成死循环，导致 WS 永不建立。
    if (!window.__widgetSessionToken && window.__widgetAuthPromise && !this._widgetAuthAwaited) {
      this._widgetAuthAwaited = true;
      window.__widgetAuthPromise
        .catch(() => {})
        .then(() => setTimeout(() => this.connect(), 60));
      return;
    }
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const key = encodeURIComponent(this.clientKey);
    // 跨站 iframe（网关大屏嵌入通话组件）拿不到第三方 Cookie，握手改用会话令牌鉴权
    const st = window.__widgetSessionToken ? `&st=${encodeURIComponent(window.__widgetSessionToken)}` : '';
    const ws = new WebSocket(`${scheme}//${location.host}/ws?k=${key}${st}`);
    this.ws = ws;
    this.setStatus('offline');

    ws.onopen = () => {
      this.setBadge('wait', '等待编号…');
    };
    ws.onmessage = (event) => {
      try {
        this.onMessage(JSON.parse(event.data));
      } catch (err) {
        console.error('信令解析失败', err);
      }
    };
    ws.onclose = () => {
      if (ws !== this.ws) return;
      const inCall = this.state === 'connected' || this.state === 'connecting';
      if (inCall) {
        // 通话中信令断开（手机切后台被回收）：保留媒体通道，等待重连恢复
        this.setBadge('wait', '信令重连中…');
      } else {
        this._cleanup();
        this.id = null;
        this.dom.myId.textContent = '------';
        this.setStatus('offline');
      }
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => this.connect(), 1500);
    };
    ws.onerror = () => {};
  }

  send(payload) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.showToast('与服务器的连接已断开');
      return false;
    }
    this.ws.send(JSON.stringify(payload));
    return true;
  }

  /** 静默发送：用于心跳与生命周期通知，不打断用户 */
  sendQuiet(payload) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(payload));
    return true;
  }

  /** 发一条请求并等待指定 type 的一次性响应（用于 meeting-check 等请求-响应） */
  waitForResponse(responseType, payload, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      if (!this._pendingResponses) this._pendingResponses = new Map();
      const timer = setTimeout(() => {
        this._pendingResponses?.delete(responseType);
        reject(new Error('响应超时'));
      }, timeoutMs);
      this._pendingResponses.set(responseType, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      if (!this.send(payload)) {
        clearTimeout(timer);
        this._pendingResponses.delete(responseType);
        reject(new Error('连接不可用'));
      }
    });
  }

  onMessage(msg) {
    // 请求-响应的一次性处理器优先（meeting-check 等）
    if (msg && this._pendingResponses?.has(msg.type)) {
      const handler = this._pendingResponses.get(msg.type);
      this._pendingResponses.delete(msg.type);
      handler(msg);
      return;
    }
    // P3：聊天/私聊/好友/通讯录消息优先交给 ChatUI
    if (this.chat && this.chat.onMessage(msg)) return;

    // 服务端权威入会校验拒绝：先交会议会话释放媒体/失败 join 承诺，
    // 再回退入会 UI（否则 Mesh 模式会卡在"会议中"空舞台）。
    if (msg.type === 'room-join-denied' && this.meetingActive) {
      this.meeting?.onMessage(msg);
      this.showToast(msg.reason || '无法加入该会议', 5000);
      this._leaveMeeting();
      return;
    }
    // 多人会议模式：房间相关信令与 SDP/ICE 优先交给会议会话处理
    // （会议与 1:1 呼叫互斥，因此不会误路由）
    if (this.meetingActive && this.meeting?.onMessage(msg)) return;

    switch (msg.type) {
      case 'welcome':
        this.id = msg.id;
        this.iceServers = msg.iceServers?.length ? msg.iceServers : DEFAULT_ICE_SERVERS;
        this.serverCallState = msg.callState || 'idle';
        this.dom.myId.textContent = this.id; // 终端编号仅内部使用（隐藏节点）
        this.setBadge('online', '在线');
        // 通话中掉线重连：若媒体通道仍在则恢复通话，否则回到空闲
        if (this.meetingActive) {
          const roomId = this.meeting?.roomId;
          if (this.meeting?.mode === 'sfu') {
            this._leaveMeeting();
            this.showToast('网络重连，请重新加入 SFU 会议', 5000);
          } else if (roomId) {
            this.meeting.joined = false;
            this.meeting.send({ type: 'room-join', roomId, mode: this.meeting.mode, video: this.meeting.videoEnabled, name: this.id });
          }
        } else if (this.pc && ['connected', 'connecting'].includes(this.pc.connectionState)) {
          this.setStatus(this.pc.connectionState === 'connected' ? 'connected' : 'connecting', this.peerId);
        } else {
          this.setStatus('idle');
          // P10：只有服务端明确报告本终端残留通话状态时才清理。
          // 此前每次 welcome 都无条件 reset-call，会把同账号其他终端正在进行
          // 的呼叫一起挂断（手机呼叫电脑无反应的主因之一）。
          // P35：转交来电的 WebView 重连时服务端已恢复 ringing 并会补发 incoming，
          // 此时不能 reset-call，否则刚恢复的来电被立刻清掉。
          if (msg.resumedRing) {
            this.serverCallState = 'ringing';
          } else if (this.serverCallState && this.serverCallState !== 'idle') {
            this.sendQuiet({ type: 'reset-call' });
            this.serverCallState = 'idle';
          }
        }
        if (msg.resumed) this.showToast('已恢复连接');
        // P6：连接建立后补拉好友/申请/会话列表（构造期 WS 未开时的兜底）
        this.chat?.refresh?.();
        if (!this.autoDutyStarted && this.state === 'idle' && !this.pc) {
          if (this.autoDutyFlag) {
            this.autoDutyStarted = true;
            setTimeout(() => this._dutyCall(this.autoDutyFlag), 300);
          } else if (this.autoCallUser) {
            this.autoDutyStarted = true;
            setTimeout(() => this._callByAccount(this.autoCallUser, this.autoCallVideo), 300);
          }
        }
        break;

      case 'duty-unavailable':
        this.showToast(msg.message || '当前没有在线在岗的客服坐席', 4000);
        this._reportWidgetState('failed', { reason: msg.message || '当前没有在线在岗的客服坐席' });
        this.endCall(true, 'duty-unavailable');
        break;

      case 'calling':
        this.peerId = msg.to;
        this.peerUserId = msg.toUserId || null;
        this.callId = msg.callId || null;
        // 反向呼叫网关：对端是设备账号、不在好友列表里，名称由服务端下发
        this.peerName = msg.toName || this._resolveUserName(msg.toUserId) || null;
        this.ringCount = msg.ringCount || 1;
        this.serverCallState = 'calling';
        this.setStatus('calling', msg.to);
        // P26：后台信使代振铃转交 WebView 时会补发一条 calling 更新目标编号，
        // 不应重复弹后台提示，也不要重置振铃计时（否则用户永远等不到超时）。
        if (!msg.peerChanged) {
          this.viaNotify = msg.viaNotify === true;
          this._startRingTimeout(this.viaNotify);
          if (msg.viaNotify) {
            this.showToast('已唤起对方来电提醒，请稍候接听', 5000);
          } else if (msg.targetAwake === false) {
            this.showToast('对方当前处于后台/休眠状态，可能无法及时接听');
          }
        } else {
          this._startRingTimeout(this.viaNotify, true);
        }
        break;

      case 'incoming':
        // 多终端振铃：只处理本终端第一次收到的来电；后来者若已被别处接听，
        // 服务端会补发 hangup(answered-elsewhere)，届时自动收起。
        this.peerId = msg.from;
        this.callId = msg.callId || null;
        this.serverCallState = 'ringing';
        this.peerUserId = msg.fromUserId || null;
        // 来电方显示账号姓名（从好友列表解析），未知则回退终端编号
        // 值守呼叫：网关账号不是好友，使用服务端下发的名称（如「网关 100000100001」）
        this.dutyFlag = msg.dutyFlag || null;
        this.peerName = msg.callerName || this._resolveUserName(msg.fromUserId) || null;
        // 对端是否发起的是视频通话：来电弹窗给出标识，接听即视为同意开启视频
        this.wantVideo = Boolean(msg.video);
        this.dom.incomingBadge.classList.toggle('hidden', !this.wantVideo);
        this.setStatus('incoming', msg.from);
        this.dom.incomingFrom.textContent = this.peerName || msg.from;
        // 网关大屏是无人值守设备：坐席反向呼叫时自动接听（人工点接听来不及）。
        // 复用 acceptBtn 的事件处理，媒体不可用等分支与手动接听完全一致。
        if (this.widgetMode) {
          // setStatus('incoming') 已回报过一次（映射为 calling），这里只负责自动接听
          setTimeout(() => {
            if (this.state === 'incoming') this.dom.acceptBtn.click();
          }, 300);
        }
        break;

      case 'accepted':
        this.peerId = msg.from;
        this.serverCallState = 'in-call';
        if (msg.fromUserId) this.peerUserId = msg.fromUserId;
        this._clearRingTimeout();
        this.setStatus('connecting', msg.from);
        this._startOutgoing();
        break;

      case 'offer':
        this.peerId = msg.from;
        this._clearRingTimeout();
        this.setStatus('connecting', msg.from);
        this._handleOffer(msg.sdp);
        break;

      case 'answer':
        this._handleAnswer(msg.sdp);
        break;

      case 'ice':
        this.iceStats.recv += 1;
        if (!this.pc || !this.pc.remoteDescription) {
          // 远端描述尚未就绪，先缓存（不能在此处清空，否则会丢失候选）
          this.iceQueue.push(msg.candidate);
          this.iceStats.queued = this.iceQueue.length;
        } else {
          this.pc.addIceCandidate(msg.candidate)
            .then(() => { this.iceStats.added += 1; })
            .catch((err) => {
              this.iceStats.errors.push(err.message?.slice(0, 80));
              console.warn('ICE 添加失败', err);
            });
        }
        break;

      case 'rejected':
        this._clearRingTimeout();
        this.showToast(
          msg.reason === 'mic-unavailable'
            ? '对方设备无法使用麦克风（需通过 HTTPS 或 localhost 访问）'
            : '对方拒绝了通话',
          4500,
        );
        this._reportWidgetState('failed', { reason: msg.reason === 'mic-unavailable' ? '对方设备无法使用麦克风' : '对方拒绝了通话' });
        this.endCall(false);
        break;

      case 'busy':
        this._clearRingTimeout();
        this.showToast('对方正在通话中');
        this._reportWidgetState('failed', { reason: '对方正在通话中' });
        this.endCall(false);
        break;

      case 'hangup':
        this._clearRingTimeout();
        this.showToast(HANGUP_TEXT[msg.reason] ?? HANGUP_TEXT.hangup, 4000);
        this.endCall(false);
        break;

      case 'peer-lost':
        // 对方信令失联（多为切后台），若媒体通道仍在则保持通话
        this.showToast('对方信令中断（可能切到后台），若声音中断请重新呼叫', 4000);
        break;

      case 'mic-paused':
        // 对方页面切到后台，系统暂停了它的麦克风采集
        this.showToast('对方切到后台，麦克风被系统暂停（说话会听不到），对方回到前台即恢复', 5000);
        break;

      case 'mic-resumed':
        this.showToast('对方已回到前台，麦克风恢复', 3000);
        break;

      case 'video-off':
        this.showToast('对方设备没有可用摄像头（对方能看到你的画面）', 5000);
        break;

      case 'peer-back':
        this.showToast('对方已恢复连接');
        break;

      case 'error':
        this.showToast(msg.message ?? '操作失败');
        if (this.state === 'calling') this.endCall(false);
        break;

      case 'pong':
        break;

      case 'room-signal': {
        // SFU 模式下 SfuClientSession.onMessage 只消费 sfu-* 信令，
        // 协作类（wb-/ft-/共享控制）会返回 false 落到这里。
        // Mesh 模式下 meeting.onMessage 已消费并返回 true，不会重复进入此分支。
        const data = msg.data;
        if (typeof data?.kind === 'string' && (data.kind === 'share-start' || data.kind === 'share-stop')) {
          // SFU 模式：SfuClientSession.onMessage 对 share-* 返回 false 落到这里
          this._onShareSignal(msg.from, data);
        } else if (typeof data?.kind === 'string' && data.kind.startsWith('wb-') && this.board) {
          this.board.onMessage(msg.from, data);
        } else if (typeof data?.kind === 'string' && data.kind.startsWith('ft-') && this.files) {
          this.files.onMessage(msg.from, data);
        }
        break;
      }

      default:
        break;
    }
  }

  // ---------------- 生命周期：心跳与前后台感知 ----------------

  _startHeartbeat() {
    this.heartbeatId = setInterval(() => {
      this.sendQuiet({ type: 'ping' });
    }, 20_000);
  }

  /** 健康检查：状态与实际连接不一致时自愈，杜绝界面卡在"连接中" */
  _startHealthCheck() {
    this.healthId = setInterval(() => {
      const inCall = this.state === 'connected' || this.state === 'connecting';
      if (!inCall) return;
      // P9 修复：被叫方接听后处于 connecting、尚未收到对端 offer 时本就没有 pc，
      // 这是正常等待状态，绝不能判为"连接失效"（真机 getUserMedia 较慢时必现误杀，
      // 导致被叫先发 hangup、主叫 offer 中断，双方通话建立失败）。
      // "无 pc 的 connecting"由 _startConnectTimeout / _startRingTimeout 负责超时收尾。
      if (!this.pc) return;
      const pcState = this.pc.connectionState;
      if (pcState === 'closed' || (pcState === 'failed' && !this._failing)) {
        // failed 时由 onconnectionstatechange 的诊断流程负责收尾，这里只兜底
        this.showToast('通话连接已失效，已自动结束', 4000);
        this.endCall(true);
        this.setStatus('idle');
      }
    }, 5_000);
  }

  _bindLifecycle() {
    // P36：原生壳里 WebView 的 visibilityState / freeze / resume 在 vivo 等 ROM 上
    // 不可靠——退后台冻结前会误报一次 visible=true，旧逻辑据此发 wake 并把服务端
    // awake 改回 true，导致后台信使永不代振铃、呼叫落到已冻结的 WebView（「几秒后打不通」）。
    // 原生壳一律以 Activity.onPause/onResume 为权威；JS 事件只做本地 UI，不改服务端状态。
    const nativeShell = Boolean(window.JingleiNativeBridge?.isNative);
    document.addEventListener('visibilitychange', () => {
      if (nativeShell) return;
      const visible = document.visibilityState === 'visible';
      window.JingleiNativeBridge?.setAppForeground?.(visible);
      if (!visible) this.notifyHidden();
      else this.notifyVisible();
    });
    if (!nativeShell) {
      // 纯浏览器：JS 事件仍是唯一权威
      window.addEventListener('freeze', () => this.notifyHidden());
      window.addEventListener('resume', () => this.notifyVisible());
      window.addEventListener('pagehide', () => this.notifyHidden());
      window.addEventListener('pageshow', () => this.notifyVisible());
    }
    // P26/P36：原生 Activity 生命周期事件——唯一权威来源。
    window.addEventListener('jinglei-app-resume', () => this.notifyVisible());
    window.addEventListener('jinglei-app-pause', () => this.notifyHidden());
  }

  /** P36：原生壳里服务端 awake 只由原生 bg-state 控制，JS 不发 sleep/wake 覆盖它。 */
  _nativeShell() {
    return Boolean(window.JingleiNativeBridge?.isNative);
  }

  /** 进入后台：告知服务端进入休眠态（编号保留），不关闭通话连接 */
  notifyHidden() {
    if (this.hidden) return;
    this.hidden = true;
    // P36：原生壳由 Activity.onPause → bg-state 统一上报，JS 的 sleep 不再参与，
    // 避免冻结前的误报事件把服务端状态改来改去。
    if (!this._nativeShell()) {
      this.sendQuiet({ type: 'ping' });
      this.sendQuiet({ type: 'sleep' });
    }
    if (this.state === 'connected') {
      this._setBgHint(true);
      this._showBgNotification();
      this.showToast('页面已进入后台：通话连接仍在保持，移动端系统通常会暂停麦克风采集', 5000);
    }
  }

  /** 回到前台：恢复在线状态并继续播放远端音频 */
  notifyVisible() {
    this.hidden = false;
    // P36：同 notifyHidden——原生壳的 awake 由 Activity.onResume → bg-state 统一维护。
    if (!this._nativeShell()) this.sendQuiet({ type: 'wake' });
    this._clearBgNotification();
    this._setBgHint(false);
    // 页面被冻结期间定时器可能未执行，这里主动检查并立即重连
    if (!this.ws || this.ws.readyState === WebSocket.CLOSED) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => this.connect(), 200);
    }
    // 切后台时屏幕常亮会被系统释放，回到前台需重新申请
    if (this.state === 'connected') this._acquireWakeLock();
    this._playRemote();
    // 后台期间连接失败：缓冲的候选已落地，尝试 ICE 重启恢复
    if (this._failedWhileHidden) {
      this._failedWhileHidden = false;
      this._recoverFailedCall();
    }
  }

  /**
   * 手机切后台冻死候选交换导致的连接失败，回前台后的恢复流程：
   * 先等缓冲的信令/候选落地，再由发起方用 iceRestart 重新协商。
   */
  _recoverFailedCall() {
    if (!this.pc || this.pc.connectionState !== 'failed') return;
    if (!['connecting', 'connected'].includes(this.state)) return;
    setTimeout(async () => {
      if (!this.pc || this.pc.connectionState !== 'failed') return;
      if (!['connecting', 'connected'].includes(this.state)) return;
      this.showToast('检测到切后台中断了连接，正在尝试恢复…', 4000);
      this._acquireWakeLock();
      try {
        if (this._initiator) {
          const offer = await this.pc.createOffer({ iceRestart: true });
          await this.pc.setLocalDescription(offer);
          this._startConnectTimeout();
          this.send({ type: 'offer', to: this.peerId, sdp: this.pc.localDescription });
        } else {
          // 应答方等待发起方重启 ICE；等不到就明确挂断
          clearTimeout(this._recoverTimer);
          this._recoverTimer = setTimeout(() => {
            if (this.pc?.connectionState === 'failed') {
              this.showToast('通话未能恢复，请重新呼叫（接听后请保持屏幕亮着）', 5000);
              this.endCall(true);
            }
          }, 6000);
        }
      } catch (err) {
        console.warn('ICE 重启失败', err);
        this.showToast('通话未能恢复，请重新呼叫', 4000);
        this.endCall(true);
      }
    }, 1200);
  }

  /** 后台提示条：说明"连接仍在，但麦克风可能被系统暂停" */
  _setBgHint(show) {
    this.dom.bgHint.classList.toggle('hidden', !show);
    this.dom.statusText.textContent = this._statusLabel(this.state);
  }

  /** 后台系统通知：让用户在切到其他 App 时也知道通话还在 */
  _showBgNotification() {
    const bridge = window.JingleiNativeBridge;
    if (!bridge?.isNative && !('Notification' in window)) return;
    if (!window.JingleiChatNotify?.enabled?.()) return;
    if (bridge?.isNative) {
      bridge.notify({
        title: '通话仍在继续',
        body: `与 ${this.peerId ?? '对方'} 的通话连接保持中，回到页面即可恢复语音`,
        tag: 'voice-call-incall',
      }).catch(() => {});
      return;
    }
    try {
      if (Notification.permission === 'granted') {
        this.bgNotification?.close();
        this.bgNotification = new Notification('通话仍在继续', {
          body: `与 ${this.peerId ?? '对方'} 的通话连接保持中，回到页面即可恢复语音`,
          tag: 'voice-call-incall',
        });
      } else if (Notification.permission === 'default') {
        Notification.requestPermission().catch(() => {});
      }
    } catch (err) {
      console.warn('后台通知不可用', err);
    }
  }

  _clearBgNotification() {
    try {
      this.bgNotification?.close();
    } catch {
      // 忽略
    }
    this.bgNotification = null;
  }

  // ---------------- WebRTC 通话 ----------------

  async _createPeer() {
    if (this.pc) this.pc.close();
    this._failing = false;
    this.iceStats = { sent: 0, recv: 0, added: 0, queued: 0, errors: [] };
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    this.pc = pc;

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.iceStats.sent += 1;
        this.sendQuiet({ type: 'ice', to: this.peerId, candidate: event.candidate });
      }
    };
    pc.ontrack = (event) => {
      if (!this.remoteStream) this.remoteStream = new MediaStream();
      if (!this.remoteStream.getTracks().some((t) => t.id === event.track.id)) {
        this.remoteStream.addTrack(event.track);
      }
      if (event.track.kind === 'video') {
        // 远端视频单独挂 video 元素（静音，声音仍走 remoteAudio，避免双重播放）
        this.dom.remoteVideo.srcObject = this.remoteStream;
        this._showVideoPanel();
      }
      this.dom.remoteAudio.srcObject = this.remoteStream;
      this._playRemote();
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected' && pc === this.pc) {
        this.setStatus('connected', this.peerId);
        this._startTimer();
        this._acquireWakeLock();
        // 默认开启录音时，接通即自动开始（手动停止后本次通话不再自动恢复）
        if (this.dom.recordDefault.checked && !this.recorder && !this.recordStopped) {
          this._startRecording();
        }
      } else if (pc.connectionState === 'failed' && pc === this.pc) {
        if (document.hidden) {
          // 页面在后台时失败（多为手机锁屏冻死了候选交换）：
          // 不立即挂断，回前台后缓冲的候选会先落地，再尝试 ICE 重启恢复
          this._failedWhileHidden = true;
          this._clearConnectTimeout();
          return;
        }
        // ICE 打洞失败：先抓取统计信息拼出可读原因，再挂断回滚
        this._iceFailToast(pc).then((text) => {
          if (pc !== this.pc) return;
          this.showToast(text, 9000);
          this.endCall(true);
        });
      }
    };
    return pc;
  }

  /**
   * 采集本地媒体。withVideo 为 true 时同时请求摄像头；
   * 摄像头不可用（被拒/无设备）时自动降级为纯语音，不让整通电话失败。
   */
  async _ensureMic(withVideo = false) {
    if (this.localStream) return true;
    if (!navigator.mediaDevices?.getUserMedia) {
      this._failCall('当前环境不支持麦克风（需 HTTPS 或 localhost）', 'mic-unavailable');
      return false;
    }
    const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
    const video = withVideo ? { width: { ideal: 640 }, height: { ideal: 480 } } : false;
    try {
      try {
        this.localStream = await navigator.mediaDevices.getUserMedia({ audio, video });
      } catch (err) {
        if (!withVideo) throw err;
        // 带video的请求整体失败（常见：摄像头被拒/不存在）→ 退回纯音频重试
        this.localStream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
        this.showToast('摄像头不可用，已降级为纯语音通话', 4000);
      }
      if (!this.pc) throw new Error('通话连接已失效');
      for (const track of this.localStream.getTracks()) {
        this.pc.addTrack(track, this.localStream);
        if (track.kind === 'audio') this._watchTrack(track);
      }
      this.videoAvailable = this.localStream.getVideoTracks().length > 0;
      if (this.videoAvailable) {
        this.dom.localVideo.srcObject = this.localStream;
        this._showVideoPanel();
      } else if (this.pc.remoteDescription?.sdp?.includes('m=video')) {
        // 被叫端摄像头不可用但对方发起了视频：告诉对端"我这端没画面"，
        // 避免发起方一直盯着自己的本地预览困惑"为什么看不到对方"
        this.sendQuiet({ type: 'video-off' });
      }
      return true;
    } catch (err) {
      const denied = err && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
      this._failCall(
        denied ? '麦克风权限被拒绝，请在浏览器地址栏允许麦克风后重试' : `无法使用麦克风：${err.message}`,
        'mic-unavailable',
      );
      return false;
    }
  }

  /** 监控本地音轨：系统暂停采集（页面切后台）时给出提示并通知对端 */
  _watchTrack(track) {
    const notify = () => {
      if (track.muted) {
        this.showToast('麦克风被系统暂停（通常因为页面切到了后台），回到前台即可恢复', 5000);
        this._setBgHint(true);
        this.sendQuiet({ type: 'mic-paused' });
      } else {
        this._setBgHint(false);
        this.sendQuiet({ type: 'mic-resumed' });
      }
    };
    track.addEventListener('mute', notify);
    track.addEventListener('unmute', notify);
  }

  async _flushIce() {
    const queued = this.iceQueue;
    this.iceQueue = [];
    this.iceStats.queued = 0;
    for (const candidate of queued) {
      try {
        await this.pc.addIceCandidate(candidate);
        this.iceStats.added += 1;
      } catch (err) {
        this.iceStats.errors.push(err.message?.slice(0, 80));
        console.warn('ICE 添加失败', err);
      }
    }
  }

  async _startOutgoing() {
    try {
      await this._createPeer();
      this._initiator = true;
      if (!(await this._ensureMic(this.wantVideo))) return;
      const offer = await this.pc.createOffer();
      await this.pc.setLocalDescription(offer);
      this.send({ type: 'offer', to: this.peerId, sdp: this.pc.localDescription });
      this._startConnectTimeout();
    } catch (err) {
      console.error('发起通话失败', err);
      this._failCall(`发起通话失败：${err.message}`);
    }
  }

  async _handleOffer(sdp) {
    try {
      // 已有稳定连接时收到 offer = 对端发起的 ICE 重启/重协商，复用现有连接
      const renegotiation = Boolean(
        this.pc && this.pc.remoteDescription && this.pc.signalingState === 'stable',
      );
      if (!renegotiation) {
        await this._createPeer();
        this._initiator = false;
      }
      await this.pc.setRemoteDescription(sdp);
      await this._flushIce();
      // 对端 offer 里是否有视频 m-line，决定本端是否也采集摄像头
      this.wantVideo = (sdp?.sdp ?? '').includes('m=video') || this.wantVideo;
      if (!(await this._ensureMic(this.wantVideo))) return;
      const answer = await this.pc.createAnswer();
      await this.pc.setLocalDescription(answer);
      this.send({ type: 'answer', to: this.peerId, sdp: this.pc.localDescription });
      if (!renegotiation) this._startConnectTimeout();
    } catch (err) {
      console.error('应答通话失败', err);
      this._failCall(`应答通话失败：${err.message}`);
    }
  }

  async _handleAnswer(sdp) {
    try {
      if (!this.pc) throw new Error('通话连接已失效');
      await this.pc.setRemoteDescription(sdp);
      await this._flushIce();
    } catch (err) {
      console.error('设置远端描述失败', err);
      this._failCall(`通话协商失败：${err.message}`);
    }
  }

  /** 通话流程失败：回滚到空闲状态并提示，绝不留在"连接中" */
  _failCall(message, reason = 'failed') {
    this.showToast(message, 4500);
    this.endCall(true, reason);
  }

  /**
   * ICE 打洞失败诊断：从 getStats 里提取候选与连通性检查结果，
   * 按失败模式分类给出可操作建议，并在控制台输出完整细节。
   */
  async _iceFailToast(pc) {
    let detail = '';
    try {
      const stats = await pc.getStats();
      const localTypes = new Map();
      const remoteTypes = new Map();
      const pairStates = new Map();
      const remoteAddrs = [];
      stats.forEach((report) => {
        if (report.type === 'local-candidate' && report.candidateType) {
          localTypes.set(report.candidateType, (localTypes.get(report.candidateType) ?? 0) + 1);
        }
        if (report.type === 'remote-candidate' && report.candidateType) {
          remoteTypes.set(report.candidateType, (remoteTypes.get(report.candidateType) ?? 0) + 1);
          remoteAddrs.push(`${report.candidateType}@${report.ip ?? '?'}:${report.port ?? '?'}`);
        }
        if (report.type === 'candidate-pair' && report.state) {
          pairStates.set(report.state, (pairStates.get(report.state) ?? 0) + 1);
        }
      });
      const fmt = (m) => [...m.entries()].map(([k, v]) => `${k}×${v}`).join('/') || '无';
      const localSummary = fmt(localTypes);
      const remoteSummary = fmt(remoteTypes);
      const pairSummary = fmt(pairStates);
      this._lastLocalSummary = localSummary;
      this._lastRemoteSummary = remoteSummary;
      this._lastPairSummary = pairSummary;
      console.warn('[通话诊断] 本地候选:', localSummary,
        '| 对端候选:', remoteSummary, remoteAddrs.join(', '),
        '| 候选对状态:', pairSummary);
      if (!localTypes.size) {
        detail = '本机一个候选都没采集到（采集被系统/浏览器阻止）。';
      } else if (!localTypes.has('srflx') && !localTypes.has('relay')) {
        detail = '本机连"公网候选"都没拿到（STUN 不通），当前网络把 UDP 出口拦死了（VPN/防火墙/运营商），点对点必然失败。';
      } else if (!remoteTypes.size) {
        detail = `本机候选正常（${localSummary}），但对端一个候选都没发过来——对方所在网络的 UDP 可能被拦死（对方也在 VPN/受限网络里）。`;
      } else if ((pairStates.get('failed') ?? 0) > 0) {
        detail = `双方候选已交换（本机 ${localSummary}，对端 ${remoteSummary}），但 ${pairStates.get('failed')} 对连通性检查全部失败——典型的对称 NAT / 路由器 AP 隔离，STUN 无法解决，需要 TURN。`;
      } else {
        detail = `双方候选已交换（本机 ${localSummary}，对端 ${remoteSummary}），连通性检查在超时前未能完成（候选对状态：${pairSummary}）。`;
      }
    } catch {
      detail = '候选统计不可用。';
    }
    // 上报服务端日志，便于远程定位网络问题（静默发送，失败不影响主流程）
    const ice = this.iceStats;
    const rd = this.pc?.remoteDescription ? '有' : '无';
    this.sendQuiet({
      type: 'ice-diag',
      detail: `本端候选[${this._lastLocalSummary}] 对端候选[${this._lastRemoteSummary}] 对状态[${this._lastPairSummary}] ICE收发[发${ice.sent}/收${ice.recv}/添加${ice.added}/队列${ice.queued}] 远端SDP:${rd}${ice.errors.length ? ` 添加错误:${ice.errors[0]}` : ''} ${detail}`.slice(0, 600),
    });
    return `连接失败：点对点直连未成功。${detail} 建议：① 关闭手机 VPN ② 手机和电脑连同一个 Wi-Fi（最可靠） ③ 跨网络正式使用需自建 TURN（README 第二节）`;
  }

  /** 建立连接的兜底超时，避免永久停留在"正在建立语音连接…" */
  _startConnectTimeout() {    this._clearConnectTimeout();
    this.connectTimeoutId = setTimeout(() => {
      if (this.state !== 'connecting') return;
      this.showToast('连接超时，已取消本次呼叫', 4000);
      this.endCall(true);
    }, this.connectTimeoutMs);
  }

  _clearConnectTimeout() {
    if (this.connectTimeoutId) clearTimeout(this.connectTimeoutId);
    this.connectTimeoutId = null;
  }

  endCall(notify = true, reason = 'hangup') {
    const target = this.peerId;
    this.serverCallState = 'idle';
    // P7：通话结束上报，写入双方私聊的通话记录（时间/时长）
    // 注意：this.peerId 是信令终端 id，落库必须用账号 userId
    const peerUserId = Number(this.peerUserId);
    // 只由主动挂断的一端上报，避免双方各写一条重复记录
    if (peerUserId && this.authUser && notify !== false) {
      const answered = this.state === 'connected';
      const durationSec = answered && this.startedAt ? Math.max(0, Math.round((Date.now() - this.startedAt) / 1000)) : 0;
      this.sendQuiet({
        type: 'call-end', peerId: peerUserId,
        kind: this.videoAvailable || this.wantVideo ? 'video' : 'voice',
        startedAt: this.startedAt || Date.now(), durationSec, answered,
      });
    }
    if (notify && target) this.send({ type: 'hangup', to: target, reason, callId: this.callId });
    this._cleanup();
    this.setStatus('idle');
  }

  _cleanup() {
    // P10：录音必须在音轨/连接停止之前 flush，否则最后一段丢失或 blob 为空
    this._stopRecording(true);
    if (this.pc) {
      this.pc.onconnectionstatechange = null;
      this.pc.close();
      this.pc = null;
    }
    if (this.localStream) {
      this.localStream.getTracks().forEach((track) => track.stop());
      this.localStream = null;
    }
    this.dom.remoteAudio.srcObject = null;
    this.dom.playHint.classList.add('hidden');
    this.remoteStream = null;
    this.iceQueue = [];
    this.peerId = null;
    this.peerUserId = null;
    this.peerName = null;
    this.muted = false;
    // 视频状态复位
    this.dom.remoteVideo.srcObject = null;
    this.dom.localVideo.srcObject = null;
    this.dom.videoPanel.classList.add('hidden');
    this.dom.panelCall.classList.remove('has-video');
    this.dom.incomingBadge.classList.add('hidden');
    this.videoAvailable = false;
    this.wantVideo = false;
    this.cameraOn = true;
    this._renderCallControls();
    // AudioContext 等最后一次 dataavailable 落地后再关闭，避免短录音丢文件
    if (this.recordCtx) {
      const ctx = this.recordCtx;
      setTimeout(() => {
        if (this.recorder === null) { try { ctx.close(); } catch { /* 忽略 */ } }
      }, 3000);
      this.recordCtx = null;
    }
    this.recordStopped = false;
    this._failing = false;
    this._failedWhileHidden = false;
    clearTimeout(this._recoverTimer);
    this._recoverTimer = null;
    this._clearBgNotification();
    this.dom.bgHint.classList.add('hidden');
    this._releaseWakeLock();
    this._clearRingTimeout();
    this.viaNotify = false;
    this._clearConnectTimeout();
    this._stopTimer();
  }

  // ---------------- 音频播放 ----------------

  /** 在用户手势内调用，解锁浏览器的自动播放策略 */
  _unlockAudio() {
    const audio = this.dom.remoteAudio;
    audio.muted = false;
    audio.volume = 1;
    const promise = audio.play();
    if (promise?.catch) promise.catch(() => {});
  }

  _playRemote() {
    const audio = this.dom.remoteAudio;
    if (!audio.srcObject) return;
    const promise = audio.play();
    if (promise?.then) {
      promise
        .then(() => this.dom.playHint.classList.add('hidden'))
        .catch(() => this.dom.playHint.classList.remove('hidden'));
    }
  }

  // ---------------- 视频通话 ----------------

  /** 本端或对端有视频轨时显示视频画面区；对端画面未到时显示等待提示 */
  _showVideoPanel() {
    const hasRemoteVideo = Boolean(this.remoteStream?.getVideoTracks().length);
    const visible = Boolean(this.videoAvailable || hasRemoteVideo);
    this.dom.videoPanel.classList.toggle('hidden', !visible);
    this.dom.panelCall.classList.toggle('has-video', visible);
    this.dom.videoWaiting.classList.toggle('hidden', hasRemoteVideo);
  }

  /** 通话中开关摄像头：停用/启用视频轨采集，不需要重新协商 */
  _toggleCamera() {
    const tracks = this.localStream?.getVideoTracks() ?? [];
    if (!tracks.length) {
      this.showToast('当前通话没有视频画面', 2500);
      return;
    }
    this.cameraOn = !this.cameraOn;
    tracks.forEach((track) => { track.enabled = this.cameraOn; });
    this.dom.localVideo.classList.toggle('cam-off', !this.cameraOn);
    this._renderCallControls();
    this.showToast(this.cameraOn ? '摄像头已开启' : '摄像头已关闭（对方将看不到你）', 2500);
  }

  // ---------------- 录音 ----------------

  /**
   * 把本地麦克风与远端音频混流成一个可录制的 MediaStream。
   * 远端音频通过正在播放的 audio 元素所在流接入 Web Audio；
   * 若浏览器不支持混流（个别 Safari 版本），自动降级为只录远端/只录本地。
   */
  _buildMixedStream() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    if (!this.recordCtx) this.recordCtx = new Ctx();
    const dest = this.recordCtx.createMediaStreamDestination();
    let hasLocal = false;
    let hasRemote = false;
    try {
      const localTracks = this.localStream?.getAudioTracks() ?? [];
      if (localTracks.length) {
        this.recordCtx
          .createMediaStreamSource(new MediaStream([localTracks[0]]))
          .connect(dest);
        hasLocal = true;
      }
      const remoteTracks = this.dom.remoteAudio.srcObject?.getAudioTracks() ?? [];
      if (remoteTracks.length) {
        this.recordCtx
          .createMediaStreamSource(new MediaStream([remoteTracks[0]]))
          .connect(dest);
        hasRemote = true;
      }
    } catch (err) {
      console.warn('音频混流失败，尝试降级录制', err);
    }
    if (!hasLocal && !hasRemote) return null;
    console.info(`录音混流：本地=${hasLocal ? 1 : 0} 路，远端=${hasRemote ? 1 : 0} 路`);
    return dest.stream;
  }

  /** 选择当前浏览器支持最好的录音格式 */
  _pickRecordMime() {
    const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'];
    if (typeof MediaRecorder === 'undefined') return null;
    for (const mime of candidates) {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    }
    return '';
  }

  async _startRecording() {
    if (this.recorder || this.state !== 'connected') return;
    try {
      if (typeof MediaRecorder === 'undefined') {
        this.showToast('当前浏览器不支持录音（MediaRecorder 不可用）', 4000);
        return;
      }
      const stream = this._buildMixedStream();
      if (!stream) {
        this.showToast('没有可录制的音频源', 3000);
        return;
      }
      const mimeType = this._pickRecordMime();
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      this.recordChunks = [];
      this.recordPeerId = this.peerId; // 挂断清理会把 peerId 置空，先记录下来
      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) this.recordChunks.push(event.data);
      };
      recorder.onstop = () => this._saveRecording();
      recorder.onerror = () => this.showToast('录音出错，已停止', 3000);
      recorder.start(1000); // 每秒收集一次数据，避免停止时一次性丢大块
      this.recorder = recorder;
      this.recordStartAt = Date.now();
      // 移动端 AudioContext 可能处于 suspended 状态（自动播放策略），主动唤醒
      if (this.recordCtx?.state === 'suspended') this.recordCtx.resume().catch(() => {});
      // 录音计时徽标
      this.dom.recTime.textContent = '00:00';
      clearInterval(this.recordTickId);
      this.recordTickId = setInterval(() => this._tickRecordUI(), 1000);
      this._renderRecordBtn();
      this.showToast('录音已开始', 2000);
    } catch (err) {
      console.error('录音启动失败', err);
      this.showToast(`录音启动失败：${err.message}`, 4000);
    }
  }

  /** 停止录音；finalize 为 true 时由挂断/清理流程调用（录音器可能已不存在） */
  _stopRecording(finalize = false) {
    clearInterval(this.recordTickId);
    this.recordTickId = null;
    if (this.recorder) {
      try { this.recorder.requestData?.(); } catch { /* 忽略 */ }
      try {
        this.recorder.stop(); // onstop 中生成文件
      } catch { /* 忽略 */ }
      this.recorder = null;
    }
    this.recordStopped = finalize ? false : true;
    this._renderRecordBtn();
  }

  _toggleRecording() {
    if (this.recorder) {
      this._stopRecording();
      this.showToast('录音已保存，可在「设置 - 录音录像记录」中查看', 3000);
    } else {
      this.recordStopped = false;
      this._startRecording();
    }
  }

  /** 录音按钮文案、状态样式与"录音中"计时徽标 */
  _renderRecordBtn() {
    const recording = Boolean(this.recorder);
    this.dom.recBadge?.classList.toggle('hidden', !recording);
    this._renderCallControls();
  }

  /**
   * P12：通话控件统一渲染。
   * 按钮的图标、文案、红色关闭态都由当前真实状态推导，不再由各事件各自 set，
   * 避免出现"点了没反应"——静音/关摄像头/录音中都会立刻变成红色图标 + 反向文案。
   */
  _renderCallControls() {
    const recording = Boolean(this.recorder);
    const mute = this.dom.muteBtn;
    if (mute) {
      const muted = Boolean(this.muted);
      mute.classList.toggle('is-off', muted);
      mute.setAttribute('aria-pressed', muted ? 'true' : 'false');
      mute.title = muted ? '取消静音' : '静音';
      this._setToolText(mute, muted ? '取消静音' : '静音');
    }
    const cam = this.dom.camBtn;
    if (cam) {
      const camOff = !this.cameraOn;
      cam.classList.toggle('is-off', camOff);
      cam.setAttribute('aria-pressed', camOff ? 'false' : 'true');
      cam.title = camOff ? '开启摄像头' : '关闭摄像头';
      this._setToolText(cam, camOff ? '开启摄像头' : '摄像头');
    }
    const rec = this.dom.recordBtn;
    if (rec) {
      rec.classList.toggle('is-recording', recording);
      rec.setAttribute('aria-pressed', recording ? 'true' : 'false');
      rec.title = recording ? '停止录音' : '录音';
      this._setToolText(rec, recording ? '停止录音' : '录音');
    }
    const hangup = this.dom.hangupBtn;
    if (hangup) {
      this._setToolText(hangup, this.state === 'connected' ? '挂断' : '取消呼叫');
    }
  }

  /** 每秒刷新录音计时 */
  _tickRecordUI() {
    if (!this.recorder || !this.recordStartAt) return;
    const seconds = Math.floor((Date.now() - this.recordStartAt) / 1000);
    this.dom.recTime.textContent =
      `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
  }

  /** 录音结束：上传服务端落库；通话页不再展示文件列表（统一在设置-录音录像记录） */
  _saveRecording() {
    if (!this.recordChunks.length) return;
    const mime = this.recordChunks[0].type || 'audio/webm';
    const blob = new Blob(this.recordChunks, { type: mime });
    this.recordChunks = [];
    const seconds = this.recordStartAt
      ? Math.max(1, Math.round((Date.now() - this.recordStartAt) / 1000))
      : 0;
    const recStartedAt = this.recordStartAt || (Date.now() - seconds * 1000);
    this._meetRecStartedAt = recStartedAt;
    this.recordStartAt = null;
    this._renderRecordBtn();
    // P7：上传到服务端落库，供设置面板「录音记录」统一查看/搜索/播放/导出
    this._uploadRecording(blob, 'dm', { peerId: this.recordPeerId }, 'voice', recStartedAt, mime)
      .then((ok) => { if (ok) window.SettingsPanel?.refreshRecords?.(); });
  }

  // ---------------- UI ----------------

  // ---------------- 导航与视图 ----------------

  /**
   * 切换主导航：chat（聊天）/ contacts（通讯录）/ meet（会议）。
   * 只切换列表页与主区域视图，绝不中断进行中的通话或会议。
   * @param {'chat'|'contacts'|'meet'} name
   */
  _switchNav(name) {
    this.activeNav = name;
    // P9：一级菜单常驻——点任意导航项时关闭设置页/二级菜单，避免其全屏层盖住新视图
    window.SettingsPanel?.close?.();
    const isChat = name === 'chat';
    const isContacts = name === 'contacts';
    const isMeet = name === 'meet';
    const isMoments = name === 'moments';
    const isApps = name === 'apps';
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
    this.dom.viewMeet.classList.toggle('hidden', !isMeet);
    this.dom.viewApps?.classList.toggle('hidden', !isApps);
    // 应用页（客服/第三方对接/用户管理）占满主区域：离开 apps 必须收起并卸载 iframe，
    // 否则会与聊天窗口/会议舞台叠加（切回聊天时右侧残留用户管理页）。
    if (!isApps) this._closeAppsPanel();
    // 主区域：聊天视图显示窗口/空态；会议视图显示舞台/空态；通讯录不占用主区域
    if (isChat) {
      const dmOpen = this.chat?.getState().currentDm;
      this.dom.chatWindow.classList.toggle('hidden', !dmOpen);
      this.dom.chatEmpty.classList.toggle('hidden', Boolean(dmOpen));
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
      this._openApp(this.activeApp || 'duty');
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
  }

  /**
   * 收起应用页（客服 / 第三方对接 / 用户管理）。
   *
   * 这三块都渲染在同一个 `#appsView` 容器里（iframe 内嵌独立页面），
   * 它铺满主区域。任何切到聊天/会议/通讯录/动态的导航都必须收起它，
   * 否则两个视图会同时占位、右侧出现重叠。顺带卸载 iframe，
   * 避免配置页脚本与音频在后台继续运行。
   */
  _closeAppsPanel() {
    this.dom.appsView?.classList.add('hidden');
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
    if (frame.src && frame.src !== 'about:blank') frame.src = 'about:blank';
  }

  /**
   * 移动端主区域（聊天窗口/会议舞台）是否覆盖列表栏。
   *
   * 移动端 .mainarea 默认 display:none，必须由 .app.mobile-main 打开。
   * 判据只看"当前导航 + 是否有内容"，否则会出现：入会成功但屏幕还停在会议入口。
   */
  _syncMobileMain() {
    const mobile = window.matchMedia('(max-width: 920px)').matches;
    const nav = this.activeNav;
    const dmOpen = Boolean(this.chat?.getState?.().currentDm);
    const show = mobile && (
      (nav === 'meet' && this.meetingActive) ||
      (nav === 'chat' && dmOpen) ||
      nav === 'moments' ||
      // 应用/客服中心：主区域承载 appsView（内嵌客服配置 iframe），手机端必须显示
      nav === 'apps'
    );
    this.dom.appShell?.classList.toggle('mobile-main', show);
  }

  /** ChatUI 的视图事件：添加好友页开关、私聊窗口开关（移动端联动布局） */
  _onChatViewEvent(event) {
    if (event === 'addfriend-open') {
      this._addFriendOpen = true;
      this._switchNav('contacts');
      this.dom.contactsPanel.classList.remove('hidden');
      this.dom.viewContacts.classList.add('hidden');
    } else if (event === 'addfriend-close') {
      this._addFriendOpen = false;
      this.dom.contactsPanel.classList.add('hidden');
      this.dom.viewContacts.classList.remove('hidden');
    } else if (event === 'chat-open') {
      this._switchNav('chat');
    }
    // 移动端：打开会话/入会时主区域覆盖列表栏（统一由 _syncMobileMain 判定）
    this._syncMobileMain();
  }

  // ---------------- 多人会议 ----------------

  _ensureMeeting(mode = 'mesh') {
    const Klass = mode === 'sfu' && window.SfuClientSession ? SfuClientSession : MeetingSession;
    if (this.meeting && this.meeting instanceof Klass) return this.meeting;
    // 切换模式：销毁旧会话，重建新会话
    if (this.meeting) {
      try { this.meeting.leave(); } catch { /* 忽略 */ }
    }
    this.meeting = new Klass({
      send: (payload) => this.send(payload),
      iceServers: this.iceServers,
      onChange: () => this._renderMeeting(),
      onEvent: (event) => this._onMeetingEvent(event),
    });
    return this.meeting;
  }

  /** 会议号校验（存在/有效/密码），返回 {ok,reason,topic} —— 加入前先走服务校验 */
  _checkMeeting(roomId, password) {
    return new Promise((resolve) => {
      if (!this.waitForResponse) return resolve({ ok: true }); // 测试桩无此能力时放行
      this.waitForResponse('meeting-check-result', { type: 'meeting-check', roomId, password }, 10000)
        // 校验异常/超时不再 fail-open：服务端 room-join 侧另有权威校验，
        // 前端此处放行会让加密会议在前端层面失去门禁（即便服务端最终拒绝，UI 也会卡在入会态）。
        .then(resolve).catch(() => resolve({ ok: false, reason: '会议校验超时，请检查网络后重试' }));
    });
  }

  async _joinMeeting(event) {
    if (event) event.preventDefault();
    if (this.state !== 'idle' || this.pc) {
      this.showToast('请先结束当前通话再加入会议');
      return;
    }
    if (this.meetingActive) return;
    let roomId = String(this.dom.meetRoomInput.value || '').trim().toUpperCase();
    if (!roomId) { this.showToast('请输入会议号'); return; }
    const password = String(this.dom.meetPassword?.value || '').trim();
    // 加入已有会议：必须校验会议号存在 + 密码正确（需求 14/18）
    const check = await this._checkMeeting(roomId, password);
    if (check && check.ok === false) {
      const reason = check.reason || (check.needPassword ? '该会议设置了密码，请输入会议密码' : '无法加入该会议');
      if (check.needPassword) {
        this.dom.meetPassword.classList.remove('hidden');
        this.dom.meetPassword.focus();
      }
      this.showToast(reason);
      if (this.dom.meetCheckHint) {
        this.dom.meetCheckHint.textContent = reason;
        this.dom.meetCheckHint.classList.remove('hidden');
      }
      return;
    }
    const video = this.dom.joinMeetVideo?.checked === true;   // 默认不开启
    const audio = this.dom.joinMeetAudio?.checked === true;   // 默认静音
    await this._doJoin(roomId, check?.topic, { video, audio });
  }

  /** 真正执行入会（校验通过后调用）；opts.video/audio 覆盖入会音视频选项 */
  async _doJoin(roomId, topic, opts = {}) {
    const video = opts.video ?? this.dom.meetVideo?.checked === true;
    const audio = opts.audio ?? this.dom.meetAudio?.checked === true;
    const mode = this.dom.meetMode?.value || 'mesh';
    const name = this.dom.meetName.value.trim() || this.authUser?.name || this.id;
    if (this.dom.meetCheckHint) this.dom.meetCheckHint.classList.add('hidden');
    const meeting = this._ensureMeeting(mode);
    meeting.iceServers = this.iceServers;
    meeting.topic = topic || '';
    // 必须先标记激活：SFU 的 join() 内部要等待 sfu-join 应答，
    // 若此时 meetingActive 仍为 false，应答会被 VoiceClient 当普通消息丢弃
    this.meetingActive = true;
    this.files = new FileTransfer({
      send: (payload) => this.send(payload),
      selfId: this.id,
      onChange: () => this._renderFiles(),
      onEvent: (e) => this._onFileEvent(e),
    });
    const ok = await meeting.join(roomId, { mode, video, audio, name });
    if (!ok) {
      this.meetingActive = false;
      return;
    }
    // 通知服务层写会议实际开始时间（幂等）
    this.send({ type: 'meeting-start', roomId });
    // 入会成功后切到会议视图，会议舞台可见
    this._switchNav('meet');
    this._setMeetMenuCollapsed(true);
    this.dom.meetJoinBtn.disabled = true;
    this.dom.meetLeaveBtn.classList.remove('hidden');
    this.dom.meetStage.classList.remove('hidden');
    this.dom.meetEmpty.classList.add('hidden');
    this.dom.meetRoomLabel.textContent = topic ? `${topic} · ${roomId}` : `会议 ${roomId}`;
    this.dom.meetModeLabel.textContent = mode === 'sfu' ? 'SFU 中转' : 'P2P Mesh';
    this.dom.meetHint.textContent = '会议中：可共享屏幕、使用白板、传文件';
    this.setStatus('meeting');
    this._acquireWakeLock();
    this._startMeetingFrameWatch();
    this._renderMeeting();
  }

  /** P8 需求6：发起会议——先填名称/密码/选项，点「发起会议」才创建并入会 */
  async _startNewMeeting() {
    if (this.meetingActive) { this.showToast('你已在会议中'); return; }
    if (this.state !== 'idle' || this.pc) { this.showToast('请先结束当前通话再发起会议'); return; }
    const topic = String(this.dom.meetNewTopic?.value || '').trim() || `${APP_NAME}会议`;
    const password = String(this.dom.meetNewPassword?.value || '').trim();
    try {
      const res = await fetch('/api/meetings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic, password, scheduledStart: Date.now() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || '发起会议失败');
      const roomId = data.meeting.roomId;
      const video = this.dom.meetVideo?.checked === true;
      const audio = this.dom.meetAudio?.checked === true;
      this.showToast(`已创建会议 ${roomId}`);
      await this._doJoin(roomId, topic, { video, audio });
    } catch (err) {
      this.showToast(err.message || '发起会议失败');
    }
  }

  /** P8 需求6：会议页四标签切换 */
  _showMeetTab(name) {
    this.dom.meetTabs?.querySelectorAll('.meet-tab').forEach((b) => {
      b.classList.toggle('active', b.dataset.mtab === name);
    });
    document.querySelectorAll('.meet-pane').forEach((p) => {
      p.classList.toggle('hidden', p.dataset.mpane !== name);
    });
    if (name === 'mine') this._loadMyMeetings();
  }

  /** 预定会议（需求 16）：主题/时间范围/密码 */
  async _submitSchedule() {
    const topic = String(this.dom.schedTopic?.value || '').trim() || `${APP_NAME}会议`;
    const start = this.dom.schedStart?.value;
    const end = this.dom.schedEnd?.value;
    const password = String(this.dom.schedPassword?.value || '').trim();
    if (!start || !end) { this.showToast('请选择开始和结束时间'); return; }
    const scheduledStart = new Date(start).getTime();
    const scheduledEnd = new Date(end).getTime();
    if (!scheduledStart || !scheduledEnd || scheduledEnd <= scheduledStart) {
      this.showToast('结束时间需晚于开始时间'); return;
    }
    try {
      const res = await fetch('/api/meetings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic, scheduledStart, scheduledEnd, password }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || '预定失败');
      this.showToast(`已预定会议 ${data.meeting.roomId}`);
      this.dom.schedTopic.value = '';
      this.dom.schedPassword.value = '';
      this._showMeetTab('mine');
    } catch (err) {
      this.showToast(err.message || '预定会议失败');
    }
  }

  /** P8 需求6：我的会议——按时间倒序，含预定/进行中/历史，可看录像；分页查询（P8 修复） */
  async _loadMyMeetings(page = 1) {
    const box = this.dom.myMeetingList;
    if (!box) return;
    try {
      const pageSize = 10;
      const [mRes, rRes] = await Promise.all([
        fetch(`/api/meetings?page=${page}&pageSize=${pageSize}`),
        fetch('/api/records?scope=meeting&pageSize=100'),
      ]);
      const data = await mRes.json();
      const records = rRes.ok ? (await rRes.json()).records || [] : [];
      const meetings = data.meetings || [];
      const pages = data.pages || 1;
      if (!meetings.length) { box.innerHTML = '<p class="hint">暂无会议</p>'; return; }
      const recFor = (roomId) => records.filter((r) => r.roomId === roomId && r.hasFile);
      box.innerHTML = meetings.map((m) => {
        const time = m.scheduledStart
          ? new Date(m.scheduledStart).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
          : '未定时';
        const statusMap = { live: ['进行中', 'mm-live'], scheduled: ['预定中', 'mm-sched'], ended: ['已结束', 'mm-ended'] };
        const [statusLabel, statusCls] = statusMap[m.status] || ['预定中', 'mm-sched'];
        const joinable = m.status === 'live' || m.status === 'scheduled';
        const recs = recFor(m.roomId);
        return `<div class="my-meeting-row${joinable ? ' joinable' : ''}" data-join-room="${escapeHtml(m.roomId)}" role="button" tabindex="0">
          <div class="mm-main">
            <span class="mm-topic">${escapeHtml(m.topic || `${APP_NAME}会议`)}</span>
            <span class="mm-room">${escapeHtml(m.roomId)}</span>
            <span class="mm-time">${escapeHtml(time)}</span>
          </div>
          <span class="mm-status ${statusCls}">${statusLabel}${m.hasPassword ? ' · 密码' : ''}</span>
          ${recs.length ? `<span class="mm-recs">${recs.map((r) => `<a class="mm-rec" href="/api/records/${r.id}/media" target="_blank" rel="noopener">▶ ${r.kind === 'meeting-video' ? '录像' : '录音'} ${escapeHtml(new Date(r.startedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }))}</a>`).join('')}</span>` : ''}
        </div>`;
      }).join('') + (pages > 1 ? `<div class="mm-pager">
          <button data-mm-page="${page - 1}" ${page <= 1 ? 'disabled' : ''} type="button">上一页</button>
          <span>第 ${page} / ${pages} 页 · 共 ${data.total} 场</span>
          <button data-mm-page="${page + 1}" ${page >= pages ? 'disabled' : ''} type="button">下一页</button>
        </div>` : '');
      box.querySelectorAll('[data-join-room]').forEach((row) => {
        if (!row.classList.contains('joinable')) return;
        const goJoin = () => {
          const roomId = row.dataset.joinRoom;
          this._showMeetTab('join');
          this.dom.meetRoomInput.value = roomId;
          const target = meetings.find((v) => v.roomId === roomId);
          if (target?.hasPassword) {
            this.dom.meetPassword.focus();
            this.showToast('该会议设置了密码，请输入后加入');
          } else {
            this.dom.meetJoinBtn?.focus();
          }
        };
        row.addEventListener('click', (e) => {
          if (e.target.closest('.mm-rec')) return; // 点录像不触发加入
          goJoin();
        });
        row.addEventListener('keydown', (e) => { if (e.key === 'Enter') goJoin(); });
      });
      box.querySelectorAll('[data-mm-page]').forEach((b) => {
        b.addEventListener('click', () => this._loadMyMeetings(Number(b.dataset.mmPage)));
      });
    } catch { /* 列表加载失败不打断主流程 */ }
  }

  /**
   * P12：收起会议菜单 = 整个列表列一起收起，把宽度全部让给会议画面。
   * 收起后按钮留在舞台顶栏，随时可展开；切到聊天/通讯录时列表列自动恢复。
   */
  _setMeetMenuCollapsed(collapsed) {
    this._meetMenuCollapsed = Boolean(collapsed);
    const view = document.getElementById('viewMeet');
    view?.classList.toggle('menu-collapsed', this._meetMenuCollapsed);
    const btn = document.getElementById('meetMenuToggle');
    if (btn) {
      btn.classList.toggle('hidden', !this.meetingActive);
      const label = btn.querySelector('span') || btn;
      label.textContent = this._meetMenuCollapsed ? '展开菜单' : '收起菜单';
      btn.title = this._meetMenuCollapsed ? '展开会议菜单' : '收起菜单，画面铺满';
      btn.setAttribute('aria-expanded', this._meetMenuCollapsed ? 'false' : 'true');
    }
    this._syncMeetFocus();
  }

  /** 会议进行中且菜单收起时，隐藏整列列表栏，让舞台铺满 rail 以外的全部宽度 */
  _syncMeetFocus() {
    const focus = Boolean(this.meetingActive && this._meetMenuCollapsed && this.activeNav === 'meet');
    this.dom.appShell?.classList.toggle('meet-focus', focus);
  }

  async _leaveMeeting() {
    if (!this.meetingActive) return;
    // 自己正在共享时离会：先停掉屏幕流。_stopScreenShare 已内含 share-stop 广播，
    // 不要再单独广播，避免重复；await 保证停流/广播在 leave 之前完成。
    if (this.sharing || this.sharerId === this.id) await this._stopScreenShare();
    this.sharing = false;
    this.sharerId = null;
    this._setToolText(this.dom.shareBtn, '共享屏幕');
    this.dom.shareBtn.classList.remove('on');
    this.dom.meetStage.classList.remove('sharing');
    this.board?.close();
    this.board = null;
    this.dom.boardPanel.classList.add('hidden');
    this._setToolText(this.dom.boardBtn, '白板');
    this.dom.boardBtn.classList.remove('on');
    this.files?.dispose();
    this.files = null;
    this._clearFileIncoming();
    this.dom.filePanel.classList.add('hidden');
    this._setToolText(this.dom.fileBtn, '传文件');
    this.dom.fileBtn.classList.remove('on');
    if (this._desktopPipOpen) {
      window.desktopFloat?.close();
      this._desktopPipOpen = false;
    }
    if (this.pipWindow) {
      try { this.pipWindow.close(); } catch { /* 忽略 */ }
      this.pipWindow = null;
    }
    clearInterval(this._pipStreamUpdater);
    const inPagePip = document.getElementById('inPagePip');
    if (inPagePip) inPagePip.classList.add('hidden');
    this._setToolText(this.dom.pipBtn, '悬浮窗');
    const leftRoom = this.meeting?.roomId;
    // 离会时若仍在录制：flush + 等待上传完成，再释放会议媒体，避免空文件
    await this._stopMeetingRecord();
    this.meeting?.leave();
    this._stopMeetingFrameWatch();
    for (const entry of this._meetTiles.values()) {
      entry.active = false;
      if (entry.frameCb !== null && typeof entry.video.cancelVideoFrameCallback === 'function') {
        try { entry.video.cancelVideoFrameCallback(entry.frameCb); } catch { /* ignore */ }
      }
    }
    this._meetTiles.clear();
    this._meetAudioKey = '';
    if (this.dom.meetMixAudio) this.dom.meetMixAudio.srcObject = null;
    this.meetingActive = false;
    this._setMeetMenuCollapsed(false);
    // 通知服务层：最后一人离会时写会议结束时间（服务端幂等判定）
    if (leftRoom) this.sendQuiet({ type: 'meeting-end', roomId: leftRoom });
    this.dom.meetJoinBtn.disabled = false;
    this.dom.meetLeaveBtn.classList.add('hidden');
    this.dom.meetStage.classList.add('hidden');
    if (this.activeNav === 'meet') this.dom.meetEmpty.classList.remove('hidden');
    this.dom.meetHint.textContent = '快速会议自动生成会议号；同一会议号即可互见。';
    this.setStatus('idle');
    this._releaseWakeLock();
    this._syncMobileMain();
  }

  _onMeetingEvent(event) {
    switch (event.kind) {
      case 'error': this.showToast(event.message, 5000); break;
      case 'warn': this.showToast(event.message, 4000); break;
      case 'info': this.showToast(event.message, 3000); break;
      case 'peer-joined': this.showToast(`${event.name || event.id} 加入了会议`); break;
      case 'peer-left': this.showToast(`成员 ${event.id} 离开了会议`);
        // 共享者异常离会（未发 share-stop）：清掉共享状态与共享 tile
        if (this.sharerId === event.id) {
          this.sharerId = null;
          this._renderMeeting();
        }
        break;
      case 'mode-changed':
        this.meeting?.setMode(event.mode);
        this.dom.meetModeLabel.textContent = event.mode === 'sfu' ? 'SFU 中转' : 'P2P Mesh';
        this.showToast(`会议已切换到 ${event.mode === 'sfu' ? 'SFU 中转' : 'P2P Mesh'} 模式`, 4000);
        break;
      case 'peer-failed': this.showToast(`与 ${event.id} 的连接失败，可尝试切换会议模式`, 5000); break;
      case 'screen-share-stopped':
        // 用户点浏览器"停止共享"或轨道意外结束：同步 UI 并通知对端
        this._stopScreenShare();
        break;
      case 'signal': {
        const data = event.data;
        if (typeof data?.kind === 'string' && (data.kind === 'share-start' || data.kind === 'share-stop')) {
          // Mesh 模式：MeetingSession.onMessage 消费 room-signal 后以 signal 事件转发到这里
          this._onShareSignal(event.from, data);
        } else if (typeof data?.kind === 'string' && data.kind.startsWith('wb-') && this.board) {
          this.board.onMessage(event.from, data);
        } else if (typeof data?.kind === 'string' && data.kind.startsWith('ft-') && this.files) {
          this.files.onMessage(event.from, data);
        }
        break;
      }
      default: break;
    }
  }

  /** 从当前会议画面抓一帧，供 Electron 悬浮窗展示 */
  _captureMeetingFrame() {
    const pick = () => {
      const remoteTiles = [...this.dom.meetGrid.querySelectorAll('.meet-tile:not(.tile-local) video')];
      for (const video of remoteTiles) if (video.videoWidth > 0) return video;
      const share = this.dom.meetGrid.querySelector('#meetShareVideo');
      if (share && share.videoWidth > 0) return share;
      const local = this.dom.meetGrid.querySelector('#meetLocalVideo');
      return local && local.videoWidth > 0 ? local : null;
    };
    const video = pick();
    if (!video) return null;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 360;
      canvas.height = 203;
      canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/jpeg', 0.7);
    } catch {
      return null;
    }
  }

  /** 悬浮窗：Chrome/Edge 用 Document PiP 弹系统级置顶小窗，其余降级为页面内固定小窗 */
  async _togglePip() {
    if (!this.meetingActive) return;
    // Electron 桌面壳：启用真·系统级置顶窗口，画面用首帧快照通过 IPC 传入
    if (window.desktopFloat) {
      if (this._desktopPipOpen) {
        window.desktopFloat.close();
        this._desktopPipOpen = false;
        this._setToolText(this.dom.pipBtn, '悬浮窗');
      } else {
        const frame = this._captureMeetingFrame();
        window.desktopFloat.open(frame, { roomId: this.meeting.roomId, id: this.id });
        this._desktopPipOpen = true;
        this._setToolText(this.dom.pipBtn, '关闭悬浮窗');
        // 每秒刷新画面快照
        this._pipStreamUpdater = setInterval(() => {
          window.desktopFloat.open(this._captureMeetingFrame(), { roomId: this.meeting.roomId });
        }, 1000);
      }
      return;
    }
    if (this.pipWindow) {
      try { await this.pipWindow.close(); } catch { /* 忽略 */ }
      this.pipWindow = null;
      clearInterval(this._pipStreamUpdater);
      this._setToolText(this.dom.pipBtn, '悬浮窗');
      return;
    }
    const existingPip = document.getElementById('inPagePip');
    if (existingPip && !existingPip.classList.contains('hidden')) {
      existingPip.classList.add('hidden');
      existingPip.querySelector('video').srcObject = null;
      this._setToolText(this.dom.pipBtn, '悬浮窗');
      return;
    }
    // 优先使用 Document Picture-in-Picture（真正的系统级置顶）
    const docPip = window.documentPictureInPicture;
    if (docPip && typeof docPip.requestWindow === 'function') {
      try {
        const pip = await docPip.requestWindow({ width: 360, height: 260 });
        this.pipWindow = pip;
        pip.document.body.innerHTML = `
          <style>
            body { margin: 0; background: #10131c; color: #fff; font-family: system-ui, sans-serif; height: 100vh; display: flex; flex-direction: column; }
            .pip-video { flex: 1; width: 100%; object-fit: cover; background: #000; }
            .pip-bar { display: flex; gap: 6px; padding: 8px; justify-content: center; }
            .pip-bar button { flex: 1; padding: 7px 4px; border: 0; border-radius: 7px; font-size: 12px; cursor: pointer; background: #313a52; color: #fff; }
            .pip-bar button.danger { background: #dc2626; }
          </style>
          <video class="pip-video" autoplay playsinline></video>
          <div class="pip-bar">
            <button id="pMic">静音</button><button id="pCam">关摄像头</button><button id="pLeave" class="danger">离开</button>
          </div>`;
        pip.document.getElementById('pMic').onclick = () => {
          const on = this.meeting?.toggleMic();
          if (on !== null && on !== undefined) {
            pip.document.getElementById('pMic').textContent = on ? '静音' : '取消静音';
            this._renderMeeting();
          }
        };
        pip.document.getElementById('pCam').onclick = async () => {
          const on = await this.meeting?.toggleCamera();
          if (on !== null && on !== undefined) {
            pip.document.getElementById('pCam').textContent = on ? '关摄像头' : '开摄像头';
            this._renderMeeting();
          }
        };
        pip.document.getElementById('pLeave').onclick = () => {
          this._leaveMeeting();
          pip.close();
        };
        // 把当前第一个远端视频流放进小窗（画面跟随主演讲者）
        const updatePipStream = () => {
          const video = pip.document.querySelector('.pip-video');
          if (!video) return;
          const streams = this.meeting?.remoteStreams() ?? [];
          const withVideo = streams.find((s) => s.hasVideo) ?? streams[0];
          const stream = withVideo?.stream ?? this.meeting?.screenStream ?? this.meeting?.localStream;
          if (stream && video.srcObject !== stream) video.srcObject = stream;
        };
        updatePipStream();
        this._pipStreamUpdater = setInterval(updatePipStream, 1000);
        pip.addEventListener('pagehide', () => {
          clearInterval(this._pipStreamUpdater);
          this.pipWindow = null;
          this._setToolText(this.dom.pipBtn, '悬浮窗');
        });
        this._setToolText(this.dom.pipBtn, '关闭悬浮窗');
        return;
      } catch (err) {
        console.warn('[PiP] Document PiP 不可用，降级为页内悬浮窗', err);
      }
    }
    // 降级：页面内固定小窗（切后台时浏览器仍可能冻结，但同屏多任务时可用）
    let panel = document.getElementById('inPagePip');
    if (!panel) {
      panel = document.createElement('div');
      panel.id = 'inPagePip';
      panel.className = 'inpage-pip';
      panel.innerHTML = `<video autoplay playsinline muted></video>
        <button id="inPagePipClose" class="pip-close" type="button">×</button>`;
      document.body.appendChild(panel);
      panel.querySelector('#inPagePipClose').onclick = () => this._togglePip();
    }
    const streams = this.meeting?.remoteStreams() ?? [];
    panel.querySelector('video').srcObject = streams[0]?.stream ?? this.meeting?.localStream;
    panel.classList.remove('hidden');
    this._setToolText(this.dom.pipBtn, '关闭悬浮窗');
  }

  /** 工具按钮文案：按钮内含图标 + 文本 span，仅更新最后一个文本 span，避免覆盖图标节点 */
  _setToolText(btn, text) {
    if (!btn) return;
    const spans = btn.querySelectorAll('span');
    const span = spans[spans.length - 1];
    if (span) span.textContent = text;
    else btn.textContent = text;
  }

  _toggleFilePanel(show = null) {
    if (!this.meetingActive) return;
    const next = show === null ? this.dom.filePanel.classList.contains('hidden') : show;
    this.dom.filePanel.classList.toggle('hidden', !next);
    this._setToolText(this.dom.fileBtn, next ? '关闭文件' : '传文件');
    this.dom.fileBtn.classList.toggle('on', next);
    // 更新目标下拉列表（房间内其他成员）
    if (next) {
      const peers = this.meeting.remoteStreams();
      this.dom.fileTarget.innerHTML = '<option value="">所有人</option>'
        + peers.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name || p.id)}</option>`).join('');
    }
  }

  _onFileEvent(event) {
    switch (event.kind) {
      case 'pending-add':
        this.showToast(`已选择文件「${event.name}」，点击「发送」后开始传输`, 4000);
        break;
      case 'incoming-offer':
        this.showToast(`${event.from} 发送文件「${event.name}」(${Math.ceil(event.size / 1024)} KB)`, 8000);
        this._showFileIncoming(event);
        break;
      case 'recv-done':
        this._clearFileIncoming();
        this.showToast(`已接收文件：${event.name}`, 4000);
        break;
      case 'send-done': this.showToast(`文件已发送：${event.name}`, 3000); break;
      case 'send-rejected': this.showToast('对方拒绝了文件传输'); break;
      case 'canceled': this._clearFileIncoming(); break;
      case 'error': this.showToast(event.message, 5000); break;
      default: break;
    }
  }

  /**
   * 收到 ft-offer 时，在页面上常驻显示一个固定位置的接收卡片。
   * 即使 #filePanel 隐藏，接收方也能看到并点击 [data-accept] 接受文件。
   * 注意：卡片容器在 DOM 中位于 #filePanel 之前，因此 [data-accept] first()
   * 命中的是这个常驻卡片，不会与面板内（隐藏）的接收行冲突。
   */
  _showFileIncoming(event) {
    const box = this.dom.fileIncoming;
    if (!box || !this.files || !this.meetingActive) return;
    const card = document.createElement('div');
    card.className = 'file-incoming-card';
    card.innerHTML = `
      <div class="file-incoming-info">
        <span class="file-incoming-name">📄 ${escapeHtml(event.name)}</span>
        <span class="file-incoming-meta">${Math.ceil(event.size / 1024)} KB · 来自 ${escapeHtml(event.from)}</span>
      </div>
      <div class="file-incoming-actions">
        <button class="btn btn-primary" data-accept="${escapeHtml(event.id)}" type="button">接收</button>
        <button class="btn btn-ghost" data-reject="${escapeHtml(event.id)}" type="button">拒绝</button>
      </div>`;
    card.querySelector('[data-accept]').addEventListener('click', () => {
      this.files?.accept(event.id);
      this._clearFileIncoming();
      this._toggleFilePanel(true);
    });
    card.querySelector('[data-reject]').addEventListener('click', () => {
      this.files?.reject(event.id);
      this._clearFileIncoming();
    });
    box.appendChild(card);
    box.classList.remove('hidden');
  }

  _clearFileIncoming() {
    const box = this.dom.fileIncoming;
    if (!box) return;
    box.innerHTML = '';
    box.classList.add('hidden');
  }

  _renderFiles() {
    if (!this.files || !this.meetingActive) return;
    const rows = [];
    // 待发送：用户已选文件但尚未确认，显示「发送」按钮
    for (const [id, task] of this.files.pending) {
      rows.push(`<div class="file-row"><span class="file-name">… ${escapeHtml(task.name)}（待发送）</span>
        <button class="btn btn-primary" data-send="${escapeHtml(id)}" type="button">发送</button>
        <button class="btn btn-ghost" data-cancel="${escapeHtml(id)}" type="button">取消</button></div>`);
    }
    for (const [id, task] of this.files.sending) {
      const pct = Math.round((task.index / task.chunks) * 100);
      rows.push(`<div class="file-row"><span class="file-name">↑ ${escapeHtml(task.name)}</span>
        <span class="file-bar"><span style="width:${pct}%"></span></span><span>${pct}%</span>
        <button class="btn btn-ghost" data-cancel="${escapeHtml(id)}" type="button">取消</button></div>`);
    }
    for (const [id, task] of this.files.receiving) {
      const pct = Math.round((task.received / task.chunks) * 100);
      rows.push(`<div class="file-row"><span class="file-name">↓ ${escapeHtml(task.name)}</span>
        <span class="file-bar"><span style="width:${pct}%"></span></span><span>${pct}%</span>
        <button class="btn btn-ghost" data-accept="${escapeHtml(id)}" type="button">接收</button>
        <button class="btn btn-ghost" data-cancel="${escapeHtml(id)}" type="button">取消</button></div>`);
    }
    this.dom.fileList.innerHTML = rows.join('') || '<span class="empty">暂无传输任务</span>';
    for (const btn of this.dom.fileList.querySelectorAll('[data-send]')) {
      btn.addEventListener('click', () => this.files.sendPending(btn.dataset.send));
    }
    for (const btn of this.dom.fileList.querySelectorAll('[data-accept]')) {
      btn.addEventListener('click', () => this.files.accept(btn.dataset.accept));
    }
    for (const btn of this.dom.fileList.querySelectorAll('[data-cancel]')) {
      btn.addEventListener('click', () => this.files.cancel(btn.dataset.cancel));
    }
  }

  _toggleBoard(show = null) {
    if (!this.meetingActive) return;
    const next = show === null ? this.dom.boardPanel.classList.contains('hidden') : show;
    this.dom.boardPanel.classList.toggle('hidden', !next);
    this._setToolText(this.dom.boardBtn, next ? '关闭白板' : '白板');
    this.dom.boardBtn.classList.toggle('on', next);
    if (next) {
      if (!this.board) {
        this.board = new Whiteboard({
          send: (payload) => this.send(payload),
          onChange: () => {},
        });
        this.board.open(this.dom.boardCanvas);
      }
      // 面板从 hidden 变为可见后，canvas 才有正确的尺寸
      requestAnimationFrame(() => {
        this.board?._resize();
        this.board?.sync();
      });
    }
  }

  /** 会议群聊抽屉开关（会议舞台右侧）；打开时加载会议历史并通知 ChatUI */
  _toggleChat(show) {
    const panel = document.getElementById('chatPanel');
    if (!panel) return;
    panel.classList.toggle('hidden', !show);
    this.dom.chatBtn?.classList.toggle('on', show);
    if (show) {
      this.chat?.setMyUserId(this.authUser?.id);
      this.chat?.onRoomJoined();
      const title = document.getElementById('meetChatTitle');
      if (title) title.textContent = `会议聊天 · ${this.meeting?.roomId || ''}`;
    }
  }

  /**
   * 共享信令唯一入口：Mesh 走 _onMeetingEvent 的 signal 分支，SFU 走 onMessage
   * 的 room-signal 分支，统一在这里处理并用 sharerId 做幂等去重。
   */
  _onShareSignal(from, data) {
    if (!this.meetingActive) return;
    const sharerId = data?.sharerId || from;
    if (!sharerId) return;
    if (data.kind === 'share-start') {
      if (this.sharerId === sharerId) return;
      this.sharerId = sharerId;
      this._renderMeeting();
    } else if (data.kind === 'share-stop') {
      // 只清匹配的共享者，避免误伤后来开始共享的其他人
      if (this.sharerId !== sharerId) return;
      this.sharerId = null;
      this._renderMeeting();
    }
  }

  /** 广播"我开始共享"（不带 to，房间内全员） */
  _broadcastShareStart() {
    this.send({ type: 'room-signal', data: { kind: 'share-start', sharerId: this.id, name: this.id } });
  }

  /** 广播"我停止共享" */
  _broadcastShareStop() {
    this.send({ type: 'room-signal', data: { kind: 'share-stop', sharerId: this.id } });
  }

  /** 停止共享的统一入口：停轨 + 清状态 + 通知对端（重复调用安全） */
  async _stopScreenShare() {
    if (!this.meeting) return;
    await this.meeting.stopScreenShare();
    if (this.sharing || this.sharerId === this.id) {
      this.sharing = false;
      this.sharerId = null;
      this._broadcastShareStop();
      this._renderMeeting();
    }
  }

  /** P9：会议底部工具栏显隐 */
  _toggleMeetTools(show) {
    const stage = this.dom.meetStage;
    if (!stage) return;
    const next = show === undefined ? stage.classList.contains('tools-hidden') : show;
    stage.classList.toggle('tools-hidden', !next);
    const toggleBtn = document.getElementById('meetToolsToggle');
    const showBtn = document.getElementById('meetToolsShow');
    if (showBtn) showBtn.classList.toggle('hidden', next);
    if (toggleBtn) {
      const span = toggleBtn.querySelector('span:not(.tool-icon)');
      if (span) span.textContent = next ? '收起' : '工具';
    }
  }

  /** 会议舞台全屏切换 */
  _toggleFullscreen() {
    const stage = this.dom.meetStage;
    if (!stage) return;
    if (!document.fullscreenElement) {
      stage.requestFullscreen?.().catch(() => this.showToast('浏览器不支持全屏'));
    } else {
      document.exitFullscreen?.();
    }
  }

  /** 切换布局：宫格 ↔ 演讲者 */
  _toggleLayout() {
    this.meetingLayout = this.meetingLayout === 'speaker' ? 'grid' : 'speaker';
    this._updateLayoutBtn();
    this._renderMeeting();
  }

  _updateLayoutBtn() {
    if (!this.dom.meetLayoutBtn) return;
    this._setToolText(this.dom.meetLayoutBtn, this.meetingLayout === 'speaker' ? '宫格' : '演讲者');
    this.dom.meetLayoutBtn.classList.toggle('on', this.meetingLayout === 'speaker');
  }

  /** P9：同步"成员"按钮的显示文案/状态（共享时默认隐藏成员，可点此显示） */
  _syncMembersBtn() {
    if (!this.dom.meetMembersBtn) return;
    this.dom.meetMembersBtn.classList.toggle('on', Boolean(this.membersHidden));
    this._setToolText(this.dom.meetMembersBtn, this.membersHidden ? '显示成员' : '成员');
  }

  /** 会议录制：画布合成真实会议画面 + 混合音频，空文件不再落库 */
  async _toggleMeetingRecord() {
    if (this._meetRecorder) {
      await this._stopMeetingRecord();
      return;
    }
    if (!this.meetingActive) { this.showToast('请先加入会议'); return; }
    try {
      if (typeof MediaRecorder === 'undefined') {
        this.showToast('当前浏览器不支持录制');
        return;
      }
      const remoteStreams = this.meeting.remoteStreams?.() || [];
      const hasPicture = [...(this.dom.meetGrid?.querySelectorAll('video') || [])]
        .some((v) => v.videoWidth > 0)
        || Boolean(this.meeting.localStream?.getVideoTracks().length);
      const audioTracks = [
        ...(this.meeting.localStream?.getAudioTracks() || []),
        ...remoteStreams.flatMap((p) => p.stream?.getAudioTracks() || []),
      ].filter((t) => t.readyState === 'live');
      if (!hasPicture && !audioTracks.length) {
        this.showToast('当前会议没有可录制的画面或声音，请先开摄像头/麦克风', 4000);
        return;
      }

      const canvas = document.createElement('canvas');
      canvas.width = 1280; canvas.height = 720;
      const ctx = canvas.getContext('2d');
      this._meetRecordingActive = true;
      const draw = () => {
        if (!this._meetRecordingActive) return;
        const W = canvas.width, H = canvas.height;
        ctx.fillStyle = '#080b0f'; ctx.fillRect(0, 0, W, H);
        const shareVideo = this.dom.meetGrid?.querySelector('#meetShareVideo');
        const spotVideo = this.dom.meetGrid?.querySelector('.meet-tile.spotlight video');
        const localVideo = this.dom.meetGrid?.querySelector('#meetLocalVideo');
        const mainVideo = (shareVideo?.videoWidth ? shareVideo : null)
          || (spotVideo?.videoWidth ? spotVideo : null)
          || (localVideo?.videoWidth ? localVideo : null);
        if (mainVideo) {
          try { ctx.drawImage(mainVideo, 0, 0, W, H); } catch { /* 换轨瞬间忽略 */ }
        } else {
          ctx.fillStyle = '#5c7292'; ctx.font = '28px sans-serif';
          ctx.fillText(`会议 ${this.meeting?.roomId || ''} · 语音录制`, 40, 80);
        }
        ctx.fillStyle = 'rgba(8,11,15,.72)'; ctx.fillRect(0, 0, W, 52);
        ctx.fillStyle = '#ff5f5f'; ctx.beginPath(); ctx.arc(34, 26, 8, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#e9eef3'; ctx.font = '22px sans-serif';
        const sec = Math.floor((Date.now() - (this._meetRecStartedAt || Date.now())) / 1000);
        ctx.fillText(`会议 ${this.meeting?.roomId || ''} · 录制中 ${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`, 54, 34);
      };

      const canvasStream = canvas.captureStream(15);
      // 用 Web Audio 混合多方音频，避免 MediaStream 多音频轨在播放器里只播第一路
      if (audioTracks.length) {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (Ctx) {
          try {
            this._meetAudioCtx = this._meetAudioCtx || new Ctx();
            if (this._meetAudioCtx.state === 'suspended') this._meetAudioCtx.resume().catch(() => {});
            const dest = this._meetAudioCtx.createMediaStreamDestination();
            for (const track of audioTracks) {
              this._meetAudioCtx.createMediaStreamSource(new MediaStream([track])).connect(dest);
            }
            dest.stream.getAudioTracks().forEach((t) => canvasStream.addTrack(t));
            this._meetAudioDest = dest;
          } catch (err) {
            console.warn('[会议录制] 音频混流失败，继续录制画面', err);
          }
        }
      }
      const mimeCandidates = [
        'video/webm;codecs=vp8,opus', 'video/webm;codecs=vp8',
        'video/webm', 'video/mp4',
      ];
      const mime = mimeCandidates.find((m) => MediaRecorder.isTypeSupported?.(m)) || '';
      const rec = new MediaRecorder(canvasStream, mime ? { mimeType: mime } : undefined);
      const chunks = [];
      const recRoomId = this.meeting?.roomId || '';
      const recStartedAt = Date.now();
      rec.ondataavailable = (e) => { if (e.data?.size) chunks.push(e.data); };
      rec.onstop = async () => {
        this._meetRecordingActive = false;
        clearInterval(this._meetDrawTimer);
        this._meetDrawTimer = null;
        this._meetRecorder = null;
        try { this._meetAudioDest = null; } catch { /* ignore */ }
        this.dom.meetRecordBtn.classList.remove('on', 'recording');
        this._setToolText(this.dom.meetRecordBtn, '录制');
        const blob = new Blob(chunks, { type: mime || 'video/webm' });
        if (blob.size < 1024) {
          this.showToast('录制时间过短，未生成有效文件', 4000);
          return;
        }
        await this._uploadRecording(blob, 'meeting', { roomId: recRoomId }, 'meeting-video', recStartedAt, mime);
        await window.SettingsPanel?.refreshRecords?.();
      };
      // 先画首帧再 captureStream，确保第一帧不是空白
      draw();
      this._meetDrawTimer = setInterval(draw, 66);
      this._meetRecorder = rec;
      this._meetRecRoomId = recRoomId;
      this._meetRecStartedAt = recStartedAt;
      rec.start(250);
      this.dom.meetRecordBtn.classList.add('on', 'recording');
      this._setToolText(this.dom.meetRecordBtn, '停止录制');
      this.showToast('开始录制会议');
    } catch (err) {
      this._meetRecordingActive = false;
      this.showToast('无法开始录制：' + err.message);
    }
  }

  /** 停止会议录制：flush 最后一段并等待落库完成 */
  async _stopMeetingRecord() {
    const rec = this._meetRecorder;
    if (!rec) return;
    try { rec.requestData?.(); } catch { /* ignore */ }
    this._meetRecorder = null;
    await new Promise((resolve) => {
      const original = rec.onstop;
      rec.onstop = async (...args) => {
        try { await original?.(...args); } finally { resolve(); }
      };
      try { rec.stop(); } catch { resolve(); }
    });
  }

  /** 上传录音/录像文件；校验有效性并把 MIME 告诉服务端，避免 mp4 被存成 webm */
  async _uploadRecording(blob, scope, meta, kind, startedAt, mimeType) {
    if (!blob || blob.size < 1024) {
      this.showToast('录制内容为空，未保存文件', 4000);
      return false;
    }
    try {
      const start = startedAt || this._meetRecStartedAt || Date.now();
      const durationSec = Math.max(1, Math.round((Date.now() - start) / 1000));
      const q = new URLSearchParams({ scope, kind, startedAt: String(start), durationSec: String(durationSec) });
      if (meta.peerId) q.set('peerId', String(meta.peerId));
      if (meta.roomId) q.set('roomId', String(meta.roomId));
      if (mimeType || blob.type) q.set('mime', mimeType || blob.type);
      const res = await fetch(`/api/records/upload?${q}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: blob,
      });
      if (!res.ok) {
        const detail = await res.json().catch(() => ({}));
        throw new Error(detail.message || '上传失败');
      }
      this.showToast('录制已保存到录音录像记录');
      return true;
    } catch (err) {
      this.showToast(err.message || '录制保存失败', 4000);
      return false;
    }
  }

  /** 增量创建会议 tile：video 元素一旦创建就不再销毁，只换 srcObject */
  _ensureMeetTile(key, { local = false, share = false } = {}) {
    let entry = this._meetTiles.get(key);
    if (entry) return entry;
    const tile = document.createElement('div');
    tile.className = `meet-tile${local ? ' tile-local' : ''}${share ? ' tile-share' : ''}`;
    tile.dataset.focus = key;
    if (!local && !share) tile.dataset.peer = key;
    tile.title = '点击放大';
    tile.innerHTML = '<video autoplay playsinline muted></video>'
      + '<span class="tile-name"></span>'
      + '<span class="tile-off hidden"></span>'
      + '<span class="tile-sharing-hint hidden">正在共享屏幕</span>';
    const video = tile.querySelector('video');
    video.id = local ? 'meetLocalVideo' : share ? 'meetShareVideo' : `meetVideo-${key}`;
    entry = {
      key, tile, video,
      nameEl: tile.querySelector('.tile-name'),
      offEl: tile.querySelector('.tile-off'),
      hintEl: tile.querySelector('.tile-sharing-hint'),
      stream: null, trackId: null, frameAt: performance.now(), misses: 0,
      active: true, frameCb: null,
    };
    tile.addEventListener('click', (e) => {
      if (e.target.closest('.tile-name') || share) return;
      this.spotlightId = this.spotlightId === key ? null : key;
      if (this.meetingLayout !== 'speaker') {
        this.meetingLayout = 'speaker';
        this._updateLayoutBtn();
      }
      this._renderMeeting();
    });
    // 帧活性检测：视频元素复用后回调持续有效，切后台/换轨都能自愈
    if (typeof video.requestVideoFrameCallback === 'function') {
      const loop = () => {
        if (!entry.active) return;
        entry.frameAt = performance.now();
        entry.misses = 0;
        entry.frameCb = video.requestVideoFrameCallback(loop);
      };
      entry.frameCb = video.requestVideoFrameCallback(loop);
    }
    this._meetTiles.set(key, entry);
    return entry;
  }

  _attachMeetVideo(entry, stream) {
    const track = stream?.getVideoTracks().find((t) => t.readyState === 'live') || stream?.getVideoTracks()[0];
    if (!track) {
      if (entry.video.srcObject) {
        entry.video.srcObject = null;
        entry.trackId = null;
      }
      return;
    }
    if (entry.trackId !== track.id || entry.video.srcObject !== stream) {
      entry.video.srcObject = stream;
      entry.trackId = track.id;
      entry.frameAt = performance.now();
      entry.misses = 0;
      const p = entry.video.play();
      if (p?.catch) p.catch(() => {});
    }
  }

  _updateMeetAudio(remoteStreams) {
    const audio = this.dom.meetMixAudio;
    if (!audio) return;
    const tracks = remoteStreams
      .flatMap((p) => p.stream?.getAudioTracks() || [])
      .filter((t) => t.readyState === 'live');
    const key = tracks.map((t) => t.id).join(',');
    if (key === this._meetAudioKey) return;
    this._meetAudioKey = key;
    if (!tracks.length) {
      audio.srcObject = null;
      return;
    }
    audio.srcObject = new MediaStream(tracks);
    const p = audio.play();
    if (p?.catch) p.catch(() => {});
  }

  _startMeetingFrameWatch() {
    this._stopMeetingFrameWatch();
    this._meetFrameTimer = setInterval(() => this._checkMeetingFrames(), 2000);
  }

  _stopMeetingFrameWatch() {
    if (this._meetFrameTimer) clearInterval(this._meetFrameTimer);
    this._meetFrameTimer = null;
  }

  /** 检测远端视频是否停止出帧，分级恢复：play → requestFrame → replaceTrack 同轨刷新 */
  _checkMeetingFrames() {
    if (!this.meetingActive || document.hidden) return;
    for (const entry of this._meetTiles.values()) {
      if (!entry.tile.isConnected || !entry.video.srcObject || !entry.trackId) continue;
      const track = entry.video.srcObject.getVideoTracks().find((t) => t.id === entry.trackId);
      if (!track || track.readyState !== 'live' || !track.enabled) continue;
      if (performance.now() - entry.frameAt < 2500) continue;
      entry.misses += 1;
      try {
        const p = entry.video.play();
        if (p?.catch) p.catch(() => {});
        track.requestFrame?.();
      } catch { /* 忽略浏览器差异 */ }
      if (entry.misses === 2 && typeof this.meeting?.refreshTrack === 'function') {
        Promise.resolve(this.meeting.refreshTrack(track)).catch(() => {});
      }
    }
  }

  _renderMeeting() {
    if (!this.meetingActive || !this.meeting) return;
    const streams = this.meeting.remoteStreams();
    this.dom.meetCount.textContent = `${streams.length + 1} 人`;
    const localStream = this.meeting.localStream;
    const hasVideo = Boolean(localStream?.getVideoTracks().length);
    const camOn = hasVideo && this.meeting.videoEnabled !== false;
    this._setToolText(this.dom.meetCamBtn, camOn ? '关闭摄像头' : '开启摄像头');
    this.dom.meetCamBtn.classList.toggle('on', !camOn);
    this.dom.meetCamBtn.querySelector('.tool-off-mark')?.classList.toggle('visible', !camOn);
    const micMuted = localStream?.getAudioTracks()[0]?.enabled === false;
    this._setToolText(this.dom.meetMicBtn, micMuted ? '取消静音' : '静音');
    this.dom.meetMicBtn.classList.toggle('on', micMuted);
    this.dom.meetMicBtn.querySelector('.tool-off-mark')?.classList.toggle('visible', micMuted);
    this.dom.meetMicBtn.classList.toggle('is-muted', micMuted);

    const sharerId = this.sharerId;
    const isSelfSharing = Boolean(sharerId) && sharerId === this.id;
    const isRemoteSharing = Boolean(sharerId) && !isSelfSharing;
    if (Boolean(sharerId) !== Boolean(this._lastSharerId)) {
      this.membersHidden = Boolean(sharerId);
      this._lastSharerId = sharerId || null;
      this._syncMembersBtn?.();
    }
    this.dom.meetStage.classList.toggle('sharing', Boolean(sharerId));
    const layout = this.meetingLayout === 'speaker' ? 'speaker' : 'grid';
    this.dom.meetGrid.classList.toggle('layout-speaker', layout === 'speaker');
    this.dom.meetGrid.classList.toggle('layout-grid', layout === 'grid');
    this.dom.meetStage.classList.toggle('members-hidden', Boolean(this.membersHidden));

    // 共享画面 tile（复用，不重建）
    let shareEntry = null;
    if (sharerId) {
      shareEntry = this._ensureMeetTile('share', { share: true });
      shareEntry.tile.dataset.sharer = sharerId;
      shareEntry.nameEl.textContent = isSelfSharing ? '我正在共享屏幕' : `${sharerId} 正在共享屏幕`;
      let shareStream = null;
      if (isSelfSharing) {
        shareStream = this.meeting.screenStream;
      } else {
        if (this.meeting.mode === 'sfu' && typeof this.meeting.getScreenStream === 'function') {
          shareStream = this.meeting.getScreenStream(sharerId);
        }
        if (!shareStream) {
          const peer = streams.find((s) => s.id === sharerId);
          const tracks = peer?.stream?.getVideoTracks() ?? [];
          const latest = tracks[tracks.length - 1];
          if (latest) shareStream = new MediaStream([latest]);
        }
      }
      this._attachMeetVideo(shareEntry, shareStream);
    }

    // 本地 tile
    const localEntry = this._ensureMeetTile('local', { local: true });
    localEntry.nameEl.textContent = `我（${this.id}）`;
    localEntry.tile.classList.toggle('cam-off', !camOn);
    localEntry.offEl.classList.toggle('hidden', camOn);
    localEntry.offEl.textContent = '摄像头已关';
    this._attachMeetVideo(localEntry, hasVideo ? localStream : null);

    // 远端 tile
    const peerEntries = [];
    for (const peer of streams) {
      const entry = this._ensureMeetTile(peer.id);
      const sharerTile = isRemoteSharing && peer.id === sharerId;
      entry.nameEl.textContent = peer.name || peer.id;
      entry.tile.classList.toggle('tile-sharing-src', sharerTile);
      entry.hintEl.classList.toggle('hidden', !sharerTile);
      entry.offEl.classList.toggle('hidden', sharerTile || Boolean(peer.hasVideo));
      entry.offEl.textContent = '无画面';
      this._attachMeetVideo(entry, sharerTile ? null : peer.stream);
      peerEntries.push(entry);
    }

    // 清理已离会成员的 tile（含 frame callback）
    const wanted = new Set(['local', ...streams.map((s) => s.id)]);
    if (sharerId) wanted.add('share');
    for (const [key, entry] of [...this._meetTiles]) {
      if (wanted.has(key)) continue;
      entry.active = false;
      if (entry.frameCb !== null && typeof entry.video.cancelVideoFrameCallback === 'function') {
        try { entry.video.cancelVideoFrameCallback(entry.frameCb); } catch { /* ignore */ }
      }
      this._meetTiles.delete(key);
    }

    // 远端音频统一走一个 audio 元素，避免移动端 video 因带音轨被拦截自动播放
    this._updateMeetAudio(streams);

    // 组织 DOM：主画面 + 成员条；移动 DOM 节点不会销毁 video 解码器
    if (!this._meetMemberStrip) this._meetMemberStrip = document.createElement('div');
    const strip = this._meetMemberStrip;
    strip.className = 'member-filmstrip';
    for (const entry of this._meetTiles.values()) entry.tile.classList.remove('spotlight');

    let mainEntry = null;
    let stripEntries = [localEntry, ...peerEntries];
    if (sharerId && shareEntry) {
      mainEntry = shareEntry;
    } else if (layout === 'speaker') {
      const focusKey = this.spotlightId && this._meetTiles.has(this.spotlightId)
        ? this.spotlightId
        : (peerEntries.find((e) => e.trackId)?.key || 'local');
      this.spotlightId = focusKey;
      mainEntry = this._meetTiles.get(focusKey);
      stripEntries = stripEntries.filter((e) => e.key !== focusKey);
      if (mainEntry) mainEntry.tile.classList.add('spotlight');
    }
    strip.replaceChildren(...stripEntries.map((e) => e.tile));
    const children = mainEntry ? [mainEntry.tile, strip] : [strip];
    this.dom.meetGrid.replaceChildren(...children);
  }

  _bindUI() {
    // 轻量内嵌页（/widget.html）不加载聊天/会议/白板/文件模块，
    // 只跳过这些首页专属绑定；通话控件、来电、挂断、父窗口命令与状态回报
    // 全部沿用下面这一份实现，不复制第二份逻辑。
    if (!this.lightMode) this._bindAppChrome();

    // 内嵌组件（widget=1）由父窗口驱动：大屏按钮点一次就发一条 cs-call，
    // 不必重载页面——常驻待命时它一直连着信令，随时能发起呼叫或被坐席呼叫。
    // 票据只认证会话；这条命令通道必须用「父窗口 + 票据绑定 origin」单独校验，
    // 否则任意拿到 window 引用的页面都能借已登录会话发起呼叫。
    if (this.widgetMode) {
      window.addEventListener('message', (e) => {
        const d = e.data || {};
        if (d.type !== 'cs-call') return;
        if (!window.jingleiChatUtil?.isTrustedParent?.(e)) return;
        const flag = String(d.flag || '').trim();
        if (!flag) return;
        if (this.state !== 'idle') {
          this.showToast('正在通话中，请先结束当前通话', 4000);
          return;
        }
        this._dutyCall(flag);
      });
    }

    this.dom.acceptBtn.addEventListener('click', () => {
      if (this.state !== 'incoming') return;
      this._unlockAudio();
      // 接听后立刻申请屏幕常亮：协商窗口（接听→接通）是手机锁屏冻死通话的高危期
      this._acquireWakeLock();
      // 本端麦克风不可用时，明确拒接并把真实原因告知发起方，
      // 避免对方只看到一句莫名其妙的"对方已挂断"
      if (!this.mediaOk) {
        this.send({ type: 'reject', to: this.peerId, reason: 'mic-unavailable', callId: this.callId });
        this.showToast('本机无法使用麦克风，已告知对方原因', 4500);
        this._checkMediaSupport();
        this.endCall(false);
        return;
      }
      this.send({ type: 'accept', to: this.peerId, callId: this.callId });
      this.setStatus('connecting', this.peerId);
    });
    this.dom.rejectBtn.addEventListener('click', () => {
      if (this.state !== 'incoming') return;
      this.send({ type: 'reject', to: this.peerId, callId: this.callId });
      this.endCall(false);
    });
    this.dom.hangupBtn.addEventListener('click', () => {
      if (this.state === 'incoming') this.dom.rejectBtn.click();
      else this.endCall(true);
    });
    this.dom.muteBtn.addEventListener('click', () => {
      const tracks = this.localStream?.getAudioTracks() ?? [];
      if (!tracks.length) {
        this.showToast('没有可用的麦克风', 2500);
        return;
      }
      this.muted = !this.muted;
      tracks.forEach((track) => { track.enabled = !this.muted; });
      this._renderCallControls();
    });
    this.dom.playHint.addEventListener('click', () => {
      this._unlockAudio();
      this._playRemote();
    });
    // 兜底：任何异常状态都可以一键重置，不至于卡在"连接中"
    this.dom.resetBtn.addEventListener('click', () => {
      this.showToast('已重置当前通话状态');
      this.endCall(true);
      this.setStatus('idle');
    });
    // 自动录音默认值（轻量通话页不提供录音控件）
    this.dom.recordDefault?.addEventListener('change', () => {
      try {
        localStorage.setItem('voice-call-record-default', this.dom.recordDefault.checked ? '1' : '0');
      } catch { /* 忽略 */ }
    });
    // 通话中手动开始/停止录音
    this.dom.recordBtn?.addEventListener('click', () => this._toggleRecording());
    // 通话中开关摄像头（只停用轨道采集，不重新协商）
    this.dom.camBtn.addEventListener('click', () => this._toggleCamera());

    // 多人会议/白板/文件是完整首页专属；轻量通话页不加载这些模块
    if (!this.lightMode) this._bindMeetTools();
  }

  /** 首页专属：三栏导航、应用页与同源 iframe 通话状态回报 */
  _bindAppChrome() {
    this.dom.navChat.addEventListener('click', () => this._switchNav('chat'));
    this.dom.navContacts.addEventListener('click', () => this._switchNav('contacts'));
    this.dom.navMoments?.addEventListener('click', () => this._switchNav('moments'));
    this.dom.navApps?.addEventListener('click', () => this._switchNav('apps'));
    document.querySelectorAll('.apps-nav-item').forEach((btn) => {
      btn.addEventListener('click', () => this._openApp(btn.dataset.app));
    });
    // P29：手机端主区域内的应用切换条（.listpanel 在手机端被隐藏）
    document.querySelectorAll('.apps-switch-item').forEach((btn) => {
      btn.addEventListener('click', () => this._openApp(btn.dataset.app));
    });
    document.getElementById('appsRefresh')?.addEventListener('click', () => {
      if (this.dom.appsFrame?.src && this.dom.appsFrame.src !== 'about:blank') {
        this.dom.appsFrame.src = this.dom.appsFrame.src;
      }
    });
    // 移动端聊聊全屏页的返回按钮
    document.getElementById('momentsBack')?.addEventListener('click', () => this._switchNav('chat'));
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
  }

  /** 首页专属：多人会议、白板、文件传输与共享控件 */
  _bindMeetTools() {
    this.dom.meetTabs?.querySelectorAll('.meet-tab').forEach((b) => {
      b.addEventListener('click', () => this._showMeetTab(b.dataset.mtab));
    });
    this.dom.meetJoinBtn?.addEventListener('click', () => this._joinMeeting());
    this.dom.meetRoomInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this._joinMeeting();
    });
    this.dom.meetStartBtn?.addEventListener('click', () => this._startNewMeeting());
    this.dom.schedCancel?.addEventListener('click', () => this._showMeetTab('start'));
    this.dom.schedSubmit?.addEventListener('click', () => this._submitSchedule());
    document.getElementById('meetMenuToggle')?.addEventListener('click', () => {
      const view = document.getElementById('viewMeet');
      this._setMeetMenuCollapsed(!view?.classList.contains('menu-collapsed'));
    });
    this.dom.meetLeaveBtn.addEventListener('click', () => this._leaveMeeting());
    this.dom.meetLeaveBtn2.addEventListener('click', () => this._leaveMeeting());
    this.dom.meetMicBtn.addEventListener('click', () => {
      const enabled = this.meeting?.toggleMic();
      if (enabled !== null && enabled !== undefined) this._renderMeeting();
    });
    this.dom.meetCamBtn.addEventListener('click', async () => {
      const enabled = await this.meeting?.toggleCamera();
      if (enabled !== null && enabled !== undefined) this._renderMeeting();
    });
    this.dom.meetFullBtn?.addEventListener('click', () => this._toggleFullscreen());
    this.dom.meetLayoutBtn?.addEventListener('click', () => this._toggleLayout());
    this.dom.meetMembersBtn?.addEventListener('click', () => {
      this.membersHidden = !this.membersHidden;
      this._syncMembersBtn();
      this._renderMeeting();
    });
    this.dom.meetRecordBtn?.addEventListener('click', () => this._toggleMeetingRecord());
    document.getElementById('meetToolsToggle')?.addEventListener('click', () => this._toggleMeetTools(false));
    document.getElementById('meetToolsShow')?.addEventListener('click', () => this._toggleMeetTools(true));
    this.dom.pipBtn.addEventListener('click', () => this._togglePip());
    this.dom.fileBtn.addEventListener('click', () => this._toggleFilePanel());
    this.dom.filePick.addEventListener('click', () => this.dom.fileInput.click());
    this.dom.fileInput.addEventListener('change', () => {
      const file = this.dom.fileInput.files?.[0];
      if (file) this.files?.prepareFile(file, this.dom.fileTarget.value || null);
      this.dom.fileInput.value = '';
    });
    this.dom.boardBtn.addEventListener('click', () => this._toggleBoard());
    this.dom.boardClose.addEventListener('click', () => this._toggleBoard(false));
    document.getElementById('meetChatBtn')?.addEventListener('click', () => {
      const panel = document.getElementById('chatPanel');
      this._toggleChat(panel?.classList.contains('hidden'));
    });
    document.getElementById('chatBtn')?.addEventListener('click', () => this._toggleChat(true));
    document.getElementById('chatClose')?.addEventListener('click', () => this._toggleChat(false));
    this.dom.boardUndo.addEventListener('click', () => this.board?.undo());
    this.dom.boardRedo?.addEventListener('click', () => this.board?.redo());
    this.dom.boardClear.addEventListener('click', () => this.board?.clear());
    this.dom.boardColor.addEventListener('input', () => {
      if (this.board) this.board.color = this.dom.boardColor.value;
    });
    this.dom.boardWidth.addEventListener('input', () => {
      if (this.board) this.board.width = Number(this.dom.boardWidth.value);
    });
    this.dom.shareBtn.addEventListener('click', async () => {
      if (!this.meetingActive) return;
      if (this.sharing) {
        await this._stopScreenShare();
      } else {
        const ok = await this.meeting.startScreenShare();
        if (ok) {
          this.sharing = true;
          this.sharerId = this.id;
          this._setToolText(this.dom.shareBtn, '停止共享');
          this.dom.shareBtn.classList.add('on');
          this._broadcastShareStart();
          this._renderMeeting();
        }
      }
    });
  }

  /**
   * P6：按好友账号发起 1:1 呼叫（无匿名呼叫）。
   * 服务端解析好友在线终端后走标准呼叫流程（calling/incoming）。
   */
  _callFriend(userId, video = false) {
    // P9 自愈：本地卡在 calling/connecting/incoming 但并无活跃媒体连接时，
    // 先清理服务端残留状态（此前超时只提示不挂断，会留下"你当前正在通话中"）。
    const pcDead = !this.pc || ['closed', 'failed'].includes(this.pc.connectionState);
    if (['calling', 'connecting', 'incoming'].includes(this.state) && pcDead) {
      this.sendQuiet({ type: 'reset-call' });
      this.endCall(false);
    }
    if (this.state !== 'idle' || this.pc) {
      this.showToast('请先结束当前通话');
      return;
    }
    if (this.meetingActive) {
      this.showToast('会议中无法发起呼叫，请先离开会议');
      return;
    }
    if (!this.mediaOk) {
      this.showToast('当前环境无法使用麦克风，无法发起通话。请改用 HTTPS 访问。', 5000);
      this._checkMediaSupport();
      return;
    }
    this._unlockAudio();
    this.wantVideo = Boolean(video);
    // P9：立即记录对端账号与呼叫发起时刻，避免回包未到就挂断时丢失通话记录
    this.peerUserId = Number(userId) || null;
    this.callStartedAt = Date.now();
    // 服务端 welcome 会报告本终端残留状态；只有确实残留时才清理，
    // 避免无条件 reset-call 把同账号其他终端的来电/通话误挂断。
    if (this.serverCallState && this.serverCallState !== 'idle') {
      this.sendQuiet({ type: 'reset-call' });
      this.serverCallState = 'idle';
    }
    this.send({ type: 'call-friend', userId, video: this.wantVideo });
  }

  /**
   * 第三方标准接入：按对方账号直呼。
   *
   * 被叫 userId 由服务端签发票据时解析并随兑换结果返回，
   * 浏览器既不查账号目录、也不持有 API 密钥（页面 URL 里更不会出现密钥）。
   */
  async _callByAccount(account, video = false) {
    const acc = String(account || '').trim();
    if (!acc) return;
    let userId = Number(window.webthDutyGateway?.targetUserId?.()) || 0;
    if (!userId && window.__widgetAuthPromise) {
      try { await window.__widgetAuthPromise; } catch { /* 兑换失败已提示 */ }
      userId = Number(window.webthDutyGateway?.targetUserId?.()) || 0;
    }
    if (!userId) {
      this.showToast(`账号 ${acc} 未就绪，请稍后重试`, 4000);
      return;
    }
    this.wantVideo = Boolean(video);
    this._callFriend(userId, video);
  }

  /**
   * 打开「应用」下的二级应用：客服中心 / 用户管理。
   * 用 iframe 内嵌独立配置页，避免弹新标签；src 只在需要时设置。
   */
  _openApp(app) {
    const name = app === 'users' ? 'users' : (app === 'openapi' ? 'openapi' : 'duty');
    this.activeApp = name;
    document.querySelectorAll('.apps-nav-item').forEach((b) => {
      b.classList.toggle('active', b.dataset.app === name);
    });
    // P29：手机端主区域内的应用切换条与左侧二级菜单保持同步
    document.querySelectorAll('.apps-switch-item').forEach((b) => {
      b.classList.toggle('active', b.dataset.app === name);
    });
    const title = name === 'users' ? '用户管理' : (name === 'openapi' ? '第三方对接' : '客服中心');
    if (this.dom.appsViewTitle) this.dom.appsViewTitle.textContent = title;
    if (!this.dom.appsFrame) return;
    // 通话中被移出到浮层的 iframe，进入应用页时放回容器并恢复样式
    const frame = this.dom.appsFrame;
    if (frame.parentElement !== this.dom.appsView && this.dom.appsView) {
      frame.classList.remove('apps-frame-float');
      this.dom.appsView.appendChild(frame);
    }
    const url = name === 'users' ? '/user-admin.html?embed=1' : (name === 'openapi' ? '/openapi.html?embed=1' : '/duty.html?embed=1');
    if (!frame.src.endsWith(url)) {
      frame.src = url;
    }
  }

  /**
   * 客服中心呼叫：只发送呼叫标志，被叫由服务端依据标志/呼叫方账号/在岗状态路由。
   * 网关侧不保存客服账号，也不允许指定被叫账号。
   */
  _dutyCall(flag) {
    const flagName = String(flag || 'duty').slice(0, 32);
    const pcDead = !this.pc || ['closed', 'failed'].includes(this.pc.connectionState);
    if (['calling', 'connecting', 'incoming'].includes(this.state) && pcDead) {
      this.sendQuiet({ type: 'reset-call' });
      this.endCall(false);
    }
    if (this.state !== 'idle' || this.pc) {
      this.showToast('请先结束当前通话');
      return;
    }
    if (this.meetingActive) {
      this.showToast('会议中无法发起呼叫，请先离开会议');
      return;
    }
    if (!this.mediaOk) {
      this.showToast('当前环境无法使用麦克风，无法发起通话。请改用 HTTPS 访问。', 5000);
      this._checkMediaSupport();
      return;
    }
    this._unlockAudio();
    this.wantVideo = false;
    this.callStartedAt = Date.now();
    this.dutyFlag = flagName;
    if (this.serverCallState && this.serverCallState !== 'idle') {
      this.sendQuiet({ type: 'reset-call' });
      this.serverCallState = 'idle';
    }
    this.send({ type: 'duty-call', flag: flagName });
  }

  _startRingTimeout(viaNotify = false, keepExisting = false) {
    if (keepExisting && this.ringTimeoutId) return;
    this._clearRingTimeout();
    this.ringTimeoutId = setTimeout(() => {
      if (this.state !== 'calling') return;
      // P9：此前只弹提示不挂断，主叫永远停在 calling、服务端 client.state 残留 CALLING，
      // 导致后续所有呼叫都被「你当前正在通话中」拒绝、对方也收不到来电。超时必须真正收尾。
      // P27：后台信使代振铃时留足 95s，与服务端 90s 宽限期对齐，避免用户正要点通知就被判离线。
      this.showToast('对方暂无应答，已自动取消', 3500);
      this.endCall(true, 'timeout');
    }, viaNotify ? 95_000 : 30_000);
  }

  _clearRingTimeout() {
    if (this.ringTimeoutId) clearTimeout(this.ringTimeoutId);
    this.ringTimeoutId = null;
  }

  setBadge(kind, text) {
    // 信号轨连接状态点：wait 呼吸琥珀 / online 绿 / offline 红
    const map = { wait: 'conn-wait', online: 'conn-online', offline: 'conn-offline' };
    this.dom.badge.className = `conn-dot ${map[kind] ?? 'conn-wait'}`;
    this.dom.badge.title = text;
  }

  /**
   * P3+：按 userId 解析账号姓名（优先好友列表；找不到返回 null 由调用方回退编号）。
   * 仅用于显示，寻址仍走终端编号，不影响信令路由。
   */
  _resolveUserName(userId) {
    if (!userId) return null;
    const friends = this.chat?.getState?.()?.friends;
    if (Array.isArray(friends)) {
      const hit = friends.find((f) => f.id === userId);
      if (hit?.name) return hit.name;
    }
    if (this.authUser?.id === userId) return this.authUser.name || null;
    return null;
  }

  /** P11：通话控件点击/移动后重新显示，5 秒无操作淡出（保留画面） */
  _showCallUi() {
    const panel = this.dom.panelCall;
    if (!panel || panel.classList.contains('hidden')) return;
    panel.classList.remove('controls-hidden');
    clearTimeout(this._callUiTimer);
    this._callUiTimer = setTimeout(() => {
      if (!this.dom.panelCall.classList.contains('hidden')) {
        this.dom.panelCall.classList.add('controls-hidden');
      }
    }, 5000);
  }

  _stopCallUiIdle() {
    clearTimeout(this._callUiTimer);
    this._callUiTimer = null;
    this.dom.panelCall?.classList.remove('controls-hidden');
  }

  setStatus(state, peerId = this.peerId) {
    this.state = state;
    const inCall = ['calling', 'connecting', 'connected', 'incoming', 'meeting'].includes(state);
    // 全屏呼叫层：仅 1:1 呼叫相关状态显示（meeting 不占呼叫层）
    const showCallLayer = ['calling', 'connecting', 'connected', 'incoming'].includes(state);
    document.body.classList.toggle('call-active', showCallLayer);
    this.dom.panelCall.classList.toggle('hidden', !showCallLayer);
    this.dom.statusCard.classList.toggle('hidden', !showCallLayer);
    this.dom.incoming.classList.toggle('hidden', state !== 'incoming');
    this.dom.statusText.textContent = this._statusLabel(state);
    this.dom.statusPeer.textContent = inCall && peerId && state !== 'meeting'
      ? `对方：${this.peerName ? `${this.peerName}` : `终端 ${peerId}`}`
      : '';
    this.dom.muteBtn.classList.toggle('hidden', state !== 'connected');
    this.dom.muteBtn.disabled = state !== 'connected';
    this.dom.recordBtn.classList.toggle('hidden', state !== 'connected');
    this.dom.recordBtn.disabled = state !== 'connected';
    this.dom.camBtn.classList.toggle('hidden', !(state === 'connected' && this.videoAvailable));
    this._renderCallControls();
    this.dom.statusDot.style.background = state === 'connected' ? 'var(--online)' : '';

    if (showCallLayer) this._showCallUi();
    else this._stopCallUiIdle();
    if (state === 'connected') this._startTimer();
    else this._stopTimer();
    if (state !== 'connecting') this._clearConnectTimeout();
    if (state === 'offline') this.setBadge('offline', '离线');
    else if (state === 'idle' && this.id) this.setBadge('online', '在线');
    this._reportWidgetState(state);
  }

  /**
   * P29：内嵌呼叫组件（网关大屏）把通话状态回报父窗口。
   * 网关据此在「呼叫客服」按钮上显示 呼叫中 / 通话中 MM:SS / 提示，不弹新窗口。
   * 消息类型 cs-call-state：{state:'calling'|'connected'|'idle'|'failed', durationSec, reason}
   */
  _reportWidgetState(state, extra = {}) {
    // 处在 iframe 内（网关内嵌组件 / 应用页内嵌客服页）时都要把通话状态告诉父窗口：
    // 网关据此渲染呼叫按钮；主界面据此判断切页时能否安全卸载应用 iframe。
    if (window.parent === window) return;
    this._lastCallState = state;
    const map = { calling: 'calling', connecting: 'calling', connected: 'connected', idle: 'idle', incoming: 'calling' };
    const mapped = map[state] || state;
    // 启动阶段的状态（offline/idle）不能回报：父窗口刚点了「呼叫」，会被误判成通话结束
    if (mapped === 'calling' || mapped === 'connected') this._widgetHadCall = true;
    if (mapped === 'idle' && !this._widgetHadCall) return;
    let durationSec = 0;
    if (mapped === 'connected' && this.startedAt) {
      durationSec = Math.max(0, Math.floor((Date.now() - this.startedAt) / 1000));
    }
    // 目标 origin 必须显式：'*' 会把通话状态（含对端名称）交给任意父窗口。
    // 可信来源来自票据绑定 + FRAME_ANCESTORS + 本站同源，未绑定则只回本站。
    const payload = {
      type: 'cs-call-state', state: mapped, durationSec,
      peerName: this.peerName || null, ...extra,
    };
    const targets = window.jingleiChatUtil?.parentMessageTargets?.() || [];
    for (const target of targets) {
      try { window.parent.postMessage(payload, target); } catch { /* 跨窗口不可达时忽略 */ }
    }
  }

  /** 状态文案：页面在后台时明确标注，避免用户误以为通话断了 */
  _statusLabel(state) {
    if (state === 'connected' && this.hidden) return '通话中（页面在后台）';
    if (state === 'meeting') return '会议中';
    return STATUS_TEXT[state] ?? '';
  }

  _startTimer() {
    if (this.timerId) return;
    this.startedAt = Date.now();
    this.timerId = setInterval(() => this._renderTimer(), 500);
    this._renderTimer();
  }

  _stopTimer() {
    if (this.timerId) clearInterval(this.timerId);
    this.timerId = null;
    this.startedAt = null;
    this.dom.timer.textContent = '';
  }

  _renderTimer() {
    if (!this.startedAt) return;
    const seconds = Math.floor((Date.now() - this.startedAt) / 1000);
    const mm = String(Math.floor(seconds / 60)).padStart(2, '0');
    const ss = String(seconds % 60).padStart(2, '0');
    this.dom.timer.textContent = `${mm}:${ss}`;
    // P29：每半秒把实时时长回报父窗口（网关按钮实时计时）
    this._reportWidgetState('connected', { durationSec: seconds });
  }

  /**
   * P10：消息类提示的唯一入口。设置关闭 → 完全静默；
   * 设置开启 → 优先系统通知，系统通知不可用时才回退为页面 toast，绝不双弹。
   */
  _notifyMessage({ title, body, text, peerId }) {
    const notifier = window.JingleiChatNotify;
    if (!notifier?.enabled?.()) return;
    // P22：tag 携带 peerId，通知点击回跳时据此打开对应会话。
    const opts = peerId ? { tag: `jinglei-dm-${peerId}` } : {};
    const shown = notifier.push?.(title, body, opts);
    if (!shown) this.showToast(text ?? `${title}：${body}`);
  }

  /**
   * P22：点击系统通知 → 切到聊天 tab 并打开对应私聊会话。
   * 兼容两条链路：① 原生壳点通知派发的 'jinglei-notification-tap'（detail.tag=jinglei-dm-<peerId>）；
   *              ② Capacitor LocalNotifications 的 localNotificationActionPerformed。
   */
  _handleNotificationTap(detail) {
    const tag = String(detail?.tag || '');
    // P26：后台来电通知点击——原生已清通知；强制重连让服务端把代振铃来电转交回来。
    if (/^jinglei-call-/.test(tag)) {
      setTimeout(() => {
        try { this.ws?.close(); } catch { /* ignore */ }
        setTimeout(() => this.connect(), 200);
      }, 100);
      return;
    }
    const m = /^jinglei-dm-(\d+)$/.exec(tag);
    if (!m) return;
    const peerId = Number(m[1]);
    // 切到聊天一级 tab（复现用户从通知回到会话的预期路径）
    this.dom.navChat?.click?.();
    // tab 切换后立即打开会话；openDm 会加载历史并推进已读
    setTimeout(() => this.chat?.openDm?.(peerId, detail.title || ''), 60);
  }

  showToast(message, duration = 2600) {
    clearTimeout(this.toastId);
    this.dom.toast.textContent = message;
    this.dom.toast.classList.remove('hidden');
    this.toastId = setTimeout(() => this.dom.toast.classList.add('hidden'), duration);
  }
}

/**
 * P2 启动门禁：先做鉴权检查，未登录则显示认证页、不初始化主程序。
 * 门面 window.__voiceClient 在放行后始终挂载，保持现有测试/调试接口不变。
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
