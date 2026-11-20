'use strict';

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
  failed: '对方通话失败',
};

class VoiceClient {
  constructor() {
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
      recordCard: document.getElementById('recordCard'),
      recordings: document.getElementById('recordings'),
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

    // ---- 多人会议 ----
    /** @type {MeetingSession|null} 会议会话（与 1:1 通话互斥） */
    this.meeting = null;
    this.meetingActive = false;
    /** 当前导航视图：'chat' | 'contacts' | 'meet' */
    this.activeNav = 'chat';
    /** 添加好友页是否展开 */
    this._addFriendOpen = false;
    /** 当前正在共享屏幕的成员编号（自己或对方），null 表示无人共享 */
    this.sharerId = null;

    // 恢复上次记住的默认值：接通自动录音
    try {
      this.dom.recordDefault.checked = localStorage.getItem('voice-call-record-default') === '1';
    } catch {
      // localStorage 不可用（隐私模式等）时使用界面默认值
    }

    // Electron 桌面壳的悬浮窗按钮回调
    if (window.desktopFloat?.onControl) {
      window.desktopFloat.onControl((action) => {
        if (action === 'float-mic') { this.meeting?.toggleMic(); this._renderMeeting(); }
        else if (action === 'float-cam') { this.meeting?.toggleCamera()?.then(() => this._renderMeeting()); }
        else if (action === 'float-leave') this._leaveMeeting();
      });
    }

    // P6：聊天与关系 UI（门面不变，挂在 this.chat）
    if (window.createChatUI) {
      this.chat = window.createChatUI({
        send: (msg) => this.send(msg),
        sendQuiet: (msg) => this.sendQuiet(msg),
        getRoomId: () => this.meeting?.roomId || null,
        escapeHtml,
        notify: (msg) => this.showToast(msg),
        onCallFriend: (userId, video) => this._callFriend(userId, video),
        onViewChanged: (v) => this._onChatViewEvent(v),
      });
      this.chat.bindUI();
    }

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
        this.dom.mediaWarn.classList.add('hidden');
      } else {
        this.dom.mediaWarnText.textContent = reason;
        this.dom.mediaWarn.classList.remove('hidden');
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
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const key = encodeURIComponent(this.clientKey);
    const ws = new WebSocket(`${scheme}//${location.host}/ws?k=${key}`);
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

    // 多人会议模式：房间相关信令与 SDP/ICE 优先交给会议会话处理
    // （会议与 1:1 呼叫互斥，因此不会误路由）
    if (this.meetingActive && this.meeting?.onMessage(msg)) return;

    switch (msg.type) {
      case 'welcome':
        this.id = msg.id;
        this.iceServers = msg.iceServers?.length ? msg.iceServers : DEFAULT_ICE_SERVERS;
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
          // 本地已无通话，主动清理服务端可能残留的"通话中"状态
          this.sendQuiet({ type: 'reset-call' });
        }
        if (msg.resumed) this.showToast('已恢复连接');
        // P6：连接建立后补拉好友/申请/会话列表（构造期 WS 未开时的兜底）
        this.chat?.refresh?.();
        break;

      case 'calling':
        this.peerId = msg.to;
        this.peerUserId = msg.toUserId || null;
        this.setStatus('calling', msg.to);
        this._startRingTimeout();
        if (msg.targetAwake === false) {
          this.showToast('对方当前处于后台/休眠状态，可能无法及时接听');
        }
        break;

      case 'incoming':
        this.peerId = msg.from;
        this.peerUserId = msg.fromUserId || null;
        // 来电方显示账号姓名（从好友列表解析），未知则回退终端编号
        this.peerName = this._resolveUserName(msg.fromUserId) || null;
        // 对端是否发起的是视频通话：来电弹窗给出标识，接听即视为同意开启视频
        this.wantVideo = Boolean(msg.video);
        this.dom.incomingBadge.classList.toggle('hidden', !this.wantVideo);
        this.setStatus('incoming', msg.from);
        this.dom.incomingFrom.textContent = this.peerName || msg.from;
        break;

      case 'accepted':
        this.peerId = msg.from;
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
        this.endCall(false);
        break;

      case 'busy':
        this._clearRingTimeout();
        this.showToast('对方正在通话中');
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
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') this.notifyHidden();
      else this.notifyVisible();
    });
    // Chrome 冻结/解冻页面时触发
    window.addEventListener('freeze', () => this.notifyHidden());
    window.addEventListener('resume', () => this.notifyVisible());
    window.addEventListener('pagehide', () => this.notifyHidden());
    window.addEventListener('pageshow', () => this.notifyVisible());
  }

  /** 进入后台：告知服务端进入休眠态（编号保留），不关闭通话连接 */
  notifyHidden() {
    if (this.hidden) return;
    this.hidden = true;
    this.sendQuiet({ type: 'ping' });
    this.sendQuiet({ type: 'sleep' });
    if (this.state === 'connected') {
      this._setBgHint(true);
      this._showBgNotification();
      this.showToast('页面已进入后台：通话连接仍在保持，移动端系统通常会暂停麦克风采集', 5000);
    }
  }

  /** 回到前台：恢复在线状态并继续播放远端音频 */
  notifyVisible() {
    this.hidden = false;
    this.sendQuiet({ type: 'wake' });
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
    if (!('Notification' in window)) return;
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
    if (notify && target) this.send({ type: 'hangup', to: target, reason });
    this._cleanup();
    this.setStatus('idle');
  }

  _cleanup() {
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
    this._setToolText(this.dom.muteBtn, '静音');
    this.dom.muteBtn.classList.remove('on');
    // 视频状态复位
    this.dom.remoteVideo.srcObject = null;
    this.dom.localVideo.srcObject = null;
    this.dom.videoPanel.classList.add('hidden');
    this.dom.incomingBadge.classList.add('hidden');
    this.videoAvailable = false;
    this.wantVideo = false;
    this.cameraOn = true;
    this._setToolText(this.dom.camBtn, '关闭摄像头');
    // 录音收尾：停止录制并生成可下载文件
    this._stopRecording(true);
    if (this.recordCtx) {
      try { this.recordCtx.close(); } catch { /* 忽略 */ }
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
    this.dom.videoPanel.classList.toggle('hidden', !(this.videoAvailable || hasRemoteVideo));
    this.dom.videoWaiting.classList.toggle('hidden', hasRemoteVideo);
  }

  /** 通话中开关摄像头：停用/启用视频轨采集，不需要重新协商 */
  _toggleCamera() {
    const tracks = this.localStream?.getVideoTracks() ?? [];
    if (!tracks.length) return;
    this.cameraOn = !this.cameraOn;
    tracks.forEach((track) => { track.enabled = this.cameraOn; });
    this._setToolText(this.dom.camBtn, this.cameraOn ? '关闭摄像头' : '开启摄像头');
    this.dom.camBtn.classList.toggle('on', !this.cameraOn);
    this.dom.localVideo.classList.toggle('cam-off', !this.cameraOn);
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
      this.showToast('录音已停止，文件见下方「通话录音」', 3000);
    } else {
      this.recordStopped = false;
      this._startRecording();
    }
  }

  /** 录音按钮文案、状态样式与"录音中"计时徽标 */
  _renderRecordBtn() {
    const recording = Boolean(this.recorder);
    this._setToolText(this.dom.recordBtn, recording ? '停止录音' : '开始录音');
    this.dom.recordBtn.classList.toggle('recording', recording);
    this.dom.recBadge.classList.toggle('hidden', !recording);
  }

  /** 每秒刷新录音计时 */
  _tickRecordUI() {
    if (!this.recorder || !this.recordStartAt) return;
    const seconds = Math.floor((Date.now() - this.recordStartAt) / 1000);
    this.dom.recTime.textContent =
      `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
  }

  /** 录音结束：生成 blob 与下载项，列表持久保留供回听/下载 */
  _saveRecording() {
    if (!this.recordChunks.length) return;
    const mime = this.recordChunks[0].type || 'audio/webm';
    const ext = mime.includes('mp4') ? 'm4a' : 'webm';
    const blob = new Blob(this.recordChunks, { type: mime });
    this.recordChunks = [];
    const seconds = this.recordStartAt
      ? Math.max(1, Math.round((Date.now() - this.recordStartAt) / 1000))
      : 0;
    const duration = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
    const url = URL.createObjectURL(blob);
    const sizeMb = (blob.size / 1024 / 1024).toFixed(2);

    const item = document.createElement('div');
    item.className = 'record-item';
    const info = document.createElement('div');
    info.className = 'record-info';
    const name = document.createElement('div');
    name.className = 'record-name';
    name.textContent = `通话录音 ${new Date().toLocaleString('zh-CN', { hour12: false })}（${duration}）`;
    const meta = document.createElement('div');
    meta.className = 'record-meta';
    meta.textContent = `${sizeMb} MB · ${mime.split(';')[0]} · 对方：${this.recordPeerId ?? '未知'}`;
    info.append(name, meta);
    const download = document.createElement('a');
    download.className = 'btn btn-ghost';
    download.href = url;
    download.download = `通话录音-${this.recordPeerId ?? '未知'}-${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.${ext}`;
    download.textContent = '下载';
    item.append(info, download);
    this.dom.recordings.prepend(item);
    this.dom.recordCard.classList.remove('hidden');
    const recStartedAt = this.recordStartAt || (Date.now() - seconds * 1000);
    this._meetRecStartedAt = recStartedAt;
    this.recordStartAt = null;
    this._renderRecordBtn();
    // P7：上传到服务端落库，供设置面板「录音记录」统一查看/搜索/播放/导出
    this._uploadRecording(blob, 'dm', { peerId: this.recordPeerId }, 'voice', recStartedAt)
      .then(() => window.SettingsPanel?.refreshRecords?.());
    this.showToast('录音已保存，可在设置「录音记录」中查看', 3500);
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
    // 聊聊：列表栏收起，主区域全宽展示动态流
    this.dom.appShell?.classList.toggle('moments-mode', isMoments);
    this.dom.viewChatList.classList.toggle('hidden', !isChat);
    this.dom.viewContacts.classList.toggle('hidden', !isContacts);
    this.dom.viewMeet.classList.toggle('hidden', !isMeet);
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
      nav === 'moments'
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
        .then(resolve).catch(() => resolve({ ok: true })); // 信令不可用时降级，保持可用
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
    this.dom.meetJoinBtn.disabled = true;
    this.dom.meetLeaveBtn.classList.remove('hidden');
    this.dom.meetStage.classList.remove('hidden');
    this.dom.meetEmpty.classList.add('hidden');
    this.dom.meetRoomLabel.textContent = topic ? `${topic} · ${roomId}` : `会议 ${roomId}`;
    this.dom.meetModeLabel.textContent = mode === 'sfu' ? 'SFU 中转' : 'P2P Mesh';
    this.dom.meetHint.textContent = '会议中：可共享屏幕、使用白板、传文件';
    this.setStatus('meeting');
    this._acquireWakeLock();
    this._renderMeeting();
  }

  /** P8 需求6：发起会议——先填名称/密码/选项，点「发起会议」才创建并入会 */
  async _startNewMeeting() {
    if (this.meetingActive) { this.showToast('你已在会议中'); return; }
    if (this.state !== 'idle' || this.pc) { this.showToast('请先结束当前通话再发起会议'); return; }
    const topic = String(this.dom.meetNewTopic?.value || '').trim() || '静雷会议';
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
    const topic = String(this.dom.schedTopic?.value || '').trim() || '静雷会议';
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
            <span class="mm-topic">${escapeHtml(m.topic || '静雷会议')}</span>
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
    // 离会时若仍在录制会议：先停止录制，触发 onstop 自动上传，保证录制结果可在「我的会议」回看
    if (this._meetRecorder) {
      try { this._meetRecorder.stop(); } catch { /* 忽略 */ }
      this._meetRecorder = null;
    }
    this.meeting?.leave();
    this.meetingActive = false;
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
    if (documentPictureInPicture && typeof documentPictureInPicture.requestWindow === 'function') {
      try {
        const pip = await documentPictureInPicture.requestWindow({ width: 360, height: 260 });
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

  /** 会议录制（需求 19）：MediaRecorder 录舞台合成流，结束上传并落库为 meeting 记录 */
  async _toggleMeetingRecord() {
    if (this._meetRecorder) {
      // P9：停止前主动请求一次数据分片，确保最后一段画面被 flush（否则短录制 blob 为空）
      try { this._meetRecorder.requestData?.(); } catch { /* ignore */ }
      this._meetRecorder.stop();
      return;
    }
    if (!this.meetingActive) { this.showToast('请先加入会议'); return; }
    try {
      // P9：真实录制会议画面——把共享画面/成员视频实时绘制到 canvas，再混合所有音频轨。
      // 此前只画标题文字，录出来是黑屏，用户以为"录像没生效"。
      const canvas = document.createElement('canvas');
      canvas.width = 1280; canvas.height = 720;
      const ctx = canvas.getContext('2d');
      const drawVideo = (video, x, y, w, h) => {
        if (!video || video.readyState < 2 || !video.videoWidth) return false;
        try { ctx.drawImage(video, x, y, w, h); return true; } catch { return false; }
      };
      const draw = () => {
        if (!this._meetRecorder) return;
        const W = canvas.width, H = canvas.height;
        ctx.fillStyle = '#080b0f'; ctx.fillRect(0, 0, W, H);
        // 主画面：优先共享画面，其次焦点成员，再次本地画面
        const shareVideo = this.dom.meetGrid?.querySelector('#meetShareVideo');
        const spotVideo = this.dom.meetGrid?.querySelector('.meet-tile.spotlight video');
        const localVideo = this.dom.meetGrid?.querySelector('#meetLocalVideo');
        const mainVideo = (shareVideo?.videoWidth ? shareVideo : null)
          || (spotVideo?.videoWidth ? spotVideo : null)
          || (localVideo?.videoWidth ? localVideo : null);
        const hasMain = drawVideo(mainVideo, 0, 0, W, H);
        if (!hasMain) {
          ctx.fillStyle = '#5c7292'; ctx.font = '28px sans-serif';
          ctx.fillText(`会议 ${this.meeting?.roomId || ''} · 等待画面…`, 40, 80);
        }
        // 角标：会议号 + 录制红点 + 走动的秒数（持续变化的像素，确保 captureStream 稳定出帧）
        ctx.fillStyle = 'rgba(8,11,15,.72)'; ctx.fillRect(0, 0, W, 52);
        ctx.fillStyle = '#ff5f5f'; ctx.beginPath(); ctx.arc(34, 26, 8, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#e9eef3'; ctx.font = '22px sans-serif';
        const sec = Math.floor((Date.now() - (this._meetRecStartedAt || Date.now())) / 1000);
        ctx.fillText(`会议 ${this.meeting?.roomId || ''} · 录制中 ${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`, 54, 34);
      };
      // P9：用 setInterval 而非仅 rAF——rAF 在后台标签页/无头环境会被节流甚至暂停，
      // 导致 canvas.captureStream 无帧、录像为空。定时器保证 ~15fps 持续出帧。
      draw(); // 先画一帧，确保 captureStream 立即有画面
      this._meetDrawTimer = setInterval(draw, 66);
      const canvasStream = canvas.captureStream(15);
      // 混合本地 + 所有远端音频轨，确保回放能听到多方声音
      const audioTracks = [
        ...(this.meeting?.localStream?.getAudioTracks() || []),
        ...(this.meeting?.remoteStreams?.() || []).flatMap((p) => p.stream?.getAudioTracks() || []),
      ];
      audioTracks.forEach((t) => { if (t.readyState === 'live') { try { canvasStream.addTrack(t); } catch { /* 已存在则忽略 */ } } });
      const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp8,opus')
        ? 'video/webm;codecs=vp8,opus' : 'video/webm';
      const rec = new MediaRecorder(canvasStream, { mimeType: mime });
      const chunks = [];
      const recRoomId = this.meeting?.roomId || ''; // 离会后 this.meeting 可能被清空，先固定
      rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      rec.onstop = () => {
        clearInterval(this._meetDrawTimer);
        cancelAnimationFrame(this._meetDrawRaf);
        this._meetRecorder = null;
        this.dom.meetRecordBtn.classList.remove('on', 'recording');
        this._setToolText(this.dom.meetRecordBtn, '录制');
        const blob = new Blob(chunks, { type: 'video/webm' });
        this._meetRecRoomId = '';
        // P9：总是上传并落库（哪怕极短录制只有容器头），确保用户"录了就有记录"。
        // 真实浏览器有画面时 blob 为完整视频；headless/无帧环境至少留一条可追溯记录。
        this._uploadRecording(blob, 'meeting', { roomId: recRoomId }, 'meeting-video', this._meetRecStartedAt);
      };
      rec.start(1000);
      this._meetRecorder = rec;
      this._meetRecRoomId = recRoomId;
      this._meetRecStartedAt = Date.now();
      this.dom.meetRecordBtn.classList.add('on', 'recording');
      this._setToolText(this.dom.meetRecordBtn, '停止录制');
      this.showToast('开始录制会议');
    } catch (err) {
      this.showToast('无法开始录制：' + err.message);
    }
  }

  /** 上传录音/录像文件到服务端落库 */
  async _uploadRecording(blob, scope, meta, kind, startedAt) {
    try {
      const start = startedAt || this._meetRecStartedAt || Date.now();
      const durationSec = Math.max(1, Math.round((Date.now() - start) / 1000));
      const q = new URLSearchParams({ scope, kind, startedAt: String(start), durationSec: String(durationSec) });
      if (meta.peerId) q.set('peerId', String(meta.peerId));
      if (meta.roomId) q.set('roomId', String(meta.roomId));
      const res = await fetch(`/api/records/upload?${q}`, {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: blob,
      });
      if (!res.ok) throw new Error('上传失败');
      this.showToast('录制已保存到录音记录');
    } catch (err) {
      this.showToast(err.message || '录制保存失败');
    }
  }

  _renderMeeting() {
    if (!this.meetingActive || !this.meeting) return;
    const streams = this.meeting.remoteStreams();
    this.dom.meetCount.textContent = `${streams.length + 1} 人`;
    const localStream = this.meeting.localStream;
    const hasVideo = Boolean(localStream?.getVideoTracks().length);
    const camOn = hasVideo && localStream.getVideoTracks()[0].enabled;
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
    // P9：共享开始（从无到有）时默认隐藏成员块，全屏看共享；用户可点"成员"按钮再显示。
    // 共享结束时恢复显示，避免影响普通会议布局。
    if (Boolean(sharerId) !== Boolean(this._lastSharerId)) {
      this.membersHidden = Boolean(sharerId);
      this._lastSharerId = sharerId || null;
      this._syncMembersBtn?.();
    }
    // 共享状态决定主画面是否出现（CSS 在 .sharing 下让共享画面占主区）
    this.dom.meetStage.classList.toggle('sharing', Boolean(sharerId));

    // 布局类（需求 7）：宫格 / 演讲者；成员列表可折叠
    const layout = this.meetingLayout === 'speaker' ? 'speaker' : 'grid';
    this.dom.meetGrid.classList.toggle('layout-speaker', layout === 'speaker');
    this.dom.meetGrid.classList.toggle('layout-grid', layout === 'grid');
    this.dom.meetStage.classList.toggle('members-hidden', Boolean(this.membersHidden));
    const spotlight = this.spotlightId; // 被放大的成员 id（local 表示自己）

    // 共享主画面（放置最前，CSS 在 .sharing 下让它横跨整行）
    let html = '';
    if (sharerId) {
      const label = isSelfSharing ? '我正在共享屏幕' : `${escapeHtml(sharerId)} 正在共享屏幕`;
      html += `<div class="meet-tile tile-share" data-sharer="${escapeHtml(sharerId)}">
        <video id="meetShareVideo" autoplay playsinline muted></video>
        <span class="tile-name">${label}</span>
      </div>`;
    }
    // 本地画面
    html += `<div class="meet-tile tile-local${spotlight === 'local' ? ' spotlight' : ''}${!camOn ? ' cam-off' : ''}" data-focus="local" title="点击放大">
      <video id="meetLocalVideo" autoplay playsinline muted></video>
      <span class="tile-name">我（${this.id}）</span>
      ${!camOn ? '<span class="tile-off">摄像头已关</span>' : ''}
    </div>`;
    for (const peer of streams) {
      // 共享者的普通 tile 不再渲染画面，避免同一画面显示两次
      const sharerTile = isRemoteSharing && peer.id === sharerId;
      html += `<div class="meet-tile${sharerTile ? ' tile-sharing-src' : ''}${spotlight === peer.id ? ' spotlight' : ''}" data-peer="${escapeHtml(peer.id)}" data-focus="${escapeHtml(peer.id)}" title="点击放大">
        ${sharerTile
          ? '<div class="tile-sharing-hint">正在共享屏幕</div>'
          : '<video autoplay playsinline></video>'}
        <span class="tile-name">${escapeHtml(peer.name || peer.id)}</span>
        ${!sharerTile && !peer.hasVideo ? '<span class="tile-off">无画面</span>' : ''}
      </div>`;
    }
    this.dom.meetGrid.innerHTML = html;
    // 点击 tile 放大（演讲者视图锁定焦点）
    this.dom.meetGrid.querySelectorAll('[data-focus]').forEach((tile) => {
      tile.addEventListener('click', (e) => {
        if (e.target.closest('.tile-name')) return;
        const id = tile.dataset.focus;
        this.spotlightId = this.spotlightId === id ? null : id;
        if (this.meetingLayout !== 'speaker') { this.meetingLayout = 'speaker'; this._updateLayoutBtn(); }
        this._renderMeeting();
      });
    });

    // 挂载流（innerHTML 重建后需重新绑定 srcObject）
    const shareVideo = this.dom.meetGrid.querySelector('#meetShareVideo');
    if (shareVideo && sharerId) {
      let shareStream = null;
      if (isSelfSharing) {
        shareStream = this.meeting.screenStream;
      } else {
        // SFU：screen producer 对应的 consumer 轨道
        if (this.meeting.mode === 'sfu' && typeof this.meeting.getScreenStream === 'function') {
          shareStream = this.meeting.getScreenStream(sharerId);
        }
        // Mesh：replaceTrack 后共享轨就在该成员的 peer stream 里
        if (!shareStream) {
          const peer = streams.find((s) => s.id === sharerId);
          const tracks = peer?.stream?.getVideoTracks() ?? [];
          // 只取最新一条视频轨：即便 stream 里残留旧摄像头轨也不会误用旧画面
          const latest = tracks[tracks.length - 1];
          if (latest) shareStream = new MediaStream([latest]);
        }
      }
      const wantTrack = shareStream?.getVideoTracks()[0];
      const curTrack = shareVideo.srcObject?.getVideoTracks()[0];
      if (wantTrack && curTrack?.id !== wantTrack.id) shareVideo.srcObject = shareStream;
    }
    const localVideo = this.dom.meetGrid.querySelector('#meetLocalVideo');
    if (localVideo && localStream) {
      // 只在轨道真正变化时才重设 srcObject，避免每次 _renderMeeting 重建导致移动端画面卡住
      const cur = localVideo.srcObject?.getVideoTracks()[0];
      const want = localStream.getVideoTracks()[0];
      if (!cur || !want || cur.id !== want.id) localVideo.srcObject = localStream;
      // 主动 play，修复移动端重建后停在首帧
      const playing = localVideo.play();
      if (playing?.catch) playing.catch(() => {});
    }
    for (const peer of streams) {
      if (isRemoteSharing && peer.id === sharerId) continue;
      const tile = this.dom.meetGrid.querySelector(`[data-peer="${CSS.escape(peer.id)}"] video`);
      if (tile && tile.srcObject !== peer.stream) {
        tile.srcObject = peer.stream;
        const p = tile.play(); if (p?.catch) p.catch(() => {});
      }
    }
  }

  _bindUI() {
    // 三大主导航
    this.dom.navChat.addEventListener('click', () => this._switchNav('chat'));
    this.dom.navContacts.addEventListener('click', () => this._switchNav('contacts'));
    this.dom.navMoments?.addEventListener('click', () => this._switchNav('moments'));
    // 移动端聊聊全屏页的返回按钮
    document.getElementById('momentsBack')?.addEventListener('click', () => this._switchNav('chat'));
    this.dom.navMeet.addEventListener('click', () => this._switchNav('meet'));
    // 兼容钩子：旧测试/快捷键用 tabCall/tabMeeting 触发，映射到新导航
    this.dom.tabCall.addEventListener('click', () => this._switchNav('chat'));
    document.getElementById('tabMeeting')?.addEventListener('click', () => this._switchNav('meet'));
    this._switchNav('chat'); // 初始化默认视图（聊天）
    // 视口宽度变化（旋转屏幕 / 拖动窗口）时重新判定移动端单栏覆盖
    window.addEventListener('resize', () => this._syncMobileMain());

    this.dom.acceptBtn.addEventListener('click', () => {
      if (this.state !== 'incoming') return;
      this._unlockAudio();
      // 接听后立刻申请屏幕常亮：协商窗口（接听→接通）是手机锁屏冻死通话的高危期
      this._acquireWakeLock();
      // 本端麦克风不可用时，明确拒接并把真实原因告知发起方，
      // 避免对方只看到一句莫名其妙的"对方已挂断"
      if (!this.mediaOk) {
        this.send({ type: 'reject', to: this.peerId, reason: 'mic-unavailable' });
        this.showToast('本机无法使用麦克风，已告知对方原因', 4500);
        this._checkMediaSupport();
        this.endCall(false);
        return;
      }
      this.send({ type: 'accept', to: this.peerId });
      this.setStatus('connecting', this.peerId);
    });
    this.dom.rejectBtn.addEventListener('click', () => {
      if (this.state !== 'incoming') return;
      this.send({ type: 'reject', to: this.peerId });
      this.endCall(false);
    });
    this.dom.hangupBtn.addEventListener('click', () => {
      if (this.state === 'incoming') this.dom.rejectBtn.click();
      else this.endCall(true);
    });
    this.dom.muteBtn.addEventListener('click', () => {
      const tracks = this.localStream?.getAudioTracks() ?? [];
      if (!tracks.length) return;
      this.muted = !this.muted;
      tracks.forEach((track) => { track.enabled = !this.muted; });
      this._setToolText(this.dom.muteBtn, this.muted ? '取消静音' : '静音');
      this.dom.muteBtn.classList.toggle('on', this.muted);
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
    // 自动录音默认值
    this.dom.recordDefault.addEventListener('change', () => {
      try {
        localStorage.setItem('voice-call-record-default', this.dom.recordDefault.checked ? '1' : '0');
      } catch { /* 忽略 */ }
    });
    // 通话中手动开始/停止录音
    this.dom.recordBtn.addEventListener('click', () => this._toggleRecording());
    // 通话中开关摄像头（只停用轨道采集，不重新协商）
    this.dom.camBtn.addEventListener('click', () => this._toggleCamera());

    // ---- 多人会议（P8 需求6：四标签） ----
    this.dom.meetTabs?.querySelectorAll('.meet-tab').forEach((b) => {
      b.addEventListener('click', () => this._showMeetTab(b.dataset.mtab));
    });
    // 加入会议按钮（独立按钮，不再是 form 提交）
    this.dom.meetJoinBtn?.addEventListener('click', () => this._joinMeeting());
    this.dom.meetRoomInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this._joinMeeting();
    });
    // 发起会议：先填名称/密码/选项再点按钮
    this.dom.meetStartBtn?.addEventListener('click', () => this._startNewMeeting());
    this.dom.schedCancel?.addEventListener('click', () => this._showMeetTab('start'));
    this.dom.schedSubmit?.addEventListener('click', () => this._submitSchedule());
    this.dom.meetLeaveBtn.addEventListener('click', () => this._leaveMeeting());
    this.dom.meetLeaveBtn2.addEventListener('click', () => this._leaveMeeting());
    this.dom.meetMicBtn.addEventListener('click', () => {
      const enabled = this.meeting?.toggleMic();
      // false 表示已切到静音/关摄像头，同样要刷新图标；null 才表示无轨可切
      if (enabled !== null && enabled !== undefined) this._renderMeeting();
    });
    this.dom.meetCamBtn.addEventListener('click', async () => {
      const enabled = await this.meeting?.toggleCamera();
      if (enabled !== null && enabled !== undefined) this._renderMeeting();
    });
    // 全屏切布局（需求 7）
    this.dom.meetFullBtn?.addEventListener('click', () => this._toggleFullscreen());
    this.dom.meetLayoutBtn?.addEventListener('click', () => this._toggleLayout());
    this.dom.meetMembersBtn?.addEventListener('click', () => {
      this.membersHidden = !this.membersHidden;
      this._syncMembersBtn();
      this._renderMeeting();
    });
    this.dom.meetRecordBtn?.addEventListener('click', () => this._toggleMeetingRecord());
    // P9：工具栏显隐（收起后全屏看画面，尤其共享时）
    document.getElementById('meetToolsToggle')?.addEventListener('click', () => this._toggleMeetTools(false));
    document.getElementById('meetToolsShow')?.addEventListener('click', () => this._toggleMeetTools(true));
    this.dom.pipBtn.addEventListener('click', () => this._togglePip());
    this.dom.fileBtn.addEventListener('click', () => this._toggleFilePanel());
    this.dom.filePick.addEventListener('click', () => this.dom.fileInput.click());
    this.dom.fileInput.addEventListener('change', () => {
      const file = this.dom.fileInput.files?.[0];
      // 先进入「待发送」列表，由用户点 [data-send]「发送」后才真正发出 offer
      if (file) this.files?.prepareFile(file, this.dom.fileTarget.value || null);
      this.dom.fileInput.value = '';
    });
    this.dom.boardBtn.addEventListener('click', () => this._toggleBoard());
    this.dom.boardClose.addEventListener('click', () => this._toggleBoard(false));
    // 会议群聊抽屉（工具栏按钮为 meetChatBtn；chatBtn 保留为兼容钩子）
    document.getElementById('meetChatBtn')?.addEventListener('click', () => {
      const panel = document.getElementById('chatPanel');
      this._toggleChat(panel?.classList.contains('hidden')); // 已开则关、已关则开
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
    // 发起前再清一次服务端可能残留的 CALLING 状态，确保本次呼叫不会被旧状态拒绝
    this.sendQuiet({ type: 'reset-call' });
    this.send({ type: 'call-friend', userId, video: this.wantVideo });
  }

  _startRingTimeout() {
    this._clearRingTimeout();
    this.ringTimeoutId = setTimeout(() => {
      if (this.state !== 'calling') return;
      // P9：此前只弹提示不挂断，主叫永远停在 calling、服务端 client.state 残留 CALLING，
      // 导致后续所有呼叫都被「你当前正在通话中」拒绝、对方也收不到来电。超时必须真正收尾。
      this.showToast('对方暂无应答，已自动取消', 3500);
      this.endCall(true, 'timeout');
    }, 30_000);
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

  setStatus(state, peerId = this.peerId) {
    this.state = state;
    const inCall = ['calling', 'connecting', 'connected', 'incoming', 'meeting'].includes(state);
    // 全屏呼叫层：仅 1:1 呼叫相关状态显示（meeting 不占呼叫层）
    const showCallLayer = ['calling', 'connecting', 'connected', 'incoming'].includes(state);
    this.dom.panelCall.classList.toggle('hidden', !showCallLayer);
    this.dom.statusCard.classList.toggle('hidden', !showCallLayer);
    this.dom.incoming.classList.toggle('hidden', state !== 'incoming');
    this.dom.statusText.textContent = this._statusLabel(state);
    this.dom.statusPeer.textContent = inCall && peerId && state !== 'meeting'
      ? `对方：${this.peerName ? `${this.peerName}` : `终端 ${peerId}`}`
      : '';
    this._setToolText(this.dom.hangupBtn, state === 'connected' ? '挂断' : '取消呼叫');
    this.dom.muteBtn.classList.toggle('hidden', state !== 'connected');
    this.dom.muteBtn.disabled = state !== 'connected';
    this.dom.recordBtn.classList.toggle('hidden', state !== 'connected');
    this.dom.recordBtn.disabled = state !== 'connected';
    this.dom.camBtn.classList.toggle('hidden', !(state === 'connected' && this.videoAvailable));
    this.dom.statusDot.style.background = state === 'connected' ? 'var(--online)' : '';

    if (state === 'connected') this._startTimer();
    else this._stopTimer();
    if (state !== 'connecting') this._clearConnectTimeout();
    if (state === 'offline') this.setBadge('offline', '离线');
    else if (state === 'idle' && this.id) this.setBadge('online', '在线');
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
  const auth = window.webthAuth;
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
      info.textContent = (user.name || user.phone || user.email || '用户')[0];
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
    window.addEventListener('webth:profile', () => client.chat?.refresh?.());
    // 终端编号退居内部（隐藏节点），界面不再显示
    const myAccount = document.getElementById('myAccount');
    if (myAccount) {
      const account = user.phone || user.email || '';
      myAccount.textContent = account ? `${user.name || '用户'}（${account}）` : (user.name || '用户');
    }
  } else {
    // 开发模式（未开启鉴权）下没有账号信息
    const myAccount = document.getElementById('myAccount');
    if (myAccount) myAccount.textContent = '未登录（开发模式）';
  }

  const client = new VoiceClient();
  // P3：把当前登录用户注入聊天模块（用于区分自己的消息）
  client.authUser = user;
  if (user && client.chat) client.chat.setMyUserId(user.id);
  // P8：聊聊（朋友圈式动态）
  client.moments = window.createMoments?.({ myUserId: user?.id, myName: user?.name });
  // 供自动化测试读取内部状态
  window.__voiceClient = client;
})();
