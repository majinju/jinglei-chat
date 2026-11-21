/**
 * 会议媒体引擎 —— Mesh（react-native-webrtc + Perfect Negotiation）与
 * SFU（mediasoup-client ReactNative106 handler）双模式统一封装。
 *
 * 与 MeetingRoom 只通过 send/handleMessage/onEvent/onChange 交互，
 * 不直接依赖全局 store 或 UI，便于单测与复用。
 */
import { PermissionsAndroid, Platform } from 'react-native';
import {
  mediaDevices,
  MediaStream,
  MediaStreamTrack,
  RTCPeerConnection,
  registerGlobals,
} from 'react-native-webrtc';
import { Device } from 'mediasoup-client';

type SendTransport = ReturnType<Device['createSendTransport']>;
type RecvTransport = ReturnType<Device['createRecvTransport']>;
type Producer = Awaited<ReturnType<SendTransport['produce']>>;
type Consumer = Awaited<ReturnType<RecvTransport['consume']>>;

export type MeetingMode = 'mesh' | 'sfu';
export type TrackSource = 'camera' | 'screen';

export interface MeetingMediaEvent {
  kind: string;
  message?: string;
  id?: string;
  name?: string;
  mode?: MeetingMode;
  [key: string]: any;
}

export interface RemoteStream {
  /** mesh: peerId；sfu: `${peerId}:${source}` */
  id: string;
  peerId: string;
  name: string;
  stream: MediaStream;
  connected: boolean;
  hasVideo: boolean;
  hasAudio: boolean;
  source: TrackSource;
}

export interface MeetingMediaOptions {
  mode: MeetingMode;
  roomId: string;
  name: string;
  video: boolean;
  iceServers?: any[];
  send: (message: any) => boolean;
  onEvent: (event: MeetingMediaEvent) => void;
  onChange: () => void;
}

interface MeshConnection {
  id: string;
  name: string;
  pc: RTCPeerConnection;
  polite: boolean;
  makingOffer: boolean;
  ignoreOffer: boolean;
  settingRemoteAnswer: boolean;
  stream: MediaStream;
  queuedIce: any[];
  videoSender: any | null;
}

interface PeerRecord {
  name: string;
  camera: MediaStream;
  screen: MediaStream | null;
}

interface PendingSfuRequest {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_ICE_SERVERS = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun.miwifi.com:3478'] },
];

/** 与 Web 端一致：仅 polite 方（编号较小）主动发 offer，从根源避免 glare */
function isPolite(selfId: string | null, remoteId: string): boolean {
  return selfId !== null && selfId < remoteId;
}

async function requestPermissions(wantVideo: boolean): Promise<{ audio: boolean; camera: boolean }> {
  if (Platform.OS !== 'android') return { audio: true, camera: true };
  const audio = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO, {
    title: '麦克风权限',
    message: '会议需要使用麦克风进行语音交流，请允许访问。',
    buttonPositive: '允许',
    buttonNegative: '拒绝',
  });
  if (audio !== PermissionsAndroid.RESULTS.GRANTED) return { audio: false, camera: false };
  if (!wantVideo) return { audio: true, camera: false };
  const camera = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.CAMERA, {
    title: '摄像头权限',
    message: '会议需要使用摄像头；拒绝后将以纯语音方式继续。',
    buttonPositive: '允许',
    buttonNegative: '拒绝',
  });
  return { audio: true, camera: camera === PermissionsAndroid.RESULTS.GRANTED };
}

export class MeetingMedia {
  readonly mode: MeetingMode;
  readonly roomId: string;

  private readonly roomName: string;
  private readonly opts: MeetingMediaOptions;
  private readonly iceServers: any[];

  private selfId: string | null = null;
  private joined = false;
  private disposed = false;
  private videoEnabled: boolean;

  private localStream: MediaStream | null = null;
  private screenStream: MediaStream | null = null;

  private connections = new Map<string, MeshConnection>();
  private peers = new Map<string, PeerRecord>();
  private peerNames = new Map<string, string>();

  private device: Device | null = null;
  private sendTransport: SendTransport | null = null;
  private recvTransport: RecvTransport | null = null;
  private producers = new Map<TrackSource | 'mic', Producer>();
  private consumers = new Map<string, { consumer: Consumer; peerId: string; source: TrackSource }>();
  private pendingRequests = new Map<string, PendingSfuRequest>();
  private requestSeq = 0;

  private roomJoinedResolve: (() => void) | null = null;
  private roomJoinedPromise: Promise<void>;

  constructor(opts: MeetingMediaOptions) {
    this.opts = opts;
    this.mode = opts.mode;
    this.roomId = opts.roomId;
    this.roomName = opts.name;
    this.videoEnabled = opts.video;
    this.iceServers = opts.iceServers?.length ? opts.iceServers : DEFAULT_ICE_SERVERS;
    this.roomJoinedPromise = new Promise<void>((resolve) => { this.roomJoinedResolve = resolve; });
  }

  /** 统一信令出口：保持与 Web 端一致的 send(message) 调用形式 */
  private send(message: any): boolean {
    return this.opts.send(message);
  }

  // ---------------- 生命周期 ----------------

  async join(): Promise<boolean> {
    const permission = await requestPermissions(this.videoEnabled);
    if (!permission.audio) {
      this.opts.onEvent({ kind: 'error', message: '未获得麦克风权限，无法加入会议' });
      return false;
    }
    if (this.videoEnabled && !permission.camera) {
      this.videoEnabled = false;
      this.opts.onEvent({ kind: 'warn', message: '未获得摄像头权限，已降级为语音会议' });
    }

    const wantVideo = this.videoEnabled;
    try {
      this.localStream = await mediaDevices.getUserMedia({
        audio: true,
        video: wantVideo ? { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' } : false,
      });
    } catch (err: any) {
      if (!wantVideo) {
        this.opts.onEvent({ kind: 'error', message: `无法使用麦克风：${err?.message || err}` });
        return false;
      }
      try {
        this.localStream = await mediaDevices.getUserMedia({ audio: true, video: false });
        this.videoEnabled = false;
        this.opts.onEvent({ kind: 'warn', message: '摄像头不可用，已降级为语音会议' });
      } catch (err2: any) {
        this.opts.onEvent({ kind: 'error', message: `无法采集音视频：${err2?.message || err2}` });
        return false;
      }
    }
    for (const track of this.localStream.getAudioTracks()) track.enabled = true;
    this.opts.onChange();

    // 服务端要求 sfu-* 信令必须在房间上下文内，先入房间再协商
    this.send({ type: 'room-join', roomId: this.roomId, mode: this.mode, video: this.videoEnabled, name: this.roomName });

    if (this.mode === 'sfu') {
      try {
        let joinTimer: ReturnType<typeof setTimeout> | null = null;
        try {
          await Promise.race([
            this.roomJoinedPromise,
            new Promise<void>((_, reject) => {
              joinTimer = setTimeout(() => reject(new Error('入会确认超时')), 12000);
            }),
          ]);
        } finally {
          if (joinTimer) clearTimeout(joinTimer);
        }
        if (this.disposed) return false;
        await this.initSfu();
        this.joined = true;
        this.opts.onChange();
      } catch (err: any) {
        this.opts.onEvent({ kind: 'error', message: `加入 SFU 会议失败：${err?.message || err}` });
        this.leave(true);
        return false;
      }
    }
    return true;
  }

  leave(notify = true): void {
    if (this.disposed) return;
    this.disposed = true;
    if (notify && this.roomId) this.send({ type: 'room-leave' });

    for (const connection of this.connections.values()) {
      try { connection.pc.close(); } catch { /* 已关闭 */ }
    }
    this.connections.clear();

    for (const producer of this.producers.values()) {
      if (!producer.closed) { try { producer.close(); } catch { /* 已关闭 */ } }
    }
    for (const entry of this.consumers.values()) {
      if (!entry.consumer.closed) { try { entry.consumer.close(); } catch { /* 已关闭 */ } }
    }
    this.producers.clear();
    this.consumers.clear();
    try { this.sendTransport?.close(); } catch { /* 已关闭 */ }
    try { this.recvTransport?.close(); } catch { /* 已关闭 */ }
    this.sendTransport = null;
    this.recvTransport = null;
    this.device = null;

    for (const track of this.localStream?.getTracks() ?? []) { try { track.stop(); } catch { /* 已停止 */ } }
    for (const track of this.screenStream?.getTracks() ?? []) { try { track.stop(); } catch { /* 已停止 */ } }
    this.localStream = null;
    this.screenStream = null;

    for (const req of this.pendingRequests.values()) clearTimeout(req.timer);
    this.pendingRequests.clear();
    this.roomJoinedResolve?.();
    this.roomJoinedResolve = null;
    this.peers.clear();
    this.joined = false;
    this.opts.onChange();
  }

  get isJoined(): boolean { return this.joined; }
  get self(): string | null { return this.selfId; }
  get isCameraOn(): boolean { return this.videoEnabled; }
  get isScreenSharing(): boolean { return !!this.screenStream; }
  getLocalStream(): MediaStream | null { return this.localStream; }

  remoteStreams(): RemoteStream[] {
    if (this.mode === 'mesh') {
      return [...this.connections.entries()].map(([id, connection]) => ({
        id,
        peerId: id,
        name: connection.name || id,
        stream: connection.stream,
        connected: connection.pc.connectionState === 'connected',
        hasVideo: connection.stream.getVideoTracks().length > 0,
        hasAudio: connection.stream.getAudioTracks().length > 0,
        source: 'camera' as TrackSource,
      }));
    }
    const out: RemoteStream[] = [];
    for (const [peerId, peer] of this.peers) {
      const name = peer.name || this.peerNames.get(peerId) || peerId;
      if (peer.camera.getTracks().length) {
        out.push({
          id: `${peerId}:camera`, peerId, name, stream: peer.camera, connected: true,
          hasVideo: peer.camera.getVideoTracks().length > 0,
          hasAudio: peer.camera.getAudioTracks().length > 0, source: 'camera',
        });
      }
      if (peer.screen?.getTracks().length) {
        out.push({
          id: `${peerId}:screen`, peerId, name: `${name} 的共享`, stream: peer.screen, connected: true,
          hasVideo: peer.screen.getVideoTracks().length > 0, hasAudio: false, source: 'screen',
        });
      }
    }
    return out;
  }

  // ---------------- 信令入口 ----------------

  /** 返回 true 表示该消息已被媒体层消费 */
  handleMessage(msg: any): boolean {
    if (this.disposed || !msg) return false;
    switch (msg.type) {
      case 'room-joined': {
        this.selfId = msg.selfId ?? null;
        this.joined = this.mode === 'mesh';
        for (const peer of msg.peers ?? []) {
          if (peer?.id) this.peerNames.set(String(peer.id), String(peer.name || peer.id));
        }
        if (this.mode === 'mesh') {
          for (const peer of msg.peers ?? []) {
            if (peer?.id) this.getOrCreate(String(peer.id), String(peer.name || peer.id));
          }
          this.opts.onEvent({ kind: 'joined', roomId: msg.roomId, mode: msg.mode, peers: msg.peers ?? [] });
        }
        this.roomJoinedResolve?.();
        this.roomJoinedResolve = null;
        this.opts.onChange();
        return true;
      }
      case 'room-peer-joined': {
        const id = String(msg.id ?? '');
        if (!id) return true;
        this.peerNames.set(id, String(msg.name || id));
        if (this.mode === 'mesh') {
          const connection = this.getOrCreate(id, this.peerNames.get(id) || id);
          if (connection.polite) {
            void this.sendOffer(connection);
          }
        }
        this.opts.onEvent({ kind: 'peer-joined', id, name: msg.name });
        this.opts.onChange();
        return true;
      }
      case 'room-peer-left': {
        const id = String(msg.id ?? '');
        this.peerNames.delete(id);
        if (this.mode === 'mesh') {
          this.removeConnection(id);
        } else {
          this.peers.delete(id);
          for (const [producerId, entry] of [...this.consumers]) {
            if (entry.peerId === id) {
              try { entry.consumer.close(); } catch { /* 已关闭 */ }
              this.consumers.delete(producerId);
            }
          }
          this.rebuildPeerStreams();
        }
        this.opts.onEvent({ kind: 'peer-left', id });
        this.opts.onChange();
        return true;
      }
      case 'room-left':
        this.leave(false);
        return true;
      case 'room-mode-changed':
        this.opts.onEvent({ kind: 'mode-changed', mode: msg.mode, by: msg.by });
        return true;
      case 'offer':
        if (this.mode !== 'mesh') return false;
        void this.handleOffer(String(msg.from ?? ''), msg.sdp);
        return true;
      case 'answer':
        if (this.mode !== 'mesh') return false;
        void this.handleAnswer(String(msg.from ?? ''), msg.sdp);
        return true;
      case 'ice':
        if (this.mode !== 'mesh') return false;
        void this.handleIce(String(msg.from ?? ''), msg.candidate);
        return true;
      case 'room-signal': {
        const data = msg.data;
        if (!data || typeof data.kind !== 'string') return false;
        if (this.mode === 'sfu') {
          if (data.rid && this.pendingRequests.has(data.rid)) {
            const request = this.pendingRequests.get(data.rid)!;
            this.pendingRequests.delete(data.rid);
            clearTimeout(request.timer);
            if (data.kind === 'sfu-error') request.reject(new Error(data.message || 'SFU 错误'));
            else request.resolve(data);
            return true;
          }
          switch (data.kind) {
            case 'sfu-new-producer':
              void this.subscribeAll().catch((err: any) =>
                this.opts.onEvent({ kind: 'warn', message: `订阅新流失败：${err?.message || err}` }));
              return true;
            case 'sfu-producer-closed': {
              const peerId = String(data.peerId || '');
              for (const [producerId, entry] of [...this.consumers]) {
                if (entry.peerId === peerId && entry.source === (data.source || entry.source)) {
                  try { entry.consumer.close(); } catch { /* 已关闭 */ }
                  this.consumers.delete(producerId);
                }
              }
              this.rebuildPeerStreams();
              this.opts.onChange();
              return true;
            }
            case 'room-peer-joined':
              this.peerNames.set(String(data.id || ''), String(data.name || data.id || ''));
              return true;
            default:
              return false;
          }
        }
        return false;
      }
      default:
        return false;
    }
  }

  // ---------------- 本地轨开关 ----------------

  toggleMic(): boolean | null {
    const tracks = this.localStream?.getAudioTracks() ?? [];
    if (!tracks.length) return null;
    const next = !tracks[0].enabled;
    for (const track of tracks) track.enabled = next;
    return next;
  }

  async toggleCamera(): Promise<boolean | null> {
    if (!this.localStream) return null;
    let track = this.localStream.getVideoTracks()[0];
    if (!track) {
      try {
        const stream = await mediaDevices.getUserMedia({
          video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' },
        });
        track = stream.getVideoTracks()[0];
        if (!track) return null;
        this.localStream.addTrack(track);
        this.videoEnabled = true;
        if (this.mode === 'mesh') {
          for (const connection of this.connections.values()) {
            const sender = this.videoSender(connection);
            if (sender) {
              connection.videoSender = sender;
              try { await sender.replaceTrack(track); } catch { /* 瞬时失败忽略 */ }
              if (connection.pc.signalingState === 'stable') await this.renegotiate(connection);
            } else {
              connection.videoSender = connection.pc.addTrack(track, this.localStream);
            }
          }
        } else if (this.sendTransport && !this.producers.has('camera')) {
          await this.produce(track, 'video', 'camera');
        }
        this.opts.onChange();
        return true;
      } catch (err: any) {
        this.opts.onEvent({ kind: 'error', message: `摄像头开启失败：${err?.message || err}` });
        return null;
      }
    }
    const next = !this.videoEnabled;
    // 不使用 enabled=false（手机端会停在最后一帧），改用 replaceTrack / producer.pause
    for (const t of this.localStream.getVideoTracks()) t.enabled = true;
    if (this.mode === 'mesh') {
      for (const connection of this.connections.values()) {
        const sender = this.videoSender(connection);
        if (!sender) continue;
        connection.videoSender = sender;
        try { await sender.replaceTrack(next ? track : null); } catch { /* 瞬时失败忽略 */ }
      }
    } else {
      const producer = this.producers.get('camera');
      if (producer && !producer.closed) {
        if (next) producer.resume(); else producer.pause();
      }
    }
    this.videoEnabled = next;
    this.opts.onChange();
    return next;
  }

  async startScreenShare(): Promise<boolean> {
    const api = mediaDevices as any;
    if (typeof api.getDisplayMedia !== 'function') {
      this.opts.onEvent({
        kind: 'error',
        message: '当前设备不支持屏幕共享：react-native-webrtc 未提供 getDisplayMedia（需 Android 14+ 屏幕捕获能力或 iOS 录屏扩展）。',
      });
      return false;
    }
    try {
      const stream = await api.getDisplayMedia({ video: true, android: { createConfigForDefaultDisplay: true } });
      const track = stream.getVideoTracks()[0];
      if (!track) throw new Error('未获取到屏幕画面轨');
      this.screenStream = stream;
      if (this.mode === 'mesh') {
        for (const connection of this.connections.values()) {
          const sender = this.videoSender(connection);
          if (sender) {
            connection.videoSender = sender;
            try { await sender.replaceTrack(track); } catch { /* 瞬时失败忽略 */ }
            if (connection.pc.signalingState === 'stable') await this.renegotiate(connection);
          } else {
            connection.videoSender = connection.pc.addTrack(track, stream);
          }
        }
      } else if (this.sendTransport) {
        const producer = this.producers.get('screen');
        if (producer && !producer.closed) await producer.replaceTrack({ track: track as any });
        else await this.produce(track, 'video', 'screen');
      }
      track.onended = () => this.opts.onEvent({ kind: 'screen-share-stopped' });
      this.opts.onEvent({ kind: 'info', message: '已开始共享屏幕' });
      this.opts.onChange();
      return true;
    } catch (err: any) {
      this.opts.onEvent({ kind: 'error', message: `屏幕共享失败：${err?.message || err}` });
      return false;
    }
  }

  async stopScreenShare(): Promise<void> {
    if (!this.screenStream) return;
    const cameraTrack = this.localStream?.getVideoTracks()[0] ?? null;
    if (this.mode === 'mesh') {
      for (const connection of this.connections.values()) {
        const sender = this.videoSender(connection);
        if (!sender) continue;
        connection.videoSender = sender;
        try { await sender.replaceTrack(cameraTrack && this.videoEnabled ? cameraTrack : null); } catch { /* 忽略 */ }
      }
    } else {
      const producer = this.producers.get('screen');
      if (producer && !producer.closed) producer.close();
      this.producers.delete('screen');
      this.send({ type: 'room-signal', data: { kind: 'sfu-close-producers', sources: ['screen'] } });
    }
    for (const track of this.screenStream.getTracks()) { try { track.stop(); } catch { /* 已停止 */ } }
    this.screenStream = null;
    this.opts.onEvent({ kind: 'info', message: '已停止共享屏幕' });
    this.opts.onChange();
  }

  // ---------------- Mesh / Perfect Negotiation ----------------

  private videoSender(connection: MeshConnection): any | null {
    return connection.videoSender
      || connection.pc.getSenders().find((sender) => (sender as any).track?.kind === 'video')
      || null;
  }

  private getOrCreate(remoteId: string, name = ''): MeshConnection {
    const existing = this.connections.get(remoteId);
    if (existing) return existing;

    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const connection: MeshConnection = {
      id: remoteId,
      name,
      pc,
      polite: isPolite(this.selfId, remoteId),
      makingOffer: false,
      ignoreOffer: false,
      settingRemoteAnswer: false,
      stream: new MediaStream(),
      queuedIce: [],
      videoSender: null,
    };
    this.connections.set(remoteId, connection);

    let hasVideoSender = false;
    for (const track of this.localStream?.getTracks() ?? []) {
      const sender = pc.addTrack(track, this.localStream!);
      if (track.kind === 'video') {
        hasVideoSender = true;
        connection.videoSender = sender;
      }
    }
    // 预建 sendrecv transceiver：入会无视频时也能用 replaceTrack 开摄像头/共享，无需重协商
    if (!hasVideoSender) {
      const transceiver = pc.addTransceiver('video', { direction: 'sendrecv' });
      connection.videoSender = (transceiver as any).sender;
    }

    pc.onnegotiationneeded = () => {
      if (!connection.polite || this.disposed) return;
      void this.sendOffer(connection);
    };
    pc.onicecandidate = ((event: any) => {
      const candidate = event?.candidate;
      if (!candidate || this.disposed) return;
      this.send({ type: 'ice', to: remoteId, candidate: candidate.toJSON ? candidate.toJSON() : candidate });
    }) as any;
    pc.ontrack = ((event: any) => {
      const track = event.track as MediaStreamTrack;
      if (!track) return;
      if (track.kind === 'video') {
        for (const old of connection.stream.getVideoTracks()) {
          if (old.id !== track.id) connection.stream.removeTrack(old);
        }
      }
      if (!connection.stream.getTracks().some((t) => t.id === track.id)) {
        connection.stream.addTrack(track);
      }
      this.opts.onChange();
    }) as any;
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') this.opts.onEvent({ kind: 'peer-connected', id: remoteId });
      if (pc.connectionState === 'failed') this.opts.onEvent({ kind: 'peer-failed', id: remoteId });
      this.opts.onChange();
    };
    return connection;
  }

  private async sendOffer(connection: MeshConnection): Promise<void> {
    if (this.disposed) return;
    try {
      connection.makingOffer = true;
      await connection.pc.setLocalDescription();
      if (connection.pc.localDescription) {
        this.send({ type: 'offer', to: connection.id, sdp: connection.pc.localDescription });
      }
    } catch (err: any) {
      this.opts.onEvent({ kind: 'warn', message: `协商失败：${err?.message || err}` });
    } finally {
      connection.makingOffer = false;
    }
  }

  private async renegotiate(connection: MeshConnection): Promise<void> {
    if (connection.pc.signalingState !== 'stable') return;
    try {
      connection.makingOffer = true;
      await connection.pc.setLocalDescription();
      if (connection.pc.localDescription) {
        this.send({ type: 'offer', to: connection.id, sdp: connection.pc.localDescription });
      }
    } catch { /* 重协商失败由对端后续 offer 修复 */ }
    finally { connection.makingOffer = false; }
  }

  private async handleOffer(remoteId: string, sdp: any): Promise<void> {
    const connection = this.getOrCreate(remoteId, this.peerNames.get(remoteId) || remoteId);
    const pc = connection.pc;
    const ready = !connection.makingOffer
      && (pc.signalingState === 'stable' || connection.settingRemoteAnswer);
    connection.ignoreOffer = !ready && !connection.polite;
    if (connection.ignoreOffer) return;
    try {
      if (connection.polite && pc.signalingState === 'have-local-offer') {
        await pc.setLocalDescription({ type: 'rollback', sdp: '' });
      }
      connection.settingRemoteAnswer = sdp?.type === 'answer';
      await pc.setRemoteDescription(sdp);
      connection.settingRemoteAnswer = false;
      await this.flushIce(connection);
      await pc.setLocalDescription();
      if (pc.localDescription) this.send({ type: 'answer', to: remoteId, sdp: pc.localDescription });
    } catch (err: any) {
      connection.ignoreOffer = false;
      connection.settingRemoteAnswer = false;
      this.opts.onEvent({ kind: 'warn', message: `处理 offer 失败：${err?.message || err}` });
    }
  }

  private async handleAnswer(remoteId: string, sdp: any): Promise<void> {
    const connection = this.connections.get(remoteId);
    if (!connection) return;
    try {
      connection.settingRemoteAnswer = true;
      await connection.pc.setRemoteDescription(sdp);
      connection.settingRemoteAnswer = false;
      await this.flushIce(connection);
    } catch (err: any) {
      connection.settingRemoteAnswer = false;
      this.opts.onEvent({ kind: 'warn', message: `处理 answer 失败：${err?.message || err}` });
    }
  }

  private async handleIce(remoteId: string, candidate: any): Promise<void> {
    const connection = this.connections.get(remoteId);
    if (!connection || !candidate) return;
    if (!connection.pc.remoteDescription) {
      connection.queuedIce.push(candidate);
      return;
    }
    try {
      await connection.pc.addIceCandidate(candidate);
    } catch (err: any) {
      if (!connection.ignoreOffer) {
        this.opts.onEvent({ kind: 'warn', message: `ICE 添加失败：${err?.message || err}` });
      }
    }
  }

  private async flushIce(connection: MeshConnection): Promise<void> {
    const queued = connection.queuedIce;
    connection.queuedIce = [];
    for (const candidate of queued) {
      try { await connection.pc.addIceCandidate(candidate); } catch { /* 过期候选忽略 */ }
    }
  }

  private removeConnection(remoteId: string): void {
    const connection = this.connections.get(remoteId);
    if (!connection) return;
    try { connection.pc.close(); } catch { /* 已关闭 */ }
    this.connections.delete(remoteId);
  }

  // ---------------- SFU / mediasoup-client ----------------

  private request(data: any): Promise<any> {
    const rid = `r${++this.requestSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(rid);
        reject(new Error(`SFU 请求超时：${data.kind}`));
      }, 15000);
      this.pendingRequests.set(rid, {
        resolve: (payload) => { clearTimeout(timer); resolve(payload); },
        reject,
        timer,
      });
      this.send({ type: 'room-signal', data: { ...data, rid } });
    });
  }

  private async initSfu(): Promise<void> {
    const joined = await this.request({ kind: 'sfu-join' });
    registerGlobals();
    this.device = new Device({ handlerName: 'ReactNative106' });
    await this.device.load({ routerRtpCapabilities: joined.rtpCapabilities });

    const sendData = await this.request({ kind: 'sfu-create-transport', direction: 'send' });
    this.sendTransport = this.device.createSendTransport({ ...sendData, iceServers: this.iceServers } as any);
    this.bindTransport(this.sendTransport, 'send');

    const recvData = await this.request({ kind: 'sfu-create-transport', direction: 'recv' });
    this.recvTransport = this.device.createRecvTransport({ ...recvData, iceServers: this.iceServers } as any);
    this.bindTransport(this.recvTransport, 'recv');

    for (const track of this.localStream?.getAudioTracks() ?? []) {
      await this.produce(track, 'audio', 'mic');
    }
    if (this.videoEnabled) {
      for (const track of this.localStream?.getVideoTracks() ?? []) {
        await this.produce(track, 'video', 'camera');
      }
    }
    await this.subscribeAll();
  }

  private bindTransport(transport: SendTransport | RecvTransport, direction: 'send' | 'recv'): void {
    transport.on('connect', async (
      { dtlsParameters }: { dtlsParameters: any },
      callback: () => void,
      errback: (error: Error) => void,
    ) => {
      try {
        await this.request({ kind: 'sfu-connect-transport', direction, dtlsParameters });
        callback();
      } catch (err: any) { errback(err); }
    });
    if (direction === 'send') {
      (transport as SendTransport).on('produce', async (
        { kind, rtpParameters, appData }: { kind: 'audio' | 'video'; rtpParameters: any; appData: any },
        callback: ({ id }: { id: string }) => void,
        errback: (error: Error) => void,
      ) => {
        try {
          const result = await this.request({
            kind: 'sfu-produce',
            mediaKind: kind,
            source: (appData as any)?.source || 'camera',
            rtpParameters,
            appData,
          });
          callback({ id: result.id });
        } catch (err: any) { errback(err); }
      });
    }
    transport.on('connectionstatechange', (state: string) => {
      if (state === 'failed') {
        this.opts.onEvent({ kind: 'warn', message: `SFU ${direction} 连接失败，可尝试切换为 Mesh 模式` });
      }
    });
  }

  private async produce(track: MediaStreamTrack, kind: 'audio' | 'video', source: TrackSource | 'mic'): Promise<void> {
    if (!this.sendTransport) return;
    const producer = await this.sendTransport.produce({
      track: track as any,
      appData: { mediaKind: kind, source },
    });
    this.producers.set(source, producer);
  }

  private async subscribeAll(): Promise<void> {
    if (!this.recvTransport || !this.device || this.disposed) return;
    const result = await this.request({
      kind: 'sfu-consumers',
      rtpCapabilities: this.device.rtpCapabilities,
    });
    for (const info of result.consumers ?? []) await this.createConsumer(info);
    this.opts.onChange();
  }

  private async createConsumer(info: any): Promise<void> {
    if (!this.recvTransport || this.consumers.has(info.producerId)) return;
    const consumer = await this.recvTransport.consume({
      id: info.id,
      producerId: info.producerId,
      kind: info.kind as 'audio' | 'video',
      rtpParameters: info.rtpParameters,
    });
    const peerId = String(info.peerId || '');
    const source: TrackSource = info.source === 'screen' ? 'screen' : 'camera';
    let peer = this.peers.get(peerId);
    if (!peer) {
      peer = { name: this.peerNames.get(peerId) || peerId, camera: new MediaStream(), screen: null };
      this.peers.set(peerId, peer);
    }
    peer.name = this.peerNames.get(peerId) || peer.name;
    const track = consumer.track as unknown as MediaStreamTrack;
    if (source === 'screen') {
      if (!peer.screen) peer.screen = new MediaStream();
      peer.screen.addTrack(track);
    } else {
      peer.camera.addTrack(track);
    }
    this.consumers.set(info.producerId, { consumer, peerId, source });
  }

  private rebuildPeerStreams(): void {
    for (const peer of this.peers.values()) {
      peer.camera = new MediaStream();
      peer.screen = null;
    }
    for (const entry of this.consumers.values()) {
      const peer = this.peers.get(entry.peerId);
      if (!peer) continue;
      const track = entry.consumer.track as unknown as MediaStreamTrack;
      if (entry.source === 'screen') {
        if (!peer.screen) peer.screen = new MediaStream();
        peer.screen.addTrack(track);
      } else {
        peer.camera.addTrack(track);
      }
    }
  }
}

export default MeetingMedia;
