'use strict';

const { randomInt } = require('node:crypto');

/** 终端通话状态 */
const CLIENT_STATE = Object.freeze({
  IDLE: 'idle',
  CALLING: 'calling',
  RINGING: 'ringing',
  IN_CALL: 'in-call',
});

/**
 * 信令中枢：负责编号分配、在线列表、呼叫路由与状态机。
 * 与传输层解耦（socket 只需具备 send/readyState），便于单元测试。
 *
 * 在线判定采用「活跃 / 休眠 / 离线」三态：
 * - 活跃(awake)：连接在线且近期有心跳，或页面明确声明处于前台。
 * - 休眠(asleep)：连接断开或心跳超时（移动端切后台被冻结是典型场景），
 *   编号仍然保留，在宽限期内重连可复用原编号，不会立刻显示为离线。
 * - 离线：超过宽限期仍未恢复，才从在线列表移除。
 */
class SignalingHub {
  constructor(options = {}) {
    this.codeLength = options.codeLength ?? 6;
    /** 多久没有任何消息/心跳判定为休眠（毫秒） */
    this.sleepTimeout = options.sleepTimeout ?? 90_000;
    /** 休眠多久后判定真正离线并释放编号（毫秒） */
    this.retireTimeout = options.retireTimeout ?? 300_000;
    /** 通话中信令失联后，等待对方恢复的宽限期（毫秒） */
    this.lostTimeout = options.lostTimeout ?? 30_000;
    this.now = options.now ?? (() => Date.now());
    this.onLog = options.onLog ?? (() => {});
    /** 下发给浏览器的 ICE 服务器配置 */
    this.iceServers = options.iceServers ?? [];
    /** @type {Map<any, {socket:any, id:string, state:string, peerId:string|null, awake:boolean, lastSeen:number}>} */
    this.clients = new Map();
    /** @type {Map<string, {socket:any, id:string, state:string, peerId:string|null, awake:boolean, lastSeen:number}>} */
    this.byId = new Map();
    /** 终端持久标识 → 编号，保证同一台设备/标签页重连后编号不变 */
    this.byKey = new Map();
    /** 多人会议房间：roomId → { id, mode, members:Set<string>, createdAt } */
    this.rooms = new Map();
    /** 允许的会议模式 */
    this.modes = options.modes ?? ['mesh', 'sfu'];
    /** SFU 信令地址（mediasoup 内置时由 server.js 注入） */
    this.sfuUrl = options.sfuUrl ?? null;
    /** SFU 媒体服务（可选；未配置时 SFU 模式不可用） */
    this.sfu = options.sfu ?? null;
    /** 用户上线钩子（server.js 注入）：推送离线期间的好友申请与未读消息 */
    this.onUserOnline = options.onUserOnline ?? null;
    /** 会议生命周期钩子（server.js 注入）：首人入会 / 最后一人离会 */
    this.onRoomStart = options.onRoomStart ?? null;
    this.onRoomEnd = options.onRoomEnd ?? null;
  }

  /** 注入 SFU 服务（由 server.js 初始化后调用） */
  setSfu(sfu) {
    this.sfu = sfu;
    if (sfu) {
      // SFU 广播给房间内其他人：包装成 room-signal 消息
      sfu.broadcast = (roomId, excludePeerId, payload) => {
        const room = this.rooms.get(roomId);
        if (!room) return;
        for (const memberId of room.members) {
          if (memberId === excludePeerId) continue;
          const member = this.byId.get(memberId);
          if (member?.socket) {
            this._send(member.socket, { type: 'room-signal', from: excludePeerId, data: payload });
          }
        }
      };
    }
  }

  /** 新连接接入：优先复用同一终端的编号，其次复用任意休眠编号，保证编号稳定 */
  attach(socket, options = {}) {
    const now = this.now();
    const key = options.clientKey;
    const userId = options.userId ?? null;

    let reusable = null;
    if (key && this.byKey.has(key)) {
      const candidate = this.byId.get(this.byKey.get(key));
      if (candidate && !candidate.socket) reusable = candidate; // 同一终端重连
    }
    if (!reusable) {
      reusable = [...this.byId.values()].find(
        (client) => !client.socket && now - client.lastSeen < this.retireTimeout,
      );
    }

    if (reusable) {
      reusable.socket = socket;
      reusable.userId = userId;
      reusable.awake = true;
      reusable.lastSeen = now;
      const peer = reusable.peerId ? this.byId.get(reusable.peerId) : null;
      // 只有对端确实还在线且仍处于通话中才恢复；否则必须清空残留状态，
      // 否则新终端会继承旧的"通话中"状态，表现为双方卡在连接中且无法发起呼叫
      const canResume = reusable.state === CLIENT_STATE.IN_CALL
        && peer
        && peer.socket
        && peer.peerId === reusable.id;
      if (canResume) {
        peer.state = CLIENT_STATE.IN_CALL;
        peer.lostAt = null;
        this._send(peer.socket, { type: 'peer-back', from: reusable.id });
      } else {
        if (peer && peer.socket) {
          this._send(peer.socket, { type: 'hangup', from: reusable.id, reason: 'stale' });
          this._reset(peer);
        }
        reusable.state = CLIENT_STATE.IDLE;
        reusable.peerId = null;
      }
      reusable.lostAt = null;
      this.clients.set(socket, reusable);
      if (key) this.byKey.set(key, reusable.id);
      this._send(socket, {
        type: 'welcome',
        id: reusable.id,
        peers: this.listPeers(reusable.id),
        iceServers: this.iceServers,
        resumed: true,
      });
      this._broadcast({ type: 'peer-resumed', id: reusable.id }, socket);
      if (userId && this.onUserOnline) this.onUserOnline(userId, reusable);
      this.onLog(`[信令] 终端恢复上线 ${reusable.id}`);
      return reusable;
    }

    const id = this._generateId();
    const client = { socket, id, userId, state: CLIENT_STATE.IDLE, peerId: null, awake: true, lastSeen: now };
    this.clients.set(socket, client);
    this.byId.set(id, client);
    if (key) this.byKey.set(key, id);

    this._send(socket, {
      type: 'welcome',
      id,
      peers: this.listPeers(id),
      iceServers: this.iceServers,
      resumed: false,
    });
    this._broadcast({ type: 'peer-joined', id }, socket);
    if (userId && this.onUserOnline) this.onUserOnline(userId, client);
    this.onLog(`[信令] 终端接入 ${id}`);
    return client;
  }

  /** 连接断开：转入休眠宽限期，不立即判定离线 */
  detach(socket) {
    const client = this.clients.get(socket);
    if (!client) return;

    if (client.roomId) this._leaveRoom(client, true);

    if (client.peerId) {
      const peer = this.byId.get(client.peerId);
      if (peer) {
        if (client.state === CLIENT_STATE.IN_CALL) {
          // 通话中信令失联（常见于手机切后台被回收）：先通知对方，保留通话状态等待恢复
          client.lostAt = this.now();
          this._send(peer.socket, { type: 'peer-lost', from: client.id });
          this.onLog(`[信令] 终端 ${client.id} 通话中信令失联，进入 ${this.lostTimeout}ms 宽限期`);
        } else {
          this._send(peer.socket, { type: 'hangup', from: client.id, reason: 'peer-left' });
          this._reset(peer);
          this._reset(client);
        }
      }
    }

    this.clients.delete(socket);
    client.socket = null;
    client.awake = false;
    client.lastSeen = this.now(); // 宽限期从此刻开始计算
    this._broadcast({ type: 'peer-sleeping', id: client.id });
    this.onLog(`[信令] 终端 ${client.id} 断开，进入休眠宽限期`);
  }

  /** 定期清理：心跳超时转休眠，超过宽限期才判定离线；通话失联超期则挂断 */
  sweep() {
    const now = this.now();
    for (const client of [...this.byId.values()]) {
      const idle = now - client.lastSeen;
      // 通话中信令失联超过宽限期：正式挂断，对方收到 hangup
      if (client.lostAt && now - client.lostAt > this.lostTimeout) {
        const peer = client.peerId ? this.byId.get(client.peerId) : null;
        if (peer) {
          this._send(peer.socket, { type: 'hangup', from: client.id, reason: 'signal-lost' });
          this._reset(peer);
        }
        this._reset(client);
        client.lostAt = null;
        this.onLog(`[信令] 终端 ${client.id} 通话失联超期，已挂断`);
        continue;
      }
      if (client.awake && client.socket && idle > this.sleepTimeout) {
        client.awake = false;
        this._broadcast({ type: 'peer-sleeping', id: client.id });
        this.onLog(`[信令] 终端 ${client.id} 心跳超时，标记为休眠`);
      } else if (!client.awake && idle > this.retireTimeout) {
        if (client.roomId) this._leaveRoom(client, true);
        this.byId.delete(client.id);
        for (const [key, id] of this.byKey) {
          if (id === client.id) this.byKey.delete(key);
        }
        this._broadcast({ type: 'peer-left', id: client.id });
        this.onLog(`[信令] 终端 ${client.id} 超过休眠宽限期，判定离线`);
      }
    }
  }

  /** 处理客户端消息 */
  handle(socket, raw) {
    const client = this.clients.get(socket);
    if (!client) return;
    client.lastSeen = this.now();

    let msg;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString());
    } catch {
      return this._send(socket, { type: 'error', message: '消息不是合法的 JSON' });
    }
    if (!msg || typeof msg.type !== 'string') {
      return this._send(socket, { type: 'error', message: '消息缺少 type 字段' });
    }

    const to = typeof msg.to === 'string' ? msg.to.trim() : '';
    const peer = to ? this.byId.get(to) : null;

    switch (msg.type) {
      case 'call-friend': {
        // P3+：按账号（userId）呼叫好友的在线终端，替代手输编号的呼叫方式
        const target = this.findClientByUserId(Number(msg.userId));
        if (!target) {
          return this._send(client.socket, { type: 'error', message: '对方不在线，稍后再试' });
        }
        this._onCall(client, target.id, target, msg.video === true);
        break;
      }
      case 'call':
        this._onCall(client, to, peer, msg.video === true);
        break;
      case 'accept':
        this._onAccept(client, to, peer);
        break;
      case 'reject':
        this._onReject(client, to, peer, msg.reason);
        break;
      case 'hangup':
        this._onHangup(client, peer, msg.reason);
        break;
      case 'sleep':
        this._onSleep(client);
        break;
      case 'wake':
        this._onWake(client);
        break;
      case 'reset-call':
        this._onResetCall(client);
        break;
      case 'offer':
      case 'answer': {
        if (client.roomId) {
          // 房间模式：转发给同一房间内的指定成员（不校验 1:1 对等关系）
          const target = this.byId.get(to);
          if (target && target.roomId === client.roomId) {
            this._send(target.socket, { type: msg.type, from: client.id, sdp: msg.sdp });
          }
        } else if (this._isPeer(client, peer)) {
          this._send(peer.socket, { type: msg.type, from: client.id, sdp: msg.sdp });
        }
        break;
      }
      case 'ice': {
        const target = client.roomId ? this.byId.get(to) : peer;
        const allowed = client.roomId
          ? target && target.roomId === client.roomId
          : this._isPeer(client, peer);
        if (allowed && target) {
          // 计数用于诊断上报：确认候选是否真正被服务端转发
          client.iceRelayed = (client.iceRelayed ?? 0) + 1;
          this._send(target.socket, { type: 'ice', from: client.id, candidate: msg.candidate });
        }
        break;
      }
      case 'room-join':
        this._onRoomJoin(client, msg.roomId, msg.mode, msg);
        break;
      case 'room-leave':
        this._onRoomLeave(client);
        break;
      case 'room-mode':
        this._onRoomMode(client, msg.mode);
        break;
      case 'room-signal': {
        // 房间内通用透传（白板笔迹、文件分片、自定义控制消息）
        if (!client.roomId) break;
        // SFU 媒体协商由服务端处理（不转发给其他客户端）
        if (typeof msg.data?.kind === 'string' && msg.data.kind.startsWith('sfu-') && this.sfu) {
          Promise.resolve(this.sfu.ready).then(() => {
            if (this.sfu) return this.sfu.handle({
              roomId: client.roomId,
              peerId: client.id,
              data: msg.data,
              reply: (data) => {
                // 透传 rid，客户端据此匹配挂起的请求 Promise
                this._send(socket, { type: 'room-signal', from: 'sfu', data: { ...data, rid: msg.data.rid } });
              },
            });
          }).catch((err) => this.onLog(`[SFU] 处理异常：${err.message}`));
          break;
        }
        const target = to ? this.byId.get(to) : null;
        if (target && target.roomId === client.roomId) {
          this._send(target.socket, {
            type: 'room-signal', from: client.id, to: target.id, data: msg.data,
          });
        } else if (!to) {
          this._broadcastRoom(client.roomId, {
            type: 'room-signal', from: client.id, data: msg.data,
          }, client.socket);
        }
        break;
      }
      case 'mic-paused':
      case 'mic-resumed':
      case 'video-off': {
        // 这类消息不带 to，直接按当前通话关系找到对端
        const counterpart = client.peerId ? this.byId.get(client.peerId) : null;
        if (counterpart && counterpart.peerId === client.id) {
          this._send(counterpart.socket, { type: msg.type, from: client.id });
        }
        break;
      }
      case 'ice-diag': {
        // 客户端打洞失败的诊断上报：落到服务端日志，便于远程定位网络问题
        const detail = typeof msg.detail === 'string' ? msg.detail.slice(0, 600) : '';
        this.onLog(`[通话诊断] 终端 ${client.id}（服务端已为其转发 ${client.iceRelayed ?? 0} 条候选）：${detail || '（无内容）'}`);
        client.iceRelayed = 0;
        break;
      }
      case 'ping':
        this._send(socket, { type: 'pong' });
        break;
      default:
        this._send(socket, { type: 'error', message: `未知消息类型：${msg.type}` });
    }
  }

  /** 在线终端列表（可排除自己） */
  listPeers(excludeId) {
    return [...this.byId.values()]
      .filter((c) => c.id !== excludeId)
      .map((c) => ({
        id: c.id,
        busy: c.state !== CLIENT_STATE.IDLE,
        awake: c.awake,
      }));
  }

  // ---------------- 多人会议房间 ----------------

  /** 加入房间（与 1:1 呼叫互斥）；房间不存在时自动创建 */
  _onRoomJoin(client, roomId, mode, meta = {}) {
    const id = typeof roomId === 'string' ? roomId.trim().toUpperCase() : '';
    if (!/^[A-Z0-9-]{4,16}$/.test(id)) {
      return this._send(client.socket, { type: 'error', message: '会议号需为 4~16 位字母、数字或连字符' });
    }
    if (client.state !== CLIENT_STATE.IDLE) {
      return this._send(client.socket, { type: 'error', message: '请先结束当前通话再加入会议' });
    }
    const chosenMode = this.modes.includes(mode) ? mode : 'mesh';
    if (client.roomId) this._leaveRoom(client, true);

    let room = this.rooms.get(id);
    if (!room) {
      room = { id, mode: chosenMode, members: new Set(), createdAt: this.now() };
      this.rooms.set(id, room);
    }
    client.roomId = id;
    client.roomName = typeof meta.name === 'string' ? meta.name.slice(0, 24) : '';
    client.roomVideo = meta.video === true;
    room.members.add(client.id);

    const peers = [...room.members]
      .filter((memberId) => memberId !== client.id)
      .map((memberId) => this.byId.get(memberId))
      .filter(Boolean)
      .map((member) => ({ id: member.id, name: member.roomName, video: member.roomVideo }));
    this._send(client.socket, {
      type: 'room-joined', roomId: id, mode: room.mode, selfId: client.id, peers,
      sfuUrl: room.mode === 'sfu' ? this.sfuUrl ?? null : null,
    });
    this._broadcastRoom(id, {
      type: 'room-peer-joined', id: client.id, name: client.roomName, video: client.roomVideo,
    }, client.socket);
    // 首人入会：通知服务层写会议实际开始时间
    if (room.members.size === 1 && this.onRoomStart) {
      try { this.onRoomStart(id, client); } catch (err) { this.onLog(`[会议] onRoomStart 异常：${err.message}`); }
    }
    this.onLog(`[会议] ${client.id} 加入房间 ${id}（${room.mode} 模式，当前 ${room.members.size} 人）`);
  }

  /** 离开房间 */
  _onRoomLeave(client) {
    if (!client.roomId) return;
    const roomId = client.roomId;
    this._leaveRoom(client, true);
    this._send(client.socket, { type: 'room-left', roomId });
    this.onLog(`[会议] ${client.id} 离开房间 ${roomId}`);
  }

  /** 切换房间模式（任意成员可发起），通知所有人重建连接 */
  _onRoomMode(client, mode) {
    if (!client.roomId || !this.modes.includes(mode)) return;
    const room = this.rooms.get(client.roomId);
    if (!room || room.mode === mode) return;
    room.mode = mode;
    this._broadcastRoom(client.roomId, {
      type: 'room-mode-changed', mode, by: client.id,
      sfuUrl: mode === 'sfu' ? this.sfuUrl ?? null : null,
    });
    this.onLog(`[会议] 房间 ${room.id} 切换到 ${mode} 模式（发起人 ${client.id}）`);
  }

  /** 内部：移除成员并广播；空房间自动回收 */
  _leaveRoom(client, notify) {
    const roomId = client.roomId;
    if (!roomId) return;
    client.roomId = null;
    client.roomName = '';
    client.roomVideo = false;
    const room = this.rooms.get(roomId);
    if (!room) return;
    if (this.sfu && room.mode === 'sfu') {
      this.sfu.leave(roomId, client.id, (payload) => {
        this._broadcastRoom(roomId, { type: 'room-signal', from: 'sfu', data: payload });
      });
    }
    room.members.delete(client.id);
    if (notify) {
      this._broadcastRoom(roomId, { type: 'room-peer-left', id: client.id }, client.socket);
    }
    if (room.members.size === 0) {
      this.rooms.delete(roomId);
      // 最后一人离会：通知服务层写会议结束时间
      if (this.onRoomEnd) {
        try { this.onRoomEnd(roomId); } catch (err) { this.onLog(`[会议] onRoomEnd 异常：${err.message}`); }
      }
      this.onLog(`[会议] 房间 ${roomId} 已空，自动回收`);
    }
  }

  /** 向房间内除 excludeSocket 外的所有成员广播 */
  _broadcastRoom(roomId, payload, excludeSocket) {
    const room = this.rooms.get(roomId);
    if (!room) return;
    for (const memberId of room.members) {
      const member = this.byId.get(memberId);
      if (member && member.socket && member.socket !== excludeSocket) {
        this._send(member.socket, payload);
      }
    }
  }

  /** P3：按 userId 找在线 client（供 ChatService 私聊直推） */
  findClientByUserId(userId) {
    for (const client of this.clients.values()) {
      if (client.userId === userId) return client;
    }
    return null;
  }

  /** 按 socket 取其 client 记录（请求-响应类消息应回给发起请求的这条连接） */
  clientForSocket(socket) {
    return this.clients.get(socket) || null;
  }

  /** P6：按 userId 找全部在线终端（通知需送达同一账号的每个页面） */
  findAllClientsByUserId(userId) {
    const out = [];
    for (const client of this.clients.values()) {
      if (client.userId === userId && client.socket) out.push(client);
    }
    return out;
  }

  /** P3：房间内成员 client 列表（供 ChatService 群聊成员身份校验） */
  roomClients(roomId) {
    const room = this.rooms.get(roomId);
    if (!room) return [];
    const out = [];
    for (const memberId of room.members) {
      const member = this.byId.get(memberId);
      if (member && member.socket) out.push(member);
    }
    return out;
  }

  /** P3：向指定 client 发送消息 */
  sendToClient(client, payload) {
    if (client && client.socket) this._send(client.socket, payload);
  }

  // ---------------- 内部状态处理 ----------------

  _onCall(client, to, peer, wantVideo = false) {
    if (!to || to === client.id) {
      return this._send(client.socket, { type: 'error', message: '不能呼叫自己或空编号' });
    }
    if (client.state !== CLIENT_STATE.IDLE) {
      return this._send(client.socket, { type: 'error', message: '你当前正在通话中' });
    }
    if (client.roomId) {
      return this._send(client.socket, { type: 'error', message: '请先离开会议再发起呼叫' });
    }
    if (!peer) {
      return this._send(client.socket, { type: 'error', message: `编号 ${to} 不在线` });
    }
    if (peer.state !== CLIENT_STATE.IDLE || peer.roomId) {
      return this._send(client.socket, { type: 'busy', from: peer.id });
    }

    client.state = CLIENT_STATE.CALLING;
    client.peerId = peer.id;
    peer.state = CLIENT_STATE.RINGING;
    peer.peerId = client.id;

    this._send(client.socket, {
      type: 'calling', to: peer.id, toUserId: peer.userId ?? null, targetAwake: peer.awake,
    });
    // fromUserId 供来电方解析显示姓名（可选，未登录为 null）
    this._send(peer.socket, { type: 'incoming', from: client.id, fromUserId: client.userId ?? null, video: wantVideo });
    this.onLog(`[信令] ${client.id} 呼叫 ${peer.id}${wantVideo ? '（视频通话）' : ''}${peer.awake ? '' : '（对方处于休眠状态）'}`);
  }

  _onAccept(client, to, peer) {
    if (client.state !== CLIENT_STATE.RINGING || !this._isPeer(client, peer)) {
      return;
    }
    client.state = CLIENT_STATE.IN_CALL;
    peer.state = CLIENT_STATE.IN_CALL;
    this._send(peer.socket, { type: 'accepted', from: client.id, fromUserId: client.userId ?? null });
    this.onLog(`[信令] ${client.id} 接听 ${peer.id}`);
  }

  _onReject(client, to, peer, reason) {
    if (client.state !== CLIENT_STATE.RINGING || !this._isPeer(client, peer)) {
      return;
    }
    this._send(peer.socket, { type: 'rejected', from: client.id, reason: reason || 'rejected' });
    this._reset(client);
    this._reset(peer);
    this.onLog(`[信令] ${client.id} 拒绝 ${peer.id}${reason ? `（${reason}）` : ''}`);
  }

  _onHangup(client, peer, reason) {
    if (!peer || !this._isPeer(client, peer)) return;
    // 透传原因，让对端能显示真实情况（例如"对方麦克风不可用"而不是"对方已挂断"）
    this._send(peer.socket, { type: 'hangup', from: client.id, reason: reason || 'hangup' });
    this._reset(client);
    this._reset(peer);
    this.onLog(`[信令] ${client.id} 挂断 ${peer.id}${reason ? `（${reason}）` : ''}`);
  }

  /** 客户端主动声明进入后台（页面隐藏） */
  _onSleep(client) {
    if (!client.awake) return;
    client.awake = false;
    this._broadcast({ type: 'peer-sleeping', id: client.id });
    this.onLog(`[信令] 终端 ${client.id} 进入后台`);
  }

  /** 客户端主动回到前台 */
  _onWake(client) {
    if (client.awake) return;
    client.awake = true;
    client.lastSeen = this.now();
    this._broadcast({ type: 'peer-resumed', id: client.id });
    this.onLog(`[信令] 终端 ${client.id} 回到前台`);
  }

  /** 客户端声明本地已无通话（重连后自愈），清空残留状态并通知对端结束 */
  _onResetCall(client) {
    if (client.peerId) {
      const peer = this.byId.get(client.peerId);
      if (peer) {
        this._send(peer.socket, { type: 'hangup', from: client.id, reason: 'stale' });
        this._reset(peer);
      }
    }
    if (client.state !== CLIENT_STATE.IDLE) {
      this._reset(client);
      this.onLog(`[信令] 终端 ${client.id} 重置了残留通话状态`);
    }
  }

  _isPeer(client, peer) {
    return Boolean(peer && client.peerId === peer.id && peer.peerId === client.id);
  }

  _reset(client) {
    client.state = CLIENT_STATE.IDLE;
    client.peerId = null;
  }

  _generateId() {
    if (this.byId.size >= 10 ** this.codeLength) {
      throw new Error('编号池已耗尽');
    }
    let id;
    do {
      id = String(randomInt(10 ** (this.codeLength - 1), 10 ** this.codeLength));
    } while (this.byId.has(id));
    return id;
  }

  _send(socket, payload) {
    if (!socket || socket.readyState === 3 /* CLOSED */) return;
    try {
      socket.send(JSON.stringify(payload));
    } catch {
      // 连接可能正在关闭，忽略发送失败
    }
  }

  _broadcast(payload, excludeSocket) {
    for (const socket of this.clients.keys()) {
      if (socket !== excludeSocket) this._send(socket, payload);
    }
  }
}

module.exports = { SignalingHub, CLIENT_STATE };
