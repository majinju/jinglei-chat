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
  publicUser,
} = require('../db');

function createChatService({ db, hub }) {
  if (!db || !hub) throw new Error('createChatService 需要 db 与 hub');

  function reply(client, type, payload) {
    hub.sendToClient(client, { type, ...payload });
  }

  /** 校验 userId 是否为房间成员 */
  function inRoom(userId, roomId) {
    if (!roomId) return false;
    return hub.roomClients(roomId).some((c) => c.userId === userId);
  }

  function handle(userId, msg) {
    if (!userId || !msg || typeof msg.type !== 'string') return false;
    const type = msg.type;
    if (!type.startsWith('chat-') && !type.startsWith('dm-') && !type.startsWith('friend-') && !type.startsWith('contact-')) {
      return false;
    }
    const me = hub.findClientByUserId(userId);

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
        // 发送者回执
        if (me) reply(me, 'dm-message', { scope: 'dm', peerId: toUserId, message: payload, ack: true });
        // 对方在线则直推；离线留库，上线通过 dm-history 拉取
        const peer = hub.findClientByUserId(toUserId);
        if (peer) reply(peer, 'dm-message', { scope: 'dm', peerId: userId, message: payload });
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

      // ---------- 好友 ----------
      case 'friend-search': {
        const users = findUsersByQuery(db, String(msg.q || '').trim()).filter((u) => u.id !== userId);
        if (me) reply(me, 'friend-search-result', { users });
        return true;
      }
      case 'friend-request': {
        const toUserId = Number(msg.toUserId);
        if (!toUserId || toUserId === userId) return true;
        sendFriendRequest(db, userId, toUserId);
        const peer = hub.findClientByUserId(toUserId);
        if (peer) reply(peer, 'friend-requested', { from: publicUser(require('../db').findUserById(db, userId)) });
        if (me) reply(me, 'friend-request-sent', { toUserId });
        return true;
      }
      case 'friend-accept': {
        const fromId = Number(msg.fromUserId);
        acceptFriendRequest(db, userId, fromId);
        const peer = hub.findClientByUserId(fromId);
        if (peer) reply(peer, 'friend-accepted', { from: publicUser(require('../db').findUserById(db, userId)) });
        if (me) reply(me, 'friend-list-result', { friends: listFriends(db, userId) });
        return true;
      }
      case 'friend-reject': {
        // 拒绝即删除申请记录
        const fromId = Number(msg.fromUserId);
        const a = Math.min(userId, fromId); const b = Math.max(userId, fromId);
        db.prepare('DELETE FROM friendships WHERE user_a=? AND user_b=?').run(a, b);
        if (me) reply(me, 'friend-list-result', { friends: listFriends(db, userId) });
        return true;
      }
      case 'friend-block': {
        blockFriend(db, userId, Number(msg.toUserId));
        if (me) reply(me, 'friend-list-result', { friends: listFriends(db, userId) });
        return true;
      }
      case 'friend-list': {
        if (me) reply(me, 'friend-list-result', { friends: listFriends(db, userId) });
        return true;
      }
      case 'friend-pending': {
        const rows = db.prepare(
          'SELECT user_a,user_b,requester FROM friendships WHERE status=?',
        ).all('pending');
        const pending = rows
          .filter((r) => r.user_a === userId || r.user_b === userId)
          .map((r) => ({
            requester: r.requester,
            user: publicUser(require('../db').findUserById(db, r.requester === r.user_a ? r.user_b : r.user_a)),
          }))
          .filter((x) => x.user);
        if (me) reply(me, 'friend-pending-result', { pending });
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

  return { handle };
}

module.exports = { createChatService };
