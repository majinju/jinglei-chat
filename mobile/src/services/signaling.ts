/**
 * 信令服务 —— 与服务端 /ws 建立连接，负责鉴权、心跳、消息收发。
 * 对齐现有协议：ws(s)://<host>/ws?k=<clientKey>
 * 服务端 attach() 用 clientKey 复用终端编号，userId 用于归属判定。
 */
import { config } from '../config';
import { storage } from '../storage';

export type SignalHandler = (message: any) => void;

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

class SignalingService {
  private ws: WebSocket | null = null;
  private statusListeners = new Set<(s: ConnectionStatus) => void>();
  private messageHandlers = new Set<SignalHandler>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private clientKey: string | null = null;
  private _status: ConnectionStatus = 'disconnected';
  private manualClose = false;

  get status(): ConnectionStatus {
    return this._status;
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
    this.statusListeners.forEach((l) => l(s));
  }

  /**
   * 建立连接。
   * 服务端在 WS 握手阶段从 Cookie 解析 session 得到 userId（server.js），
   * 不信任客户端自报身份，所以这里必须在握手时带上 session Cookie。
   */
  async connect(): Promise<void> {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    this.manualClose = false;
    this.clientKey = await storage.getClientKey();
    const cookie = await storage.getCookie();
    const wsBase = await config.getWsBase();
    const url = `${wsBase}/ws?k=${encodeURIComponent(this.clientKey)}`;
    this.setStatus('connecting');

    // RN 的 WebSocket 支持自定义 headers；浏览器端忽略此参数（Cookie 由浏览器自动带）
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
      this.messageHandlers.forEach((h) => h(msg));
    };

    ws.onerror = () => {
      this.setStatus('error');
    };

    ws.onclose = () => {
      this.stopHeartbeat();
      if (this.ws === ws) this.ws = null;
      if (!this.manualClose) this.setStatus('disconnected');
    };
  }

  /** 发送信令；未连接时静默丢弃（与前端行为一致） */
  send(message: unknown): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(message));
    return true;
  }

  disconnect(): void {
    this.manualClose = true;
    this.stopHeartbeat();
    this.ws?.close();
    this.ws = null;
    this.setStatus('disconnected');
  }

  private startHeartbeat() {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      this.send({ type: 'ping', t: Date.now() });
    }, config.heartbeatInterval);
  }

  private stopHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }
}

export const signaling = new SignalingService();
