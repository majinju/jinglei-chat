/**
 * 全局应用 Store —— 统一管理从 WS 推送与 REST 拉取的业务数据。
 * 采用极简外部 store + useSyncExternalStore，避免 Context 大范围重渲染。
 * 所有 WS 消息由 signaling 统一转发到 store.onServerMessage。
 */
import { useSyncExternalStore } from 'react';
import { signaling } from './services/signaling';

export interface PeerUser {
  id: number;
  name: string;
  phone?: string;
  email?: string;
  avatarUrl?: string;
  online?: boolean;
}

export interface ChatMessage {
  id?: number;
  convId: string;
  senderId: number;
  kind: 'text' | 'image' | 'file' | 'emoji' | 'call' | string;
  content: string;
  meta?: any;
  clientMid?: string;
  seq: number;
  createdAt: string;
  /** 本地乐观消息状态 */
  pending?: boolean;
}

export interface Conversation {
  id: string;
  type: 'dm' | 'room';
  peer?: PeerUser;
  roomId?: string;
  last?: ChatMessage;
  unread: number;
  updatedAt?: number;
}

export interface FriendRequest {
  requester: number;
  peerId: number;
  /** 服务端字段：incoming=true 表示别人申请我 */
  incoming: boolean;
  user: PeerUser;
}

export interface ContactGroup {
  id: number;
  name: string;
  members: PeerUser[];
}

export interface MomentPost {
  id: number;
  userId: number;
  /** 服务端返回字段名为 author（不是 authorName） */
  author?: string;
  authorName?: string;
  authorAvatar?: string;
  content: string;
  images: string[];
  createdAt: number;
  liked: boolean;
  likes: Array<{ userId: number; name: string }>;
  comments: Array<{ id: number; userId: number; name: string; content: string; createdAt: number }>;
}

export interface MeetingItem {
  id: number;
  roomId: string;
  topic: string;
  hostId: number;
  hostName?: string;
  status: 'scheduled' | 'live' | 'ended';
  scheduledStart?: number;
  scheduledEnd?: number;
  hasPassword?: boolean;
  startedAt?: number;
  endedAt?: number;
  recordings?: CallRecord[];
}

export interface CallRecord {
  id: number;
  scope: 'dm' | 'meeting';
  peerId?: number;
  peerName?: string;
  roomId?: string;
  kind: string;
  startedAt: number;
  durationSec: number;
  hasFile?: boolean;
}

export interface AppState {
  connected: boolean;
  peers: Record<string, any>;          // clientKey -> peer info（在线终端）
  conversations: Conversation[];
  friends: PeerUser[];
  pending: FriendRequest[];
  groups: ContactGroup[];
  messagesByConv: Record<string, ChatMessage[]>;
  profileCache: Record<number, PeerUser>;
  /** 一次性事件（来电、来电取消、房间邀请等），组件消费后由 emit 覆盖 */
  event: { type: string; payload: any; nonce: number } | null;
}

const initialState: AppState = {
  connected: false,
  peers: {},
  conversations: [],
  friends: [],
  pending: [],
  groups: [],
  messagesByConv: {},
  profileCache: {},
  event: null,
};

type Listener = () => void;

class AppStore {
  private state: AppState = initialState;
  private listeners = new Set<Listener>();
  private eventNonce = 0;

  getState = (): AppState => this.state;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private update(patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)) {
    const next = typeof patch === 'function' ? patch(this.state) : patch;
    this.state = { ...this.state, ...next };
    this.listeners.forEach((l) => l());
  }

  /** 发出一次性 UI 事件（来电弹窗等） */
  emitEvent(type: string, payload: any) {
    this.update({ event: { type, payload, nonce: ++this.eventNonce } });
  }

  reset() {
    this.state = { ...initialState, messagesByConv: {}, peers: {} };
    this.listeners.forEach((l) => l());
  }

  /** WS 消息统一入口：把 50+ 种 type 归一到状态更新 */
  onServerMessage = (msg: any) => {
    if (!msg || !msg.type) return;
    const S = this.state;
    switch (msg.type) {
      case 'welcome': {
        const peers: Record<string, any> = {};
        (msg.peers || []).forEach((p: any) => { peers[p.id] = p; });
        this.update({ peers, connected: true });
        break;
      }
      case 'peer-joined':
        this.update((s) => ({ peers: { ...s.peers, [msg.id]: { id: msg.id } } }));
        break;
      case 'peer-sleeping':
      case 'peer-left':
        this.update((s) => {
          const peers = { ...s.peers };
          delete peers[msg.id];
          return { peers };
        });
        break;
      case 'peer-resumed':
        this.update((s) => ({ peers: { ...s.peers, [msg.id]: { ...(s.peers[msg.id] || {}), id: msg.id, awake: true } } }));
        break;

      // ---- 会话列表 / 私聊消息 ----
      case 'dm-list-result': {
        // 服务端字段是 convId/peerId，归一化为客户端的 id/peer/type
        const incoming = (msg.conversations || []).map((c: any) => ({
          ...c,
          id: c.id || c.convId,
          peerId: c.peerId || c.peer?.id,
          type: c.type || 'dm',
        })).filter((c: any) => !!c.id);
        this.update((s) => ({ conversations: mergeConversations(s.conversations, incoming) }));
        break;
      }
      case 'friend-list-result':
        this.update({ friends: msg.friends || [] });
        break;
      case 'friend-pending-result':
        this.update({ pending: msg.pending || [] });
        break;
      case 'contact-groups-result':
        this.update({ groups: msg.groups || [] });
        break;
      case 'chat-history-result':
        this.applyHistory(msg);
        break;
      case 'dm-message':
      case 'chat-message':
        // 服务端把实际消息放在 msg.message 子对象：{type,scope,peerId,message:{...},ack?}
        this.applyIncomingMessage(msg.message ? { ...msg.message, scope: msg.scope, __ack: msg.ack } : msg);
        break;

      // ---- 好友资料 / 搜索结果通过事件抛出，由屏幕订阅 ----
      case 'friend-search-result':
      case 'friend-profile-result':
      case 'friend-remark-result':
      case 'meeting-check-result':
      case 'dm-error':
      case 'chat-error':
        this.emitEvent(msg.type, msg);
        break;

      // ---- 通话信令：抛给通话 UI ----
      case 'incoming':
        this.emitEvent('call:incoming', msg);
        break;
      case 'calling':
        this.emitEvent('call:calling', msg);
        break;
      case 'accepted':
        this.emitEvent('call:accepted', msg);
        break;
      case 'rejected':
      case 'busy':
      case 'hangup':
        this.emitEvent('call:ended', msg);
        break;
      case 'offer':
      case 'answer':
      case 'ice':
        this.emitEvent(`call:${msg.type}`, msg);
        break;

      // ---- 会议信令 ----
      case 'room-joined':
        this.emitEvent('meeting:joined', msg);
        break;
      case 'room-peer-joined':
      case 'room-peer-left':
      case 'room-mode-changed':
      case 'room-signal':
      case 'room-left':
        this.emitEvent(`meeting:${msg.type}`, msg);
        break;

      case 'friend-accepted':
        signaling.send({ type: 'friend-list' });
        signaling.send({ type: 'dm-list' });
        break;
      case 'friend-requested':
        signaling.send({ type: 'friend-pending' });
        break;
      default:
        break;
    }
  };

  private applyHistory(msg: any) {
    // 服务端消息自带 convId（如 dm:193:194 / room:XXXX），直接用它作为 key，
    // 与会话列表 conv.id、ChatRoom 的 convKey 保持一致。
    const raw = msg.messages || [];
    const fallback = msg.scope === 'room' ? `room:${msg.roomId}` : `dm:${msg.peerId}`;
    const key = raw[0]?.convId || fallback;
    const list: ChatMessage[] = raw.map((m: any) => ({ ...m, convId: m.convId || key }));
    this.update((s) => ({
      messagesByConv: { ...s.messagesByConv, [key]: mergeHistory(s.messagesByConv[key] || [], list) },
    }));
  }

  private applyIncomingMessage(msg: any) {
    const m: ChatMessage = msg as ChatMessage;
    const key = m.convId || (msg.scope === 'room' ? `room:${msg.roomId}` : `dm:${msg.senderId}`);
    // 乐观去重：ack 回来时替换 pending 的同 clientMid 消息
    this.update((s) => {
      let list = s.messagesByConv[key] || [];
      const idx = m.clientMid ? list.findIndex((x) => x.clientMid === m.clientMid && x.pending) : -1;
      if (idx >= 0) {
        list = list.slice();
        list[idx] = { ...m, convId: key, pending: false };
      } else if (!list.some((x) => x.id && m.id && x.id === m.id)) {
        list = [...list, { ...m, convId: key }];
      }
      // ack（自己发的消息回执）不计未读；对方实时推送才 +1
      const unreadInc = (m as any).__ack ? 0 : 1;
      const conversations = s.conversations.map((c) =>
        c.id === key ? { ...c, last: m, unread: c.unread + unreadInc, updatedAt: Date.now() } : c,
      );
      return { messagesByConv: { ...s.messagesByConv, [key]: list }, conversations };
    });
  }

  /** 本地追加一条乐观消息 */
  addOptimistic(key: string, msg: ChatMessage) {
    this.update((s) => ({
      messagesByConv: { ...s.messagesByConv, [key]: [...(s.messagesByConv[key] || []), { ...msg, pending: true }] },
    }));
  }

  markConvRead(key: string) {
    this.update((s) => ({
      conversations: s.conversations.map((c) => (c.id === key ? { ...c, unread: 0 } : c)),
    }));
  }

  setConnected(v: boolean) {
    this.update({ connected: v });
  }

  /** 刷新会话列表（进入聊天页时调用） */
  refreshCore() {
    signaling.send({ type: 'dm-list' });
    signaling.send({ type: 'friend-list' });
    signaling.send({ type: 'friend-pending' });
    signaling.send({ type: 'contact-groups' });
  }
}

function mergeConversations(existing: Conversation[], incoming: Conversation[]): Conversation[] {
  const map = new Map<string, Conversation>();
  existing.forEach((c) => map.set(c.id, c));
  incoming.forEach((c) => {
    const prev = map.get(c.id);
    map.set(c.id, { ...prev, ...c, unread: c.unread ?? prev?.unread ?? 0 });
  });
  return Array.from(map.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

function mergeHistory(old: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const map = new Map<number | string, ChatMessage>();
  old.forEach((m) => map.set(m.id ?? m.clientMid ?? m.seq, m));
  incoming.forEach((m) => map.set(m.id ?? m.clientMid ?? m.seq, m));
  return Array.from(map.values()).sort((a, b) => a.seq - b.seq);
}

export const store = new AppStore();

/** 稳定的空消息数组：避免 useStore selector 每次返回新 [] 导致无限重渲染 */
export const EMPTY_MESSAGES: ChatMessage[] = [];

/** 订阅全局状态的 hook（selector 必须返回稳定引用） */
export function useStore<T>(selector: (s: AppState) => T): T {
  return useSyncExternalStore(store.subscribe, () => selector(store.getState()));
}
