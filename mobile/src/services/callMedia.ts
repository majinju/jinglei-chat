/**
 * 1:1 通话媒体层 —— 基于 react-native-webrtc 封装权限、采集、PeerConnection、
 * offer/answer 协商与 ICE 候选队列。与信令解耦：仅通过回调把 SDP/ICE 交给调用方发送。
 * 协议与 Web 端 public/app.js 的 VoiceClient 对齐。
 */
import { PermissionsAndroid, Platform } from 'react-native';
import {
  mediaDevices,
  MediaStream,
  MediaStreamTrack,
  RTCPeerConnection,
  RTCSessionDescription,
  RTCAudioSession,
} from 'react-native-webrtc';

/** Web 端同款默认 STUN；welcome 下发 iceServers 时优先用下发的 */
const DEFAULT_ICE_SERVERS = [
  { urls: ['stun:stun.miwifi.com:3478', 'stun:stun.l.google.com:19302'] },
];

/** 兼容两种对端：移动端发 {type,sdp:string}，Web 端发 RTCSessionDescription 对象 */
function normalizeSdp(input: any): string {
  if (typeof input === 'string') return input;
  if (input && typeof input.sdp === 'string') return input.sdp;
  return '';
}

export class CallMediaError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'CallMediaError';
    this.code = code;
  }
}

export interface CallMediaCallbacks {
  /** 本端收集到 ICE 候选，交由调用方转发 */
  onIceCandidate: (candidate: any) => void;
  /** 远端媒体流就绪 */
  onRemoteStream: (stream: MediaStream, hasVideo: boolean) => void;
  /** 本地媒体流变化（采集完成 / 关闭） */
  onLocalStream: (stream: MediaStream | null, hasVideo: boolean) => void;
  /** 底层连接已建立 */
  onConnected: () => void;
  /** 连接断开（未到 failed 程度） */
  onDisconnected: () => void;
  /** 连接失败，需回滚通话 */
  onFailed: (message: string) => void;
  /** 摄像头不可用，已降级为语音 */
  onCameraFallback: (message: string) => void;
}

interface PermissionResult {
  audio: boolean;
  camera: boolean;
}

/**
 * Android 权限：麦克风为必需，摄像头可选（被拒时降级语音，不让整通电话失败）。
 * Android 13+ 的 POST_NOTIFICATIONS 与本通话无关，不申请。
 */
async function requestPermissions(wantVideo: boolean): Promise<PermissionResult> {
  if (Platform.OS !== 'android') return { audio: true, camera: true };

  const audio = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO, {
    title: '麦克风权限',
    message: '语音/视频通话需要使用麦克风，请允许访问。',
    buttonNeutral: '稍后再说',
    buttonNegative: '拒绝',
    buttonPositive: '允许',
  });
  if (audio !== PermissionsAndroid.RESULTS.GRANTED) {
    return { audio: false, camera: false };
  }
  if (!wantVideo) return { audio: true, camera: false };

  const camera = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.CAMERA, {
    title: '摄像头权限',
    message: '视频通话需要使用摄像头；拒绝后将以纯语音方式继续。',
    buttonNeutral: '稍后再说',
    buttonNegative: '拒绝',
    buttonPositive: '允许',
  });
  return { audio: true, camera: camera === PermissionsAndroid.RESULTS.GRANTED };
}

/** 免提能力探测：react-native-webrtc 某些平台/版本未提供该 API，未提供时调用方隐藏按钮 */
export function isSpeakerAvailable(): boolean {
  const api = RTCAudioSession as any;
  return typeof api?.setSpeakerphoneOn === 'function' || typeof api?.setSpeaker === 'function';
}

export class CallMedia {
  private pc: RTCPeerConnection | null = null;
  private localStream: MediaStream | null = null;
  private remoteStream: MediaStream | null = null;
  private iceQueue: any[] = [];
  private closed = false;
  private readonly iceServers: any[];
  private readonly cb: CallMediaCallbacks;

  constructor(iceServers: any[] | undefined, cb: CallMediaCallbacks) {
    this.iceServers = iceServers && iceServers.length ? iceServers : DEFAULT_ICE_SERVERS;
    this.cb = cb;
  }

  /** 创建 PeerConnection 并绑定候选/轨道/连接状态事件 */
  private createPeer(): RTCPeerConnection {
    if (this.pc && this.pc.connectionState !== 'closed') {
      try { this.pc.close(); } catch { /* 已关闭 */ }
    }
    // 注意：不在此处清空 iceQueue —— 远端候选可能早于本地 SDP 到达，
    // 这些候选需要保留到 setRemoteDescription 之后由 flushIce 落地。
    this.closed = false;

    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    this.pc = pc;

    pc.onicecandidate = ((event: any) => {
      if (event?.candidate && !this.closed) {
        this.cb.onIceCandidate(event.candidate.toJSON ? event.candidate.toJSON() : event.candidate);
      }
    }) as any;

    pc.ontrack = ((event: any) => {
      const track = event.track as MediaStreamTrack;
      if (!track) return;
      let stream: MediaStream | undefined = event.streams?.[0];
      if (!stream) {
        stream = new MediaStream();
        stream.addTrack(track);
      }
      this.remoteStream = stream;
      const hasVideo = !!stream.getVideoTracks().length || track.kind === 'video';
      this.cb.onRemoteStream(stream, hasVideo);
    }) as any;

    pc.onconnectionstatechange = (() => {
      const state = this.pc?.connectionState;
      if (this.closed) return;
      if (state === 'connected') {
        this.cb.onConnected();
      } else if (state === 'disconnected') {
        this.cb.onDisconnected();
      } else if (state === 'failed') {
        this.cb.onFailed('点对点连接失败，请确认双方网络（关闭 VPN / 同一 Wi-Fi）后重试');
      }
    }) as any;

    return pc;
  }

  /** 采集本地媒体并加入 PeerConnection；摄像头失败自动降级为纯语音 */
  private async ensureMedia(wantVideo: boolean): Promise<void> {
    const perm = await requestPermissions(wantVideo);
    if (!perm.audio) {
      throw new CallMediaError('mic-denied', '麦克风权限被拒绝，请在系统设置中允许后重试');
    }

    const videoConstraints = wantVideo && perm.camera
      ? { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' as const }
      : false;

    let stream: MediaStream;
    try {
      stream = await mediaDevices.getUserMedia({ audio: true, video: videoConstraints });
    } catch (err) {
      if (wantVideo && perm.camera) {
        // 摄像头被系统/设备拒绝：退回纯音频，不让整通呼叫失败
        stream = await mediaDevices.getUserMedia({ audio: true, video: false });
        this.cb.onCameraFallback('摄像头不可用，已降级为纯语音通话');
      } else {
        const denied = err && (err as any).name === 'NotAllowedError';
        throw new CallMediaError(
          'media-denied',
          denied ? '麦克风权限被拒绝，请在系统设置中允许后重试' : '无法启动麦克风，请稍后重试',
        );
      }
    }

    if (this.closed || !this.pc) {
      stream.getTracks().forEach((t) => t.stop());
      throw new CallMediaError('media-closed', '通话已结束');
    }

    this.localStream = stream;
    for (const track of stream.getTracks()) {
      this.pc.addTrack(track, stream);
    }
    this.cb.onLocalStream(stream, stream.getVideoTracks().length > 0);
  }

  /** 远端描述就绪后，把缓存的 ICE 候选依次落地 */
  private async flushIce(): Promise<void> {
    const queued = this.iceQueue;
    this.iceQueue = [];
    for (const candidate of queued) {
      try {
        await this.pc?.addIceCandidate(candidate);
      } catch {
        // 单个无效候选不影响整通通话，忽略即可
      }
    }
  }

  /** 呼叫方：建连 → 采集 → 生成 offer */
  async createOffer(wantVideo: boolean): Promise<{ type: string | null; sdp: string }> {
    const pc = this.createPeer();
    await this.ensureMedia(wantVideo);
    if (this.closed) throw new CallMediaError('media-closed', '通话已结束');
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const local = pc.localDescription;
    if (!local) throw new CallMediaError('offer-failed', '生成通话邀请失败');
    return { type: local.type, sdp: local.sdp };
  }

  /** 被叫方：收到 offer 后设置远端描述 → 采集 → 生成 answer */
  async acceptOffer(sdp: any, wantVideo: boolean): Promise<{ type: string | null; sdp: string }> {
    const remoteSdp = normalizeSdp(sdp);
    if (!remoteSdp) throw new CallMediaError('bad-sdp', '收到的通话邀请缺少 SDP');
    // 已处于稳定连接时收到 offer = 对端重协商，复用现有连接
    const renegotiation = !!(
      this.pc && this.pc.remoteDescription && this.pc.signalingState === 'stable'
    );
    const pc = renegotiation ? this.pc! : this.createPeer();
    this.pc = pc;

    await pc.setRemoteDescription(new RTCSessionDescription({ type: 'offer', sdp: remoteSdp }));
    await this.flushIce();

    const withVideo = remoteSdp.includes('m=video') || wantVideo;
    await this.ensureMedia(withVideo);
    if (this.closed) throw new CallMediaError('media-closed', '通话已结束');

    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    const local = pc.localDescription;
    if (!local) throw new CallMediaError('answer-failed', '生成通话应答失败');
    return { type: local.type, sdp: local.sdp };
  }

  /** 呼叫方收到 answer：设置远端描述并落地缓存候选 */
  async setAnswer(sdp: any): Promise<void> {
    const remoteSdp = normalizeSdp(sdp);
    if (!remoteSdp) throw new CallMediaError('bad-sdp', '收到的通话应答缺少 SDP');
    if (!this.pc) throw new CallMediaError('no-peer', '通话连接尚未建立');
    await this.pc.setRemoteDescription(new RTCSessionDescription({ type: 'answer', sdp: remoteSdp }));
    await this.flushIce();
  }

  /** 收到远端 ICE 候选：远端描述未就绪时先缓存 */
  async addRemoteCandidate(candidate: any): Promise<void> {
    if (!this.pc || !this.pc.remoteDescription) {
      this.iceQueue.push(candidate);
      return;
    }
    try {
      await this.pc.addIceCandidate(candidate);
    } catch {
      // 忽略无效候选
    }
  }

  setMuted(muted: boolean): void {
    this.localStream?.getAudioTracks().forEach((track) => { track.enabled = !muted; });
  }

  setCameraEnabled(enabled: boolean): void {
    this.localStream?.getVideoTracks().forEach((track) => { track.enabled = enabled; });
  }

  setSpeaker(on: boolean): boolean {
    const api = RTCAudioSession as any;
    if (typeof api?.setSpeakerphoneOn === 'function') {
      api.setSpeakerphoneOn(on);
      return true;
    }
    if (typeof api?.setSpeaker === 'function') {
      api.setSpeaker(on);
      return true;
    }
    return false;
  }

  /** 彻底关闭：停止所有轨道、关闭 PeerConnection、清空候选状态 */
  close(): void {
    this.closed = true;
    this.iceQueue = [];
    if (this.pc) {
      try { this.pc.close(); } catch { /* 已关闭 */ }
      this.pc = null;
    }
    if (this.localStream) {
      this.localStream.getTracks().forEach((track) => track.stop());
      this.localStream = null;
    }
    this.remoteStream = null;
    this.cb.onLocalStream(null, false);
  }
}
