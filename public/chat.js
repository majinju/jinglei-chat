'use strict';

/**
 * 聊天与关系 UI（P6 客户端化重构）
 * ------------------------------------------------------------------
 * - 聊天首页：私聊会话列表（服务端推送 dm-list-result，含未读/最后一条）
 * - 私聊窗口：气泡 / 图片 / 表情 / 已读上报，头部语音视频呼叫
 * - 通讯录：搜索加好友、待处理申请（徽标）、好友在线状态
 * - 会议群聊：会议舞台右侧抽屉（meetChatLog）
 * 依赖注入：{ send, getRoomId, escapeHtml, notify, onCallFriend, onViewChanged }
 * 门面：window.__voiceClient 不变；本模块挂在 client.chat。
 */

function createChatUI({ send, sendQuiet, getRoomId, escapeHtml, notify, onCallFriend, onViewChanged }) {
  const state = {
    myUserId: null,
    roomHistoryLoaded: new Set(),
    roomMessages: [],
    dmMessages: new Map(),   // peerId → messages
    currentDm: null,         // 当前打开的私聊 peerId
    currentDmName: '',
    friends: [],             // [{id,name,phone,email,unread,online}]
    dmList: [],              // [{peerId,peer,unread,updatedAt,last}]
    pending: [],
    groups: [],
    searchResult: [],
  };

  /** 静默发送：初始拉取与刷新不弹"连接断开"提示 */
  const sendQ = sendQuiet || send;

  const el = (id) => document.getElementById(id);

  function esc(s) {
    return escapeHtml ? escapeHtml(s) : String(s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function say(msg) {
    if (notify) return notify(msg);
    const t = el('chatToast');
    if (t) { t.textContent = msg; t.classList.remove('hidden'); setTimeout(() => t.classList.add('hidden'), 2600); }
  }

  function friendName(peerId) {
    const f = state.friends.find((x) => x.id === Number(peerId));
    return f?.name || String(peerId);
  }

  function friendOf(peerId) {
    return state.friends.find((x) => x.id === Number(peerId)) || null;
  }

  function avatarChar(name) { return (name || '?')[0]; }

  // ---------- 消息气泡 ----------
  function bubbleHtml(msg, mine) {
    const time = msg.createdAt ? new Date(msg.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '';
    let body = '';
    if (msg.kind === 'image') {
      body = `<img class="chat-img" src="${esc(msg.content)}" alt="图片" loading="lazy">`;
    } else if (msg.kind === 'file') {
      const meta = msg.meta || {};
      body = `<div class="chat-file">📎 <a href="${esc(msg.content)}" download="${esc(meta.name || 'file')}">${esc(meta.name || '文件')}</a> ${meta.size ? `(${Math.round(meta.size / 1024)}KB)` : ''}</div>`;
    } else if (msg.kind === 'emoji') {
      body = `<span class="chat-emoji">${esc(msg.content)}</span>`;
    } else {
      body = esc(msg.content);
    }
    const senderName = mine ? '我' : (msg.senderName || friendName(msg.senderId));
    return `<div class="chat-msg ${mine ? 'mine' : 'theirs'}">
      <span class="chat-msg-avatar">${esc(avatarChar(senderName))}</span>
      <span class="chat-msg-col">
        <span class="chat-msg-meta">${esc(senderName)} · ${time}</span>
        <span class="chat-bubble ${mine ? 'mine' : 'theirs'}">${body}</span>
      </span>
    </div>`;
  }

  // ---------- 聊天首页：会话列表 ----------
  function renderConvList() {
    const box = el('convList');
    if (!box) return;
    const kw = (el('convFilter')?.value || '').trim().toLowerCase();
    let items = state.dmList;
    if (kw) items = items.filter((c) => (c.peer?.name || '').toLowerCase().includes(kw));
    if (!items.length) {
      box.innerHTML = `<div class="conv-empty">还没有聊天记录<br>去「通讯录」添加好友开始私聊</div>`;
      return;
    }
    box.innerHTML = items.map((c) => {
      const name = c.peer?.name || String(c.peerId);
      const preview = c.last
        ? `${c.last.mine ? '我：' : ''}${c.last.content || ''}`
        : '打个招呼吧';
      const time = c.last?.createdAt
        ? new Date(c.last.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
        : '';
      return `<div class="conv-row${Number(c.peerId) === state.currentDm ? ' active' : ''}" data-conv="${Number(c.peerId)}" data-name="${esc(name)}">
        <span class="conv-avatar">${esc(avatarChar(name))}</span>
        <span class="conv-main">
          <span class="conv-name">${esc(name)}</span>
          <span class="conv-preview">${esc(preview)}</span>
        </span>
        <span class="conv-side">
          <span class="conv-time">${time}</span>
          ${c.unread ? `<span class="unread-dot">${c.unread > 99 ? '99+' : c.unread}</span>` : ''}
        </span>
      </div>`;
    }).join('');
    for (const row of box.querySelectorAll('[data-conv]')) {
      row.addEventListener('click', () => openDm(Number(row.dataset.conv), row.dataset.name));
    }
  }

  // ---------- 私聊窗口 ----------
  function renderDm() {
    const log = el('chatLog');
    if (!log) return;
    const msgs = state.currentDm ? (state.dmMessages.get(state.currentDm) || []) : [];
    log.innerHTML = msgs.length
      ? msgs.map((m) => bubbleHtml(m, m.mine)).join('')
      : '<div class="chat-empty">还没有消息，打个招呼吧～</div>';
    log.scrollTop = log.scrollHeight;
  }

  /** 打开私聊：切主视图、加载历史、推进已读水位 */
  function openDm(peerId, name) {
    state.currentDm = Number(peerId);
    state.currentDmName = name || friendName(peerId);
    state.dmMessages.set(state.currentDm, state.dmMessages.get(state.currentDm) || []);
    const win = el('chatWindow');
    const empty = el('chatEmpty');
    const f = friendOf(peerId);
    if (win) win.classList.remove('hidden');
    if (empty) empty.classList.add('hidden');
    const title = el('chatTitle');
    if (title) title.textContent = state.currentDmName;
    const sub = el('chatSub');
    if (sub) {
      sub.textContent = f?.online ? '在线' : '离线';
      sub.classList.toggle('on', Boolean(f?.online));
    }
    send({ type: 'dm-history', peerId: state.currentDm });
    renderDm();
    renderConvList();
    onViewChanged?.('chat-open');
  }

  function closeDm() {
    state.currentDm = null;
    el('chatWindow')?.classList.add('hidden');
    el('chatEmpty')?.classList.remove('hidden');
    onViewChanged?.('chat-close');
  }

  /** 打开会话或会话内收到新消息时，推进服务端已读水位并清零本地未读 */
  function markRead(peerId) {
    const msgs = state.dmMessages.get(Number(peerId)) || [];
    const lastSeq = msgs.length ? msgs[msgs.length - 1].seq : 0;
    if (lastSeq) send({ type: 'dm-read', peerId: Number(peerId), upToSeq: lastSeq });
    const conv = state.dmList.find((c) => Number(c.peerId) === Number(peerId));
    if (conv && conv.unread) { conv.unread = 0; renderConvList(); updateBadges(); }
  }

  function pushDmMessage(peerId, msg) {
    const id = Number(peerId);
    const arr = state.dmMessages.get(id) || [];
    if (msg.clientMid && arr.some((m) => m.clientMid === msg.clientMid)) return;
    arr.push({ ...msg, mine: !!msg.ack || msg.senderId === state.myUserId });
    state.dmMessages.set(id, arr);
    if (state.currentDm === id && !el('chatWindow')?.classList.contains('hidden')) {
      renderDm();
      markRead(id);
    } else if (!msg.ack) {
      // 会话未打开：本地未读 +1（服务端 dm-list 推送随后会校正）
      const conv = state.dmList.find((c) => Number(c.peerId) === id);
      if (conv) conv.unread = (conv.unread || 0) + 1;
      else state.dmList.unshift({ peerId: id, peer: { name: friendName(id) }, unread: 1, last: null });
      say(`${friendName(id)}：${msg.kind === 'image' ? '[图片]' : (msg.content || '').slice(0, 24)}`);
      // 桌面通知：会话未打开时推送（页面在后台时才真正弹出，浏览器策略决定）
      window.WebthNotify?.push?.(
        friendName(id),
        msg.kind === 'image' ? '[图片]' : msg.kind === 'file' ? '[文件]' : String(msg.content || '').slice(0, 60),
      );
      renderConvList();
      updateBadges();
    }
  }

  // ---------- 会议群聊抽屉 ----------
  function renderRoom() {
    const log = el('meetChatLog');
    if (!log) return;
    log.innerHTML = state.roomMessages.length
      ? state.roomMessages.map((m) => bubbleHtml(m, m.mine)).join('')
      : '<div class="chat-empty">还没有消息，来说第一句吧～</div>';
    log.scrollTop = log.scrollHeight;
  }

  function pushRoomMessage(msg) {
    if (msg.clientMid && state.roomMessages.some((m) => m.clientMid === msg.clientMid)) return;
    state.roomMessages.push({ ...msg, mine: !!msg.ack || msg.senderId === state.myUserId });
    renderRoom();
  }

  // ---------- 通讯录 ----------
  /** 待我处理（别人申请我）与已发出（我申请别人）分开：绝不能出现"同意自己" */
  function incomingPending() { return state.pending.filter((p) => p.incoming !== false && Number(p.requester) !== state.myUserId); }
  function outgoingPending() { return state.pending.filter((p) => p.incoming === false || Number(p.requester) === state.myUserId); }

  /** 点击同意/拒绝/撤回后先本地移除，界面立即有反馈；服务端回包再校正 */
  function optimisticRemovePending(peerId) {
    const id = Number(peerId);
    state.pending = state.pending.filter((p) => {
      const requester = Number(p.requester);
      const peer = Number(p.peerId ?? p.user?.id);
      return requester !== id && peer !== id;
    });
    renderContacts();
    updateBadges();
  }

  function renderContacts() {
    const pendingBox = el('pendingBox');
    const pendingList = el('pendingList');
    const pendingCount = el('pendingCount');
    const incoming = incomingPending();
    const outgoing = outgoingPending();
    if (pendingBox && pendingList) {
      pendingBox.classList.toggle('hidden', !incoming.length && !outgoing.length);
      if (pendingCount) pendingCount.textContent = incoming.length ? `(${incoming.length})` : '';
      pendingList.innerHTML = [
        ...incoming.map((p) => `
        <div class="pending-row" data-pending-peer="${Number(p.requester)}">
          <span class="contact-avatar">${esc(avatarChar(p.user?.name))}</span>
          <span class="contact-name">${esc(p.user?.name || '')}<em class="pending-tag">请求加你为好友</em></span>
          <button class="btn btn-primary btn-sm" data-accept-friend="${Number(p.requester)}">同意</button>
          <button class="btn btn-ghost btn-sm" data-reject-friend="${Number(p.requester)}">拒绝</button>
        </div>`),
        ...outgoing.map((p) => `
        <div class="pending-row" data-pending-peer="${Number(p.peerId ?? p.user?.id)}">
          <span class="contact-avatar">${esc(avatarChar(p.user?.name))}</span>
          <span class="contact-name">${esc(p.user?.name || '')}<em class="pending-tag">等待对方同意</em></span>
          <button class="btn btn-ghost btn-sm" data-cancel-friend="${Number(p.peerId ?? p.user?.id)}">撤回</button>
        </div>`),
      ].join('');
      pendingList.querySelectorAll('[data-accept-friend]').forEach((b) => b.addEventListener('click', () => {
        const peer = Number(b.dataset.acceptFriend);
        optimisticRemovePending(peer);
        b.disabled = true;
        send({ type: 'friend-accept', fromUserId: peer });
      }));
      pendingList.querySelectorAll('[data-reject-friend]').forEach((b) => b.addEventListener('click', () => {
        const peer = Number(b.dataset.rejectFriend);
        optimisticRemovePending(peer);
        b.disabled = true;
        send({ type: 'friend-reject', fromUserId: peer });
      }));
      pendingList.querySelectorAll('[data-cancel-friend]').forEach((b) => b.addEventListener('click', () => {
        const peer = Number(b.dataset.cancelFriend);
        optimisticRemovePending(peer);
        b.disabled = true;
        send({ type: 'friend-cancel', toUserId: peer });
      }));
    }

    const list = el('contactList');
    if (!list) return;
    if (!state.friends.length) {
      list.innerHTML = `<div class="conv-empty">还没有好友<br>点右上角「＋」搜索添加</div>`;
      return;
    }
    const online = state.friends.filter((f) => f.online);
    const offline = state.friends.filter((f) => !f.online);
    const rowHtml = (f) => `
      <div class="contact-row" data-friend="${Number(f.id)}" data-name="${esc(f.name || '')}">
        <span class="contact-avatar${f.online ? '' : ' offline'}">${esc(avatarChar(f.name))}</span>
        <span class="contact-main">
          <span class="contact-name">${esc(f.name || '')}</span>
          <span class="contact-sub">${esc(f.phone || f.email || '')}</span>
        </span>
        <span class="contact-status${f.online ? ' on' : ''}" title="${f.online ? '在线' : '离线'}"></span>
        <span class="contact-actions">
          <button class="btn btn-ghost btn-sm" data-call-friend="${Number(f.id)}" title="语音通话">呼叫</button>
          <button class="btn btn-primary btn-sm" data-dm="${Number(f.id)}">私聊</button>
        </span>
      </div>`;
    list.innerHTML =
      (online.length ? `<div class="contact-section">在线（${online.length}）</div>` + online.map(rowHtml).join('') : '') +
      (offline.length ? `<div class="contact-section">离线（${offline.length}）</div>` + offline.map(rowHtml).join('') : '');
    list.querySelectorAll('[data-dm]').forEach((b) => b.addEventListener('click', (e) => {
      e.stopPropagation();
      openDm(Number(b.dataset.dm), b.dataset.name);
    }));
    list.querySelectorAll('[data-call-friend]').forEach((b) => b.addEventListener('click', (e) => {
      e.stopPropagation();
      onCallFriend?.(Number(b.dataset.callFriend), false);
    }));
    list.querySelectorAll('.contact-row').forEach((row) => row.addEventListener('click', () => {
      openDm(Number(row.dataset.friend), row.dataset.name);
    }));
  }

  function renderSearchResult() {
    const box = el('contactSearchResult');
    if (!box) return;
    if (!state.searchResult.length) {
      box.innerHTML = '<div class="conv-empty">没有匹配的用户<br>可尝试手机号 / 邮箱 / 姓名</div>';
      return;
    }
    box.innerHTML = state.searchResult.map((u) => `
      <div class="contact-row">
        <span class="contact-avatar">${esc(avatarChar(u.name))}</span>
        <span class="contact-main">
          <span class="contact-name">${esc(u.name || '')}</span>
          <span class="contact-sub">${esc(u.phone || u.email || '')}</span>
        </span>
        <span class="contact-actions">
          <button class="btn btn-primary btn-sm" data-add-friend="${Number(u.id)}">加好友</button>
        </span>
      </div>`).join('');
    box.querySelectorAll('[data-add-friend]').forEach((b) => b.addEventListener('click', () => {
      send({ type: 'friend-request', toUserId: Number(b.dataset.addFriend) });
      b.textContent = '已发送';
      b.disabled = true;
    }));
  }

  // ---------- 徽标 ----------
  function totalUnread() {
    const fromList = state.dmList.reduce((n, c) => n + (c.unread || 0), 0);
    const local = [...state.dmMessages.entries()]
      .filter(([id]) => Number(id) !== state.currentDm)
      .reduce((n, [, msgs]) => n + 0, 0);
    return fromList;
  }

  function updateBadges() {
    const chatBadge = el('navChatBadge');
    if (chatBadge) {
      const n = totalUnread();
      chatBadge.textContent = n > 99 ? '99+' : String(n);
      chatBadge.classList.toggle('hidden', !n);
    }
    const contactBadge = el('navContactsBadge');
    if (contactBadge) {
      const n = incomingPending().length;
      contactBadge.textContent = String(n);
      contactBadge.classList.toggle('hidden', !n);
    }
  }

  // ---------- WebSocket 消息处理 ----------
  function onMessage(msg) {
    switch (msg.type) {
      case 'chat-message':
        if (msg.scope === 'room') { pushRoomMessage(msg.message); return true; }
        return false;
      case 'dm-message':
        pushDmMessage(msg.peerId ?? msg.message?.senderId, msg.message);
        return true;
      case 'chat-history-result':
        if (msg.scope === 'room') {
          state.roomMessages = (msg.messages || []).map((m) => ({ ...m, mine: m.senderId === state.myUserId }));
          renderRoom();
        } else if (msg.scope === 'dm') {
          state.dmMessages.set(Number(msg.peerId), (msg.messages || []).map((m) => ({ ...m, mine: m.senderId === state.myUserId })));
          if (state.currentDm === Number(msg.peerId)) { renderDm(); markRead(Number(msg.peerId)); }
        }
        return true;
      case 'dm-list-result':
        state.dmList = msg.conversations || [];
        renderConvList();
        updateBadges();
        return true;
      case 'friend-list-result':
        state.friends = msg.friends || [];
        renderContacts();
        updateBadges();
        return true;
      case 'friend-pending-result':
        state.pending = msg.pending || [];
        renderContacts();
        updateBadges();
        return true;
      case 'friend-search-result':
        state.searchResult = msg.users || [];
        renderSearchResult();
        return true;
      case 'friend-requested':
        // 收到好友申请（在线即时推送 / 上线补推）：拉全量 + 提示 + 桌面通知
        send({ type: 'friend-pending' });
        say(`${msg.from?.name || '有人'} 请求添加你为好友`);
        window.WebthNotify?.push?.('好友申请', `${msg.from?.name || '有人'} 请求添加你为好友`);
        return true;
      case 'friend-accepted':
        send({ type: 'friend-list' });
        send({ type: 'dm-list' });
        send({ type: 'friend-pending' });
        say(`${msg.from?.name || '对方'} 已同意你的好友申请`);
        window.WebthNotify?.push?.('好友申请已通过', `${msg.from?.name || '对方'} 已同意你的好友申请，现在可以聊天了`);
        return true;
      case 'friend-declined':
        send({ type: 'friend-pending' });
        say(`${msg.by?.name || '对方'} 拒绝了你的好友申请`);
        return true;
      case 'friend-request-sent':
        say('好友申请已发送');
        return true;
      case 'contact-groups-result':
        state.groups = msg.groups || [];
        return true;
      case 'chat-error':
      case 'dm-error':
        say(msg.message || '操作失败');
        return true;
      default:
        return false;
    }
  }

  // ---------- 发送 ----------
  function mid() { return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`; }

  function sendDm(kind, content, meta) {
    if (!state.currentDm) { say('请先选择一个会话'); return; }
    send({ type: 'dm-send', toUserId: state.currentDm, kind, content, meta, clientMid: mid() });
  }

  function sendRoom(kind, content, meta) {
    const roomId = getRoomId();
    if (!roomId) { say('请先加入会议'); return; }
    send({ type: 'chat-send', roomId, kind, content, meta, clientMid: mid() });
  }

  function sendImage(dataUrl, name) {
    sendDm('image', dataUrl, { name });
  }

  // ---------- 绑定 UI ----------
  function bindUI() {
    // 私聊窗口
    const form = el('chatForm');
    form?.addEventListener('submit', (e) => {
      e.preventDefault();
      const input = el('chatInput');
      const v = input?.value;
      if (input && v && v.trim()) sendDm('text', v.trim());
      if (input) input.value = '';
    });
    const emojiBtn = el('chatEmojiBtn');
    emojiBtn?.addEventListener('click', () => {
      const picker = el('chatEmojiPicker');
      if (!picker) return;
      picker.classList.toggle('hidden');
      if (!picker.childElementCount) {
        picker.innerHTML = ['😀','😂','🥰','😎','🤝','👍','👏','🎉','❤️','🔥','✅','🙏']
          .map((e) => `<button type="button" data-emoji="${e}">${e}</button>`).join('');
        picker.querySelectorAll('[data-emoji]').forEach((b) => b.addEventListener('click', () => {
          sendDm('emoji', b.dataset.emoji);
          picker.classList.add('hidden');
        }));
      }
    });
    const imgInput = el('chatImageInput');
    imgInput?.addEventListener('change', () => {
      const f = imgInput.files?.[0];
      if (!f) return;
      if (f.size > 2 * 1024 * 1024) { say('图片不能超过 2MB'); return; }
      const reader = new FileReader();
      reader.onload = () => sendImage(reader.result, f.name);
      reader.readAsDataURL(f);
      imgInput.value = '';
    });
    el('chatBackBtn')?.addEventListener('click', closeDm);
    el('convFilter')?.addEventListener('input', renderConvList);

    // 呼叫按钮（聊天窗口头部）
    el('dmCallVoice')?.addEventListener('click', () => {
      if (state.currentDm) onCallFriend?.(state.currentDm, false);
    });
    el('dmCallVideo')?.addEventListener('click', () => {
      if (state.currentDm) onCallFriend?.(state.currentDm, true);
    });

    // 通讯录
    el('contactsBtn')?.addEventListener('click', () => onViewChanged?.('addfriend-open'));
    el('contactsClose')?.addEventListener('click', () => onViewChanged?.('addfriend-close'));
    el('contactSearchBtn')?.addEventListener('click', () => {
      const q = el('contactSearchInput')?.value.trim();
      if (q) send({ type: 'friend-search', q });
    });
    el('contactSearchInput')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') el('contactSearchBtn')?.click();
    });

    // 会议群聊抽屉
    const meetForm = el('meetChatForm');
    meetForm?.addEventListener('submit', (e) => {
      e.preventDefault();
      const input = el('meetChatInput');
      const v = input?.value;
      if (input && v && v.trim()) sendRoom('text', v.trim());
      if (input) input.value = '';
    });

    // 初始拉取（构造时 WS 未必已开，welcome 后 refresh() 会再拉一次）
    sendQ({ type: 'friend-list' });
    sendQ({ type: 'friend-pending' });
    sendQ({ type: 'dm-list' });
    sendQ({ type: 'contact-groups' });
  }

  /** 连接建立后重新拉取好友/申请/会话列表（服务端上线补推之外的双保险） */
  function refresh() {
    sendQ({ type: 'friend-list' });
    sendQ({ type: 'friend-pending' });
    sendQ({ type: 'dm-list' });
  }

  function onRoomJoined() {
    const roomId = getRoomId();
    if (roomId && !state.roomHistoryLoaded.has(roomId)) {
      state.roomHistoryLoaded.add(roomId);
      send({ type: 'chat-history', roomId, limit: 100 });
    }
  }

  /** 收起「添加好友」页并清空搜索状态（切换菜单时调用，避免残留） */
  function closeAddFriend() {
    state.searchResult = [];
    const box = el('contactSearchResult');
    if (box) box.innerHTML = '';
    const input = el('contactSearchInput');
    if (input) input.value = '';
  }

  return {
    onMessage, bindUI, onRoomJoined, openDm, closeDm, refresh, closeAddFriend,
    getState: () => state,
    setMyUserId: (id) => { state.myUserId = id; },
    updateBadges,
  };
}

window.createChatUI = createChatUI;
