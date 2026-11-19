'use strict';

/**
 * 会议文件传输：分片经 room-signal 转发（Mesh / SFU 两种模式通用）。
 *
 * 说明：严格意义的 P2P 文件传输应使用 RTCDataChannel，但 SFU 模式下没有
 * 点对点 DataChannel；为双模式一致性与跨网可靠性，这里走既有信令通道中转。
 * 分片大小 8KB（WebSocket 单帧安全上限），带序号与校验，支持进度与取消。
 *
 * 协议（data.kind 前缀 ft-）：
 *   ft-offer   { to, id, name, size, mime, chunks }       — 发起传输
 *   ft-accept  { to, id }                                 — 接收同意
 *   ft-reject  { to, id }                                 — 接收拒绝
 *   ft-chunk   { to, id, index, data(base64) }            — 数据分片
 *   ft-done    { to, id }                                 — 发送完成
 *   ft-cancel  { to, id }                                 — 取消
 */
class FileTransfer {
  constructor(options = {}) {
    this.send = options.send ?? (() => {});
    this.onChange = options.onChange ?? (() => {});
    this.onEvent = options.onEvent ?? (() => {});
    this.selfId = options.selfId ?? null;
    this.pending = new Map();   // id → { file, name, size, to } 待用户确认发送
    this.sending = new Map();  // id → { file, chunks, index, to, name, canceled }
    this.receiving = new Map(); // id → { name, size, mime, chunks, received, chunksData, from, accepted }
    this.seq = 0;
    this.chunkSize = 8 * 1024;
  }

  setSelfId(id) { this.selfId = id; }

  /** 离会时释放资源：取消所有在传任务并清空状态，阻止旧的 setTimeout 循环继续发分片 */
  dispose() {
    for (const task of this.sending.values()) task.canceled = true;
    this.pending.clear();
    this.sending.clear();
    this.receiving.clear();
  }

  /** 选择文件后只登记到待发送列表，不发送任何信令；返回 id 供后续 sendPending 使用 */
  prepareFile(file, to = null) {
    if (!file) return null;
    const id = `f${Date.now().toString(36)}${++this.seq}`;
    this.pending.set(id, { file, name: file.name, size: file.size, to });
    this._emit({ kind: 'pending-add', id, name: file.name, size: file.size, to });
    return id;
  }

  /** 用户点「发送」后：从 pending 取出，进入 sending 并发出 ft-offer */
  sendPending(id) {
    const task = this.pending.get(id);
    if (!task) return false;
    this.pending.delete(id);
    const { file, to } = task;
    const chunks = Math.ceil(file.size / this.chunkSize);
    this.sending.set(id, { file, chunks, index: 0, to, name: file.name, canceled: false });
    this._emit({ kind: 'send-start', id, name: file.name, size: file.size, to });
    this.send({ type: 'room-signal', to: to ?? undefined, data: {
      kind: 'ft-offer', id, name: file.name, size: file.size, mime: file.type, chunks,
    } });
    return true;
  }

  /** 兼容旧调用：登记后立即发送（新 UI 使用 prepareFile + sendPending 两步） */
  async sendFile(file, to = null) {
    const id = this.prepareFile(file, to);
    if (id) this.sendPending(id);
    return id;
  }

  _accept(id, from) {
    const task = this.sending.get(id);
    if (!task) return;
    // 逐片读取并发送；用 requestAnimationFrame 让出主线程，避免卡 UI
    const sendNext = () => {
      if (task.canceled || !this.sending.has(id)) return;
      if (task.index >= task.chunks) {
        this.send({ type: 'room-signal', to: task.to ?? from, data: { kind: 'ft-done', id } });
        this._emit({ kind: 'send-done', id, name: task.name });
        this.sending.delete(id);
        return;
      }
      const start = task.index * this.chunkSize;
      const blob = task.file.slice(start, Math.min(start + this.chunkSize, task.file.size));
      blob.arrayBuffer().then((buffer) => {
        if (task.canceled) return;
        const bytes = new Uint8Array(buffer);
        let binary = '';
        for (let i = 0; i < bytes.length; i += 8192) {
          binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
        }
        this.send({ type: 'room-signal', to: task.to ?? from, data: {
          kind: 'ft-chunk', id, index: task.index, data: btoa(binary),
        } });
        task.index += 1;
        this._emit({ kind: 'send-progress', id, progress: task.index / task.chunks });
        setTimeout(sendNext, 0);
      }).catch((err) => this._emit({ kind: 'error', message: `文件读取失败：${err.message}` }));
    };
    sendNext();
  }

  /** 处理收到的文件信令；返回 true 表示已消费 */
  onMessage(from, data) {
    switch (data.kind) {
      case 'ft-offer': {
        const chunks = data.chunks;
        const validId = typeof data.id === 'string' && data.id.length > 0;
        const validName = typeof data.name === 'string' && data.name.length > 0;
        const validChunks = Number.isInteger(chunks) && chunks > 0 && chunks <= 10000;
        if (!validId || !validName || !validChunks) {
          this._emit({ kind: 'error', message: '收到非法文件传输请求' });
          return true;
        }
        const task = {
          id: data.id, name: data.name, size: data.size, mime: data.mime,
          chunks, received: 0, from, accepted: false,
          chunksData: new Array(chunks),
        };
        this.receiving.set(data.id, task);
        this._emit({ kind: 'incoming-offer', id: data.id, name: data.name, size: data.size, from });
        return true;
      }
      case 'ft-accept':
        this._accept(data.id, from);
        return true;
      case 'ft-reject':
        this.sending.delete(data.id);
        this._emit({ kind: 'send-rejected', id: data.id, from });
        return true;
      case 'ft-chunk': {
        const task = this.receiving.get(data.id);
        if (!task) return true;
        const index = data.index;
        if (!Number.isInteger(index) || index < 0 || index >= task.chunks) return true;
        if (task.chunksData[index] === undefined) {
          task.chunksData[index] = data.data;
          task.received += 1;
        }
        this._emit({ kind: 'recv-progress', id: data.id, progress: task.received / task.chunks });
        return true;
      }
      case 'ft-done': {
        const task = this.receiving.get(data.id);
        if (!task) return true;
        this._assemble(task);
        return true;
      }
      case 'ft-cancel':
        this.receiving.delete(data.id);
        this.sending.delete(data.id);
        this._emit({ kind: 'canceled', id: data.id });
        return true;
      default:
        return false;
    }
  }

  accept(id) {
    const task = this.receiving.get(id);
    if (!task || task.accepted) return;
    task.accepted = true;
    this.send({ type: 'room-signal', to: task.from, data: { kind: 'ft-accept', id } });
  }

  reject(id) {
    const task = this.receiving.get(id);
    if (!task) return;
    this.receiving.delete(id);
    this.send({ type: 'room-signal', to: task.from, data: { kind: 'ft-reject', id } });
  }

  cancel(id) {
    // 待发送项尚未发出任何信令，仅从 pending 移除即可
    if (this.pending.has(id)) {
      this.pending.delete(id);
      this._emit({ kind: 'pending-cancel', id });
      return;
    }
    const task = this.sending.get(id) ?? this.receiving.get(id);
    if (!task) return;
    if (this.sending.has(id)) this.sending.get(id).canceled = true;
    this.sending.delete(id);
    this.receiving.delete(id);
    const to = task.to ?? task.from;
    if (to) this.send({ type: 'room-signal', to, data: { kind: 'ft-cancel', id } });
    this._emit({ kind: 'canceled', id });
  }

  _assemble(task) {
    try {
      const parts = task.chunksData.map((b64) => {
        const binary = atob(b64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        return bytes;
      });
      const blob = new Blob(parts, { type: task.mime || 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = task.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      this._emit({ kind: 'recv-done', id: task.id, name: task.name, size: task.size });
    } catch (err) {
      this._emit({ kind: 'error', message: `文件组装失败：${err.message}` });
    }
    this.receiving.delete(task.id);
  }

  _emit(event) {
    this.onEvent(event);
    this.onChange();
  }
}

window.FileTransfer = FileTransfer;
if (typeof module !== 'undefined' && module.exports) module.exports = { FileTransfer };
