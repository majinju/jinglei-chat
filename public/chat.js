'use strict';

/**
 * 聊天与关系 UI（P3）
 * ------------------------------------------------------------------
 * - 群聊面板：文字/表情/图片/文件，消息气泡，历史加载
 * - 通讯录：搜索加好友、待处理申请、好友列表、分组
 * - 私聊窗口：与好友一对一
 * 依赖注入：{ send, onEvent, getMyId, getRoomId, escapeHtml }
 * 门面：window.__voiceClient 不变；本模块挂在 client.chat。
 */

function createChatUI({ send, getRoomId, escapeHtml, onFileMessage }) {
  const state = {
    roomHistoryLoaded: new Set(),
    roomMessages: [],       // 当前会议群聊消息
    dmMessages: new Map(),  // peerId → messages
    currentDm: null,        // 当前打开的私聊 peerId
    friends: [],
    pending: [],
    groups: [],
    searchResult: [],
  };

  function panel() { return document.getElementById('chatPanel'); }
  function logEl() { return document.getElementById('chatLog'); }
  function inputEl() { return document.getElementById('chatInput'); }

  function esc(s) { return escapeHtml ? escapeHtml(s) : String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

  function bubble(msg, mine) {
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
      body = `<span class="chat-text">${esc(msg.content)}</span>`;
    }
    return `<div class="chat-bubble ${mine ? 'mine' : 'theirs'}" data-mid="${esc(msg.clientMid || '')}">
      <div class="chat-bubble-meta">${esc(mine ? '我' : (msg.senderName || '对方'))} · ${time}</div>
      <div class="chat-bubble-body">${body}</div>
    </div>`;
  }

  function renderRoom() {
    const el = logEl();
    if (!el) return;
    el.innerHTML = state.roomMessages.length
      ? state.roomMessages.map((m) => bubble(m, m.mine)).join('')
      : '<div class="chat-empty">还没有消息，来说第一句吧～</div>';
    el.scrollTop = el.scrollHeight;
  }

  function renderDm() {
    const el = logEl();
    if (!el) return;
    const msgs = state.currentDm ? (state.dmMessages.get(state.currentDm) || []) : [];
    el.innerHTML = msgs.length
      ? msgs.map((m) => bubble(m, m.mine)).join('')
      : '<div class="chat-empty">开始私聊吧～</div>';
    el.scrollTop = el.scrollHeight;
  }

  function pushRoomMessage(msg) {
    if (msg.clientMid && state.roomMessages.some((m) => m.clientMid === msg.clientMid)) return;
    state.roomMessages.push({ ...msg, mine: !!msg.ack || msg.senderId === state.myUserId });
    renderRoom();
  }

  function pushDmMessage(peerId, msg) {
    const arr = state.dmMessages.get(peerId) || [];
    if (msg.clientMid && arr.some((m) => m.clientMid === msg.clientMid)) return;
    arr.push({ ...msg, mine: !!msg.ack || msg.senderId === state.myUserId });
    state.dmMessages.set(peerId, arr);
    if (state.currentDm === peerId) renderDm();
    renderContactBadges();
  }

  // ---------- WebSocket 消息处理 ----------
  function onMessage(msg) {
    switch (msg.type) {
      case 'chat-message':
        if (msg.scope === 'room') pushRoomMessage(msg.message);
        break;
      case 'dm-message':
        pushDmMessage(msg.peerId ?? msg.message?.senderId, msg.message);
        break;
      case 'chat-history-result':
        if (msg.scope === 'room') {
          state.roomMessages = (msg.messages || []).map((m) => ({ ...m, mine: m.senderId === state.myUserId }));
          renderRoom();
        } else if (msg.scope === 'dm') {
          state.dmMessages.set(msg.peerId, (msg.messages || []).map((m) => ({ ...m, mine: m.senderId === state.myUserId })));
          if (state.currentDm === msg.peerId) renderDm();
        }
        break;
      case 'friend-list-result':
        state.friends = msg.friends || [];
        renderContacts();
        break;
      case 'friend-pending-result':
        state.pending = msg.pending || [];
        renderContacts();
        break;
      case 'friend-search-result':
        state.searchResult = msg.users || [];
        renderSearchResult();
        break;
      case 'friend-requested':
        // 收到好友申请：刷新待处理
        send({ type: 'friend-pending' });
        toast(`${msg.from?.name || '有人'} 想加你为好友`);
        break;
      case 'friend-accepted':
        send({ type: 'friend-list' });
        toast(`${msg.from?.name || '对方'} 同意了好友申请`);
        break;
      case 'contact-groups-result':
        state.groups = msg.groups || [];
        renderContacts();
        break;
      case 'chat-error':
      case 'dm-error':
        toast(msg.message || '操作失败');
        break;
      default:
        return false;
    }
    return true;
  }

  // ---------- 发送 ----------
  function sendText(text) {
    if (!text || !text.trim()) return;
    if (state.currentDm) {
      send({ type: 'dm-send', toUserId: state.currentDm, kind: 'text', content: text.trim(), clientMid: mid() });
    } else {
      const roomId = getRoomId();
      if (!roomId) { toast('请先加入会议'); return; }
      send({ type: 'chat-send', roomId, kind: 'text', content: text.trim(), clientMid: mid() });
    }
  }

  function sendEmoji(emoji) {
    if (state.currentDm) {
      send({ type: 'dm-send', toUserId: state.currentDm, kind: 'emoji', content: emoji, clientMid: mid() });
    } else {
      const roomId = getRoomId();
      if (!roomId) { toast('请先加入会议'); return; }
      send({ type: 'chat-send', roomId, kind: 'emoji', content: emoji, clientMid: mid() });
    }
  }

  function sendImage(dataUrl, name) {
    const roomId = getRoomId();
    if (state.currentDm) send({ type: 'dm-send', toUserId: state.currentDm, kind: 'image', content: dataUrl, meta: { name }, clientMid: mid() });
    else if (roomId) send({ type: 'chat-send', roomId, kind: 'image', content: dataUrl, meta: { name }, clientMid: mid() });
  }

  function mid() { return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`; }

  // ---------- 通讯录 ----------
  function openDm(peerId, name) {
    state.currentDm = peerId;
    state.dmMessages.set(peerId, state.dmMessages.get(peerId) || []);
    const title = document.getElementById('chatTitle');
    if (title) title.textContent = `私聊 · ${name || peerId}`;
    const back = document.getElementById('chatBackBtn');
    if (back) back.classList.remove('hidden');
    send({ type: 'dm-history', peerId });
    renderDm();
    switchTab('chat');
  }

  function backToRoom() {
    state.currentDm = null;
    const title = document.getElementById('chatTitle');
    if (title) title.textContent = '会议聊天';
    const back = document.getElementById('chatBackBtn');
    if (back) back.classList.add('hidden');
    renderRoom();
  }

  function renderContacts() {
    const list = document.getElementById('contactList');
    if (!list) return;
    const pendingHtml = state.pending.length ? `<div class="contact-section">待处理申请</div>` + state.pending.map((p) => `
      <div class="contact-row">
        <span class="contact-avatar">${esc((p.user?.name || '?')[0])}</span>
        <span class="contact-name">${esc(p.user?.name || '')}</span>
        <button class="btn btn-sm" data-accept-friend="${p.requester}">同意</button>
        <button class="btn btn-sm btn-ghost" data-reject-friend="${p.requester}">拒绝</button>
      </div>`).join('') : '';
    const friendsHtml = state.friends.length ? `<div class="contact-section">我的好友 (${state.friends.length})</div>` + state.friends.map((f) => `
      <div class="contact-row">
        <span class="contact-avatar">${esc((f.name || '?')[0])}</span>
        <span class="contact-name">${esc(f.name || '')}</span>
        <span class="contact-status" data-status-user="${f.id}"></span>
        <button class="btn btn-sm" data-call-friend="${f.id}" title="语音呼叫">呼叫</button>
        <button class="btn btn-sm" data-dm="${f.id}" data-name="${esc(f.name || '')}">私聊</button>
      </div>`).join('') : '<div class="contact-section">暂无好友，搜索添加</div>';
    list.innerHTML = pendingHtml + friendsHtml;
    list.querySelectorAll('[data-dm]').forEach((b) => b.addEventListener('click', () => openDm(Number(b.dataset.dm), b.dataset.name)));
    list.querySelectorAll('[data-call-friend]').forEach((b) => b.addEventListener('click', () => {
      // 按账号呼叫：服务端解析好友在线终端后走标准 1:1 呼叫流程（calling/incoming）
      send({ type: 'call-friend', userId: Number(b.dataset.callFriend), video: false });
    }));
    list.querySelectorAll('[data-accept-friend]').forEach((b) => b.addEventListener('click', () => { send({ type: 'friend-accept', fromUserId: Number(b.dataset.acceptFriend) }); send({ type: 'friend-pending' }); }));
    list.querySelectorAll('[data-reject-friend]').forEach((b) => b.addEventListener('click', () => { send({ type: 'friend-reject', fromUserId: Number(b.dataset.rejectFriend) }); send({ type: 'friend-pending' }); }));
  }

  function renderSearchResult() {
    const box = document.getElementById('contactSearchResult');
    if (!box) return;
    box.innerHTML = state.searchResult.map((u) => `
      <div class="contact-row">
        <span class="contact-avatar">${esc((u.name || '?')[0])}</span>
        <span class="contact-name">${esc(u.name || '')} <small>${esc(u.phone || u.email || '')}</small></span>
        <button class="btn btn-sm btn-primary" data-add-friend="${u.id}">加好友</button>
      </div>`).join('');
    box.querySelectorAll('[data-add-friend]').forEach((b) => b.addEventListener('click', () => {
      send({ type: 'friend-request', toUserId: Number(b.dataset.addFriend) });
      b.textContent = '已发送'; b.disabled = true;
    }));
  }

  function renderContactBadges() {
    // 私聊未读红点（简化：有消息即高亮）
    document.querySelectorAll('[data-status-user]').forEach((el) => {
      const uid = Number(el.dataset.statusUser);
      const n = (state.dmMessages.get(uid) || []).length;
      if (n) el.textContent = '●';
    });
  }

  function toast(msg) {
    const el = document.getElementById('chatToast');
    if (!el) return;
    el.textContent = msg; el.classList.remove('hidden');
    setTimeout(() => el.classList.add('hidden'), 2500);
  }

  function switchTab(tab) {
    // 通过派发自定义事件让 app.js 切换（app.js 监听在 window 上）
    window.dispatchEvent(new CustomEvent('chat:tab', { detail: { tab } }));
  }

  function onRoomJoined() {
    const roomId = getRoomId();
    if (roomId && !state.roomHistoryLoaded.has(roomId)) {
      state.roomHistoryLoaded.add(roomId);
      send({ type: 'chat-history', roomId, limit: 100 });
    }
  }

  function bindUI() {
    const form = document.getElementById('chatForm');
    if (form) form.addEventListener('submit', (e) => { e.preventDefault(); const v = inputEl().value; sendText(v); inputEl().value = ''; });
    const emojiBtn = document.getElementById('chatEmojiBtn');
    if (emojiBtn) emojiBtn.addEventListener('click', () => {
      const picker = document.getElementById('chatEmojiPicker');
      if (!picker) return;
      picker.classList.toggle('hidden');
      picker.innerHTML = ['😀','😂','🥰','😎','🤝','👍','👏','🎉','❤️','🔥','✅','🙏'].map((e) => `<button type="button" data-emoji="${e}">${e}</button>`).join('');
      picker.querySelectorAll('[data-emoji]').forEach((b) => b.addEventListener('click', () => { sendEmoji(b.dataset.emoji); picker.classList.add('hidden'); }));
    });
    const searchBtn = document.getElementById('contactSearchBtn');
    if (searchBtn) searchBtn.addEventListener('click', () => {
      const q = document.getElementById('contactSearchInput')?.value.trim();
      if (q) send({ type: 'friend-search', q });
    });
    const backBtn = document.getElementById('chatBackBtn');
    if (backBtn) backBtn.addEventListener('click', backToRoom);
    // 图片选择
    const imgInput = document.getElementById('chatImageInput');
    if (imgInput) imgInput.addEventListener('change', () => {
      const f = imgInput.files?.[0];
      if (!f) return;
      if (f.size > 2 * 1024 * 1024) { toast('图片不能超过 2MB'); return; }
      const reader = new FileReader();
      reader.onload = () => sendImage(reader.result, f.name);
      reader.readAsDataURL(f);
      imgInput.value = '';
    });
    send({ type: 'friend-list' });
    send({ type: 'friend-pending' });
    send({ type: 'contact-groups' });
  }

  return {
    onMessage, bindUI, onRoomJoined, openDm, backToRoom,
    sendText, sendEmoji, sendImage,
    getState: () => state,
    setMyUserId: (id) => { state.myUserId = id; },
  };
}

window.createChatUI = createChatUI;
