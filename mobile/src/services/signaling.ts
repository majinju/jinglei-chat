/**
 * 信令服务 —— 与服务端 /ws 建立连接，负责鉴权、心跳、自动重连、消息收发。
 * 对齐现有协议：ws(s)://<host>/ws?k=<clientKey>
 * 一条 /ws 同时承载媒体信令（signaling.js）与业务消息（chat.js），按 type 分流。
 */
import { AppState, AppStateStatus, NativeEventSubscription } from 'react-native';
import { config } from '../config';
import { storage } from '../storage';
import { store } from '../store';

export type SignalHandler = (message: any) => void;
export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

interface PendingRequest {
  type: string;
  resolve: (msg: any) => void;
  timer: ReturnType<typeof setTimeout>;
}

class SignalingService {
  private ws: WebSocket | null = null;
  private statusListeners = new Set<(s: ConnectionStatus) => void>();
  private messageHandlers = new Set<SignalHandler>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private appStateSub: NativeEventSubscription | null = null;
  private clientKey: string | null = null;
  private _status: ConnectionStatus = 'disconnected';
  private manualClose = false;
  private pending = new Map<string, PendingRequest>();
  private reqSeq = 0;
  private wasInCall = false;
  /** welcome 下发的 ICE 服务器配置（供 WebRTC 建连使用） */
  private iceServers: any[] = [];
  /** 最近一次 call-friend 的视频意图（calling 消息不带该字段，需本地留存） */
  private lastOutgoingVideo = false;

  get status(): ConnectionStatus {
    return this._status;
  }

  /** 返回 welcome 下发的 iceServers；未下发时返回空数组，由调用方回退默认值 */
  getIceServers(): any[] {
    return this.iceServers;
  }

  /** 取出并清空最近一次主动呼叫的视频意图 */
  consumeOutgoingVideo(): boolean {
    const video = this.lastOutgoingVideo;
    this.lastOutgoingVideo = false;
    return video;
  }

  onStatus(listener: (s: ConnectionStatus) => void): () => void {
    this.statusListeners.add(listener);
    listener(this._status);
    return () => this.statusListeners.delete(listener);
  }

  onMessage(handler: SignalHandler): () => void {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }

  private setStatus(s: ConnectionStatus) {
    this._status = s;
    store.setConnected(s === 'connected');
    this.statusListeners.forEach((l) => l(s));
  }

  /** 一次性初始化：订阅前后台切换（只调用一次） */
  init() {
    if (this.appStateSub) return;
    this.appStateSub = AppState.addEventListener('change', (next: AppStateStatus) => {
      if (next === 'active') {
        this.send({ type: 'wake' });
        // 回前台若已断开则快速重连
        if (!this.ws || this.ws.readyState === WebSocket.CLOSED) this.scheduleReconnect(200);
      } else {
        this.send({ type: 'sleep' });
      }
    });
  }

  /**
   * 建立连接。服务端在 WS 握手阶段从 Cookie 解析 session 得到 userId，
   * 客户端不自报身份，所以必须在握手时带上 session Cookie。
   */
  async connect(): Promise<void> {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    this.init();
    this.manualClose = false;
    this.clientKey = await storage.getClientKey();
    const cookie = await storage.getCookie();
    const wsBase = await config.getWsBase();
    const url = `${wsBase}/ws?k=${encodeURIComponent(this.clientKey)}`;
    this.setStatus('connecting');

    const ws = new WebSocket(url, undefined, cookie ? { headers: { Cookie: cookie } } : undefined);
    this.ws = ws;

    ws.onopen = () => {
      this.setStatus('connected');
      this.startHeartbeat();
    };

    ws.onmessage = (event) => {
      let msg: any;
      try {
        msg = JSON.parse(event.data as string);
      } catch {
        return;
      }
      // pong 静默处理（心跳应答）
      if (msg.type === 'pong') return;
      // welcome：保存服务端下发的 ICE 配置 + 残留通话态自愈
      if (msg.type === 'welcome') {
        if (Array.isArray(msg.iceServers) && msg.iceServers.length) {
          this.iceServers = msg.iceServers;
        }
        const st = msg.callState || 'idle';
        if (st !== 'idle' && !this.wasInCall) {
          this.send({ type: 'reset-call' });
        }
      }
      // 请求-响应匹配（按 type 匹配最早的等待者）
      this.resolvePending(msg);
      // 先给全局 store，再给屏幕订阅者
      store.onServerMessage(msg);
      this.messageHandlers.forEach((h) => h(msg));
    };

    ws.onerror = () => {
      this.setStatus('error');
    };

    ws.onclose = () => {
      this.stopHeartbeat();
      if (this.ws === ws) this.ws = null;
      if (!this.manualClose) {
        this.setStatus('disconnected');
        this.scheduleReconnect();
      }
    };
  }

  private resolvePending(msg: any) {
    for (const [key, req] of this.pending.entries()) {
      if (req.type === msg.type) {
        clearTimeout(req.timer);
        this.pending.delete(key);
        req.resolve(msg);
        return;
      }
    }
  }

  /** 发送请求并等待指定 type 的响应（如 meeting-check-result） */
  request<T = any>(message: any, responseType: string, timeoutMs = 10000): Promise<T> {
    return new Promise((resolve, reject) => {
      const key = `${responseType}:${++this.reqSeq}`;
      const timer = setTimeout(() => {
        this.pending.delete(key);
        reject(new Error('请求超时'));
      }, timeoutMs);
      this.pending.set(key, { type: responseType, resolve, timer });
      if (!this.send(message)) {
        clearTimeout(timer);
        this.pending.delete(key);
        reject(new Error('信令未连接'));
      }
    });
  }

  /** 发送信令；未连接时静默丢弃（与 Web 的 sendQuiet 一致） */
  send(message: unknown): boolean {
    if (message && typeof message === 'object' && (message as any).type === 'call-friend') {
      this.lastOutgoingVideo = (message as any).video === true;
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(message));
    return true;
  }

  setInCall(v: boolean) {
    this.wasInCall = v;
  }

  disconnect(): void {
    this.manualClose = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.stopHeartbeat();
    this.pending.forEach((r) => clearTimeout(r.timer));
    this.pending.clear();
    this.ws?.close();
    this.ws = null;
    this.setStatus('disconnected');
  }

  private scheduleReconnect(delayMs = 1500) {
    if (this.manualClose || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch(() => undefined);
    }, delayMs);
  }

  private startHeartbeat() {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      this.send({ type: 'ping' });
    }, config.heartbeatInterval);
  }

  private stopHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }
}

export const signaling = new SignalingService();
