'use strict';

/**
 * 多人会议会话（Mesh 模式）。
 *
 * 与单会话逻辑完全解耦：由 VoiceClient 注入 send / 媒体流等能力，
 * 只处理"房间内多个点对点连接"这件事。
 *
 * 采用标准 Perfect Negotiation（W3C WebRTC 推荐模式）处理双方同时
 * offer（glare）：按终端编号字典序决定 polite/impolite 角色，
 * impolite 方忽略冲突的 offer，polite 方回退并接受对方 offer。
 */
class MeetingSession {
  constructor(options = {}) {
    this.send = options.send ?? (() => {});
    this.onChange = options.onChange ?? (() => {});
    this.onEvent = options.onEvent ?? (() => {});
    this.iceServers = options.iceServers ?? [];
    this.selfId = null;
    this.roomId = null;
    this.mode = 'mesh';
    this.videoEnabled = false;
    this.localStream = null;
    /** @type {Map<string, object>} 对端编号 → 连接状态 */
    this.connections = new Map();
    this.joined = false;
  }

  /** 加入房间：先采集本地媒体，再发信令；room-joined 到达后初始化与已有成员的连接 */
  async join(roomId, { mode = 'mesh', video = false, audio = true, name = '' } = {}) {
    if (this.joined) this.leave();
    if (!navigator.mediaDevices?.getUserMedia) {
      this.onEvent({ kind: 'error', message: '当前环境不支持摄像头/麦克风（需 HTTPS 或 localhost）' });
      return false;
    }
    this.audioEnabled = audio !== false;
    try {
      this.localStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: video ? { width: { ideal: 1280 }, height: { ideal: 720 } } : false,
      });
      // 默认静音：采集到音轨后立即按选项禁用（仍保留音轨以便后续开麦）
      for (const track of this.localStream.getAudioTracks()) track.enabled = this.audioEnabled;
    } catch (err) {
      // 摄像头失败时降级为纯语音，不让整个会议失败
      if (video) {
        try {
          this.localStream = await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
            video: false,
          });
          for (const track of this.localStream.getAudioTracks()) track.enabled = this.audioEnabled;
          video = false;
          this.onEvent({ kind: 'warn', message: '摄像头不可用，已降级为语音会议' });
        } catch (err2) {
          this.onEvent({ kind: 'error', message: `无法使用麦克风：${err2.message}` });
          return false;
        }
      } else {
        this.onEvent({ kind: 'error', message: `无法使用麦克风：${err.message}` });
        return false;
      }
    }
    this.videoEnabled = video;
    this.roomId = roomId;
    this.mode = mode;
    this.send({ type: 'room-join', roomId, mode, video, name });
    return true;
  }

  leave() {
    for (const connection of this.connections.values()) {
      try { connection.pc.close(); } catch { /* 忽略 */ }
    }
    this.connections.clear();
    if (this.localStream) {
      for (const track of this.localStream.getTracks()) track.stop();
      this.localStream = null;
    }
    if (this.roomId) this.send({ type: 'room-leave' });
    this.roomId = null;
    this.joined = false;
    this.selfId = null;
    this.onChange();
  }

  /** 切换会议模式（服务端广播后由 app 调用实际重建逻辑） */
  setMode(mode) {
    this.mode = mode;
  }

  /** 固定取连接的视频 sender：replaceTrack(null) 后 sender.track 会变成 null，不能靠 track.kind 反查 */
  _videoSender(connection) {
    return connection.videoSender
      || connection.videoTransceiver?.sender
      || connection.pc.getSenders().find((s) => s.track?.kind === 'video')
      || null;
  }

  /**
   * 本地摄像头开关。
   * P7：默认入会不带视频轨，首次点击「开启摄像头」时按需采集视频，
   * 复用预建的 video transceiver（replaceTrack + 必要时重协商），避免移动端冻结画面。
   */
  async toggleCamera() {
    if (!this.localStream) return null;
    let track = this.localStream.getVideoTracks()[0];
    if (!track) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 1280 }, height: { ideal: 720 } },
        });
        track = stream.getVideoTracks()[0];
        if (!track) return null;
        this.localStream.addTrack(track);
        this.videoEnabled = true;
        for (const connection of this.connections.values()) {
          const sender = this._videoSender(connection);
          if (sender) {
            connection.videoSender = sender;
            await sender.replaceTrack(track);
            // transceiver 尚未进入 SDP 时必须补一次 offer，否则对端收不到新轨
            if (connection.pc.signalingState === 'stable') {
              try {
                connection.makingOffer = true;
                await connection.pc.setLocalDescription();
                this.send({ type: 'offer', to: connection.id, sdp: connection.pc.localDescription });
              } catch (err) {
                console.warn('[会议] 开启视频重协商失败', err);
              } finally {
                connection.makingOffer = false;
              }
            }
          } else {
            connection.videoSender = connection.pc.addTrack(track, this.localStream);
          }
        }
        this.onChange();
        return true;
      } catch (err) {
        this.onEvent({ kind: 'error', message: `摄像头开启失败：${err.message}` });
        return null;
      }
    }
    // P10：不再用 track.enabled=false 产生静止帧（手机端会冻在最后一帧）。
    // 关摄像头改用 replaceTrack(null)，开摄像头再用 replaceTrack(track) 恢复出帧。
    const next = !this.videoEnabled;
    for (const t of this.localStream.getVideoTracks()) t.enabled = true;
    for (const connection of this.connections.values()) {
      const sender = this._videoSender(connection);
      if (!sender) continue;
      connection.videoSender = sender;
      try { await sender.replaceTrack(next ? track : null); } catch { /* 忽略瞬时失败 */ }
    }
    this.videoEnabled = next;
    return next;
  }

  /** 帧停滞时同轨刷新发送端；接收端冻结则重启 ICE 重新拉流 */
  async refreshTrack(track) {
    let touched = false;
    const isCameraTrack = Boolean(this.localStream?.getVideoTracks().some((t) => t.id === track.id));
    // 正在共享时不要把摄像头轨塞回 sender，否则会顶掉共享画面
    if (!(isCameraTrack && this.screenStream)) {
      for (const connection of this.connections.values()) {
        const sender = this._videoSender(connection);
        if (!sender || (sender.track && sender.track.id !== track.id)) continue;
        try {
          await sender.replaceTrack(track);
          touched = true;
        } catch { /* 忽略 */ }
      }
    }
    if (!touched) {
      for (const connection of this.connections.values()) {
        try {
          if (connection.pc.connectionState === 'connected') connection.pc.restartIce();
        } catch { /* 忽略 */ }
      }
    }
  }

  /** 本地麦克风开关；无音轨/失败返回 null，成功返回切换后的 enabled 状态 */
  toggleMic() {
    if (!this.localStream) return null;
    const tracks = this.localStream.getAudioTracks();
    if (!tracks.length) return null;
    const next = !tracks[0].enabled;
    for (const track of tracks) track.enabled = next;
    return next;
  }

  /** 共享屏幕：替换所有连接中的视频轨，无需重协商 */
  async startScreenShare() {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      this.onEvent({ kind: 'error', message: '当前浏览器不支持屏幕共享' });
      return false;
    }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      const track = stream.getVideoTracks()[0];
      this.screenStream = stream;
      for (const connection of this.connections.values()) {
        // 优先用固定 video sender（含关摄像头后 track=null 的 sender），replaceTrack 不触发重协商
        const sender = this._videoSender(connection);
        if (sender) {
          connection.videoSender = sender;
          await sender.replaceTrack(track);
        } else {
          connection.videoSender = connection.pc.addTrack(track, stream);
        }
        // P4 修复补充：预建的 transceiver 若从未进入 SDP（mid=null），replaceTrack 后
        // 媒体仍无处可发。此时由共享方主动发一次 offer 把 video m-line 谈进 SDP。
        // 对端此刻处于 stable，不会触发 glare 忽略。
        if (connection.pc.signalingState === 'stable') {
          try {
            connection.makingOffer = true;
            await connection.pc.setLocalDescription();
            this.send({ type: 'offer', to: connection.id, sdp: connection.pc.localDescription });
          } catch (err) {
            console.warn('[会议] 共享重协商失败', err);
          } finally {
            connection.makingOffer = false;
          }
        }
      }
      track.onended = () => {
        // 只上报事件，由 app.js 的 _stopScreenShare 统一停轨/清状态/广播，避免双重调用
        this.onEvent({ kind: 'screen-share-stopped', source: 'screen' });
      };
      this.onEvent({ kind: 'info', message: '已开始共享屏幕' });
      return true;
    } catch (err) {
      if (err.name !== 'NotAllowedError') {
        this.onEvent({ kind: 'error', message: `屏幕共享失败：${err.message}` });
      }
      return false;
    }
  }

  async stopScreenShare() {
    if (!this.screenStream) return;
    const cameraTrack = this.localStream?.getVideoTracks()[0] ?? null;
    for (const connection of this.connections.values()) {
      const sender = this._videoSender(connection);
      if (sender) {
        connection.videoSender = sender;
        // 摄像头处于关闭状态时不能把旧轨塞回去，否则对方会收到静止帧
        if (cameraTrack && this.videoEnabled) await sender.replaceTrack(cameraTrack);
        else await sender.replaceTrack(null); // 保留 transceiver，仅清空轨，避免下次共享又要重协商
      }
    }
    for (const track of this.screenStream.getTracks()) track.stop();
    this.screenStream = null;
    this.onEvent({ kind: 'info', message: '已停止共享屏幕' });
  }

  // ---------------- 信令消息处理 ----------------

  /** 由 VoiceClient.onMessage 在房间模式下转发进来；返回 true 表示已消费 */
  onMessage(msg) {
    switch (msg.type) {
      case 'room-join-denied':
        // 服务端权威校验拒绝（会议不存在/密码错误）：释放已采集的媒体，重置入会态。
        this.onEvent({ kind: 'error', message: msg.reason || '无法加入该会议' });
        this.leave();
        return true;
      case 'room-joined':
        this.selfId = msg.selfId;
        this.joined = true;
        this.mode = msg.mode;
        // 为已在房间内的成员创建连接（polite 角色由双方 id 决定）
        for (const peer of msg.peers ?? []) {
          this._getOrCreate(peer.id, peer.name);
          if (peer.video === false) {
            this.onEvent({ kind: 'info', message: `${peer.name || peer.id} 未开启视频` });
          }
        }
        this.onChange();
        this.onEvent({ kind: 'joined', roomId: msg.roomId, mode: msg.mode, peers: msg.peers });
        return true;
      case 'room-peer-joined': {
        // 新人加入：polite 方主动发 offer（impolite 方只应答，避免 glare）
        const connection = this._getOrCreate(msg.id, msg.name);
        if (connection.polite) {
          (async () => {
            try {
              await connection.pc.setLocalDescription();
              this.send({ type: 'offer', to: msg.id, sdp: connection.pc.localDescription });
            } catch (err) { console.warn('[会议] 主动协商失败', err); }
          })();
        }
        this.onEvent({ kind: 'peer-joined', id: msg.id, name: msg.name });
        this.onChange();
        return true;
      }
      case 'room-peer-left':
        this._remove(msg.id);
        this.onEvent({ kind: 'peer-left', id: msg.id });
        return true;
      case 'room-left':
        this.leave();
        this.onEvent({ kind: 'info', message: '已离开会议' });
        return true;
      case 'room-mode-changed':
        this.onEvent({ kind: 'mode-changed', mode: msg.mode, by: msg.by });
        return true;
      case 'room-signal':
        this.onEvent({ kind: 'signal', from: msg.from, data: msg.data });
        return true;
      case 'offer':
        this._handleOffer(msg.from, msg.sdp);
        return true;
      case 'answer':
        this._handleAnswer(msg.from, msg.sdp);
        return true;
      case 'ice':
        this._handleIce(msg.from, msg.candidate);
        return true;
      default:
        return false;
    }
  }

  // ---------------- Perfect Negotiation ----------------

  /** 按 id 字典序决定 polite 角色：编号小的一方为 polite */
  _isPolite(remoteId) {
    return this.selfId !== null && this.selfId < remoteId;
  }

  _getOrCreate(remoteId, name = '') {
    let connection = this.connections.get(remoteId);
    if (connection) return connection;

    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    connection = {
      id: remoteId,
      name,
      pc,
      polite: this._isPolite(remoteId),
      makingOffer: false,
      ignoreOffer: false,
      settingRemoteAnswer: false,
      stream: new MediaStream(),
      queuedIce: [],
      videoSender: null,
    };
    this.connections.set(remoteId, connection);

    // 本地轨加入连接（触发 negotiationneeded → 自动发 offer）
    let hasVideoSender = false;
    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        const sender = pc.addTrack(track, this.localStream);
        if (track.kind === 'video') {
          hasVideoSender = true;
          connection.videoSender = sender;
        }
      }
    }
    // P4 修复：即使入会未开视频，也预建一个 video transceiver（轨为空）。
    // 这样共享屏幕时可直接 replaceTrack 到它，无需 addTrack 触发重协商
    // （impolite 方会忽略该 negotiationneeded，导致对端看不到共享画面）。
    // 方向必须 sendrecv：若用 sendonly，polite 方 offer 为 sendonly 时 impolite 方
    // answer 会被协商成 recvonly，共享方 replaceTrack 后仍发不出媒体（对端黑屏）。
    if (!hasVideoSender) {
      connection.videoTransceiver = pc.addTransceiver('video', { direction: 'sendrecv' });
      connection.videoSender = connection.videoTransceiver.sender;
    }

    pc.onnegotiationneeded = async () => {
      // 只有 polite 方（编号较小）主动发 offer，impolite 方只应答。
      // 这样从根源避免 glare，比标准 Perfect Negotiation 的 rollback 更可靠
      // （多标签页同时加入时 negotiationneeded 会在同一瞬间连发）。
      if (!connection.polite) return;
      try {
        connection.makingOffer = true;
        await pc.setLocalDescription();
        this.send({ type: 'offer', to: remoteId, sdp: pc.localDescription });
      } catch (err) {
        console.warn('[会议] 协商失败', err);
      } finally {
        connection.makingOffer = false;
      }
    };

    pc.onicecandidate = ({ candidate }) => {
      if (candidate) this.send({ type: 'ice', to: remoteId, candidate });
    };

    pc.ontrack = ({ track }) => {
      if (track.kind === 'video') {
        // replaceTrack 后同一 m-line 会再次触发 ontrack（或共享/摄像头视频轨切换），
        // 先移除该 peer 的旧视频轨，避免 stream 里积累两条视频轨导致共享 tile 取到旧摄像头画面。
        // audio 轨逻辑保持不变。
        for (const old of connection.stream.getVideoTracks()) {
          if (old.id !== track.id) connection.stream.removeTrack(old);
        }
      }
      if (!connection.stream.getTracks().some((t) => t.id === track.id)) {
        connection.stream.addTrack(track);
      }
      this.onChange();
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') {
        this.onEvent({ kind: 'peer-connected', id: remoteId });
      } else if (pc.connectionState === 'failed') {
        this.onEvent({ kind: 'peer-failed', id: remoteId });
      }
      this.onChange();
    };

    return connection;
  }

  async _handleOffer(remoteId, sdp) {
    const connection = this._getOrCreate(remoteId);
    const pc = connection.pc;
    const ready = !connection.makingOffer
      && (pc.signalingState === 'stable' || connection.settingRemoteAnswer);
    connection.ignoreOffer = !ready && !connection.polite;
    if (connection.ignoreOffer) return;

    try {
      // polite 方遇到 glare（自己正在发 offer 且 signalingState 非 stable）时，
      // 必须先 rollback 本地 offer，才能接受对方的 offer；否则 setRemoteDescription
      // 会失败，双方都卡在 have-local-offer（连接永久停在 new）。
      if (connection.polite && pc.signalingState === 'have-local-offer') {
        await pc.setLocalDescription({ type: 'rollback' });
      }
      connection.settingRemoteAnswer = sdp.type === 'answer';
      await pc.setRemoteDescription(sdp);
      connection.settingRemoteAnswer = false;
      await this._flushIce(connection);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      this.send({ type: 'answer', to: remoteId, sdp: pc.localDescription });
    } catch (err) {
      console.warn('[会议] 处理 offer 失败', err);
      // 失败时重置标志，避免 ignoreOffer 残留导致后续 offer 全被忽略
      connection.ignoreOffer = false;
      connection.settingRemoteAnswer = false;
    }
  }

  async _handleAnswer(remoteId, sdp) {
    const connection = this.connections.get(remoteId);
    if (!connection) return;
    try {
      connection.settingRemoteAnswer = true;
      await connection.pc.setRemoteDescription(sdp);
      connection.settingRemoteAnswer = false;
      await this._flushIce(connection);
    } catch (err) {
      console.warn('[会议] 处理 answer 失败', err);
    }
  }

  async _handleIce(remoteId, candidate) {
    const connection = this.connections.get(remoteId);
    if (!connection) return;
    if (!connection.pc.remoteDescription) {
      connection.queuedIce.push(candidate);
      return;
    }
    try {
      await connection.pc.addIceCandidate(candidate);
    } catch (err) {
      if (!connection.ignoreOffer) console.warn('[会议] ICE 添加失败', err);
    }
  }

  async _flushIce(connection) {
    const queued = connection.queuedIce;
    connection.queuedIce = [];
    for (const candidate of queued) {
      try { await connection.pc.addIceCandidate(candidate); } catch { /* 忽略过期候选 */ }
    }
  }

  _remove(remoteId) {
    const connection = this.connections.get(remoteId);
    if (!connection) return;
    try { connection.pc.close(); } catch { /* 忽略 */ }
    this.connections.delete(remoteId);
    this.onChange();
  }

  /** 当前所有远端视频流（供 UI 渲染网格） */
  remoteStreams() {
    return [...this.connections.entries()].map(([id, c]) => ({
      id,
      name: c.name,
      stream: c.stream,
      connected: c.pc.connectionState === 'connected',
      hasVideo: c.stream.getVideoTracks().length > 0,
      hasAudio: c.stream.getAudioTracks().length > 0,
    }));
  }
}

window.MeetingSession = MeetingSession;

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { MeetingSession };
}
