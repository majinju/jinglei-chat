'use strict';

const os = require('node:os');
const mediasoup = require('mediasoup');

/**
 * SFU（Selective Forwarding Unit）服务：mediasoup 封装。
 *
 * 每个房间一个 Router；每个参会者一对 WebRTC Transport（发送 + 接收）。
 * 参会者把自己的音视频轨 publish 成 Producer，其他人通过 Consumer 订阅，
 * 由 mediasoup 在服务端转发 RTP——避免 Mesh 模式下 N 人 N² 条连接的带宽爆炸。
 *
 * 客户端交互走既有 WebSocket 信令的 room-signal 通道，data 格式为：
 *   { kind: 'sfu-join' }                      → 返回 { kind:'sfu-joined', rtpCapabilities }
 *   { kind: 'sfu-create-transport' }          → 返回 { kind:'sfu-transport', ... }
 *   { kind: 'sfu-connect-transport', ... }
 *   { kind: 'sfu-produce', kind, rtpParameters, appData }
 *   { kind: 'sfu-consumers', rtpCapabilities } → 返回新 Consumer 列表
 */
class SfuService {
  constructor(options = {}) {
    this.worker = null;
    this.routers = new Map(); // roomId → { router, peers: Map<id, {sendTransport,recvTransport,producers,consumers}> }
    this.onLog = options.onLog ?? (() => {});
    this.announcedIp = options.announcedIp ?? this._firstLanIp();
    this.rtcMinPort = options.rtcMinPort ?? 40000;
    this.rtcMaxPort = options.rtcMaxPort ?? 40200;
  }

  _firstLanIp() {
    for (const infos of Object.values(os.networkInterfaces())) {
      for (const info of infos ?? []) {
        if (info.family === 'IPv4' && !info.internal) return info.address;
      }
    }
    return '127.0.0.1';
  }

  async init() {
    this.worker = await mediasoup.createWorker({
      logLevel: 'warn',
      rtcMinPort: this.rtcMinPort,
      rtcMaxPort: this.rtcMaxPort,
    });
    this.worker.on('died', () => {
      this.onLog('[SFU] mediasoup worker 意外退出');
      setTimeout(() => process.exit(1), 2000);
    });
    this.mediaCodecs = [
      { kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2 },
      { kind: 'video', mimeType: 'video/VP8', clockRate: 90000, parameters: { 'x-google-start-bitrate': 1000 } },
      { kind: 'video', mimeType: 'video/H264', clockRate: 90000, parameters: { 'packetization-mode': 1, 'level-asymmetry-allowed': 1, 'profile-level-id': '42e01f' } },
    ];
    this.onLog(`[SFU] mediasoup worker 已启动（pid ${this.worker.pid}，公告 IP ${this.announcedIp}）`);
  }

  async close() {
    if (this.worker) this.worker.close();
    this.routers.clear();
  }

  _getRoom(roomId) {
    let room = this.routers.get(roomId);
    if (!room) {
      // 同步创建 Router 需要 await，这里用占位 Promise 避免竞态
      room = { ready: null, router: null, peers: new Map() };
      room.ready = this.worker.createRouter({ mediaCodecs: this.mediaCodecs })
        .then((router) => { room.router = router; return router; });
      room.broadcast = (excludeId, payload) => {
        if (typeof this.broadcast === 'function') this.broadcast(roomId, excludeId, payload);
      };
      this.routers.set(roomId, room);
    }
    return room;
  }

  _transportOptions(transport, id) {
    return {
      kind: 'sfu-transport',
      id: transport.id,
      iceParameters: transport.iceParameters,
      iceCandidates: transport.iceCandidates,
      dtlsParameters: transport.dtlsParameters,
      sctpParameters: transport.sctpParameters,
      producerId: id,
    };
  }

  /**
   * 处理客户端的 SFU 信令。
   * @param {object} ctx - { roomId, peerId, data, reply }
   */
  async handle(ctx) {
    const { roomId, peerId, data, reply } = ctx;
    if (!data || typeof data.kind !== 'string') return;
    const room = this._getRoom(roomId);

    // join 可不等待 router 完成；其余操作必须等待
    if (data.kind === 'sfu-join') {
      const router = await room.ready;
      if (!room.peers.has(peerId)) {
        room.peers.set(peerId, { sendTransport: null, recvTransport: null, producers: [], consumers: [] });
      }
      return reply({ kind: 'sfu-joined', rtpCapabilities: router.rtpCapabilities });
    }

    const router = await room.ready;
    let peer = room.peers.get(peerId);
    if (!peer) {
      peer = { sendTransport: null, recvTransport: null, producers: [], consumers: [] };
      room.peers.set(peerId, peer);
    }

    try {
      switch (data.kind) {
        case 'sfu-create-transport': {
          const sending = data.direction === 'send';
          const transport = await router.createWebRtcTransport({
            listenIps: [{ ip: '0.0.0.0', announcedIp: this.announcedIp }],
            enableUdp: true,
            enableTcp: true,
            preferUdp: true,
            initialAvailableOutgoingBitrate: 1_000_000,
          });
          if (sending) peer.sendTransport = transport;
          else peer.recvTransport = transport;
          transport.on('routerclose', () => {});
          return reply(this._transportOptions(transport, sending ? 'send' : 'recv'));
        }
        case 'sfu-connect-transport': {
          const transport = data.direction === 'send' ? peer.sendTransport : peer.recvTransport;
          if (!transport) return reply({ kind: 'sfu-error', message: 'transport 不存在' });
          await transport.connect({ dtlsParameters: data.dtlsParameters });
          return reply({ kind: 'sfu-connected', direction: data.direction });
        }
        case 'sfu-produce': {
          if (!peer.sendTransport) return reply({ kind: 'sfu-error', message: 'send transport 未建立' });
          const producer = await peer.sendTransport.produce({
            kind: data.mediaKind ?? data.kind,
            rtpParameters: data.rtpParameters,
            appData: { peerId, mediaKind: data.mediaKind ?? data.kind, source: data.source ?? 'camera' },
          });
          peer.producers.push(producer);
          // 通知房间内其他人：有新流可订阅（只发 peerId 与媒体类型，不含 SDP）
          this._broadcastRoom(room, roomId, peerId, {
            kind: 'sfu-new-producer', peerId, mediaKind: producer.appData.mediaKind, source: producer.appData.source,
          });
          this.onLog(`[SFU] ${peerId} 发布 ${producer.appData.mediaKind}（${producer.id}）`);
          return reply({ kind: 'sfu-produced', id: producer.id });
        }
        case 'sfu-consumers': {
          if (!peer.recvTransport) return reply({ kind: 'sfu-error', message: 'recv transport 未建立' });
          const existing = new Set(peer.consumers.map((c) => c.producerId));
          const consumers = [];
          for (const [otherId, other] of room.peers) {
            if (otherId === peerId) continue;
            for (const producer of other.producers) {
              if (producer.closed || existing.has(producer.id)) continue;
              if (!router.canConsume({ producerId: producer.id, rtpCapabilities: data.rtpCapabilities })) continue;
              const consumer = await peer.recvTransport.consume({
                producerId: producer.id,
                rtpCapabilities: data.rtpCapabilities,
                paused: false,
              });
              peer.consumers.push(consumer);
              consumers.push({
                id: consumer.id,
                producerId: producer.id,
                kind: consumer.kind,
                rtpParameters: consumer.rtpParameters,
                peerId: otherId,
                mediaKind: producer.appData.mediaKind,
                source: producer.appData.source,
              });
            }
          }
          return reply({ kind: 'sfu-consumers', consumers });
        }
        case 'sfu-close-producers': {
          for (const source of data.sources ?? ['camera', 'screen']) {
            const producer = peer.producers.find((p) => p.appData.source === source);
            if (producer) {
              producer.close();
              peer.producers = peer.producers.filter((p) => p !== producer);
              this._broadcastRoom(room, roomId, peerId, {
                kind: 'sfu-producer-closed', peerId, mediaKind: producer.appData.mediaKind, source,
              });
            }
          }
          return reply({ kind: 'sfu-producers-closed' });
        }
        default:
          break;
      }
    } catch (err) {
      this.onLog(`[SFU] 处理 ${data.kind} 失败：${err.message}`);
      reply({ kind: 'sfu-error', message: err.message });
    }
  }

  /** 成员离开：关闭其 producer/consumer 与 transport，并通知其他人 */
  leave(roomId, peerId, broadcast) {
    const room = this.routers.get(roomId);
    if (!room) return;
    const peer = room.peers.get(peerId);
    if (!peer) return;
    for (const producer of peer.producers) {
      if (!producer.closed) producer.close();
      broadcast({
        kind: 'sfu-producer-closed', peerId,
        mediaKind: producer.appData.mediaKind, source: producer.appData.source,
      });
    }
    for (const consumer of peer.consumers) if (!consumer.closed) consumer.close();
    try { peer.sendTransport?.close(); } catch { /* 忽略 */ }
    try { peer.recvTransport?.close(); } catch { /* 忽略 */ }
    room.peers.delete(peerId);
    if (room.peers.size === 0) {
      room.router.close();
      this.routers.delete(roomId);
      this.onLog(`[SFU] 房间 ${roomId} 已空，Router 回收`);
    }
  }

  _broadcastRoom(room, roomId, excludeId, payload) {
    // 由调用方注入的实际广播函数；这里通过 room 上的回调实现
    if (typeof room.broadcast === 'function') room.broadcast(excludeId, payload);
  }
}

module.exports = { SfuService };
