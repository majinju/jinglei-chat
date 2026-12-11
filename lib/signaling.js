'use strict';

const { randomInt } = require('node:crypto');

/** 进程内 Hub 实例（单服务进程一个）；供服务端旁路注册虚拟与会者，不给客户端任何入口 */
const activeHubs = new Set();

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
    /** P27：后台信使代振铃断开后，仍保留来电/通知的宽限期（毫秒） */
    this.notifyRingGraceMs = options.notifyRingGraceMs ?? 90_000;
    this.now = options.now ?? (() => Date.now());
    this.onLog = options.onLog ?? (() => {});
    /** 下发给浏览器的 ICE 服务器配置 */
    this.iceServers = options.iceServers ?? [];
    /** @type {Map<any, {socket:any, id:string, state:string, peerId:string|null, awake:boolean, lastSeen:number}>} */
    this.clients = new Map();
    /** @type {Map<string, {socket:any, id:string, state:string, peerId:string|null, awake:boolean, lastSeen:number}>} */
    this.byId = new Map();
    /**
     * Phase 0 虚拟与会者（agent:<userId>）：与真实 socket 终端彻底隔离。
     * 绝不写入 byId/clients，因此 listPeers() 与 1:1 呼叫路由天然看不到它们。
     * @type {Map<string, {id:string, userId:number, scope:string, scopeId:string, state:string, socket:null, awake:boolean, kind:string, meta:any}>}
     */
    this.virtualPeers = new Map();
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
    /** 值守中心路由钩子（server.js 注入）：按呼叫标志/呼叫方账号找在岗终端 */
    this.onDutyCall = options.onDutyCall ?? null;
    /**
     * 入会权限校验钩子（server.js 注入）：返回 {ok:boolean, reason?, needPassword?}。
     * 用于服务端权威校验会议是否存在/是否加密——不能只依赖前端 meeting-check，
     * 否则前端校验超时 fail-open 时加密会议可被绕过。未注入时不校验（保持独立用法）。
     */
    this.checkRoomAccess = options.checkRoomAccess ?? null;
    activeHubs.add(this);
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

  /** 新连接接入：普通终端优先复用编号；后台信使始终独立建连，避免顶替 WebView 终端 */
  attach(socket, options = {}) {
    const now = this.now();
    const key = options.clientKey;
    const userId = options.userId ?? null;
    // P22：原生后台消息通道（?notify=1）——收私聊消息；P26：无普通终端时也可兜底接来电。
    const notifyOnly = options.notifyOnly === true;

    let reusable = null;
    // P26：notifyOnly 绝不复用普通终端编号。手机切后台主 WS 断开后，
    // 后台信使若顶替原编号并被标记 notifyOnly，呼叫路由会排除它 → Web 侧误判「不在线」。
    if (!notifyOnly) {
      if (key && this.byKey.has(key)) {
        const candidate = this.byId.get(this.byKey.get(key));
        if (candidate && !candidate.socket) reusable = candidate; // 同一终端重连
      }
      if (!reusable) {
        reusable = [...this.byId.values()].find(
          (client) => !client.socket && !client.notifyOnly && now - client.lastSeen < this.retireTimeout,
        );
      }
    }

    if (reusable) {
      reusable.socket = socket;
      reusable.userId = userId;
      reusable.notifyOnly = false;
      reusable.clientKey = key;
      reusable.awake = true;
      reusable.lastSeen = now;
      const peer = reusable.peerId ? this.byId.get(reusable.peerId) : null;
      // P35/P36：转交来电的 WebView 重连——原样恢复并重新弹来电弹窗。
      // 主叫仍在 CALLING、callId 一致即可接管。必须先判断，避免被下面
      // IN_CALL 分支误当作残留状态 reset 掉。
      // P36：不能再依赖 ringGraceUntil——_handoffNotifyCall 转交成功时会把它清空，
      // 而回前台时 WebView 往往紧接着再断连重连（Activity 重建），此时
      // ringGraceUntil 由 detach 补上；但若未断连、仅是 WS 抖动重连则仍为 null。
      // handedOff 标记本身就是「这是后台转交来的来电」的强证据，不该被当残留清掉。
      const selfRing = reusable.state === CLIENT_STATE.RINGING && reusable.handedOff
        && peer && peer.socket && peer.state === CLIENT_STATE.CALLING
        && peer.callId === reusable.callId;
      let handedOff = null;
      if (selfRing) {
        reusable.ringGraceUntil = null;
        handedOff = {
          type: 'incoming', from: peer.id, fromUserId: peer.userId ?? null,
          video: reusable.callVideo === true, callId: reusable.callId,
          handedOff: true, resumedRing: true,
        };
        this.onLog(`[信令] 转交来电 ${reusable.callId} 的 WebView 重连，已重新弹出来电`);
      } else {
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
        // P26：回前台重连时把后台信使正在振铃的来电转交给 WebView。
        handedOff = this._handoffNotifyCall(reusable, key, false, reusable.userId ?? userId);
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
        callState: reusable.state,
        callId: reusable.callId ?? null,
        peerId: reusable.peerId ?? null,
        // P36：只要本次 attach 转交了后台来电（payload 随 welcome 一起发），就标记恢复振铃。
        // 旧逻辑只看 handedOff.resumedRing（只有 selfRing 分支才有），导致
        // _handoffNotifyCall 转交场景 welcome 带 callState=ringing 但 resumedRing=false，
        // 客户端据此发 reset-call，把刚转交的来电当成残留清掉（主叫收到 stale 挂断）。
        resumedRing: Boolean(handedOff),
      });
      if (handedOff) this._send(socket, handedOff);
      this._broadcast({ type: 'peer-resumed', id: reusable.id }, socket);
      if (userId && this.onUserOnline) this.onUserOnline(userId, reusable);
      this.onLog(`[信令] 终端恢复上线 ${reusable.id}`);
      return reusable;
    }

    const id = this._generateId();
    const client = {
      socket, id, userId, notifyOnly,
      clientKey: key,
      // 后台信使用同一 clientKey 关联 WebView，但绝不写入 byKey
      linkedKey: notifyOnly ? key : null,
      state: CLIENT_STATE.IDLE, peerId: null, awake: true, lastSeen: now,
      callVideo: false,
    };
    this.clients.set(socket, client);
    this.byId.set(id, client);
    if (key && !notifyOnly) this.byKey.set(key, id);

    // P27：后台信使重连时接管自己上一次代振铃的来电，避免通知消失、主叫被误挂。
    if (notifyOnly) this._adoptNotifyCall(client, key);
    const handedOff = this._handoffNotifyCall(client, key, false, client.userId ?? userId);
    this._send(socket, {
      type: 'welcome',
      id,
      peers: this.listPeers(id),
      iceServers: this.iceServers,
      resumed: false,
      callState: client.state,
      callId: client.callId ?? null,
      peerId: client.peerId ?? null,
    });
    if (handedOff) this._send(socket, handedOff);
    this._broadcast({ type: 'peer-joined', id }, socket);
    if (userId && this.onUserOnline) this.onUserOnline(userId, client);
    this.onLog(`[信令] 终端接入 ${id}${notifyOnly ? '（后台信使）' : ''}`);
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
        } else if (client.state === CLIENT_STATE.RINGING && peer.state === CLIENT_STATE.CALLING) {
          // P27：后台信使代振铃的连接断开时保留来电与通知，等待用户点通知回前台
          // 或信使自动重连接管。直接剔除会让主叫立刻看到"对方已离线"。
          // P35：转交后的 WebView 也会因 Activity 重建短暂断连，同样保留来电。
          if (client.notifyOnly || client.handedOff) {
            client.ringGraceUntil = this.now() + this.notifyRingGraceMs;
            this.onLog(`[信令] ${client.notifyOnly ? '后台信使' : '转交 WebView'} ${client.id} 代振铃连接断开，保留来电 ${this.notifyRingGraceMs}ms`);
          } else {
            // P22：被叫的某一振铃终端断开，不能立刻挂掉主叫——
            // 同一账号可能有多个振铃终端（手机+电脑），或原生后台通道重连。
            if (peer.ringTargets) {
              peer.ringTargets.delete(client.id);
              if (peer.ringTargets.size > 0) {
                this.onLog(`[信令] 振铃终端 ${client.id} 断开，主叫仍有 ${peer.ringTargets.size} 个终端在振铃`);
              } else {
                this._send(peer.socket, { type: 'hangup', from: client.id, reason: 'peer-left' });
                this._reset(peer);
              }
            } else {
              this._send(peer.socket, { type: 'hangup', from: client.id, reason: 'peer-left' });
              this._reset(peer);
            }
            this._reset(client);
          }
        } else if (!client.notifyOnly) {
          // 原生后台消息通道（notifyOnly）不参与通话，其断开不应误挂主叫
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
      // P27：后台信使代振铃宽限期到期且无人接听，才通知主叫"未接听"
      if ((client.notifyOnly || client.handedOff) && client.ringGraceUntil && now > client.ringGraceUntil) {
        const caller = client.peerId ? this.byId.get(client.peerId) : null;
        if (caller && caller.state === CLIENT_STATE.CALLING && caller.callId === client.callId) {
          this._send(caller.socket, { type: 'hangup', from: client.id, reason: 'no-answer' });
          this._reset(caller);
        }
        this._reset(client);
        this.onLog(`[信令] ${client.notifyOnly ? '后台信使' : '转交 WebView'}代振铃超时，已通知主叫`);
        continue;
      }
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
      case 'duty-call': {
        // 值守中心：服务端按呼叫标志 + 呼叫方账号路由到在线在岗账号，
        // 网关侧无需知道任何值守账号，也不允许指定被叫。
        if (!this.onDutyCall) {
          return this._send(socket, { type: 'error', message: '值守中心未启用' });
        }
        Promise.resolve(this.onDutyCall(client, String(msg.flag || 'duty').slice(0, 32)))
          .then((result) => {
            if (result && result.ok === false) {
              this._send(socket, {
                type: 'duty-unavailable', flag: result.flag || 'duty',
                code: result.code || 'NO_ONLINE_AGENT',
                // resolveTargets 已给出具体原因（没人值班 / 有人值班但都离线），优先用它
                message: result.code === 'NO_FLAG'
                  ? '呼叫标志未配置'
                  : (result.message || '当前没有在线在岗的值守人员'),
              });
            }
          })
          .catch((err) => this._send(socket, { type: 'error', message: `值守呼叫失败：${err.message}` }));
        break;
      }
      case 'call-friend': {
        // P3+：按账号（userId）呼叫好友的在线终端，替代手输编号的呼叫方式。
        // P10：同一账号可能有手机/电脑/多个标签同时在线，来电必须送到全部终端，
        // 否则会打到后台冻结的那条连接，表现为「手机呼叫电脑没反应，挂断后才出消息」。
        const targetUserId = Number(msg.userId);
        if (targetUserId && targetUserId === client.userId) {
          return this._send(client.socket, { type: 'error', message: '不能呼叫自己或空编号' });
        }
        const targets = this.findAllClientsByUserId(targetUserId);
        // P26：安卓切后台后 WebView 主 WS 可能已断，只有原生后台信使在线。
        // 这类连接不能承载 WebRTC，但可以作为来电提醒端点，避免误报「对方不在线」。
        const notifyTargets = this.findNotifyClientsByUserId(targetUserId);
        if (!targets.length && !notifyTargets.length) {
          return this._send(client.socket, { type: 'error', message: '对方不在线，稍后再试' });
        }
        this._onCallFriend(client, targets, notifyTargets, msg.video === true, targetUserId);
        break;
      }
      case 'call':
        this._onCall(client, to, peer, msg.video === true);
        break;
      case 'accept':
        this._onAccept(client, to, peer);
        break;
      case 'reject':
        this._onReject(client, to, peer, msg.reason, msg.callId);
        break;
      case 'hangup':
        this._onHangup(client, peer, msg.reason);
        break;
      case 'bg-state': {
        // P26/P36：原生 Activity 生命周期是权威（WebView visibilitychange 在 vivo 等
        // ROM 上会误报）。后台信使用同一 clientKey 告诉服务端对应 WebView 是否已退后台。
        if (client.notifyOnly && client.linkedKey) {
          const foreground = msg.foreground !== false;
          const all = [...this.clients.values()];
          let targets = all.filter(
            (c) => !c.notifyOnly && c.socket && c.clientKey === client.linkedKey && c.userId === client.userId,
          );
          // P36：clientKey 因页面重载/启动时序不一致时对不上时，按 userId 兜底。
          // 宁可多标一个终端休眠，也不能让呼叫落到已冻结的 WebView 而不走后台信使。
          if (!targets.length) {
            targets = all.filter((c) => !c.notifyOnly && c.socket && c.userId === client.userId);
          }
          for (const target of targets) {
            if (target.awake === foreground) continue;
            target.awake = foreground;
            target.lastSeen = this.now();
            this._broadcast(
              foreground ? { type: 'peer-resumed', id: target.id } : { type: 'peer-sleeping', id: target.id },
              target.socket,
            );
            this.onLog(`[信令] 终端 ${target.id} 由原生上报${foreground ? '回到前台' : '退到后台'}`);
          }
          // P37c：给信使回执，让它能据此判断连接真实存活（ROM 冻结会丢 onClosed 回调，
          // 仅靠 WebSocket 对象判活不可靠）。信使超过阈值没收到 ack 就主动重连。
          this._send(client.socket, { type: 'bg-state-ack', at: this.now() });
        }
        break;
      }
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
        Promise.resolve(this._onRoomJoin(client, msg.roomId, msg.mode, msg)).catch((err) => {
          this._send(client.socket, { type: 'error', message: `入会校验失败：${err?.message || err}` });
        });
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

  /** 在线终端列表（可排除自己）——只含真实 socket 终端，虚拟智能体绝不混入 */
  listPeers(excludeId) {
    return [...this.byId.values()]
      .filter((c) => c.id !== excludeId)
      .map((c) => ({
        id: c.id,
        busy: c.state !== CLIENT_STATE.IDLE,
        awake: c.awake,
      }));
  }

  // ---------------- 虚拟与会者（Phase 0：仅身份骨架，无 socket / 无媒体） ----------------

  /**
   * 注册服务端受控的虚拟与会者。peerId 固定为 agent:<userId>，不给客户端任何凭证。
   * 重复注册同一 userId 时幂等更新（同一时刻一个虚拟身份）。
   * @param {{peerId?:string, userId:number, scope:string, scopeId:string, state?:string, meta?:any}} info
   */
  registerVirtualPeer({ peerId, userId, scope, scopeId, state = 'PRESENT', meta = null } = {}) {
    const uid = Number(userId);
    if (!uid) return null;
    const id = String(peerId || `agent:${uid}`);
    const record = {
      id,
      userId: uid,
      scope: String(scope || ''),
      scopeId: String(scopeId ?? ''),
      state: state === 'LISTENING' ? 'LISTENING' : 'PRESENT',
      socket: null,
      awake: true,
      kind: 'agent',
      meta: meta || null,
    };
    this.virtualPeers.set(id, record);
    this.onLog(`[agent-participant] 虚拟 peer 注册 ${id}（${record.scope}:${record.scopeId}）`);
    return { ...record };
  }

  /** 注销虚拟与会者；返回是否确实移除 */
  unregisterVirtualPeer(peerId) {
    const id = typeof peerId === 'number' ? `agent:${peerId}` : String(peerId || '');
    const removed = this.virtualPeers.delete(id);
    if (removed) this.onLog(`[agent-participant] 虚拟 peer 注销 ${id}`);
    return removed;
  }

  /** 轻量状态迁移（Phase 0 只有 PRESENT/LISTENING） */
  setVirtualPeerState(peerId, state) {
    const record = this.virtualPeers.get(String(peerId || ''));
    if (!record) return null;
    record.state = state === 'LISTENING' ? 'LISTENING' : 'PRESENT';
    return { ...record };
  }

  /**
   * 虚拟与会者列表：供群/会议成员列表渲染 AI 徽标。
   * 与 listPeers() 严格分离——它不表示「在线终端」，也不参与呼叫路由。
   */
  listVirtualPeers({ scope, scopeId } = {}) {
    return [...this.virtualPeers.values()]
      .filter((v) => (!scope || v.scope === String(scope))
        && (scopeId === undefined || scopeId === null || v.scopeId === String(scopeId)))
      .map((v) => ({ ...v }));
  }

  // ---------------- 多人会议房间 ----------------

  /** 加入房间（与 1:1 呼叫互斥）；房间不存在时自动创建 */
  async _onRoomJoin(client, roomId, mode, meta = {}) {
    const id = typeof roomId === 'string' ? roomId.trim().toUpperCase() : '';
    if (!/^[A-Z0-9-]{4,16}$/.test(id)) {
      return this._send(client.socket, { type: 'error', message: '会议号需为 4~16 位字母、数字或连字符' });
    }
    if (client.state !== CLIENT_STATE.IDLE) {
      return this._send(client.socket, { type: 'error', message: '请先结束当前通话再加入会议' });
    }
    // 服务端权威校验：会议是否存在/是否加密，不能只靠前端 meeting-check。
    // checkRoomAccess 由 server.js 注入（直查数据库），未注入时不校验（独立用法）。
    if (this.checkRoomAccess) {
      const access = await this.checkRoomAccess(id, meta.password, client);
      if (access && access.ok === false) {
        const reason = access.reason || (access.needPassword ? '该会议设置了密码，请输入会议密码' : '无法加入该会议');
        this._send(client.socket, { type: 'room-join-denied', roomId: id, needPassword: !!access.needPassword, reason });
        return;
      }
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
    // 首人入会写开始时间；后续成员入会时再调一次用于「自愈」——
    // startMeeting 幂等且 started_at 用 COALESCE 保留首次值，
    // 可修复历史上被误置为 ended 的会议记录，避免"有人在场却进不来"。
    if (this.onRoomStart) {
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

  /**
   * P6：按 userId 找全部在线终端（通知需送达同一账号的每个页面）
   * P22：默认排除原生后台消息通道（notifyOnly）——它能收私聊消息，但无法处理
   * WebRTC 通话信令，参与呼叫路由会导致来电被吞、对方误判离线。
   * @param {number} userId
   * @param {boolean} includeNotify 消息推送场景需设为 true，让后台通知通道也收到私聊
   */
  findAllClientsByUserId(userId, includeNotify = false) {
    const out = [];
    for (const client of this.clients.values()) {
      if (client.userId !== userId || !client.socket) continue;
      if (client.notifyOnly && !includeNotify) continue;
      out.push(client);
    }
    return out;
  }

  /**
   * P26：原生后台信使通道列表。它们能收私聊与来电提醒，但不能承载 WebRTC。
   * 仅当该账号没有任何普通在线终端时，才作为来电兜底端点参与振铃。
   */
  findNotifyClientsByUserId(userId) {
    const out = [];
    for (const client of this.clients.values()) {
      // 必须带 WebView 的 clientKey，否则回前台时无法把来电转交回页面
      if (client.userId === userId && client.socket && client.notifyOnly && client.linkedKey) out.push(client);
    }
    return out;
  }

  /**
   * 找同一终端 key 名下、正代振铃的来电（含连接断开但仍在宽限期内的）。
   * P35：除了后台信使(notifyOnly)，还包括已转交 WebView 后短暂断连的终端(handedOff)。
   */
  _findPendingNotifyCall(key, exclude = null, userId = null) {
    if (!key && !userId) return null;
    let fallback = null;
    for (const client of this.byId.values()) {
      if (client === exclude) continue;
      if (client.state !== CLIENT_STATE.RINGING || !client.callId) continue;
      const keyMatch = key && ((client.notifyOnly && client.linkedKey === key)
        || (client.handedOff && client.clientKey === key));
      // P37：独立进程后 WebView Activity 重建会用新 clientKey 重连，与信使 linkedKey 不一致。
      // 与 bg-state 的兜底对称——按 userId 找同账号仍在振铃的后台信使终端。
      const userMatch = userId && client.notifyOnly && client.userId === userId;
      if (keyMatch || userMatch) {
        if (client.socket || (client.ringGraceUntil && client.ringGraceUntil > this.now())) {
          if (keyMatch) return client; // 精确匹配优先
          if (!fallback) fallback = client; // userId 兜底记下第一个
        }
      }
    }
    return fallback;
  }

  /**
   * P27：后台信使重连后接管上一次代振铃的来电，并重新弹出来电通知。
   * 不这么做的话，原生 WS 重连会让通知消失、主叫在振铃宽限期内无人可接。
   */
  _adoptNotifyCall(client, key) {
    if (!client.notifyOnly) return false;
    const pending = this._findPendingNotifyCall(key, client, client.userId);
    if (!pending) return false;
    const caller = this.byId.get(pending.peerId);
    if (!caller || caller.state !== CLIENT_STATE.CALLING || caller.callId !== pending.callId) {
      this._reset(pending);
      return false;
    }
    client.state = CLIENT_STATE.RINGING;
    client.peerId = pending.peerId;
    client.callId = pending.callId;
    client.callVideo = pending.callVideo === true;
    client.ringGraceUntil = null;
    if (caller.ringTargets) {
      caller.ringTargets.delete(pending.id);
      caller.ringTargets.add(client.id);
    } else {
      caller.ringTargets = new Set([client.id]);
    }
    this._reset(pending);
    this._send(client.socket, {
      type: 'incoming', from: caller.id, fromUserId: caller.userId ?? null,
      video: client.callVideo, callId: client.callId, viaNotify: true,
    });
    this.onLog(`[信令] 后台信使重连接管来电 ${client.callId}：${pending.id} → ${client.id}`);
    return true;
  }

  /**
   * P26：WebView 重连/回前台后，把后台信使代振铃的来电转交回普通终端，
   * 让正常来电弹窗与 WebRTC 协商继续在 WebView 里完成。
   */
  _handoffNotifyCall(client, key, sendIncoming = true, userId = null) {
    if ((!key && !userId) || client.notifyOnly || client.state !== CLIENT_STATE.IDLE) return null;
    const pending = this._findPendingNotifyCall(key, null, userId);
    if (!pending) return null;
    const caller = this.byId.get(pending.peerId);
    if (!caller || caller.state !== CLIENT_STATE.CALLING || caller.callId !== pending.callId) {
      this._reset(pending);
      return null;
    }
    const payload = {
      type: 'incoming',
      from: caller.id,
      fromUserId: caller.userId ?? null,
      video: pending.callVideo === true,
      callId: pending.callId,
      handedOff: true,
    };
    client.state = CLIENT_STATE.RINGING;
    client.peerId = caller.id;
    client.callId = pending.callId;
    client.callVideo = payload.video;
    // P35：标记这是从后台信使转交来的来电。Activity 重建会导致 WebView
    // 在转交后短暂断连，detach 时须像后台信使一样保留来电等待重连，
    // 否则 ringTargets 清空会给主叫发 peer-left（表现为「对方已离线」）。
    client.handedOff = true;
    client.ringGraceUntil = null;
    caller.peerId = client.id;
    if (caller.ringTargets) {
      caller.ringTargets.delete(pending.id);
      caller.ringTargets.add(client.id);
    } else {
      caller.ringTargets = new Set([client.id]);
    }
    // 主叫页面此前记的是后台信使编号，必须同步切换到 WebView 编号，
    // 否则 accept 后的 offer/ICE 仍发给无法处理信令的后台信使。
    this._send(caller.socket, {
      type: 'calling', to: client.id, toUserId: client.userId ?? null,
      targetAwake: true, callId: pending.callId,
      ringCount: caller.ringTargets.size, viaNotify: false, peerChanged: true,
    });
    this._reset(pending);
    if (sendIncoming) this._send(client.socket, payload);
    this.onLog(`[信令] 后台来电已转交 WebView：${pending.id} → ${client.id}`);
    return payload;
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

  /** 生成一次呼叫的关联 id：多终端振铃/接听/取消必须属于同一次呼叫 */
  _newCallId() {
    return `${this.now().toString(36)}-${randomInt(1000, 9999)}`;
  }

  /** 按终端编号呼叫（兼容旧入口）；虚拟 peer 不可呼叫 */
  _onCall(client, to, peer, wantVideo = false) {
    if (!to || to === client.id) {
      return this._send(client.socket, { type: 'error', message: '不能呼叫自己或空编号' });
    }
    if (peer?.kind === 'agent') {
      return this._send(client.socket, { type: 'error', message: '智能体不支持通话呼叫' });
    }
    if (!peer) {
      return this._send(client.socket, { type: 'error', message: `编号 ${to} 不在线` });
    }
    this._startCall(client, [peer], wantVideo, peer.userId ?? null);
  }

  /** 按账号呼叫：优先全部普通在线终端；只有后台信使在线时用它兜底提醒 */
  _onCallFriend(client, targets, notifyTargets, wantVideo, targetUserId) {
    this._startCall(client, targets, wantVideo, targetUserId, notifyTargets);
  }

  /**
   * 值守中心呼叫：对服务端选出的在岗终端同时振铃；
   * 完全复用现有呼叫状态机（首个接听者拿到会话，其他终端收到 answered-elsewhere）。
   */
  callDuty(client, targets, meta = null) {
    const users = [...new Set(targets.map((t) => Number(t.userId)).filter(Boolean))];
    const clients = [];
    for (const userId of users) {
      for (const c of this.findAllClientsByUserId(userId)) {
        if (c.socket && c.awake && c.state === 'idle' && !c.roomId) clients.push(c);
      }
    }
    this.onLog(`[值守中心] 呼叫请求 呼叫方=${client.id}/${client.state} 目标账号=${users.join(',') || '-'} 可用终端=${clients.length}`);
    if (!clients.length) {
      // 便于运维定位：坐席账号有登记但当前无「在线+前台+空闲」终端时，呼叫无法振铃
      const busy = users.map((u) => {
        const all = this.findAllClientsByUserId(u);
        return `${u}(${all.map((c) => `${c.id}:${c.state}${c.awake ? '' : ':sleep'}`).join('|') || '无终端'})`;
      }).join(' ');
      this.onLog(`[值守中心] ${client.id} 呼叫失败：无可用坐席终端 ${busy}`);
      return false;
    }
    this._startCall(client, clients, false, users[0], [], meta);
    return true;
  }

  /**
   * 某账号当前可发起呼叫的终端：在线、空闲、不在会议。前台优先，不要求前台。
   * 后台页签（休眠）照样能承载通话，按「前台」硬卡会误报「呼叫方不在线」。
   */
  callerClients(callerUserId) {
    const online = this.findAllClientsByUserId(Number(callerUserId))
      .filter((c) => c.socket && c.state === CLIENT_STATE.IDLE && !c.roomId);
    const awake = online.filter((c) => c.awake);
    return awake.length ? awake : online;
  }

  /**
   * 第三方接入：由服务端发起呼叫，呼叫方为指定账号的一个在线终端。
   * candidates 是目标终端数组（由 API 层从 duty 路由或按账号查出）。
   * 返回 { ok, code, callId }，便于 REST 接口回传调用方。
   */
  apiCall(callerUserId, candidates, { wantVideo = false, meta = null } = {}) {
    const callers = this.callerClients(callerUserId);
    if (!callers.length) return { ok: false, code: 'CALLER_OFFLINE', callId: null };
    const targets = (candidates || []).filter((c) => c && c.socket && c.state === CLIENT_STATE.IDLE && !c.roomId);
    if (!targets.length) return { ok: false, code: 'TARGET_OFFLINE', callId: null };
    const client = callers[0];
    this._startCall(client, targets, wantVideo === true, targets[0]?.userId ?? null, [], meta);
    return { ok: true, callId: client.callId || null };
  }

  _startCall(client, candidates, wantVideo, toUserId, notifyCandidates = [], meta = null) {
    if (client.state !== CLIENT_STATE.IDLE) {
      this.onLog(`[信令] ${client.id} 发起呼叫被拒：当前状态 ${client.state}`);
      return this._send(client.socket, { type: 'error', message: '你当前正在通话中' });
    }
    if (client.roomId) {
      return this._send(client.socket, { type: 'error', message: '请先离开会议再发起呼叫' });
    }
    const idle = candidates.filter((c) => c && c.socket && c.state === CLIENT_STATE.IDLE && !c.roomId);
    if (!idle.length && !notifyCandidates.length) {
      const busyTarget = candidates.find(Boolean);
      return this._send(client.socket, { type: 'busy', from: busyTarget?.id ?? null });
    }
    // P26：没有活跃的普通终端时，优先让后台信使代振铃（原生可弹来电提醒）。
    // 只有完全没有后台信使时，才退回唤醒休眠的 WebView 终端（旧行为）。
    const awake = idle.filter((c) => c.awake);
    let ringCandidates = awake.length ? awake : idle;
    let viaNotify = false;
    if (!awake.length && notifyCandidates.length) {
      const notifyIdle = notifyCandidates.filter(
        (c) => c && c.socket && c.state === CLIENT_STATE.IDLE && !c.roomId,
      );
      if (notifyIdle.length) {
        ringCandidates = notifyIdle;
        viaNotify = true;
      }
    }
    if (!ringCandidates.length) {
      const busyTarget = candidates.find(Boolean) || notifyCandidates.find(Boolean);
      return this._send(client.socket, { type: 'busy', from: busyTarget?.id ?? null });
    }
    const ringTargets = ringCandidates;
    const primary = ringTargets[0];
    const callId = this._newCallId();

    client.state = CLIENT_STATE.CALLING;
    client.peerId = primary.id;
    client.callId = callId;
    client.ringTargets = new Set(ringTargets.map((c) => c.id));
    for (const target of ringTargets) {
      target.state = CLIENT_STATE.RINGING;
      target.peerId = client.id;
      target.callId = callId;
      if (viaNotify) {
        target.awake = true;
        target.callVideo = wantVideo === true;
      }
    }

    this._send(client.socket, {
      type: 'calling', to: primary.id, toUserId: toUserId ?? null,
      // 反向呼叫时对端是网关设备（不是好友），名称由服务端给，否则界面只能显示终端编号
      toName: meta?.targetName || null,
      targetAwake: primary.awake, callId, ringCount: ringTargets.length,
      viaNotify,
    });
    for (const target of ringTargets) {
      this._send(target.socket, {
        type: 'incoming', from: client.id, fromUserId: client.userId ?? null,
        video: wantVideo === true, callId, viaNotify,
        ...(meta || {}),
      });
    }
    this.onLog(`[信令] ${client.id} 呼叫 ${ringTargets.map((c) => c.id).join(',')}${wantVideo ? '（视频通话）' : ''}${primary.awake ? '' : '（对方处于休眠状态）'}${viaNotify ? '（后台信使代振铃）' : ''}`);
  }

  /** 振铃中的任意终端接听：其他终端立即收到「已在别处接听」 */
  _onAccept(client) {
    if (client.state !== CLIENT_STATE.RINGING || !client.callId) return;
    const caller = this.byId.get(client.peerId);
    if (!caller || caller.state !== CLIENT_STATE.CALLING || caller.callId !== client.callId) return;

    caller.peerId = client.id; // SDP/ICE 后续只与接听者这一条连接交换
    caller.state = CLIENT_STATE.IN_CALL;
    client.state = CLIENT_STATE.IN_CALL;
    for (const id of caller.ringTargets ?? []) {
      if (id === client.id) continue;
      const other = this.byId.get(id);
      if (!other) continue;
      this._send(other.socket, { type: 'hangup', from: client.id, reason: 'answered-elsewhere' });
      this._reset(other);
    }
    caller.ringTargets = null;
    client.ringTargets = null;
    this._send(caller.socket, { type: 'accepted', from: client.id, fromUserId: client.userId ?? null, callId: client.callId });
    this.onLog(`[信令] ${client.id} 接听 ${caller.id}`);
  }

  /** 拒绝：仍在振铃的其他终端继续响铃；全部拒绝才通知主叫 */
  _onReject(client, to, peer, reason, msgCallId) {
    if (client.state !== CLIENT_STATE.RINGING) return;
    const callId = msgCallId || client.callId;
    const caller = this.byId.get(client.peerId);
    this._reset(client);
    if (!caller || caller.state !== CLIENT_STATE.CALLING) return;
    // 旧客户端不携带 callId，保持兼容；携带时必须匹配本次呼叫
    if (callId && caller.callId && caller.callId !== callId) return;
    caller.ringTargets?.delete(client.id);
    if (!caller.ringTargets?.size) {
      this._send(caller.socket, { type: 'rejected', from: client.id, reason: reason || 'rejected' });
      this._reset(caller);
    }
    this.onLog(`[信令] ${client.id} 拒绝${reason ? `（${reason}）` : ''}`);
  }

  _onHangup(client, peer, reason) {
    const target = peer || (client.peerId ? this.byId.get(client.peerId) : null);
    if (!target) return;

    // 主叫取消：振铃中的所有终端都要立刻停止
    if (client.state === CLIENT_STATE.CALLING && client.ringTargets?.size) {
      for (const id of client.ringTargets) {
        const other = this.byId.get(id);
        if (other) {
          this._send(other.socket, { type: 'hangup', from: client.id, reason: reason || 'hangup' });
          this._reset(other);
        }
      }
      this._reset(client);
      this.onLog(`[信令] ${client.id} 取消呼叫`);
      return;
    }
    // 被叫在振铃阶段直接挂断：等价于拒绝
    if (client.state === CLIENT_STATE.RINGING) {
      this._onReject(client, null, target, reason || 'hangup');
      return;
    }
    if (!this._isPeer(client, target)) return;
    this._send(target.socket, { type: 'hangup', from: client.id, reason: reason || 'hangup' });
    this._reset(client);
    this._reset(target);
    this.onLog(`[信令] ${client.id} 挂断 ${target.id}${reason ? `（${reason}）` : ''}`);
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
    const wasAsleep = !client.awake;
    client.awake = true;
    client.lastSeen = this.now();
    // P26：即使 WS 未重连，回前台的 wake 也要接回后台信使代振铃的来电。
    this._handoffNotifyCall(client, client.clientKey, true, client.userId);
    if (wasAsleep) {
      this._broadcast({ type: 'peer-resumed', id: client.id });
      this.onLog(`[信令] 终端 ${client.id} 回到前台`);
    }
  }

  /**
   * 客户端声明本地已无通话（重连后自愈）。
   * P10：只有服务端确实认为该终端处于通话状态时才能影响对端；
   * 空闲终端携带残留 peerId 调 reset 不得挂断别人当前正在进行的通话。
   */
  _onResetCall(client) {
    if (client.state === CLIENT_STATE.IDLE) {
      client.peerId = null;
      client.callId = null;
      client.ringTargets = null;
      return;
    }
    if (client.state === CLIENT_STATE.CALLING && client.ringTargets?.size) {
      for (const id of client.ringTargets) {
        const other = this.byId.get(id);
        if (other) {
          this._send(other.socket, { type: 'hangup', from: client.id, reason: 'stale' });
          this._reset(other);
        }
      }
    } else if (client.state === CLIENT_STATE.RINGING) {
      const caller = this.byId.get(client.peerId);
      if (caller?.state === CLIENT_STATE.CALLING && caller.callId === client.callId) {
        this._send(caller.socket, { type: 'rejected', from: client.id, reason: 'stale' });
        this._reset(caller);
      }
    } else if (client.peerId) {
      const peer = this.byId.get(client.peerId);
      if (peer) {
        this._send(peer.socket, { type: 'hangup', from: client.id, reason: 'stale' });
        this._reset(peer);
      }
    }
    this._reset(client);
    this.onLog(`[信令] 终端 ${client.id} 重置了残留通话状态`);
  }

  _isPeer(client, peer) {
    return Boolean(peer && client.peerId === peer.id && peer.peerId === client.id);
  }

  _reset(client) {
    client.state = CLIENT_STATE.IDLE;
    client.peerId = null;
    client.callId = null;
    client.ringTargets = null;
    client.ringGraceUntil = null;
    client.callVideo = false;
    client.handedOff = false;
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

module.exports = { SignalingHub, CLIENT_STATE, allHubs: () => [...activeHubs] };
