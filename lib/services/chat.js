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

const bcrypt = require('bcryptjs');
const {
  upsertConversation, appendMessage, listMessages, nextSeq,
  sendFriendRequest, acceptFriendRequest, blockFriend, friendStatus, listFriends,
  setFriendRemark, getFriendProfile,
  createContactGroup, addFriendToGroup, listContactGroups, findUsersByQuery,
  markConvRead, unreadCount, listDmConversations,
  createChatGroup, getChatGroup, listChatGroups, isChatGroupMember, addChatGroupMembers, updateChatGroup, removeChatGroupMember, dissolveChatGroup, chatGroupMemberIds,
  publicUser, findUserById,
  addCallRecord, getMeeting, isRoomActive, startMeeting, endMeeting, createMeeting,
} = require('../db');

/** 秒 → M:SS 或 H:M:SS */
function formatDuration(sec) {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

function createChatService({ db, hub, agentHook, groupHook }) {
  if (!db || !hub) throw new Error('createChatService 需要 db 与 hub');

  /** 房间当前是否还有在线成员（内存态，权威于数据库里的 status） */
  function hasRoomMembers(roomId) {
    const room = hub.rooms?.get?.(roomId);
    return Boolean(room && room.members && room.members.size > 0);
  }

  function reply(client, type, payload) {
    hub.sendToClient(client, { type, ...payload });
  }

  /** 推送到某账号的全部在线终端（通知不能只发第一个终端，含原生后台消息通道） */
  function replyToUser(userId, type, payload) {
    for (const client of hub.findAllClientsByUserId(userId, true)) {
      reply(client, type, payload);
    }
  }

  /**
   * 我相关的好友申请（供申请通知与上线补推共用）
   *
   * 必须区分方向：
   *   incoming=1 别人申请我 → 我要处理（同意/拒绝），计入待处理徽标
   *   incoming=0 我申请别人 → 只能等待或撤回，绝不能出现"同意自己"
   * user 恒为"对方"（不是发起者），requester 恒为发起者 id。
   */
  async function pendingRequestsFor(userId) {
    const rows = await db.prepare(
      'SELECT user_a,user_b,requester FROM friendships WHERE status=?',
    ).all('pending');
    const out = [];
    for (const r of rows) {
      if (r.user_a !== userId && r.user_b !== userId) continue;
      const incoming = r.requester !== userId;
      const peerId = r.requester === userId ? (r.user_a === userId ? r.user_b : r.user_a) : r.requester;
      const user = publicUser(await findUserById(db, peerId));
      if (!user || peerId === userId) continue;
      out.push({ requester: r.requester, peerId, incoming, user });
    }
    return out;
  }

  /** 待我处理的申请条数（徽标用，只算别人申请我的） */
  async function pendingCountFor(userId) {
    const list = await pendingRequestsFor(userId);
    return list.filter((x) => x.incoming).length;
  }

  /** 我的好友列表（附带未读数与在线状态，通讯录/会话列表共用） */
  async function friendsWithMeta(userId) {
    const friends = await listFriends(db, userId);
    const out = [];
    for (const f of friends) {
      const convId = `dm:${Math.min(userId, f.id)}:${Math.max(userId, f.id)}`;
      out.push({
        ...f,
        unread: await unreadCount(db, convId, userId),
        online: Boolean(hub.findClientByUserId(f.id)),
      });
    }
    return out;
  }

  /** 我的私聊会话列表（含最后一条消息与未读数） */
  async function dmListFor(userId) {
    return listDmConversations(db, userId);
  }

  async function pushGroupList(userId) {
    replyToUser(userId, 'group-list-result', { groups: await listChatGroups(db, userId) });
  }
  async function broadcastGroup(gid, type, payload) {
    for (const uid of await chatGroupMemberIds(db, gid)) replyToUser(uid, type, payload);
  }

  /**
   * P6：用户上线（含断线重连）补推——离线期间收到的好友申请与私聊消息
   * 即使没有人在申请，也把 pending / 会话列表推下去，让徽标与列表立即就位。
   */
  async function notifyOnline(userId) {
    replyToUser(userId, 'friend-pending-result', { pending: await pendingRequestsFor(userId) });
    replyToUser(userId, 'dm-list-result', { conversations: await dmListFor(userId) });
    await pushGroupList(userId);
  }

  /** 校验 userId 是否为房间成员 */
  function inRoom(userId, roomId) {
    if (!roomId) return false;
    return hub.roomClients(roomId).some((c) => c.userId === userId);
  }

  // 聊天消息串行处理：数据层是异步的（SQLite / MySQL 二选一），不排队会出现
  // 「两条消息同时取到同一个 seq」或「先发的后落库」，导致消息乱序、未读数错乱。
  let msgChain = Promise.resolve();
  function enqueue(task) {
    msgChain = msgChain.then(task, task).catch((err) => {
      console.error('[聊天] 消息处理失败：', err?.message || err);
    });
    return msgChain;
  }

  // 聊天层实际处理的消息类型（与下方 processMessage 的 case 一一对应）。
  // call-friend / accept / reject / hangup / offer / answer / ice / room-* 都是
  // signaling.js 的信令消息，绝不能出现在这里。
  const HANDLED = new Set([
    'chat-send', 'chat-history',
    'dm-send', 'dm-history', 'dm-read', 'dm-list',
    'call-end',
    'meeting-check', 'meeting-start', 'meeting-end',
    'friend-search', 'friend-request', 'friend-accept', 'friend-reject', 'friend-cancel',
    'friend-block', 'friend-list', 'friend-remark', 'friend-profile', 'friend-pending',
    'contact-group-create', 'contact-group-add', 'contact-groups',
    'group-create', 'group-list', 'group-detail', 'group-invite', 'group-dissolve',
    'group-send', 'group-history', 'group-read', 'group-members', 'group-update', 'group-kick',
  ]);

  /**
   * 同步入口：返回 true 表示该消息归聊天层处理。
   * 真正的处理放进串行队列，因此 server.js 的 ws.on('message') 不需要变成 async。
   */
  function handle(userId, msg, currentClient) {
    if (!msg || typeof msg.type !== 'string') return false;
    const type = msg.type;
    // 白名单必须与 processMessage 的 case 严格一致。
    // 不能用「call- / meeting- 前缀放行」：call-friend、meeting-join 这类信令消息
    // 属于 signaling.js，被这里吞掉后表现为「呼叫没反应、对方收不到来电」。
    if (!HANDLED.has(type)) return false;
    // 匿名连接（未登录）：聊天类消息静默忽略，避免落回信令层报「未知消息类型」。
    // meeting-check 例外：会议号/密码校验不依赖用户身份，开发模式（authEnabled=false）
    // 与匿名预览也需要能查询，响应直接回给当前连接。
    if (!userId && type !== 'meeting-check') return true;
    enqueue(() => processMessage(userId || 0, msg, currentClient));
    return true;
  }

  /** 实际处理逻辑（异步，统一在队列里执行） */
  async function processMessage(userId, msg, currentClient) {
    const type = msg.type;
    const me = currentClient || hub.findClientByUserId(userId);

    switch (type) {
      // ---------- 群聊 ----------
      case 'chat-send': {
        const roomId = String(msg.roomId || '').trim().toUpperCase();
        if (!roomId || !inRoom(userId, roomId)) {
          if (me) reply(me, 'chat-error', { message: '你不在该会议中' });
          return true;
        }
        // 单条消息长度上限：防止超长文本撑爆数据库与前端渲染
        if (String(msg.content ?? '').length > 8000) {
          if (me) reply(me, 'chat-error', { message: '消息过长（最多 8000 字）' });
          return true;
        }
        const convId = await upsertConversation(db, { type: 'room', roomId });
        const seq = await nextSeq(db, convId);
        const saved = await appendMessage(db, {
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
        const pageSize = Math.min(100, Math.max(1, Number(msg.limit) || 20));
        const beforeSeq = Number(msg.beforeSeq) || undefined;
        // 多取 1 条判断是否有更早消息
        const rows = await listMessages(db, convId, { limit: pageSize + 1, beforeSeq });
        // rows 升序（旧→新）；多取的那条是最旧的，hasMore 时丢掉它
        const hasMore = rows.length > pageSize;
        const messages = hasMore ? rows.slice(1) : rows;
        if (me) reply(me, 'chat-history-result', { scope: 'room', roomId, messages, hasMore, beforeSeq: beforeSeq || null });
        return true;
      }

      // ---------- 私聊 ----------
      case 'dm-send': {
        const toUserId = Number(msg.toUserId);
        let rel = await friendStatus(db, userId, toUserId);
        // 智能体对所有账号开放：历史数据可能没建立好友关系，发消息时补齐，
        // 避免「@ 了智能体却收到需互为好友」的静默失败。
        if (!rel || rel.status !== 'accepted') {
          const target = await db.prepare('SELECT account_type FROM users WHERE id=?').get(toUserId);
          if (target && Number(target.account_type) === 3) {
            const a = Math.min(userId, toUserId);
            const b = Math.max(userId, toUserId);
            const ts = Date.now();
            await db.prepare(`
              INSERT OR REPLACE INTO friendships(user_a,user_b,status,requester,created_at,updated_at)
              VALUES(?,?,?,?,?,?)
            `).run(a, b, 'accepted', toUserId, ts, ts);
            rel = { status: 'accepted' };
          }
        }
        if (!rel || rel.status !== 'accepted') {
          if (me) reply(me, 'dm-error', { message: '需互为好友才能私聊' });
          return true;
        }
        if (String(msg.content ?? '').length > 8000) {
          if (me) reply(me, 'dm-error', { message: '消息过长（最多 8000 字）' });
          return true;
        }
        const convId = await upsertConversation(db, { type: 'dm', userA: userId, userB: toUserId });
        const seq = await nextSeq(db, convId);
        const saved = await appendMessage(db, {
          convId, senderId: userId, kind: msg.kind || 'text',
          content: msg.content, meta: msg.meta, clientMid: msg.clientMid,
          seq, createdAt: new Date().toISOString(),
        });
        const payload = saved || {
          convId, senderId: userId, kind: msg.kind || 'text', content: msg.content,
          meta: msg.meta || null, clientMid: msg.clientMid, seq, createdAt: new Date().toISOString(),
        };
        // 发送者已读水位推进到自己刚发的这条
        await markConvRead(db, convId, userId, seq);
        // 发送者回执
        if (me) reply(me, 'dm-message', { scope: 'dm', peerId: toUserId, message: payload, ack: true });
        // 对方在线则直推；离线留库，上线通过 notifyOnline 补推
        const peers = hub.findAllClientsByUserId(toUserId, true);
        if (peers.length) {
          for (const peer of peers) reply(peer, 'dm-message', { scope: 'dm', peerId: userId, message: payload });
          // 同步对端会话列表（最后一条消息 / 未读数）
          replyToUser(toUserId, 'dm-list-result', { conversations: await dmListFor(toUserId) });
        }
        // 智能体回复异步进行，不阻塞聊天串行队列
        const mentionId = Number(msg.meta?.mention) || 0;
        if (agentHook && Number(toUserId) !== userId) {
          void agentHook.afterDmSend({ fromUserId: userId, toUserId, convId, mentionId, message: payload });
        }
        return true;
      }
      case 'dm-history': {
        const peerId = Number(msg.peerId);
        const rel = await friendStatus(db, userId, peerId);
        if (!rel || rel.status !== 'accepted') {
          if (me) reply(me, 'dm-error', { message: '需互为好友' });
          return true;
        }
        const convId = await upsertConversation(db, { type: 'dm', userA: userId, userB: peerId });
        const pageSize = Math.min(100, Math.max(1, Number(msg.limit) || 20));
        const beforeSeq = Number(msg.beforeSeq) || undefined;
        const rows = await listMessages(db, convId, { limit: pageSize + 1, beforeSeq });
        // rows 升序（旧→新）；多取的那条是最旧的，hasMore 时丢掉它
        const hasMore = rows.length > pageSize;
        const messages = hasMore ? rows.slice(1) : rows;
        if (me) reply(me, 'chat-history-result', { scope: 'dm', peerId, messages, hasMore, beforeSeq: beforeSeq || null });
        return true;
      }
      // P6：已读回执——客户端打开会话/读完新消息时上报，服务端推进已读水位
      case 'dm-read': {
        const peerId = Number(msg.peerId);
        const convId = `dm:${Math.min(userId, peerId)}:${Math.max(userId, peerId)}`;
        await markConvRead(db, convId, userId, Number(msg.upToSeq) || 0);
        // 通知发送方"我读到了"，供其把气泡标为已送达（简化：清零自己未读即可）
        replyToUser(userId, 'dm-list-result', { conversations: await dmListFor(userId) });
        return true;
      }
      // P6：私聊会话列表（聊天首页）
      case 'dm-list': {
        if (me) reply(me, 'dm-list-result', { conversations: await dmListFor(userId) });
        return true;
      }

      // ---------- P7：通话记录写入私聊 ----------
      case 'call-end': {
        // 由发起端在挂断时上报；给双方各落一条记录 + 在私聊会话插入一条系统消息
        const peerId = Number(msg.peerId);
        const kind = msg.kind === 'video' ? 'video' : 'voice';
        const durationSec = Math.max(0, Number(msg.durationSec) || 0);
        const startedAt = Number(msg.startedAt) || Date.now();
        const answered = msg.answered !== false;
        // P9：未接通/超时的呼叫同样要留下记录（时间 + 时长 0），
        // 否则用户"拨打了却聊天记录里什么都没有"。会话内文案用「未接通的通话」区分。
        // 双方关系校验（好友或系统账号）；网关→值守中心的呼叫允许非好友落记录
        if (!peerId || peerId === userId) return true;
        // 网关账号 account_type=4：网关→值守中心的呼叫允许非好友落通话记录
        const isGwAccount = async (id) => Boolean(
          await db.prepare('SELECT 1 AS x FROM users WHERE id=? AND account_type=4 LIMIT 1').get(id),
        );
        const gatewayCall = (await isGwAccount(userId)) || (await isGwAccount(peerId));
        if (!gatewayCall) {
          const rel = await friendStatus(db, userId, peerId);
          if (!rel || rel.status !== 'accepted') return true;
        }
        const convId = await upsertConversation(db, { type: 'dm', userA: userId, userB: peerId });
        // 给双方各写一条通话记录
        await addCallRecord(db, { userId, scope: 'dm', peerId, kind, startedAt, durationSec });
        await addCallRecord(db, { userId: peerId, scope: 'dm', peerId: userId, kind, startedAt, durationSec });
        // 会话内插入一条 call 消息（双向可见）
        const seq = await nextSeq(db, convId);
        const content = answered
          ? `${kind === 'video' ? '视频' : '语音'}通话 · ${formatDuration(durationSec)}`
          : '未接通的通话';
        await appendMessage(db, {
          convId, senderId: userId, kind: 'call', content,
          meta: { durationSec, startedAt, answered, callKind: kind },
          clientMid: `call-${startedAt}-${userId}-${peerId}`,
          seq, createdAt: new Date().toISOString(),
        });
        await markConvRead(db, convId, userId, seq);
        if (me) reply(me, 'dm-message', { scope: 'dm', peerId, message: {
          convId, senderId: userId, kind: 'call', content, seq, createdAt: new Date().toISOString(),
          meta: { durationSec, startedAt, answered, callKind: kind },
        } });
        replyToUser(peerId, 'dm-message', { scope: 'dm', peerId: userId, message: {
          convId, senderId: userId, kind: 'call', content, seq, createdAt: new Date().toISOString(),
          meta: { durationSec, startedAt, answered, callKind: kind },
        } });
        replyToUser(peerId, 'dm-list-result', { conversations: await dmListFor(peerId) });
        return true;
      }

      // ---------- P7：会议校验 ----------
      case 'meeting-check': {
        // 入会前校验：会议是否存在、是否需要密码；带密码则校验
        const roomId = String(msg.roomId || '').trim().toUpperCase();
        const meeting = await getMeeting(db, roomId);
        // 房间仍有成员时一律放行：即使数据库状态曾被误置为 ended，
        // 也不能把正在进行的会议判成"已结束"。
        const usable = Boolean(meeting) && (await isRoomActive(db, roomId) || hasRoomMembers(roomId));
        if (!usable) {
          if (me) reply(me, 'meeting-check-result', { ok: false, reason: '该会议号不存在或已结束' });
          return true;
        }
        if (meeting.hasPassword) {
          if (!msg.password) {
            if (me) reply(me, 'meeting-check-result', {
              ok: false, needPassword: true, topic: meeting.topic, reason: '该会议设置了密码，请输入会议密码',
            });
            return true;
          }
          const ok = bcrypt.compareSync(String(msg.password), meeting.passwordHash);
          if (!ok) {
            if (me) reply(me, 'meeting-check-result', { ok: false, reason: '会议密码错误' });
            return true;
          }
        }
        if (me) reply(me, 'meeting-check-result', { ok: true, roomId, topic: meeting.topic });
        return true;
      }
      case 'meeting-start': {
        const roomId = String(msg.roomId || '').trim().toUpperCase();
        if (roomId) {
          // 即时会议（「发起新会议」）此前只在前端生成会议号，服务端必须补一条会议记录，
          // 否则会议表缺失、会议号也无法被有效会议唯一性约束覆盖。
          if (!await getMeeting(db, roomId)) {
            try {
              await createMeeting(db, {
                roomId,
                topic: '即时会议',
                hostId: userId,
                scheduledStart: Date.now(),
                scheduledEnd: Date.now() + 3600_000,
                passwordHash: null,
              });
            } catch { /* 并发下已被其它终端创建，直接复用 */ }
          }
          await startMeeting(db, roomId);
        }
        return true;
      }
      case 'meeting-end': {
        // 会议只在「房间里一个人都不剩」时才真正结束。
        // P13：此前无条件 endMeeting，导致任何人点「离开会议」都把会议置为 ended，
        // 其他仍在会中的成员既看到会议消失，也无法再用该会议号加入。
        // 正常路径由 signaling._leaveRoom 在空房间时通过 onRoomEnd 收尾，
        // 这里的显式消息只作为兜底，因此必须同样校验房间是否还有成员。
        const roomId = String(msg.roomId || '').trim().toUpperCase();
        if (roomId && !hasRoomMembers(roomId)) await endMeeting(db, roomId);
        return true;
      }

      // ---------- 好友 ----------
      case 'friend-search': {
        const users = (await findUsersByQuery(db, String(msg.q || '').trim())).filter((u) => u.id !== userId);
        if (me) reply(me, 'friend-search-result', { users });
        return true;
      }
      case 'friend-request': {
        const toUserId = Number(msg.toUserId);
        // 不允许加自己为好友（前端已过滤，服务端再兜一层）
        if (!toUserId || toUserId === userId) return true;
        const rel = await sendFriendRequest(db, userId, toUserId);
        const from = publicUser(await findUserById(db, userId));
        // 全终端推送申请通知（在线即时可达；离线由 notifyOnline 在上线时补推）
        replyToUser(toUserId, 'friend-requested', {
          from,
          pending: await pendingCountFor(toUserId),
        });
        if (me) {
          reply(me, 'friend-request-sent', { toUserId, status: rel?.status });
          // 自己的"我发出的申请"列表也刷新
          reply(me, 'friend-pending-result', { pending: await pendingRequestsFor(userId) });
        }
        return true;
      }
      case 'friend-accept': {
        const fromId = Number(msg.fromUserId);
        // 只有"别人申请我"才能同意；拒绝自己同意自己这类无效请求
        if (!fromId || fromId === userId || !await friendStatus(db, userId, fromId)) {
          if (me) reply(me, 'friend-pending-result', { pending: await pendingRequestsFor(userId) });
          return true;
        }
        const pend = (await pendingRequestsFor(userId)).find((p) => p.requester === fromId && p.incoming);
        if (!pend) {
          if (me) reply(me, 'friend-pending-result', { pending: await pendingRequestsFor(userId) });
          return true;
        }
        await acceptFriendRequest(db, userId, fromId);
        const meInfo = publicUser(await findUserById(db, userId));
        // 全终端推送：对方（可能多端）刷新好友列表
        replyToUser(fromId, 'friend-accepted', { from: meInfo });
        // 双方好友列表 + 会话列表都刷新（新好友出现在列表中）
        replyToUser(fromId, 'friend-list-result', { friends: await friendsWithMeta(fromId) });
        replyToUser(fromId, 'dm-list-result', { conversations: await dmListFor(fromId) });
        // 自己的待处理列表必须立即回落，否则界面像"点了没反应"
        replyToUser(userId, 'friend-pending-result', { pending: await pendingRequestsFor(userId) });
        replyToUser(userId, 'friend-list-result', { friends: await friendsWithMeta(userId) });
        replyToUser(userId, 'dm-list-result', { conversations: await dmListFor(userId) });
        return true;
      }
      case 'friend-reject':
      case 'friend-cancel': {
        // reject 拒绝别人申请 / cancel 撤回我发出的申请：都删除 pending 记录
        const otherId = Number(msg.fromUserId || msg.toUserId);
        const a = Math.min(userId, otherId); const b = Math.max(userId, otherId);
        const rel = otherId && otherId !== userId ? await friendStatus(db, userId, otherId) : null;
        // 我拒绝的是"别人申请我"（对方才是发起者）
        const iAmRejecting = type === 'friend-reject' && rel && rel.requester === otherId;
        if (otherId && otherId !== userId) {
          await db.prepare('DELETE FROM friendships WHERE user_a=? AND user_b=? AND status=?').run(a, b, 'pending');
        }
        replyToUser(userId, 'friend-pending-result', { pending: await pendingRequestsFor(userId) });
        if (otherId && otherId !== userId) {
          replyToUser(otherId, 'friend-pending-result', { pending: await pendingRequestsFor(otherId) });
          // 明确告知"被拒绝"，否则对方只看到申请无声消失
          if (iAmRejecting) {
            replyToUser(otherId, 'friend-declined', { by: publicUser(await findUserById(db, userId)) });
          }
        }
        return true;
      }
      case 'friend-block': {
        await blockFriend(db, userId, Number(msg.toUserId));
        if (me) reply(me, 'friend-list-result', { friends: await friendsWithMeta(userId) });
        return true;
      }
      case 'friend-list': {
        if (me) reply(me, 'friend-list-result', { friends: await friendsWithMeta(userId) });
        return true;
      }
      // P8：好友备注（备注名/备注资料）
      case 'friend-remark': {
        const peerId = Number(msg.peerId);
        const ok = peerId && await setFriendRemark(db, userId, peerId, { remark: msg.remark, note: msg.note });
        if (me) reply(me, 'friend-remark-result', { ok: Boolean(ok), peerId, error: ok ? null : '仅好友可设置备注' });
        return true;
      }
      // P8：好友个人资料
      case 'friend-profile': {
        const profile = await getFriendProfile(db, userId, Number(msg.peerId));
        if (me) reply(me, 'friend-profile-result', { profile, peerId: Number(msg.peerId) });
        return true;
      }
      case 'friend-pending': {
        if (me) reply(me, 'friend-pending-result', { pending: await pendingRequestsFor(userId) });
        return true;
      }

      // ---------- 通讯录分组 ----------
      case 'contact-group-create': {
        await createContactGroup(db, userId, String(msg.name || '').trim());
        if (me) reply(me, 'contact-groups-result', { groups: await listContactGroups(db, userId) });
        return true;
      }
      case 'contact-group-add': {
        await addFriendToGroup(db, Number(msg.groupId), Number(msg.friendId));
        if (me) reply(me, 'contact-groups-result', { groups: await listContactGroups(db, userId) });
        return true;
      }
      case 'contact-groups': {
        if (me) reply(me, 'contact-groups-result', { groups: await listContactGroups(db, userId) });
        return true;
      }

      // ---------- P17：持久群聊 ----------
      case 'group-create': {
        const memberIds = Array.isArray(msg.memberIds) ? msg.memberIds.map(Number) : [];
        const group = await createChatGroup(db, { name: msg.name, description: msg.description, ownerId: userId, memberIds });
        if (me) reply(me, 'group-detail-result', { group });
        for (const uid of group.members.map((m) => m.userId)) await pushGroupList(uid);
        return true;
      }
      case 'group-list': {
        if (me) reply(me, 'group-list-result', { groups: await listChatGroups(db, userId) });
        return true;
      }
      case 'group-detail':
      case 'group-members': {
        const gid = Number(msg.groupId);
        if (!(await isChatGroupMember(db, gid, userId))) {
          if (me) reply(me, 'chat-error', { message: '你不是该群成员' });
          return true;
        }
        if (me) reply(me, 'group-detail-result', { group: await getChatGroup(db, gid, userId) });
        return true;
      }
      case 'group-invite': {
        const gid = Number(msg.groupId);
        if (!(await isChatGroupMember(db, gid, userId))) {
          if (me) reply(me, 'chat-error', { message: '你不是该群成员' });
          return true;
        }
        const ids = Array.isArray(msg.memberIds) ? msg.memberIds.map(Number) : [];
        const group = await addChatGroupMembers(db, gid, ids, userId);
        if (me) reply(me, 'group-detail-result', { group });
        for (const uid of group.members.map((m) => m.userId)) await pushGroupList(uid);
        return true;
      }
      case 'group-update': {
        const gid = Number(msg.groupId);
        if (!(await isChatGroupMember(db, gid, userId))) {
          if (me) reply(me, 'chat-error', { message: '你不是该群成员' });
          return true;
        }
        try {
          const group = await updateChatGroup(db, gid, userId, { name: msg.name, description: msg.description });
          if (me) reply(me, 'group-detail-result', { group });
          for (const uid of group.members.map((m) => m.userId)) await pushGroupList(uid);
        } catch (err) {
          if (me) reply(me, 'chat-error', { message: err.message || '修改群信息失败' });
        }
        return true;
      }
      case 'group-kick': {
        const gid = Number(msg.groupId);
        const targetId = Number(msg.userId);
        if (!(await isChatGroupMember(db, gid, userId))) {
          if (me) reply(me, 'chat-error', { message: '你不是该群成员' });
          return true;
        }
        try {
          const group = await removeChatGroupMember(db, gid, userId, targetId);
          if (me) reply(me, 'group-detail-result', { group });
          replyToUser(targetId, 'group-kicked', { groupId: gid });
          for (const uid of group.members.map((m) => m.userId)) await pushGroupList(uid);
          await pushGroupList(targetId);
        } catch (err) {
          if (me) reply(me, 'chat-error', { message: err.message || '移除成员失败' });
        }
        return true;
      }
      case 'group-dissolve': {
        const gid = Number(msg.groupId);
        const before = await getChatGroup(db, gid, userId);
        if (!before) { if (me) reply(me, 'chat-error', { message: '群不存在' }); return true; }
        await dissolveChatGroup(db, gid, userId);
        if (me) reply(me, 'group-detail-result', { groupId: gid, group: null, dissolved: true });
        for (const m of before.members) {
          await pushGroupList(m.userId);
          replyToUser(m.userId, 'group-message', { groupId: gid, message: null, dissolved: true });
        }
        return true;
      }
      case 'group-send': {
        const gid = Number(msg.groupId);
        if (!(await isChatGroupMember(db, gid, userId))) {
          if (me) reply(me, 'chat-error', { message: '你不是该群成员' });
          return true;
        }
        const convId = `grp:${gid}`;
        const payload = await appendMessage(db, {
          convId, senderId: userId, kind: msg.kind || 'text',
          content: msg.content, meta: msg.meta || null, clientMid: msg.clientMid,
        });
        if (!payload) return true; // 重复 clientMid，幂等
        if (me) reply(me, 'group-message', { scope: 'grp', groupId: gid, message: payload, ack: true });
        await broadcastGroup(gid, 'group-message', { scope: 'grp', groupId: gid, message: payload });
        await db.prepare('UPDATE chat_groups SET updated_at=? WHERE id=?').run(Date.now(), gid);
        const mentionId = Number(msg.meta?.mention) || 0;
        if (groupHook && mentionId) {
          void groupHook.afterGroupSend({
            groupId: gid, fromUserId: userId, convId, mentionId, message: payload,
          });
        }
        for (const uid of await chatGroupMemberIds(db, gid)) await pushGroupList(uid);
        return true;
      }
      case 'group-history': {
        const gid = Number(msg.groupId);
        if (!(await isChatGroupMember(db, gid, userId))) {
          if (me) reply(me, 'chat-error', { message: '你不是该群成员' });
          return true;
        }
        const convId = `grp:${gid}`;
        const messages = await listMessages(db, convId, { limit: Number(msg.limit) || 100, beforeSeq: msg.beforeSeq });
        if (me) reply(me, 'group-history-result', { scope: 'grp', groupId: gid, convId, messages });
        return true;
      }
      case 'group-read': {
        const gid = Number(msg.groupId);
        if (!(await isChatGroupMember(db, gid, userId))) return true;
        await markConvRead(db, `grp:${gid}`, userId, Number(msg.seq) || 0);
        await pushGroupList(userId);
        return true;
      }
    }
    return false;
  }

  /** 等待队列里所有聊天消息处理完毕（测试与优雅退出用） */
  const flush = () => msgChain;

  return { handle, notifyOnline, flush };
}

module.exports = { createChatService };
