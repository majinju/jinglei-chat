'use strict';

/**
 * SFU 模式客户端会话（mediasoup-client）。
 *
 * 与 MeetingSession 暴露相同的接口（join/leave/toggleCamera/toggleMic/
 * remoteStreams/onMessage/onChange/onEvent），由 VoiceClient 统一驱动 UI。
 *
 * 每个参会者：
 *  - 一条 send transport：publish 麦克风与摄像头（MediaStreamTrack）
 *  - 一条 recv transport：consume 房间内其他人的 Producer
 * 收到 sfu-new-producer 广播后，按需为新的 Producer 建立 Consumer。
 */
class SfuClientSession {
  constructor(options = {}) {
    this.send = options.send ?? (() => {});
    this.onChange = options.onChange ?? (() => {});
    this.onEvent = options.onEvent ?? (() => {});
    this.roomId = null;
    this.joined = false;
    this.mode = 'sfu';
    this.localStream = null;
    this.device = null;
    this.sendTransport = null;
    this.recvTransport = null;
    this.producers = new Map(); // source → Producer
    this.consumers = new Map(); // producerId → { consumer, peerId, mediaKind, source }
    /** @type {Map<string, object>} peerId → { name, stream, hasVideo } */
    this.peers = new Map();
    this.pendingRequests = new Map(); // 通过 data.rid 匹配应答
    this.requestSeq = 0;
    this.roomJoinedResolve = null;
    this.roomJoinedReject = null;
    this.roomJoinedPromise = new Promise((resolve, reject) => {
      this.roomJoinedResolve = resolve;
      this.roomJoinedReject = reject;
    });
  }

  /** 发 SFU 信令并等待 reply（通过 room-signal 的 sfu-* 消息） */
  _request(data) {
    const rid = `r${++this.requestSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(rid);
        reject(new Error(`SFU 请求超时：${data.kind}`));
      }, 15000);
      this.pendingRequests.set(rid, {
        resolve: (payload) => { clearTimeout(timer); resolve(payload); },
        reject,
      });
      this.send({ type: 'room-signal', data: { ...data, rid } });
    });
  }

  async join(roomId, { video = false, audio = true, name = '' } = {}) {
    this.audioEnabled = audio !== false;
    if (!window.mediasoupClient) {
      this.onEvent({ kind: 'error', message: 'SFU 客户端库未加载' });
      return false;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      this.onEvent({ kind: 'error', message: '当前环境不支持媒体采集' });
      return false;
    }
    this.roomId = roomId;
    this.name = name;
    try {
      // 0. 先加入房间（服务端要求 room-signal 的 sfu-* 必须在房间上下文内）
      this.send({ type: 'room-join', roomId, mode: 'sfu', video, name });

      // 1. 采集本地媒体
      try {
        this.localStream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          video: video ? { width: { ideal: 1280 }, height: { ideal: 720 } } : false,
        });
        for (const track of this.localStream.getAudioTracks()) track.enabled = this.audioEnabled;
      } catch (err) {
        if (!video) throw err;
        this.localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        for (const track of this.localStream.getAudioTracks()) track.enabled = this.audioEnabled;
        video = false;
        this.onEvent({ kind: 'warn', message: '摄像头不可用，已降级为语音会议' });
      }
      this.videoEnabled = video;

      // 2. 等房间加入确认，再与 SFU 协商（保证服务端已有 roomId 上下文）
      await this.roomJoinedPromise;
      const joined = await this._request({ kind: 'sfu-join' });
      this.device = new window.mediasoupClient.Device();
      await this.device.load({ routerRtpCapabilities: joined.rtpCapabilities });

      // 3. 建立发送与接收 transport
      const sendData = await this._request({ kind: 'sfu-create-transport', direction: 'send' });
      this.sendTransport = this.device.createSendTransport(sendData);
      this._bindTransport(this.sendTransport, 'send');

      const recvData = await this._request({ kind: 'sfu-create-transport', direction: 'recv' });
      this.recvTransport = this.device.createRecvTransport(recvData);
      this._bindTransport(this.recvTransport, 'recv');

      // 4. 发布本地轨
      for (const track of this.localStream.getAudioTracks()) {
        await this._produce(track, 'audio', 'mic');
      }
      if (video) {
        for (const track of this.localStream.getVideoTracks()) {
          await this._produce(track, 'video', 'camera');
        }
      }

      // 5. 订阅房间内已有的流
      await this._subscribeAll();
      this.joined = true;
      this.onChange();
      return true;
    } catch (err) {
      this.onEvent({ kind: 'error', message: `加入 SFU 会议失败：${err.message}` });
      this.leave();
      return false;
    }
  }

  _bindTransport(transport, direction) {
    transport.on('connect', async ({ dtlsParameters }, callback, errback) => {
      try {
        await this._request({ kind: 'sfu-connect-transport', direction, dtlsParameters });
        callback();
      } catch (err) { errback(err); }
    });
    if (direction === 'send') {
      transport.on('produce', async ({ kind: mediaKind, rtpParameters, appData }, callback, errback) => {
        try {
          // 服务端从顶层 data.source 读取来源（appData 仅用于本地），
          // 必须显式带上，否则屏幕共享会被当成普通 camera 流，对端无法识别。
          const result = await this._request({
            kind: 'sfu-produce', mediaKind, source: appData?.source, rtpParameters, appData,
          });
          callback({ id: result.id });
        } catch (err) { errback(err); }
      });
    }
    transport.on('connectionstatechange', (state) => {
      if (state === 'failed') this.onEvent({ kind: 'warn', message: `SFU ${direction} 连接失败，可切换为 Mesh 模式` });
    });
  }

  async _produce(track, kind, source) {
    const producer = await this.sendTransport.produce({
      track,
      appData: { mediaKind: kind, source },
    });
    this.producers.set(source, producer);
  }

  async _subscribeAll() {
    if (!this.recvTransport || !this.device) return;
    const result = await this._request({
      kind: 'sfu-consumers', rtpCapabilities: this.device.rtpCapabilities,
    });
    for (const info of result.consumers ?? []) await this._createConsumer(info);
    this.onChange();
  }

  async _createConsumer(info) {
    if (this.consumers.has(info.producerId)) return;
    const consumer = await this.recvTransport.consume({
      id: info.id,
      producerId: info.producerId,
      kind: info.kind,
      rtpParameters: info.rtpParameters,
    });
    let peer = this.peers.get(info.peerId);
    if (!peer) {
      peer = { name: info.peerId, stream: new MediaStream() };
      this.peers.set(info.peerId, peer);
    }
    peer.stream.addTrack(consumer.track);
    this.consumers.set(info.producerId, { consumer, peerId: info.peerId, mediaKind: info.mediaKind, source: info.source });
  }

  leave() {
    if (this.roomId) this.send({ type: 'room-leave' });
    for (const producer of this.producers.values()) if (!producer.closed) producer.close();
    for (const entry of this.consumers.values()) if (!entry.consumer.closed) entry.consumer.close();
    try { this.sendTransport?.close(); } catch { /* 忽略 */ }
    try { this.recvTransport?.close(); } catch { /* 忽略 */ }
    for (const track of this.localStream?.getTracks() ?? []) track.stop();
    this.producers.clear();
    this.consumers.clear();
    this.peers.clear();
    this.localStream = null;
    this.roomId = null;
    this.joined = false;
    this.onChange();
  }

  /** P7：默认无视频轨，首次开启时按需采集并发布 camera producer */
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
        if (this.sendTransport && !this.producers.has('camera')) {
          await this._produce(track, 'video', 'camera');
        }
        this.onChange();
        return true;
      } catch (err) {
        this.onEvent({ kind: 'error', message: `摄像头开启失败：${err.message}` });
        return null;
      }
    }
    // P10：用 producer.pause/resume 代替 track.enabled=false，避免手机端停在冻结帧
    const next = !this.videoEnabled;
    for (const t of this.localStream.getVideoTracks()) t.enabled = true;
    const producer = this.producers.get('camera');
    if (producer && !producer.closed) {
      if (next) producer.resume();
      else producer.pause();
    }
    this.videoEnabled = next;
    return next;
  }

  /** 帧停滞时恢复 producer；接收端冻结则 resume consumer */
  async refreshTrack(track) {
    for (const producer of this.producers.values()) {
      if (producer.track?.id === track.id) {
        try { await producer.replaceTrack(track); producer.resume(); } catch { /* 忽略 */ }
        return;
      }
    }
    for (const entry of this.consumers.values()) {
      if (entry.consumer.track?.id === track.id) {
        try { entry.consumer.resume(); } catch { /* 忽略 */ }
      }
    }
  }

  toggleMic() {
    const track = this.localStream?.getAudioTracks()[0];
    if (!track) return null;
    const next = !track.enabled;
    track.enabled = next;
    return next;
  }

  /** 屏幕共享画面：找到指定共享者 screen source 的 consumer 轨道，包成独立 MediaStream 供共享 tile 渲染 */
  getScreenStream(sharerId) {
    for (const entry of this.consumers.values()) {
      if (entry.peerId === sharerId
        && entry.source === 'screen'
        && !entry.consumer.closed
        && entry.consumer.track) {
        return new MediaStream([entry.consumer.track]);
      }
    }
    return null;
  }

  async startScreenShare() {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      this.onEvent({ kind: 'error', message: '当前浏览器不支持屏幕共享' });
      return false;
    }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      const track = stream.getVideoTracks()[0];
      this.screenStream = stream;
      const existing = this.producers.get('screen');
      if (existing) { existing.replaceTrack(track); }
      else {
        await this._produce(track, 'video', 'screen');
      }
      track.onended = () => {
        // 只上报事件，由 app.js 的 _stopScreenShare 统一停轨/清状态/广播，避免双重调用
        this.onEvent({ kind: 'screen-share-stopped', source: 'screen' });
      };
      this.onEvent({ kind: 'info', message: '已开始共享屏幕' });
      return true;
    } catch (err) {
      if (err.name !== 'NotAllowedError') this.onEvent({ kind: 'error', message: `屏幕共享失败：${err.message}` });
      return false;
    }
  }

  async stopScreenShare() {
    if (!this.screenStream) return;
    const producer = this.producers.get('screen');
    if (producer) {
      producer.close();
      this.producers.delete('screen');
      this.send({ type: 'room-signal', data: { kind: 'sfu-close-producers', sources: ['screen'] } });
    }
    for (const track of this.screenStream.getTracks()) track.stop();
    this.screenStream = null;
    this.onChange();
    this.onEvent({ kind: 'info', message: '已停止共享屏幕' });
  }

  /** 处理服务端下发的 room-signal（SFU 应答与事件） */
  onMessage(msg) {
    if (msg.type === 'room-joined') {
      this.joined = false; // 媒体层尚未就绪，等 SFU 协商完成才置 true
      this.roomJoinedResolve?.();
      return true;
    }
    // 服务端权威入会校验拒绝：让 join() 等待的 Promise 失败，避免永久挂起。
    if (msg.type === 'room-join-denied') {
      this.roomJoinedReject?.(new Error(msg.reason || '无法加入该会议'));
      return true;
    }
    // 成员离会（顶层 type）：转发为 peer-left 事件，让上层清理共享者状态与共享 tile
    if (msg.type === 'room-peer-left') {
      this.onEvent({ kind: 'peer-left', id: msg.id });
      return true;
    }
    if (msg.type !== 'room-signal' || !msg.data) return false;
    const data = msg.data;
    // 应答：按 rid 匹配
    if (data.rid && this.pendingRequests.has(data.rid)) {
      const request = this.pendingRequests.get(data.rid);
      this.pendingRequests.delete(data.rid);
      if (data.kind === 'sfu-error') request.reject(new Error(data.message || 'SFU 错误'));
      else request.resolve(data);
      return true;
    }
    // 事件广播
    switch (data.kind) {
      case 'sfu-new-producer':
        this._subscribeAll().catch((err) => console.warn('[SFU] 订阅新流失败', err));
        break;
      case 'sfu-producer-closed': {
        for (const [producerId, entry] of [...this.consumers]) {
          if (entry.peerId === data.peerId && entry.source === data.source) {
            entry.consumer.close();
            this.consumers.delete(producerId);
            this._rebuildPeerStreams();
          }
        }
        this.onChange();
        break;
      }
      case 'room-peer-joined':
        this.onEvent({ kind: 'peer-joined', id: data.id, name: data.name });
        break;
      default:
        return false;
    }
    return true;
  }

  _rebuildPeerStreams() {
    for (const peer of this.peers.values()) peer.stream = new MediaStream();
    for (const entry of this.consumers.values()) {
      const peer = this.peers.get(entry.peerId);
      if (peer) peer.stream.addTrack(entry.consumer.track);
    }
  }

  remoteStreams() {
    return [...this.peers.entries()].map(([id, peer]) => ({
      id, name: peer.name, stream: peer.stream, connected: true,
      hasVideo: peer.stream.getVideoTracks().length > 0,
      hasAudio: peer.stream.getAudioTracks().length > 0,
    }));
  }
}

// 经典 script 中顶层 class 不会自动成为 window 属性，显式导出供 app.js 使用
window.SfuClientSession = SfuClientSession;

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { SfuClientSession };
}
