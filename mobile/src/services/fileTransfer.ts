/**
 * 会议文件传输服务 —— 走 room-signal 中转（Mesh / SFU 通用），8KB 分片。
 * 协议：ft-offer / ft-accept / ft-reject / ft-chunk / ft-done / ft-cancel。
 * 接收文件落到 RNFS 文档目录，可由 UI 通过 Share 打开。
 */
import RNFS from 'react-native-fs';
import { api } from '../api/client';

const CHUNK_SIZE = 8 * 1024;
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** ArrayBuffer → base64（RN 无 btoa，需自行实现，避免额外依赖） */
export function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64[a >> 2]
      + B64[((a & 0x03) << 4) | (b >> 4)]
      + (i + 1 < bytes.length ? B64[((b & 0x0f) << 2) | (c >> 6)] : '=')
      + (i + 2 < bytes.length ? B64[c & 0x3f] : '=');
  }
  return out;
}

/** base64 → Uint8Array */
export function base64ToBytes(input: string): Uint8Array {
  const clean = String(input || '').replace(/\s/g, '').replace(/-/g, '+').replace(/_/g, '/');
  const bytes = new Uint8Array(Math.floor((clean.length * 3) / 4) + 1);
  let p = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const a = B64.indexOf(clean[i]);
    const b = B64.indexOf(clean[i + 1]);
    const c = clean[i + 2] === '=' ? -1 : B64.indexOf(clean[i + 2]);
    const d = clean[i + 3] === '=' ? -1 : B64.indexOf(clean[i + 3]);
    if (a < 0 || b < 0) break;
    if (p < bytes.length) bytes[p++] = (a << 2) | (b >> 4);
    if (c >= 0 && p < bytes.length) bytes[p++] = ((b & 0x0f) << 4) | (c >> 2);
    if (d >= 0 && p < bytes.length) bytes[p++] = ((c & 0x03) << 6) | d;
  }
  return bytes.subarray(0, p);
}

export interface FileLike {
  uri: string;
  name: string;
  size: number;
  mime?: string | null;
}

export type TransferStatus = 'pending' | 'sending' | 'receiving' | 'done' | 'canceled' | 'rejected' | 'error';

export interface TransferTaskView {
  id: string;
  direction: 'send' | 'recv';
  name: string;
  size: number;
  to?: string | null;
  from?: string;
  status: TransferStatus;
  progress: number;
  path?: string;
}

export interface FileTransferEvent {
  kind: string;
  id?: string;
  name?: string;
  message?: string;
  path?: string;
  [key: string]: any;
}

interface PendingTask {
  id: string;
  buffer: ArrayBuffer;
  name: string;
  size: number;
  mime: string;
  to: string | null;
}

interface SendingTask {
  id: string;
  buffer: ArrayBuffer;
  chunks: number;
  index: number;
  to: string | null;
  name: string;
  canceled: boolean;
}

interface ReceivingTask {
  id: string;
  name: string;
  size: number;
  mime: string;
  chunks: number;
  received: number;
  chunksData: Array<string | undefined>;
  from: string;
  accepted: boolean;
}

export class FileTransferService {
  readonly chunkSize = CHUNK_SIZE;

  private seq = 0;
  private selfId: string | null = null;
  private pending = new Map<string, PendingTask>();
  private sending = new Map<string, SendingTask>();
  private receiving = new Map<string, ReceivingTask>();
  private tasks = new Map<string, TransferTaskView>();

  constructor(
    private readonly send: (message: any) => boolean,
    private readonly onChange: () => void,
    private readonly onEvent: (event: FileTransferEvent) => void,
  ) {}

  setSelfId(id: string | null): void { this.selfId = id; }
  getTasks(): TransferTaskView[] { return [...this.tasks.values()]; }

  /** 读取文件并登记到待发送列表（不发信令）；返回 id */
  async prepareFile(file: FileLike, to: string | null = null): Promise<string | null> {
    if (!file?.uri) {
      this.emit({ kind: 'error', message: '文件地址无效' });
      return null;
    }
    try {
      const buffer = await api.readFileAsArrayBuffer(file.uri);
      if (buffer.byteLength < 1) throw new Error('文件为空');
      const id = `f${Date.now().toString(36)}${++this.seq}`;
      this.pending.set(id, {
        id, buffer, name: file.name || `file_${id}`, size: buffer.byteLength,
        mime: file.mime || 'application/octet-stream', to,
      });
      this.tasks.set(id, {
        id, direction: 'send', name: file.name || `file_${id}`, size: buffer.byteLength,
        to, status: 'pending', progress: 0,
      });
      this.emit({ kind: 'pending-add', id, name: file.name, size: buffer.byteLength, to });
      return id;
    } catch (err: any) {
      this.emit({ kind: 'error', message: `读取文件失败：${err?.message || err}` });
      return null;
    }
  }

  /** 用户确认后发出 ft-offer；接收方 ft-accept 到达后才发分片 */
  sendPending(id: string): boolean {
    const task = this.pending.get(id);
    if (!task) return false;
    this.pending.delete(id);
    const chunks = Math.ceil(task.size / CHUNK_SIZE);
    this.sending.set(id, {
      id, buffer: task.buffer, chunks, index: 0, to: task.to, name: task.name, canceled: false,
    });
    this.updateTask(id, { status: 'sending', progress: 0 });
    this.send({ type: 'room-signal', to: task.to ?? undefined, data: {
      kind: 'ft-offer', id, name: task.name, size: task.size, mime: task.mime, chunks,
    } });
    this.emit({ kind: 'send-start', id, name: task.name, size: task.size, to: task.to });
    return true;
  }

  /** 处理收到的文件信令，返回 true 表示已消费 */
  onMessage(from: string, data: any): boolean {
    switch (data?.kind) {
      case 'ft-offer': {
        const chunks = Number(data.chunks);
        const validId = typeof data.id === 'string' && data.id.length > 0;
        const validName = typeof data.name === 'string' && data.name.length > 0;
        const validChunks = Number.isInteger(chunks) && chunks > 0 && chunks <= 10000;
        if (!validId || !validName || !validChunks) {
          this.emit({ kind: 'error', message: '收到非法文件传输请求' });
          return true;
        }
        const task: ReceivingTask = {
          id: data.id, name: data.name, size: Number(data.size) || 0, mime: String(data.mime || 'application/octet-stream'),
          chunks, received: 0, chunksData: new Array(chunks), from, accepted: false,
        };
        this.receiving.set(task.id, task);
        this.tasks.set(task.id, {
          id: task.id, direction: 'recv', name: task.name, size: task.size,
          from, status: 'receiving', progress: 0,
        });
        this.emit({ kind: 'incoming-offer', id: task.id, name: task.name, size: task.size, from });
        return true;
      }
      case 'ft-accept':
        this.startPump(String(data.id || ''), from);
        return true;
      case 'ft-reject': {
        const id = String(data.id || '');
        this.sending.delete(id);
        this.updateTask(id, { status: 'rejected' });
        this.emit({ kind: 'send-rejected', id, from });
        return true;
      }
      case 'ft-chunk': {
        const task = this.receiving.get(String(data.id || ''));
        if (!task) return true;
        const index = Number(data.index);
        if (!Number.isInteger(index) || index < 0 || index >= task.chunks) return true;
        if (typeof data.data !== 'string') return true;
        if (task.chunksData[index] === undefined) {
          task.chunksData[index] = data.data;
          task.received += 1;
        }
        this.updateTask(task.id, { status: 'receiving', progress: task.received / task.chunks });
        this.emit({ kind: 'recv-progress', id: task.id, progress: task.received / task.chunks });
        return true;
      }
      case 'ft-done': {
        const id = String(data.id || '');
        const task = this.receiving.get(id);
        if (!task) return true;
        void this.assemble(task);
        return true;
      }
      case 'ft-cancel': {
        const id = String(data.id || '');
        this.cancelLocal(id, false);
        this.emit({ kind: 'canceled', id });
        return true;
      }
      default:
        return false;
    }
  }

  accept(id: string): void {
    const task = this.receiving.get(id);
    if (!task || task.accepted) return;
    task.accepted = true;
    this.send({ type: 'room-signal', to: task.from, data: { kind: 'ft-accept', id } });
  }

  reject(id: string): void {
    const task = this.receiving.get(id);
    if (!task) return;
    this.receiving.delete(id);
    this.send({ type: 'room-signal', to: task.from, data: { kind: 'ft-reject', id } });
    this.updateTask(id, { status: 'rejected' });
  }

  cancel(id: string): void {
    if (this.pending.has(id)) {
      this.pending.delete(id);
      this.tasks.delete(id);
      this.emit({ kind: 'pending-cancel', id });
      return;
    }
    const task = this.sending.get(id) ?? this.receiving.get(id);
    if (!task) return;
    // 发送任务 to=null 表示广播给全房间，必须保留 null 语义而不是退回 undefined 后丢消息。
    const to = 'to' in (task as SendingTask)
      ? (task as SendingTask).to
      : (task as ReceivingTask).from;
    this.cancelLocal(id, true);
    this.send({ type: 'room-signal', to: to ?? undefined, data: { kind: 'ft-cancel', id } });
    this.emit({ kind: 'canceled', id });
  }

  /** 离会清理：停止所有分片循环并清空状态 */
  dispose(): void {
    this.disposed = true;
    for (const task of this.sending.values()) task.canceled = true;
    this.pending.clear();
    this.sending.clear();
    this.receiving.clear();
    this.tasks.clear();
    this.onChange();
  }

  private startPump(id: string, from: string): void {
    const task = this.sending.get(id);
    if (!task) return;
    const sendNext = () => {
      if (this.disposed || task.canceled || !this.sending.has(id)) return;
      if (task.index >= task.chunks) {
        this.send({ type: 'room-signal', to: task.to ?? from, data: { kind: 'ft-done', id } });
        this.sending.delete(id);
        this.updateTask(id, { status: 'done', progress: 1 });
        this.emit({ kind: 'send-done', id, name: task.name });
        return;
      }
      const start = task.index * CHUNK_SIZE;
      const end = Math.min(start + CHUNK_SIZE, task.buffer.byteLength);
      const chunk = bytesToBase64(new Uint8Array(task.buffer.slice(start, end)));
      this.send({ type: 'room-signal', to: task.to ?? from, data: {
        kind: 'ft-chunk', id, index: task.index, data: chunk,
      } });
      task.index += 1;
      this.updateTask(id, { status: 'sending', progress: task.index / task.chunks });
      this.emit({ kind: 'send-progress', id, progress: task.index / task.chunks });
      setTimeout(sendNext, 0);
    };
    sendNext();
  }

  private async assemble(task: ReceivingTask): Promise<void> {
    try {
      if (task.chunksData.some((c) => typeof c !== 'string')) {
        throw new Error('分片不完整，文件可能已损坏');
      }
      const parts = task.chunksData.map((chunk) => base64ToBytes(chunk as string));
      const total = parts.reduce((sum, part) => sum + part.length, 0);
      const all = new Uint8Array(total);
      let offset = 0;
      for (const part of parts) { all.set(part, offset); offset += part.length; }
      const dir = `${RNFS.DocumentDirectoryPath}/meeting-files`;
      try { await RNFS.mkdir(dir); } catch { /* 目录已存在 */ }
      const safe = task.name.replace(/[\\/:*?"<>|]/g, '_').slice(0, 120) || `file_${task.id}`;
      const path = `${dir}/${Date.now()}_${safe}`;
      // 每片独立 base64 带 '=' 填充，必须解码后再整体重新编码，不能直接拼接字符串
      await RNFS.writeFile(path, bytesToBase64(all), 'base64');
      this.receiving.delete(task.id);
      this.updateTask(task.id, { status: 'done', progress: 1, path });
      this.emit({ kind: 'recv-done', id: task.id, name: task.name, size: task.size, path });
    } catch (err: any) {
      this.receiving.delete(task.id);
      this.updateTask(task.id, { status: 'error' });
      this.emit({ kind: 'error', message: `文件组装失败：${err?.message || err}` });
    }
  }

  private cancelLocal(id: string, update: boolean): void {
    const sending = this.sending.get(id);
    if (sending) sending.canceled = true;
    this.sending.delete(id);
    this.receiving.delete(id);
    this.pending.delete(id);
    if (update) this.updateTask(id, { status: 'canceled' });
  }

  private updateTask(id: string, patch: Partial<TransferTaskView>): void {
    const task = this.tasks.get(id);
    if (!task) return;
    this.tasks.set(id, { ...task, ...patch });
    this.onChange();
  }

  private emit(event: FileTransferEvent): void {
    this.onEvent(event);
    this.onChange();
  }

  private disposed = false;
}

export default FileTransferService;
