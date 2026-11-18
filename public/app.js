'use strict';

const DEFAULT_ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }];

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
      copyBtn: document.getElementById('copyBtn'),
      callForm: document.getElementById('callForm'),
      targetInput: document.getElementById('targetInput'),
      callBtn: document.getElementById('callBtn'),
      peerList: document.getElementById('peerList'),
      peerCount: document.getElementById('peerCount'),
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
      onlyAwake: document.getElementById('onlyAwake'),
      formHint: document.getElementById('formHint'),
      mediaWarn: document.getElementById('mediaWarn'),
      mediaWarnText: document.getElementById('mediaWarnText'),
      bgHint: document.getElementById('bgHint'),
    };

    this.ws = null;
    this.id = null;
    this.peers = new Map();
    this.pc = null;
    this.localStream = null;
    this.remoteStream = null;
    this.peerId = null;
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
    this.onlyAwake = false;
    this.clientKey = getClientKey();
    /** 媒体（麦克风）是否可用：非安全上下文下浏览器会禁用麦克风 */
    this.mediaOk = false;
    /** 后台通知句柄 */
    this.bgNotification = null;
    /** 屏幕常亮句柄 */
    this.wakeLock = null;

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
        this.dom.formHint.textContent = '首次通话需允许浏览器使用麦克风。';
        this.dom.formHint.classList.remove('warn');
      } else {
        this.dom.mediaWarnText.textContent = reason;
        this.dom.mediaWarn.classList.remove('hidden');
        this.dom.formHint.textContent = '当前环境无法使用麦克风，无法发起通话。请按上方提示改用 HTTPS 访问。';
        this.dom.formHint.classList.add('warn');
        this.dom.callBtn.disabled = true;
        this.dom.callBtn.title = '当前环境无法使用麦克风';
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
        this.peers.clear();
        this.dom.myId.textContent = '------';
        this.renderPeers();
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

  onMessage(msg) {
    switch (msg.type) {
      case 'welcome':
        this.id = msg.id;
        this.iceServers = msg.iceServers?.length ? msg.iceServers : DEFAULT_ICE_SERVERS;
        this.peers = new Map((msg.peers ?? []).map((p) => [p.id, { awake: true, busy: false, ...p }]));
        this.dom.myId.textContent = this.id;
        this.setBadge('online', '在线');
        // 通话中掉线重连：若媒体通道仍在则恢复通话，否则回到空闲
        if (this.pc && ['connected', 'connecting'].includes(this.pc.connectionState)) {
          this.setStatus(this.pc.connectionState === 'connected' ? 'connected' : 'connecting', this.peerId);
        } else {
          this.setStatus('idle');
          // 本地已无通话，主动清理服务端可能残留的"通话中"状态
          this.sendQuiet({ type: 'reset-call' });
        }
        this.renderPeers();
        if (msg.resumed) this.showToast('已恢复连接，编号保持不变');
        break;

      case 'peer-joined':
        this.peers.set(msg.id, { id: msg.id, awake: true, busy: false });
        this.renderPeers();
        break;

      case 'peer-resumed':
        this.peers.set(msg.id, { ...(this.peers.get(msg.id) ?? {}), id: msg.id, awake: true });
        this.renderPeers();
        break;

      case 'peer-sleeping':
        this.peers.set(msg.id, { ...(this.peers.get(msg.id) ?? {}), id: msg.id, awake: false });
        this.renderPeers();
        break;

      case 'peer-left':
        this.peers.delete(msg.id);
        this.renderPeers();
        break;

      case 'calling':
        this.peerId = msg.to;
        this.setStatus('calling', msg.to);
        this._startRingTimeout();
        if (msg.targetAwake === false) {
          this.showToast('对方当前处于后台/休眠状态，可能无法及时接听');
        }
        break;

      case 'incoming':
        this.peerId = msg.from;
        this.setStatus('incoming', msg.from);
        this.dom.incomingFrom.textContent = msg.from;
        break;

      case 'accepted':
        this.peerId = msg.from;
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
        if (!this.pc || !this.pc.remoteDescription) {
          // 远端描述尚未就绪，先缓存（不能在此处清空，否则会丢失候选）
          this.iceQueue.push(msg.candidate);
        } else {
          this.pc.addIceCandidate(msg.candidate).catch((err) => console.warn('ICE 添加失败', err));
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

      case 'peer-back':
        this.showToast('对方已恢复连接');
        break;

      case 'error':
        this.showToast(msg.message ?? '操作失败');
        if (this.state === 'calling') this.endCall(false);
        break;

      case 'pong':
        break;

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
      const pcState = this.pc?.connectionState;
      if (!this.pc || pcState === 'closed' || pcState === 'failed') {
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
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    this.pc = pc;

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.sendQuiet({ type: 'ice', to: this.peerId, candidate: event.candidate });
      }
    };
    pc.ontrack = (event) => {
      if (!this.remoteStream) this.remoteStream = new MediaStream();
      if (!this.remoteStream.getTracks().some((t) => t.id === event.track.id)) {
        this.remoteStream.addTrack(event.track);
      }
      this.dom.remoteAudio.srcObject = this.remoteStream;
      this._playRemote();
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected' && pc === this.pc) {
        this.setStatus('connected', this.peerId);
        this._startTimer();
        this._acquireWakeLock();
      } else if (pc.connectionState === 'failed' && pc === this.pc) {
        this.showToast('语音连接失败，请检查网络或改用 TURN 中转');
        this.endCall(true);
      }
    };
    return pc;
  }

  async _ensureMic() {
    if (this.localStream) return true;
    if (!navigator.mediaDevices?.getUserMedia) {
      this._failCall('当前环境不支持麦克风（需 HTTPS 或 localhost）', 'mic-unavailable');
      return false;
    }
    try {
      this.localStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      });
      if (!this.pc) throw new Error('通话连接已失效');
      for (const track of this.localStream.getAudioTracks()) {
        this.pc.addTrack(track, this.localStream);
        this._watchTrack(track);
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
    for (const candidate of queued) {
      try {
        await this.pc.addIceCandidate(candidate);
      } catch (err) {
        console.warn('ICE 添加失败', err);
      }
    }
  }

  async _startOutgoing() {
    try {
      await this._createPeer();
      if (!(await this._ensureMic())) return;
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
      await this._createPeer();
      await this.pc.setRemoteDescription(sdp);
      await this._flushIce();
      if (!(await this._ensureMic())) return;
      const answer = await this.pc.createAnswer();
      await this.pc.setLocalDescription(answer);
      this.send({ type: 'answer', to: this.peerId, sdp: this.pc.localDescription });
      this._startConnectTimeout();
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

  /** 建立连接的兜底超时，避免永久停留在"正在建立语音连接…" */
  _startConnectTimeout() {
    this._clearConnectTimeout();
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
    this.muted = false;
    this.dom.muteBtn.textContent = '静音';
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

  // ---------------- UI ----------------

  _bindUI() {
    this.dom.copyBtn.addEventListener('click', () => this._copyId());
    this.dom.callForm.addEventListener('submit', (event) => {
      event.preventDefault();
      this._unlockAudio();
      this._startCall();
    });
    this.dom.acceptBtn.addEventListener('click', () => {
      if (this.state !== 'incoming') return;
      this._unlockAudio();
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
      this.dom.muteBtn.textContent = this.muted ? '取消静音' : '静音';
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
    // 仅显示在线终端（隐藏处于后台的终端）
    this.dom.onlyAwake.addEventListener('change', () => {
      this.onlyAwake = this.dom.onlyAwake.checked;
      this.renderPeers();
    });
  }

  _startCall() {
    const to = this.dom.targetInput.value.replace(/\D/g, '');
    if (to.length !== 6) {
      this.showToast('请输入 6 位数字编号');
      return;
    }
    if (this.state !== 'idle') {
      this.showToast('当前状态无法发起新呼叫');
      return;
    }
    if (to === this.id) {
      this.showToast('不能呼叫自己');
      return;
    }
    // 麦克风不可用时直接拦截，绝不发出呼叫信令——
    // 否则对方会看到来电后立刻被"挂断"，却不知道为什么。
    if (!this.mediaOk) {
      this.showToast('当前环境无法使用麦克风，无法发起通话。请改用 HTTPS 访问。', 5000);
      this._checkMediaSupport();
      return;
    }
    this.peerId = to;
    this.send({ type: 'call', to });
    this.setStatus('calling', to);
  }

  _startRingTimeout() {
    this._clearRingTimeout();
    this.ringTimeoutId = setTimeout(() => {
      if (this.state === 'calling') this.showToast('对方暂无应答，可稍后重试');
    }, 30_000);
  }

  _clearRingTimeout() {
    if (this.ringTimeoutId) clearTimeout(this.ringTimeoutId);
    this.ringTimeoutId = null;
  }

  setBadge(kind, text) {
    this.dom.badge.className = `badge badge-${kind}`;
    this.dom.badge.textContent = text;
  }

  setStatus(state, peerId = this.peerId) {
    this.state = state;
    const inCall = ['calling', 'connecting', 'connected'].includes(state);
    this.dom.statusCard.classList.toggle('hidden', !inCall);
    this.dom.incoming.classList.toggle('hidden', state !== 'incoming');
    this.dom.statusText.textContent = this._statusLabel(state);
    this.dom.statusPeer.textContent = inCall && peerId ? `对方编号：${peerId}` : '';
    this.dom.hangupBtn.classList.toggle('hidden', !inCall);
    this.dom.hangupBtn.textContent = state === 'connected' ? '挂断' : '取消呼叫';
    this.dom.muteBtn.classList.toggle('hidden', state !== 'connected');
    this.dom.muteBtn.disabled = state !== 'connected';
    this.dom.targetInput.disabled = state !== 'idle';
    // 麦克风不可用时禁用呼叫入口，避免用户点出一次"接听即挂断"的假通话
    this.dom.callBtn.disabled = state !== 'idle' || !this.mediaOk;
    this.dom.callBtn.title = this.mediaOk ? '' : '当前环境无法使用麦克风（需 HTTPS 或 localhost）';
    this.dom.statusDot.style.background = state === 'connected' ? 'var(--success)' : '';

    if (state === 'connected') this._startTimer();
    else this._stopTimer();
    if (state !== 'connecting') this._clearConnectTimeout();
    if (state === 'offline') this.setBadge('offline', '离线');
    else if (state === 'idle' && this.id) this.setBadge('online', '在线');
  }

  /** 状态文案：页面在后台时明确标注，避免用户误以为通话断了 */
  _statusLabel(state) {
    if (state === 'connected' && this.hidden) return '通话中（页面在后台）';
    return STATUS_TEXT[state] ?? '';
  }

  renderPeers() {
    const all = [...this.peers.values()].filter((p) => p.id !== this.id);
    const list = this.onlyAwake ? all.filter((p) => p.awake !== false) : all;
    this.dom.peerCount.textContent = String(list.length);
    this.dom.peerList.innerHTML = '';
    if (!list.length) {
      const empty = document.createElement('span');
      empty.className = 'empty';
      empty.textContent = '暂无其他终端';
      this.dom.peerList.appendChild(empty);
      return;
    }
    for (const peer of list) {
      const chip = document.createElement('button');
      chip.type = 'button';
      const asleep = peer.awake === false;
      chip.className = `peer-chip${peer.busy ? ' busy' : ''}${asleep ? ' asleep' : ''}`;
      chip.textContent = peer.busy ? `${peer.id}（通话中）` : asleep ? `${peer.id}（后台）` : peer.id;
      chip.disabled = Boolean(peer.busy);
      chip.addEventListener('click', () => { this.dom.targetInput.value = peer.id; });
      this.dom.peerList.appendChild(chip);
    }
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

  async _copyId() {
    if (!this.id) return;
    try {
      await navigator.clipboard.writeText(this.id);
      this.showToast('编号已复制');
    } catch {
      this.showToast(`你的编号：${this.id}`);
    }
  }
}

const client = new VoiceClient();
// 供自动化测试读取内部状态
window.__voiceClient = client;
