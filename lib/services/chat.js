'use strict';

/**
 * 聊天与关系服务（P3）
 * ------------------------------------------------------------------
 * - 群聊（room-signal 的 data.kind==='chat-*' 由前端转发到这里处理落库/广播）；
 * - 私聊 dm-*：仅互为好友可发，离线落库；
 * - 好友 friend-*：搜索/申请/同意/拒绝/拉黑/列表；
 * - 通讯录 contact-group-*。
 * 身份一律取连接的 userId（来自会话），不信客户端自报 from。
 */

const {
  upsertConversation, appendMessage, listMessages, nextSeq,
  sendFriendRequest, acceptFriendRequest, blockFriend, friendStatus, listFriends,
  createContactGroup, addFriendToGroup, listContactGroups, findUsersByQuery,
  markConvRead, unreadCount, listDmConversations,
  publicUser, findUserById,
} = require('../db');

function createChatService({ db, hub }) {
  if (!db || !hub) throw new Error('createChatService 需要 db 与 hub');

  function reply(client, type, payload) {
    hub.sendToClient(client, { type, ...payload });
  }

  /** 推送到某账号的全部在线终端（通知不能只发第一个终端） */
  function replyToUser(userId, type, payload) {
    for (const client of hub.findAllClientsByUserId(userId)) {
      reply(client, type, payload);
    }
  }

  /** 我的待处理好友申请（供申请通知与上线补推共用） */
  function pendingRequestsFor(userId) {
    const rows = db.prepare(
      'SELECT user_a,user_b,requester FROM friendships WHERE status=?',
    ).all('pending');
    return rows
      .filter((r) => r.user_a === userId || r.user_b === userId)
      .map((r) => ({
        requester: r.requester,
        user: publicUser(findUserById(db, r.requester === r.user_a ? r.user_b : r.user_a)),
      }))
      .filter((x) => x.user);
  }

  /** 我的好友列表（附带未读数与在线状态，通讯录/会话列表共用） */
  function friendsWithMeta(userId) {
    return listFriends(db, userId).map((f) => {
      const convId = `dm:${Math.min(userId, f.id)}:${Math.max(userId, f.id)}`;
      return {
        ...f,
        unread: unreadCount(db, convId, userId),
        online: Boolean(hub.findClientByUserId(f.id)),
      };
    });
  }

  /** 我的私聊会话列表（含最后一条消息与未读数） */
  function dmListFor(userId) {
    return listDmConversations(db, userId);
  }

  /**
   * P6：用户上线（含断线重连）补推——离线期间收到的好友申请与私聊消息
   * 即使没有人在申请，也把 pending / 会话列表推下去，让徽标与列表立即就位。
   */
  function notifyOnline(userId) {
    replyToUser(userId, 'friend-pending-result', { pending: pendingRequestsFor(userId) });
    replyToUser(userId, 'dm-list-result', { conversations: dmListFor(userId) });
  }

  /** 校验 userId 是否为房间成员 */
  function inRoom(userId, roomId) {
    if (!roomId) return false;
    return hub.roomClients(roomId).some((c) => c.userId === userId);
  }

  function handle(userId, msg, currentClient) {
    if (!msg || typeof msg.type !== 'string') return false;
    const type = msg.type;
    if (!type.startsWith('chat-') && !type.startsWith('dm-') && !type.startsWith('friend-') && !type.startsWith('contact-')) {
      return false;
    }
    // 匿名连接（未登录）：聊天类消息静默忽略，避免落回信令层报「未知消息类型」
    if (!userId) return true;
    const me = currentClient || hub.findClientByUserId(userId);

    switch (type) {
      // ---------- 群聊 ----------
      case 'chat-send': {
        const roomId = String(msg.roomId || '').trim().toUpperCase();
        if (!roomId || !inRoom(userId, roomId)) {
          if (me) reply(me, 'chat-error', { message: '你不在该会议中' });
          return true;
        }
        const convId = upsertConversation(db, { type: 'room', roomId });
        const seq = nextSeq(db, convId);
        const saved = appendMessage(db, {
          convId, senderId: userId, kind: msg.kind || 'text',
          content: msg.content, meta: msg.meta, clientMid: msg.clientMid,
          seq, createdAt: new Date().toISOString(),
        });
        const payload = saved || {
          convId, senderId: userId, kind: msg.kind || 'text', content: msg.content,
          meta: msg.meta || null, clientMid: msg.clientMid, seq, createdAt: new Date().toISOString(),
        };
        // 广播给房间内所有成员（含发送者，便于多端一致；发送端按 clientMid 去重）
        for (const client of hub.roomClients(roomId)) {
          hub.sendToClient(client, { type: 'chat-message', scope: 'room', roomId, message: payload });
        }
        return true;
      }
      case 'chat-history': {
        const roomId = String(msg.roomId || '').trim().toUpperCase();
        if (!roomId || !inRoom(userId, roomId)) {
          if (me) reply(me, 'chat-error', { message: '你不在该会议中' });
          return true;
        }
        const convId = `room:${roomId}`;
        const messages = listMessages(db, convId, { limit: msg.limit || 100 });
        if (me) reply(me, 'chat-history-result', { scope: 'room', roomId, messages });
        return true;
      }

      // ---------- 私聊 ----------
      case 'dm-send': {
        const toUserId = Number(msg.toUserId);
        const rel = friendStatus(db, userId, toUserId);
        if (!rel || rel.status !== 'accepted') {
          if (me) reply(me, 'dm-error', { message: '需互为好友才能私聊' });
          return true;
        }
        const convId = upsertConversation(db, { type: 'dm', userA: userId, userB: toUserId });
        const seq = nextSeq(db, convId);
        const saved = appendMessage(db, {
          convId, senderId: userId, kind: msg.kind || 'text',
          content: msg.content, meta: msg.meta, clientMid: msg.clientMid,
          seq, createdAt: new Date().toISOString(),
        });
        const payload = saved || {
          convId, senderId: userId, kind: msg.kind || 'text', content: msg.content,
          meta: msg.meta || null, clientMid: msg.clientMid, seq, createdAt: new Date().toISOString(),
        };
        // 发送者已读水位推进到自己刚发的这条
        markConvRead(db, convId, userId, seq);
        // 发送者回执
        if (me) reply(me, 'dm-message', { scope: 'dm', peerId: toUserId, message: payload, ack: true });
        // 对方在线则直推；离线留库，上线通过 notifyOnline 补推
        const peers = hub.findAllClientsByUserId(toUserId);
        if (peers.length) {
          for (const peer of peers) reply(peer, 'dm-message', { scope: 'dm', peerId: userId, message: payload });
          // 同步对端会话列表（最后一条消息 / 未读数）
          replyToUser(toUserId, 'dm-list-result', { conversations: dmListFor(toUserId) });
        }
        return true;
      }
      case 'dm-history': {
        const peerId = Number(msg.peerId);
        const rel = friendStatus(db, userId, peerId);
        if (!rel || rel.status !== 'accepted') {
          if (me) reply(me, 'dm-error', { message: '需互为好友' });
          return true;
        }
        const convId = upsertConversation(db, { type: 'dm', userA: userId, userB: peerId });
        const messages = listMessages(db, convId, { limit: msg.limit || 100 });
        if (me) reply(me, 'chat-history-result', { scope: 'dm', peerId, messages });
        return true;
      }
      // P6：已读回执——客户端打开会话/读完新消息时上报，服务端推进已读水位
      case 'dm-read': {
        const peerId = Number(msg.peerId);
        const convId = `dm:${Math.min(userId, peerId)}:${Math.max(userId, peerId)}`;
        markConvRead(db, convId, userId, Number(msg.upToSeq) || 0);
        // 通知发送方"我读到了"，供其把气泡标为已送达（简化：清零自己未读即可）
        replyToUser(userId, 'dm-list-result', { conversations: dmListFor(userId) });
        return true;
      }
      // P6：私聊会话列表（聊天首页）
      case 'dm-list': {
        if (me) reply(me, 'dm-list-result', { conversations: dmListFor(userId) });
        return true;
      }

      // ---------- 好友 ----------
      case 'friend-search': {
        const users = findUsersByQuery(db, String(msg.q || '').trim()).filter((u) => u.id !== userId);
        if (me) reply(me, 'friend-search-result', { users });
        return true;
      }
      case 'friend-request': {
        const toUserId = Number(msg.toUserId);
        if (!toUserId || toUserId === userId) return true;
        const rel = sendFriendRequest(db, userId, toUserId);
        const from = publicUser(findUserById(db, userId));
        // 全终端推送申请通知（在线即时可达；离线由 notifyOnline 在上线时补推）
        replyToUser(toUserId, 'friend-requested', {
          from,
          pending: pendingRequestsFor(toUserId).length,
        });
        if (me) reply(me, 'friend-request-sent', { toUserId, status: rel?.status });
        return true;
      }
      case 'friend-accept': {
        const fromId = Number(msg.fromUserId);
        acceptFriendRequest(db, userId, fromId);
        const meInfo = publicUser(findUserById(db, userId));
        // 全终端推送：对方（可能多端）刷新好友列表
        replyToUser(fromId, 'friend-accepted', { from: meInfo });
        // 双方好友列表 + 会话列表都刷新（新好友出现在列表中）
        replyToUser(fromId, 'friend-list-result', { friends: friendsWithMeta(fromId) });
        replyToUser(fromId, 'dm-list-result', { conversations: dmListFor(fromId) });
        if (me) reply(me, 'friend-list-result', { friends: friendsWithMeta(userId) });
        return true;
      }
      case 'friend-reject': {
        // 拒绝即删除申请记录
        const fromId = Number(msg.fromUserId);
        const a = Math.min(userId, fromId); const b = Math.max(userId, fromId);
        db.prepare('DELETE FROM friendships WHERE user_a=? AND user_b=?').run(a, b);
        if (me) reply(me, 'friend-list-result', { friends: friendsWithMeta(userId) });
        return true;
      }
      case 'friend-block': {
        blockFriend(db, userId, Number(msg.toUserId));
        if (me) reply(me, 'friend-list-result', { friends: friendsWithMeta(userId) });
        return true;
      }
      case 'friend-list': {
        if (me) reply(me, 'friend-list-result', { friends: friendsWithMeta(userId) });
        return true;
      }
      case 'friend-pending': {
        if (me) reply(me, 'friend-pending-result', { pending: pendingRequestsFor(userId) });
        return true;
      }

      // ---------- 通讯录分组 ----------
      case 'contact-group-create': {
        createContactGroup(db, userId, String(msg.name || '').trim());
        if (me) reply(me, 'contact-groups-result', { groups: listContactGroups(db, userId) });
        return true;
      }
      case 'contact-group-add': {
        addFriendToGroup(db, Number(msg.groupId), Number(msg.friendId));
        if (me) reply(me, 'contact-groups-result', { groups: listContactGroups(db, userId) });
        return true;
      }
      case 'contact-groups': {
        if (me) reply(me, 'contact-groups-result', { groups: listContactGroups(db, userId) });
        return true;
      }
    }
    return false;
  }

  return { handle, notifyOnline };
}

module.exports = { createChatService };
