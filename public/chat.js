'use strict';

/**
 * 聊天与关系 UI（P6 客户端化重构）
 * ------------------------------------------------------------------
 * - 聊天首页：私聊会话列表（服务端推送 dm-list-result，含未读/最后一条）
 * - 私聊窗口：气泡 / 图片 / 表情 / 已读上报，头部语音视频呼叫
 * - 通讯录：搜索加好友、待处理申请（徽标）、好友在线状态
 * - 会议群聊：会议舞台右侧抽屉（meetChatLog）
 * 依赖注入：{ send, getRoomId, escapeHtml, notify, notifyMessage, onCallFriend, onViewChanged }
 * 门面：window.__voiceClient 不变；本模块挂在 client.chat。
 */

function createChatUI({ send, sendQuiet, getRoomId, escapeHtml, notify, notifyMessage, onCallFriend, onGroupCall, onViewChanged }) {
  const PAGE_SIZE = 20; // P8：聊天记录分页大小
  // 人工确认按钮点下后即使 WS 重渲染也不能复活；记录本会话已决过的审批 id。
  const decidedApprovals = new Set();

  const state = {
    myUserId: null,
    me: null,                // P11：当前用户（含头像 URL），用于自己的消息气泡头像
    roomHistoryLoaded: new Set(),
    roomMessages: [],
    roomHasMore: false,      // P8：会议聊天是否还有更早消息
    dmMessages: new Map(),   // peerId → messages
    dmHasMore: new Map(),    // P8：peerId → 是否还有更早消息
    contactFilter: '',       // P8：通讯录本地搜索关键词
    currentDm: null,         // 当前打开的私聊 peerId
    currentDmName: '',
    friends: [],             // [{id,name,phone,email,unread,online}]
    dmList: [],              // [{peerId,peer,unread,updatedAt,last}]
    groupList: [],           // 群聊会话列表
    currentGroupId: null,
    pinnedConvs: new Set((() => {
      try { return JSON.parse(localStorage.getItem('jinglei-chat.pinnedConvs') || '[]') || []; } catch { return []; }
    })()),
    starredFriends: new Set((() => {
      try { return JSON.parse(localStorage.getItem('jinglei-chat.starredFriends') || '[]') || []; } catch { return []; }
    })()),
    groupDetail: null,
    groupMessages: [],
    pending: [],
    groups: [],              // 通讯录好友分组（非群聊）
    contactCollapsed: { groups: true, starred: false, online: false, offline: false },
    pendingGroupCreate: false,
    searchResult: [],
    agents: [],               // 可 @ 的智能体（来自 /api/agents）
    mentionTarget: null,      // 当前输入里 @ 选中的智能体
    voice: null,              // 当前录音会话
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

  /** 消息类提示统一入口：遵循设置里的「浏览器消息通知」开关，一条消息只弹一次 */
  function announceMessage(title, body, text, peerId) {
    if (typeof notifyMessage === 'function') return notifyMessage({ title, body, text, peerId });
    if (!window.JingleiChatNotify?.enabled?.()) return;
    const shown = window.JingleiChatNotify?.push?.(title, body, peerId ? { tag: `jinglei-dm-${peerId}` } : {});
    if (!shown) say(text);
  }

  function agentOf(peerId) {
    return (state.agents || []).find((a) => Number(a.userId) === Number(peerId)) || null;
  }

  /** 普通好友走 SFU 通话；智能体走同一按钮的 AI 通话（语音/视频）。 */
  function callDmPeer(peerId, video, name) {
    if (!peerId) return;
    const agent = agentOf(peerId);
    if (agent) {
      startAiCall(peerId, name || agent.name || '智能体', Boolean(video));
      return;
    }
    onCallFriend?.(Number(peerId), Boolean(video));
  }

  function friendName(peerId) {
    const f = state.friends.find((x) => x.id === Number(peerId));
    return f?.name || agentOf(peerId)?.name || String(peerId);
  }

  function friendOf(peerId) {
    const a = agentOf(peerId);
    return state.friends.find((x) => x.id === Number(peerId))
      || (a ? { id: a.userId, name: a.name, avatarUrl: a.avatarUrl } : null);
  }

  function avatarChar(name) { return (name || '?')[0]; }

  /** P11：优先渲染图片头像，回退首字母；user 可为 publicUser 或姓名字符串 */
  function avatarOf(user, className, fallback) {
    if (window.jingleiChatUtil?.avatarHtml) return window.jingleiChatUtil.avatarHtml(user, className, fallback);
    const label = (user && typeof user === 'object') ? (user.name || fallback) : (user || fallback || '?');
    return `<span class="${className}">${esc(avatarChar(label))}</span>`;
  }

  // ---------- 消息气泡 ----------
  // 思考过程默认折叠，像 harness 一样可主动展开；不混入可见正文。
  function thinkBlock(think) {
    const text = typeof think === 'string' ? think.trim() : '';
    if (!text) return '';
    return `<div class="chat-think">
      <button type="button" class="chat-think-toggle" aria-expanded="false">💭 思考过程 <span>展开</span></button>
      <div class="chat-think-body hidden">${esc(text)}</div>
    </div>`;
  }

  function bubbleHtml(msg, mine, index, list) {
    const time = msg.createdAt ? new Date(msg.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '';
    let body = '';
    if (msg.kind === 'image') {
      body = `<img class="chat-img" src="${esc(msg.content)}" alt="图片" loading="lazy" data-img-idx="${index}" data-img-scope="${esc(list || 'dm')}">`;
    } else if (msg.kind === 'video') {
      const meta = msg.meta || {};
      body = `<video class="chat-video" controls preload="metadata" playsinline src="${esc(fileUrl(msg.content, meta.name || 'video.mp4', false))}"></video>`;
    } else if (msg.kind === 'file') {
      const meta = msg.meta || {};
      body = `<div class="chat-file">📎 <a href="${esc(fileUrl(msg.content, meta.name || 'file'))}" download="${esc(meta.name || 'file')}">${esc(meta.name || '文件')}</a> ${meta.size ? `(${formatSize(meta.size)})` : ''}</div>`;
    } else if (msg.kind === 'uploading' && Array.isArray(msg.meta?.files) && msg.meta.files.length) {
      const files = msg.meta.files;
      const failed = msg.meta.status === 'failed';
      const total = files.reduce((n, f) => n + (Number(f.size) || 0), 0) || 1;
      const loaded = files.reduce((n, f) => n + (Number(f.size) || 0) * (Number(f.progress) || 0) / 100, 0);
      const pct = Math.min(100, Math.round(loaded / total * 100));
      const rows = files.map((f) => {
        const p = Math.min(100, Math.max(0, Number(f.progress) || 0));
        const isImg = f.image || /^image\//i.test(f.mime || '');
        const isVid = f.video || /^video\//i.test(f.mime || '');
        const thumb = (isImg || isVid) && f.localUrl
          ? `<${isVid ? 'video muted playsinline' : 'img'} class="chat-upload-thumb" src="${esc(f.localUrl)}" alt=""></${isVid ? 'video' : 'img'}>`
          : '';
        return `<div class="chat-upload-row">
          ${thumb}
          <span class="chat-upload-name">${esc(f.name || '文件')}<small>${formatSize(f.size)}</small></span>
          <span class="chat-upload-bar"><i style="width:${p}%"></i></span>
          <span class="chat-upload-pct">${failed ? '失败' : `${p}%`}</span>
        </div>`;
      }).join('');
      body = `<div class="chat-upload${failed ? ' failed' : ''}">
        <div class="chat-merge-head"><span>📦 ${files.length} 个附件 · ${failed ? '上传失败' : pct < 100 ? `上传中 ${pct}%` : '发送中…'}</span></div>
        <div class="chat-upload-list">${rows}</div>
      </div>`;
    } else if (msg.kind === 'files' && Array.isArray(msg.meta?.files) && msg.meta.files.length) {
      const files = msg.meta.files;
      const isVideoItem = (f) => f && (f.video || /^video\//i.test(f.mime || '') || /\.(mp4|webm|mov)$/i.test(f.url || ''));
      const images = files.filter((f) => f && (f.image || /^image\//i.test(f.mime || '')));
      const videos = files.filter(isVideoItem);
      const thumbs = images.slice(0, 9).map((f) =>
        `<img class="chat-merge-thumb" src="${esc(f.url)}" alt="${esc(f.name || '图片')}" loading="lazy" data-url="${esc(f.url)}">`).join('')
        + videos.slice(0, 9 - Math.min(images.length, 9)).map((f) =>
          `<video class="chat-merge-thumb chat-merge-video" src="${esc(f.url)}" controls preload="metadata" muted playsinline></video>`).join('');
      const rows = files.map((f) =>
        `<a class="chat-merge-file" href="${esc(fileUrl(f.url, f.name || 'file'))}" download="${esc(f.name || 'file')}" data-url="${esc(f.url)}" data-name="${esc(f.name || 'file')}" data-size="${Number(f.size) || 0}">📎 <span>${esc(f.name || '文件')}</span><small>${formatSize(f.size)}</small></a>`).join('');
      body = `<div class="chat-merge" data-merge="1">
        <div class="chat-merge-head">
          <span>📦 ${files.length} 个附件${images.length ? `（${images.length} 张图片` : ''}${videos.length ? `${images.length ? '、' : '（'}${videos.length} 个视频` : ''}${images.length || videos.length ? '）' : ''}</span>
          <span class="chat-merge-actions">
            <button type="button" class="chat-merge-download" title="下载全部附件">下载全部</button>
            <button type="button" class="chat-merge-toggle">展开</button>
          </span>
        </div>
        ${images.length || videos.length ? `<div class="chat-merge-grid">${thumbs}</div>` : ''}
        <div class="chat-merge-list hidden">${rows}</div>
      </div>`;
    } else if (msg.kind === 'voice') {
      const v = msg.meta || {};
      const dur = formatVoiceDuration(v.durationMs || 0);
      const url = fileUrl(msg.content, 'voice.wav', false);
      body = `<button type="button" class="chat-voice-bubble${playingVoiceUrl === url ? ' playing' : ''}" data-voice-url="${esc(url)}" data-voice-dur="${Number(v.durationMs) || 0}" title="点击播放语音">
        <span class="chat-voice-wave"><i></i><i></i><i></i><i></i><i></i></span>
        <span class="chat-voice-dur">${esc(dur)}</span>
      </button>${v.transcript ? `<div class="chat-voice-transcript">${esc(v.transcript)}</div>` : ''}`;
    } else if (msg.kind === 'emoji') {
      body = `<span class="chat-emoji">${esc(msg.content)}</span>`;
    } else if (msg.kind === 'group-call') {
      const m = msg.meta || {};
      const label = m.video ? '群视频通话' : '群语音通话';
      body = `<button class="chat-call-msg group-call-card" type="button" data-group-call="${esc(String(m.roomId || ''))}" data-group-call-video="${m.video ? '1' : '0'}" title="点击加入${label}">
        <span class="group-call-icon">${m.video ? '🎥' : '📞'}</span>
        <span class="group-call-text"><b>${esc(msg.content || label)}</b><small>点击加入 · 会议号 ${esc(String(m.roomId || ''))}</small></span>
        <span class="group-call-join">加入</span>
      </button>`;
    } else if (msg.kind === 'agent-action') {
      const waiting = msg.meta?.approvalId && msg.meta?.approvalStatus === 'pending'
        && !decidedApprovals.has(String(msg.meta.approvalId));
      const ok = msg.meta?.ok !== false;
      const status = waiting ? '等待人工确认' : ok ? '工具已执行' : '工具未执行';
      const approval = waiting
        ? `<div class="chat-approval" data-approval-id="${esc(msg.meta.approvalId)}">
            <div class="chat-approval-title">⚠️ 需要人工确认</div>
            <div class="chat-approval-desc">${esc(msg.meta.summary || msg.content || '')}</div>
            <div class="chat-approval-actions">
              <button type="button" class="chat-approval-btn approve" data-approval-decision="approve">确认执行</button>
              <button type="button" class="chat-approval-btn reject" data-approval-decision="reject">取消</button>
            </div>
          </div>` : '';
      body = `<div class="chat-action${waiting ? ' pending' : ok ? '' : ' failed'}" data-agent-action="1">⚙️ ${status}：${esc(msg.meta?.summary || msg.content || '已执行')}</div>${approval}${thinkBlock(msg.meta?.think)}`;
    } else if (msg.kind === 'call') {
      const m = msg.meta || {};
      const callName = m.callKind === 'video' ? '视频通话' : '语音通话';
      const detail = m.answered === false ? '未接通' : (m.durationSec ? formatDur(m.durationSec) : '已结束');
      const icon = m.answered === false ? '📵' : (m.callKind === 'video' ? '🎥' : '📞');
      const kind = m.callKind === 'video' ? 'video' : 'voice';
      body = `<button class="chat-call-msg" type="button" data-call-record="1" data-call-kind="${kind}" title="点击重新发起${callName}">${icon} ${callName} · ${detail}</button>`;
    } else {
      body = `<span class="chat-text">${esc(msg.content)}</span>` + thinkBlock(msg.meta?.think);
    }
    const senderName = mine ? '我' : (msg.senderName || friendName(msg.senderId));
    const senderUser = mine ? (state.me || { name: '我' }) : (friendOf(msg.senderId) || { name: senderName });
    const cls = msg.kind === 'call' ? ' chat-msg-system' : '';
    return `<div class="chat-msg ${mine ? 'mine' : 'theirs'}${cls}">
      ${avatarOf(senderUser, 'chat-msg-avatar', senderName)}
      <span class="chat-msg-col">
        <span class="chat-msg-meta">${esc(senderName)} · ${time}</span>
        <span class="chat-bubble ${mine ? 'mine' : 'theirs'}">${body}</span>
      </span>
    </div>`;
  }

  function formatDur(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    const m = Math.floor(s / 60);
    return `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }

  /** 语音消息时长：秒数带引号，如 3″ / 1′05″ */
  function formatVoiceDuration(ms) {
    const sec = Math.max(1, Math.round((Number(ms) || 0) / 1000));
    if (sec < 60) return `${sec}″`;
    return `${Math.floor(sec / 60)}′${String(sec % 60).padStart(2, '0')}″`;
  }

  /** 会话列表摘要：语音/图片/附件显示占位文案，不暴露媒体文件路径 */
  function convPreviewOf(last, myUserId) {
    if (!last) return '';
    const mine = last.mine ?? (myUserId != null && last.senderId === myUserId);
    const prefix = mine ? '我：' : '';
    if (last.kind === 'call') {
      return `${prefix}[${last.meta?.callKind === 'video' ? '视频通话' : '语音通话'}·${last.meta?.answered === false ? '未接通' : formatDur(last.meta?.durationSec || 0)}]`;
    }
    if (last.kind === 'voice') return `${prefix}[语音] ${formatVoiceDuration(last.meta?.durationMs || 0)}`;
    if (last.kind === 'image') return `${prefix}[图片]`;
    if (last.kind === 'video') return `${prefix}[视频]`;
    if (last.kind === 'file') return `${prefix}[文件]`;
    if (last.kind === 'files') return `${prefix}[${last.meta?.count || last.meta?.files?.length || 0}个附件]`;
    if (last.kind === 'agent-action') return `${prefix}[工具：${String(last.meta?.summary || '').slice(0, 40)}]`;
    // 会议邀请等长文本：折叠空白、压缩长链接，避免撑破两行预览。
    let text = String(last.content ?? '').replace(/\s+/g, ' ').trim();
    text = text.replace(/https?:\/\/\S+/g, (url) => url.length > 32 ? `${url.slice(0, 30)}…` : url);
    return prefix + text.slice(0, 120);
  }

  function formatSize(bytes) {
    const n = Math.max(0, Number(bytes) || 0);
    if (n < 1024) return `${n}B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
    return `${(n / 1024 / 1024).toFixed(1)}MB`;
  }

  /** 下载链接带上原始文件名，服务端据此设置 Content-Disposition */
  function fileUrl(url, name, download = true) {
    if (String(url).startsWith('data:')) return url; // 历史 data URL 直接由 download 属性命名
    const q = `${download ? 'download=1&' : ''}name=${encodeURIComponent(name || 'file')}`;
    return `${url}${url.includes('?') ? '&' : '?'}${q}`;
  }

  // ---------- 图片放大查看（多图左右切换） ----------
  let lightbox = null;
  let lbImages = [];
  let lbIndex = 0;

  function ensureLightbox() {
    if (lightbox) return lightbox;
    const wrap = document.createElement('div');
    wrap.className = 'img-lightbox hidden';
    wrap.innerHTML = `
      <button class="lb-close" type="button" aria-label="关闭">✕</button>
      <button class="lb-nav lb-prev" type="button" aria-label="上一张">‹</button>
      <img class="lb-img" src="" alt="查看图片">
      <button class="lb-nav lb-next" type="button" aria-label="下一张">›</button>
      <div class="lb-count"></div>`;
    document.body.appendChild(wrap);
    wrap.querySelector('.lb-close').addEventListener('click', closeLightbox);
    wrap.querySelector('.lb-prev').addEventListener('click', (e) => { e.stopPropagation(); lbStep(-1); });
    wrap.querySelector('.lb-next').addEventListener('click', (e) => { e.stopPropagation(); lbStep(1); });
    wrap.addEventListener('click', (e) => { if (e.target === wrap || e.target.classList.contains('lb-img')) closeLightbox(); });
    document.addEventListener('keydown', (e) => {
      if (wrap.classList.contains('hidden')) return;
      if (e.key === 'Escape') closeLightbox();
      if (e.key === 'ArrowLeft') lbStep(-1);
      if (e.key === 'ArrowRight') lbStep(1);
    });
    lightbox = wrap;
    return wrap;
  }

  function lbStep(delta) {
    if (!lbImages.length) return;
    lbIndex = (lbIndex + delta + lbImages.length) % lbImages.length;
    renderLightbox();
  }

  function renderLightbox() {
    const wrap = ensureLightbox();
    wrap.querySelector('.lb-img').src = lbImages[lbIndex];
    wrap.querySelector('.lb-count').textContent = `${lbIndex + 1} / ${lbImages.length}`;
    const multi = lbImages.length > 1;
    wrap.querySelector('.lb-prev').style.display = multi ? '' : 'none';
    wrap.querySelector('.lb-next').style.display = multi ? '' : 'none';
  }

  function openLightbox(srcs, idx) {
    lbImages = srcs; lbIndex = idx;
    const wrap = ensureLightbox();
    wrap.classList.remove('hidden');
    renderLightbox();
  }

  function closeLightbox() {
    lightbox?.classList.add('hidden');
  }

  function bindImageViewer(log) {
    if (!log) return;
    const imgs = [...log.querySelectorAll('.chat-img')];
    const srcs = imgs.map((im) => im.src);
    imgs.forEach((im, i) => im.addEventListener('click', () => openLightbox(srcs, i)));
  }

  /** APP 内 WebView 的 download 属性不可靠，交给原生带 Cookie 下载；浏览器走 <a download> */
  function triggerDownload(url, name) {
    if (!url) return false;
    const bridge = window.JingleiNativeBridge;
    if (bridge?.isNative && typeof bridge.downloadFile === 'function') {
      const href = fileUrl(url, name, true);
      if (href.startsWith('data:')) return false; // 历史内嵌文件仍走浏览器下载
      const absolute = new URL(href, window.location.href).href;
      bridge.downloadFile(absolute, name || 'attachment').catch((err) => say(`下载失败：${err?.message || err}`));
      return true;
    }
    return false;
  }

  function downloadAttachment(url, name) {
    if (!url) return;
    if (triggerDownload(url, name)) return;
    const a = document.createElement('a');
    a.href = fileUrl(url, name, true);
    a.download = name || 'attachment';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  /** 合并附件的右键菜单：整条消息的所有附件/图片一次下载 */
  let attachMenu = null;
  function ensureAttachMenu() {
    if (attachMenu) return attachMenu;
    const menu = document.createElement('div');
    menu.className = 'chat-attach-menu hidden';
    menu.innerHTML = '<button type="button" data-act="all">下载全部附件</button>';
    menu.addEventListener('click', (e) => {
      if (!e.target.closest('[data-act="all"]')) return;
      (menu._files || []).forEach((f, i) => setTimeout(() => downloadAttachment(f.url, f.name), i * 180));
      menu.classList.add('hidden');
    });
    document.addEventListener('click', () => menu.classList.add('hidden'));
    document.addEventListener('scroll', () => menu.classList.add('hidden'), true);
    document.body.appendChild(menu);
    attachMenu = menu;
    return menu;
  }

  function openAttachMenu(e, files) {
    if (!files.length) return;
    const menu = ensureAttachMenu();
    menu._files = files;
    menu.style.left = `${Math.min(e.clientX, window.innerWidth - 180)}px`;
    menu.style.top = `${Math.min(e.clientY, window.innerHeight - 56)}px`;
    menu.classList.remove('hidden');
  }

  function bindMergedFiles(log) {
    if (!log) return;
    log.querySelectorAll('.chat-merge').forEach((box) => {
      const files = [...box.querySelectorAll('.chat-merge-file')].map((a) => ({
        url: a.dataset.url, name: a.dataset.name, size: Number(a.dataset.size) || 0,
      }));
      box._files = files;
      box.querySelectorAll('.chat-merge-file').forEach((a) => a.addEventListener('click', (e) => {
        if (triggerDownload(a.dataset.url, a.dataset.name)) e.preventDefault();
      }));
      const toggle = box.querySelector('.chat-merge-toggle');
      const list = box.querySelector('.chat-merge-list');
      toggle?.addEventListener('click', () => {
        const hidden = list.classList.toggle('hidden');
        toggle.textContent = hidden ? '展开' : '收起';
      });
      box.querySelector('.chat-merge-download')?.addEventListener('click', () => {
        files.forEach((f, i) => setTimeout(() => downloadAttachment(f.url, f.name), i * 180));
        say(`已开始下载 ${files.length} 个附件`);
      });
      // T-7：视频缩略图自带 controls 内联播放，只把图片放进灯箱序列
      const thumbs = [...box.querySelectorAll('img.chat-merge-thumb')];
      thumbs.forEach((img) => img.addEventListener('click', () => {
        const srcs = thumbs.map((t) => t.dataset.url || t.src);
        openLightbox(srcs, Math.max(0, srcs.indexOf(img.dataset.url || img.src)));
      }));
      box.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        openAttachMenu(e, files);
      });
    });
    // 单文件消息也支持右键下载，保持行为一致
    log.querySelectorAll('.chat-file').forEach((box) => {
      const a = box.querySelector('a[href]');
      if (!a) return;
      a.addEventListener('click', (e) => {
        const name = a.getAttribute('download') || 'attachment';
        if (triggerDownload(a.getAttribute('href'), name)) e.preventDefault();
      });
      box.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        openAttachMenu(e, [{ url: a.getAttribute('href'), name: a.getAttribute('download') || 'attachment' }]);
      });
    });
  }

  // ---------- 聊天首页：会话列表 ----------
  function renderConvList() {
    const box = el('convList');
    if (!box) return;
    const kw = (el('convFilter')?.value || '').trim().toLowerCase();
    let items = state.dmList;
    let groups = state.groupList;
    if (kw) {
      items = items.filter((c) => (c.peer?.name || '').toLowerCase().includes(kw));
      groups = groups.filter((g) => (g.name || '').toLowerCase().includes(kw));
    }
    // 私聊与群聊按最后活跃时间混排；置顶（本地设置）优先，不再把群聊硬拼在最前
    const pinned = state.pinnedConvs || new Set();
    const rows = [];
    for (const g of groups) {
      const last = g.last;
      const preview = last ? convPreviewOf(last, state.myUserId) : '群聊已创建';
      const time = last?.createdAt ? new Date(last.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '';
      const key = `g:${g.id}`;
      rows.push({
        key, sort: Number(g.updatedAt || last?.createdAt || 0),
        html: `<div class="conv-row${state.currentGroupId === g.id ? ' active' : ''}" data-group="${Number(g.id)}" data-name="${esc(g.name)}">
        <span class="conv-avatar group-avatar">群</span>
        <span class="conv-main">
          <span class="conv-name"><span class="conv-group-badge">群</span>${esc(g.name)}</span>
          <span class="conv-preview" title="${esc(preview)}">${esc(preview)}</span>
        </span>
        <span class="conv-side"><span class="conv-time">${time}</span>${g.unread ? `<span class="unread-dot">${g.unread > 99 ? '99+' : g.unread}</span>` : ''}</span>
        <button class="conv-pin${pinned.has(key) ? ' pinned' : ''}" type="button" data-pin="${key}" title="${pinned.has(key) ? '取消置顶' : '置顶'}">${pinned.has(key) ? '★' : '☆'}</button>
      </div>`,
      });
    }
    for (const c of items) {
      const name = c.peer?.name || String(c.peerId);
      const preview = c.last ? convPreviewOf(c.last, state.myUserId) : '打个招呼吧';
      const time = c.last?.createdAt
        ? new Date(c.last.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
        : '';
      const key = `d:${c.peerId}`;
      rows.push({
        key, sort: Number(c.updatedAt || c.last?.createdAt || 0),
        html: `<div class="conv-row${Number(c.peerId) === state.currentDm ? ' active' : ''}" data-conv="${Number(c.peerId)}" data-name="${esc(name)}">
        ${avatarOf(c.peer, 'conv-avatar', name)}
        <span class="conv-main">
          <span class="conv-name">${esc(name)}</span>
          <span class="conv-preview" title="${esc(preview)}">${esc(preview)}</span>
        </span>
        <span class="conv-side">
          <span class="conv-time">${time}</span>
          ${c.unread ? `<span class="unread-dot">${c.unread > 99 ? '99+' : c.unread}</span>` : ''}
        </span>
        <button class="conv-pin${pinned.has(key) ? ' pinned' : ''}" type="button" data-pin="${key}" title="${pinned.has(key) ? '取消置顶' : '置顶'}">${pinned.has(key) ? '★' : '☆'}</button>
      </div>`,
      });
    }
    if (!rows.length) {
      box.innerHTML = `<div class="conv-empty">还没有聊天记录<br>去「通讯录」添加好友，或点右上角 + 发起群聊</div>`;
      return;
    }
    rows.sort((a, b) => (pinned.has(b.key) ? 1 : 0) - (pinned.has(a.key) ? 1 : 0) || b.sort - a.sort);
    box.innerHTML = rows.map((r) => r.html).join('');
    for (const row of box.querySelectorAll('[data-conv]')) {
      row.addEventListener('click', (e) => {
        if (e.target.closest('[data-pin]')) return;
        openDm(Number(row.dataset.conv), row.dataset.name);
      });
    }
    for (const row of box.querySelectorAll('[data-group]')) {
      row.addEventListener('click', (e) => {
        if (e.target.closest('[data-pin]')) return;
        openGroup(Number(row.dataset.group), row.dataset.name);
      });
    }
    for (const btn of box.querySelectorAll('[data-pin]')) {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const key = btn.dataset.pin;
        if (state.pinnedConvs.has(key)) state.pinnedConvs.delete(key);
        else state.pinnedConvs.add(key);
        try { localStorage.setItem('jinglei-chat.pinnedConvs', JSON.stringify([...state.pinnedConvs])); } catch { /* 隐私模式忽略 */ }
        renderConvList();
      });
    }
  }

  // ---------- P17：群聊窗口 ----------
  function groupMemberName(uid) {
    return state.groupDetail?.members?.find((m) => Number(m.userId) === Number(uid))?.name
      || agentOf(uid)?.name || friendName(uid);
  }
  function renderGroup(opts = {}) {
    const log = el('chatLog');
    if (!log) return;
    const msgs = state.groupMessages.map((m) => ({ ...m, senderName: groupMemberName(m.senderId) }));
    const prevHeight = log.scrollHeight, prevTop = log.scrollTop;
    log.innerHTML = msgs.length
      ? msgs.map((m, i) => bubbleHtml(m, m.mine, i, 'dm')).join('')
      : '<div class="chat-empty">群聊已创建，打个招呼吧～</div>';
    bindImageViewer(log);
    bindMergedFiles(log);
    window.JingleiLocal?.ensureAssets?.(log);
    if (opts.keepScroll) log.scrollTop = Math.max(0, log.scrollHeight - prevHeight + prevTop);
    else log.scrollTop = log.scrollHeight;
  }

  function openGroup(gid, name) {
    state.currentGroupId = Number(gid);
    state.currentDm = null;
    state.groupDetail = null;
    state.groupMessages = [];
    const win = el('chatWindow');
    if (win) win.classList.remove('hidden');
    el('chatEmpty')?.classList.add('hidden');
    el('groupInfoBtn')?.classList.remove('hidden');
    el('groupCallVoice')?.classList.remove('hidden');
    el('groupCallVideo')?.classList.remove('hidden');
    el('dmCallVoice')?.classList.add('hidden');
    el('dmCallVideo')?.classList.add('hidden');
    const title = el('chatTitle'); if (title) title.textContent = name || `群聊 ${gid}`;
    const sub = el('chatSub'); if (sub) sub.textContent = '群聊';
    renderGroup();
    renderConvList();
    sendQ({ type: 'group-detail', groupId: state.currentGroupId });
    send({ type: 'group-history', groupId: state.currentGroupId, limit: PAGE_SIZE });
    onViewChanged?.('chat-open');
    window.JingleiNavigation?.enter?.('dm');
  }

  function closeGroup() {
    state.currentGroupId = null;
    state.groupDetail = null;
    state.groupMessages = [];
    state.pendingGroupCreate = false;
    el('groupInfoBtn')?.classList.add('hidden');
    el('groupCallVoice')?.classList.add('hidden');
    el('groupCallVideo')?.classList.add('hidden');
    el('dmCallVoice')?.classList.add('hidden');
    el('dmCallVideo')?.classList.add('hidden');
  }

  function pushGroupMessage(gid, msg) {
    if (state.currentGroupId !== Number(gid) || !msg) return;
    const arr = state.groupMessages;
    if (msg.clientMid && arr.some((m) => m.clientMid === msg.clientMid)) return;
    arr.push({ ...msg, mine: !!msg.ack || msg.senderId === state.myUserId });
    renderGroup();
    if (!msg.ack) send({ type: 'group-read', groupId: Number(gid), seq: msg.seq });
  }

  function renderGroupPicker(box, checkedIds = [], label = 'data-member', searchInput = null) {
    if (!box) return;
    const kw = String(searchInput?.value || '').trim().toLowerCase();
    const friends = state.friends.filter((f) => Number(f.id) !== state.myUserId
      && (!kw || [f.remark, f.name, f.phone, f.email].some((v) => String(v || '').toLowerCase().includes(kw))));
    box.innerHTML = friends.slice(0, 40).map((f) => `
      <label class="group-member-chip"><input type="checkbox" ${label} value="${Number(f.id)}"${checkedIds.includes(Number(f.id)) ? ' checked' : ''}> ${esc(f.remark || f.name || String(f.id))}</label>
    `).join('') || `<span class="section-hint">${kw ? '没有匹配的好友' : '暂无好友可选'}</span>`;
  }

  function openGroupModal(mode) {
    const modal = el('groupModal');
    if (!modal) return;
    const creating = mode === 'create';
    el('groupCreateForm')?.classList.toggle('hidden', !creating);
    el('groupDetailView')?.classList.toggle('hidden', creating);
    const mt = el('groupModalTitle'); if (mt) mt.textContent = creating ? '发起群聊' : '群详情';
    if (creating) {
      if (el('groupNameInput')) el('groupNameInput').value = '';
      renderGroupPicker(el('groupMemberPicker'), [], 'data-member', el('groupMemberSearch'));
    } else if (state.groupDetail) renderGroupDetail(state.groupDetail);
    else send({ type: 'group-detail', groupId: state.currentGroupId });

    // P28：移动端进子页面（复用同一份表单 DOM 与提交函数），PC 保留原弹窗。
    const card = modal.querySelector('.modal-card');
    if (card && window.FormHost && window.JingleiNavigation?.isMobile?.()) {
      window.FormHost.openExisting({
        key: 'group', title: creating ? '发起群聊' : '群详情', node: card,
      });
      return;
    }
    modal.classList.remove('hidden');
  }

  // Phase 0：群成员 AI 徽标只依赖 participation 在场状态，不碰通话/VAD。
  // 本阶段没有 participation HTTP/WS 端点，群内 accountType=3 的成员即为活跃参与记录；
  // 后续阶段收到 agent-participation-state 时可直接更新这张轻量状态表。
  const groupParticipations = new Map(); // 'grp:<gid>:<uid>' -> 'PRESENT' | 'LISTENING'
  function syncGroupParticipations(g) {
    const prefix = `grp:${Number(g?.id)}:`;
    if (!Number(g?.id)) return;
    for (const key of [...groupParticipations.keys()]) if (key.startsWith(prefix)) groupParticipations.delete(key);
    for (const m of g.members || []) {
      if (Number(m.accountType) !== 3) continue;
      groupParticipations.set(`${prefix}${Number(m.userId)}`, m.participationState || 'PRESENT');
    }
  }
  function participationStateFor(gid, uid) {
    return groupParticipations.get(`grp:${Number(gid)}:${Number(uid)}`) || null;
  }

  /** 群成员列表（微信式：按行展示，支持本地搜索） */
  function renderGroupMemberList(g) {
    const box = el('gdMembers');
    if (!box) return;
    const kw = String(el('gdMemberSearch')?.value || '').trim().toLowerCase();
    const members = (g.members || []).filter((m) => !kw
      || [m.name].some((v) => String(v || '').toLowerCase().includes(kw)));
    const me = g.members?.find((m) => Number(m.userId) === state.myUserId);
    const canManage = ['owner', 'admin'].includes(me?.role);
    box.innerHTML = members.map((m) => {
      const avatar = window.jingleiChatUtil?.avatarHtml
        ? window.jingleiChatUtil.avatarHtml({ name: m.name, avatarUrl: m.avatarUrl }, 'gd-member-avatar', m.name || '成员')
        : `<span class="gd-member-avatar">${esc(String(m.name || '成')[0])}</span>`;
      const canRemove = canManage && Number(m.userId) !== state.myUserId
        && m.role !== 'owner' && !(me?.role === 'admin' && m.role === 'admin');
      const pState = participationStateFor(g.id, m.userId);
      // 复用现有 CSS 变量与线性描边风格，不引入冷青签名色，也不改 styles.css。
      const aiBadge = pState
        ? `<em class="gd-ai-tag" style="font-style:normal;font-size:10px;line-height:1.4;color:var(--muted);border:1px solid var(--line-strong);border-radius:5px;padding:1px 5px;margin-left:6px;" title="AI 参会 · ${esc(pState)}">AI</em>`
        : '';
      return `<div class="gd-member-row">
        ${avatar}
        <span class="gd-member-name">${esc(m.name || String(m.userId))}${m.role === 'owner' ? '<em class="gd-owner-tag">群主</em>' : ''}${aiBadge}</span>
        <span class="gd-member-uid">${m.accountType === 3 ? '智能体' : '成员'}</span>
        ${canRemove ? `<button class="gd-member-remove" type="button" data-kick="${Number(m.userId)}" title="移出群聊">移除</button>` : ''}
      </div>`;
    }).join('') || '<div class="section-hint">没有匹配的群成员</div>';
    box.querySelectorAll('[data-kick]').forEach((b) => b.addEventListener('click', () => {
      const uid = Number(b.dataset.kick);
      const member = g.members.find((m) => Number(m.userId) === uid);
      if (!window.confirm(`确认将「${member?.name || uid}」移出群聊？`)) return;
      send({ type: 'group-kick', groupId: g.id, userId: uid });
    }));
  }

  /** 邀请好友列表：仅好友、排除已在群里的、支持搜索 */
  function renderGroupInviteList() {
    const box = el('gdInviteList');
    if (!box) return;
    const kw = String(el('gdInviteSearch')?.value || '').trim().toLowerCase();
    const inGroup = new Set((state.groupDetail?.members || []).map((m) => Number(m.userId)));
    const friends = state.friends.filter((f) => Number(f.id) !== state.myUserId
      && !inGroup.has(Number(f.id))
      && (!kw || [f.remark, f.name, f.phone, f.email].some((v) => String(v || '').toLowerCase().includes(kw))));
    box.innerHTML = friends.map((f) => `
      <label class="gd-invite-row"><input type="checkbox" data-gd-invite value="${Number(f.id)}">
        <span class="gd-member-avatar">${esc(String(f.remark || f.name || '友')[0])}</span>
        <span class="gd-member-name">${esc(f.remark || f.name || String(f.id))}</span>
      </label>`).join('') || `<div class="section-hint">${kw ? '没有可邀请的好友' : '没有可邀请的好友（群内成员已排除）'}</div>`;
  }

  function renderGroupDetail(g) {
    const set = (id, text) => { const e = el(id); if (e) e.textContent = text; };
    set('gdName', g.name || '');
    set('gdDesc', g.description || '暂无群描述');
    set('gdCreated', g.createdAt ? new Date(g.createdAt).toLocaleString('zh-CN') : '—');
    set('gdOwner', g.members?.find((m) => Number(m.userId) === Number(g.ownerId))?.name || String(g.ownerId));
    set('gdCount', `${g.memberCount || 0} 人`);
    syncGroupParticipations(g);
    renderGroupMemberList(g);
    el('gdEditPanel')?.classList.add('hidden');
    if (el('gdInviteSearch')) el('gdInviteSearch').value = '';
    const me = g.members?.find((m) => Number(m.userId) === state.myUserId);
    const canManage = ['owner', 'admin'].includes(me?.role);
    el('gdEditBtn')?.classList.toggle('hidden', !canManage);
    el('gdInviteBtn')?.classList.toggle('hidden', !canManage);
    el('gdDissolveBtn')?.classList.toggle('hidden', Number(g.ownerId) !== state.myUserId);
  }

  function createGroupFromModal() {
    const name = el('groupNameInput')?.value?.trim();
    if (!name) { say('请输入群名称'); return; }
    const description = el('groupDescInput')?.value?.trim() || '';
    const ids = [...document.querySelectorAll('#groupMemberPicker input[data-member]:checked')].map((x) => Number(x.value));
    state.pendingGroupCreate = true;
    send({ type: 'group-create', name, description, memberIds: ids });
    el('groupModal')?.classList.add('hidden');
    window.FormHost?.close?.('group');
    if (el('groupDescInput')) el('groupDescInput').value = '';
  }

  function dissolveCurrentGroup() {
    if (!state.currentGroupId) return;
    if (!window.confirm('确认解散该群聊？群内消息会一并删除。')) return;
    const gid = state.currentGroupId;
    send({ type: 'group-dissolve', groupId: gid });
    el('groupModal')?.classList.add('hidden');
    window.FormHost?.close?.('group');
    closeGroup();
    closeDm();
  }

  // ---------- 私聊窗口 ----------
  function renderDm(opts = {}) {
    const log = el('chatLog');
    if (!log) return;
    const peerId = state.currentDm;
    const msgs = peerId ? (state.dmMessages.get(peerId) || []) : [];
    const prevHeight = log.scrollHeight;
    const prevTop = log.scrollTop;
    const more = peerId && state.dmHasMore.get(peerId)
      ? '<div class="chat-more"><button type="button" data-load-more="dm">↑ 加载更多消息</button></div>'
      : '';
    log.innerHTML = msgs.length
      ? more + msgs.map((m, i) => bubbleHtml(m, m.mine, i, 'dm')).join('')
      : '<div class="chat-empty">还没有消息，打个招呼吧～</div>';
    bindImageViewer(log);
    bindMergedFiles(log);
    // P42：语音/视频通话记录点击后按原类型重新发起呼叫
    log.querySelectorAll('[data-call-record]').forEach((btn) => btn.addEventListener('click', () => {
      callDmPeer(peerId, btn.dataset.callKind === 'video');
    }));
    window.JingleiLocal?.ensureAssets?.(log);
    const loadBtn = log.querySelector('[data-load-more="dm"]');
    if (loadBtn) loadBtn.addEventListener('click', () => loadMoreDm(peerId));
    // 加载更早消息时保持原滚动位置，否则滚到底部
    if (opts.keepScroll) log.scrollTop = Math.max(0, log.scrollHeight - prevHeight + prevTop);
    else log.scrollTop = log.scrollHeight;
  }

  /** P8：向前翻页加载更早的私聊消息 */
  function loadMoreDm(peerId) {
    const arr = state.dmMessages.get(peerId) || [];
    const oldest = arr.length ? arr[0].seq : 0;
    if (!oldest) return;
    sendQ({ type: 'dm-history', peerId, limit: PAGE_SIZE, beforeSeq: oldest });
  }

  /** 打开私聊：切主视图、加载历史、推进已读水位 */
  function openDm(peerId, name) {
    state.currentGroupId = null;
    state.groupDetail = null;
    el('groupInfoBtn')?.classList.add('hidden');
    el('groupCallVoice')?.classList.add('hidden');
    el('groupCallVideo')?.classList.add('hidden');
    // 智能体与普通好友共用同一组语音/视频按钮，不设专属通话图标。
    el('dmCallVoice')?.classList.remove('hidden');
    el('dmCallVideo')?.classList.remove('hidden');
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
    // P17：先用本地缓存秒开会话，服务端历史回来后再按 seq 合并去重。
    const pid = Number(peerId);
    window.JingleiLocal?.load?.('dm', pid, 300).then((cached) => {
      if (!cached?.length || state.currentDm !== pid) return;
      const arr = state.dmMessages.get(pid) || [];
      const byKey = new Map();
      [...cached, ...arr].forEach((m) => byKey.set(m.seq || m.clientMid || `${m.senderId}-${m.createdAt}`, m));
      state.dmMessages.set(pid, [...byKey.values()].sort((a, b) => (a.seq || 0) - (b.seq || 0)));
      renderDm({ keepScroll: true });
    }).catch(() => {});
    send({ type: 'dm-history', peerId: state.currentDm, limit: PAGE_SIZE });
    renderDm();
    renderConvList();
    onViewChanged?.('chat-open');
    window.JingleiNavigation?.enter?.('dm');
  }

  function closeDm() {
    stopAiCall();
    state.currentDm = null;
    closeGroup();
    el('chatWindow')?.classList.add('hidden');
    el('chatEmpty')?.classList.remove('hidden');
    onViewChanged?.('chat-close');
    window.JingleiNavigation?.leave?.('dm');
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
    const item = { ...msg, mine: !!msg.ack || msg.senderId === state.myUserId };
    arr.push(item);
    state.dmMessages.set(id, arr);
    window.JingleiLocal?.merge?.('dm', id, [{ ...item, peer: id }]).catch(() => {});
    if (state.currentDm === id && !el('chatWindow')?.classList.contains('hidden')) {
      renderDm();
      markRead(id);
    } else if (!msg.ack) {
      // 会话未打开：本地未读 +1（服务端 dm-list 推送随后会校正）
      const conv = state.dmList.find((c) => Number(c.peerId) === id);
      if (conv) conv.unread = (conv.unread || 0) + 1;
      else state.dmList.unshift({ peerId: id, peer: { name: friendName(id) }, unread: 1, last: null });
      const body = msg.kind === 'image' ? '[图片]' : msg.kind === 'video' ? '[视频]' : msg.kind === 'voice' ? '[语音]' : msg.kind === 'files' ? `[${msg.meta?.count || msg.meta?.files?.length || 0}个附件]` : msg.kind === 'file' ? '[文件]' : msg.kind === 'agent-action' ? `[工具：${String(msg.meta?.summary || '').slice(0, 40)}]` : String(msg.content || '').slice(0, 60);
      // P10：同一条消息只弹一次；关闭浏览器消息通知后完全静默（未读数仍更新）
      const senderLabel = agentOf(msg.senderId)?.name || friendName(id);
      announceMessage(senderLabel, body, `${senderLabel}：${body}`, id);
      if (msg.kind === 'text' && state.agents.some((a) => Number(a.userId) === id)) {
        void speakAgentReply(msg.content);
      }
      renderConvList();
      updateBadges();
    }
  }

  // ---------- 会议群聊抽屉 ----------
  function renderRoom(opts = {}) {
    const log = el('meetChatLog');
    if (!log) return;
    const prevHeight = log.scrollHeight;
    const prevTop = log.scrollTop;
    const more = state.roomHasMore
      ? '<div class="chat-more"><button type="button" data-load-more="room">↑ 加载更多消息</button></div>'
      : '';
    log.innerHTML = state.roomMessages.length
      ? more + state.roomMessages.map((m, i) => bubbleHtml(m, m.mine, i, 'room')).join('')
      : '<div class="chat-empty">还没有消息，来说第一句吧～</div>';
    bindImageViewer(log);
    bindMergedFiles(log);
    window.JingleiLocal?.ensureAssets?.(log);
    const loadBtn = log.querySelector('[data-load-more="room"]');
    if (loadBtn) loadBtn.addEventListener('click', loadMoreRoom);
    if (opts.keepScroll) log.scrollTop = Math.max(0, log.scrollHeight - prevHeight + prevTop);
    else log.scrollTop = log.scrollHeight;
  }

  /** P8：向前翻页加载更早的会议消息 */
  function loadMoreRoom() {
    const arr = state.roomMessages;
    const oldest = arr.length ? arr[0].seq : 0;
    if (!oldest) return;
    sendQ({ type: 'chat-history', roomId: getRoomId(), limit: PAGE_SIZE, beforeSeq: oldest });
  }

  function pushRoomMessage(msg) {
    if (msg.clientMid && state.roomMessages.some((m) => m.clientMid === msg.clientMid)) return;
    const item = { ...msg, mine: !!msg.ack || msg.senderId === state.myUserId };
    state.roomMessages.push(item);
    window.JingleiLocal?.merge?.('room', getRoomId() || 'current', [item]).catch(() => {});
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
          ${avatarOf(p.user, 'contact-avatar', p.user?.name)}
          <span class="contact-name">${esc(p.user?.name || '')}<em class="pending-tag">请求加你为好友</em></span>
          <button class="btn btn-primary btn-sm" data-accept-friend="${Number(p.requester)}">同意</button>
          <button class="btn btn-ghost btn-sm" data-reject-friend="${Number(p.requester)}">拒绝</button>
        </div>`),
        ...outgoing.map((p) => `
        <div class="pending-row" data-pending-peer="${Number(p.peerId ?? p.user?.id)}">
          ${avatarOf(p.user, 'contact-avatar', p.user?.name)}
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
    if (!state.friends.length && !state.groupList.length) {
      list.innerHTML = `<div class="conv-empty">还没有好友或群聊<br>点右上角「＋」搜索添加</div>`;
      return;
    }
    // P8：本地过滤（备注名 / 姓名 / 手机号 / 邮箱）
    const kw = (state.contactFilter || '').trim().toLowerCase();
    const all = state.friends.filter((f) => !kw || [f.remark, f.name, f.phone, f.email]
      .some((v) => String(v || '').toLowerCase().includes(kw)));
    const groupRows0 = state.groupList
      .filter((g) => !kw || (g.name || '').toLowerCase().includes(kw))
      .map((g) => `<div class="contact-row" data-contact-group="${Number(g.id)}" data-name="${esc(g.name)}">
        <span class="conv-avatar group-avatar">群</span>
        <span class="contact-main"><span class="contact-name">${esc(g.name)}</span><span class="contact-sub">我所在的群聊 · ${g.memberCount || ''} 人</span></span>
        <span class="contact-actions">
          <button class="btn btn-ghost btn-sm" data-group-detail="${Number(g.id)}">详情</button>
          <button class="btn btn-primary btn-sm" data-open-group="${Number(g.id)}">进入</button>
        </span>
      </div>`).join('');
    if (!all.length && !groupRows0) {
      list.innerHTML = `<div class="conv-empty">没有匹配的联系人或群聊</div>`;
      return;
    }
    const starred = all.filter((f) => state.starredFriends.has(Number(f.id)));
    const online = all.filter((f) => f.online && !state.starredFriends.has(Number(f.id)));
    const offline = all.filter((f) => !f.online && !state.starredFriends.has(Number(f.id)));
    const displayName = (f) => f.remark || f.name || '';
    const rowHtml = (f) => {
      const isStar = state.starredFriends.has(Number(f.id));
      return `
      <div class="contact-row${isStar ? ' starred' : ''}" data-friend="${Number(f.id)}" data-name="${esc(displayName(f))}">
        ${avatarOf(f, `contact-avatar${f.online ? '' : ' offline'}`, displayName(f))}
        <span class="contact-main">
          <span class="contact-name">
            <span class="contact-name-text">${esc(displayName(f))}${f.remark ? `<em class="pending-tag">${esc(f.name || '')}</em>` : ''}</span>
            <button class="contact-star${isStar ? ' on' : ''}" type="button" data-star="${Number(f.id)}" title="${isStar ? '取消星标' : '设为星标'}">${isStar ? '★' : '☆'}</button>
          </span>
          <span class="contact-sub">${esc(f.phone || f.email || '')}${f.online ? '<i class="contact-online-tag">在线</i>' : ''}</span>
        </span>
        <span class="contact-actions">
          <button class="btn btn-ghost btn-sm" data-call-friend="${Number(f.id)}" title="语音通话">呼叫</button>
          <button class="btn btn-primary btn-sm" data-dm="${Number(f.id)}">私聊</button>
        </span>
      </div>`;
    };
    const sectionHead = (key, label) => `<button class="contact-section-toggle" type="button" data-section="${key}">
      <span class="chevron${state.contactCollapsed[key] ? '' : ' open'}">›</span>${label}</button>`;
    list.innerHTML =
      (groupRows0 ? sectionHead('groups', `我的群聊（${state.groupList.length}）`) + (state.contactCollapsed.groups ? '' : groupRows0) : '') +
      (starred.length ? sectionHead('starred', `星标朋友（${starred.length}）`) + (state.contactCollapsed.starred ? '' : starred.map(rowHtml).join('')) : '') +
      (online.length ? sectionHead('online', `在线（${online.length}）`) + (state.contactCollapsed.online ? '' : online.map(rowHtml).join('')) : '') +
      (offline.length ? sectionHead('offline', `离线（${offline.length}）`) + (state.contactCollapsed.offline ? '' : offline.map(rowHtml).join('')) : '');
    list.querySelectorAll('[data-section]').forEach((b) => b.addEventListener('click', () => {
      const key = b.dataset.section;
      state.contactCollapsed[key] = !state.contactCollapsed[key];
      renderContacts();
    }));
    list.querySelectorAll('[data-group-detail]').forEach((b) => b.addEventListener('click', (e) => {
      e.stopPropagation();
      const gid = Number(b.dataset.groupDetail);
      state.currentGroupId = gid;
      state.groupDetail = null;
      openGroupModal('detail');
    }));
    list.querySelectorAll('[data-open-group]').forEach((b) => b.addEventListener('click', (e) => {
      e.stopPropagation();
      const g = state.groupList.find((x) => Number(x.id) === Number(b.dataset.openGroup));
      openGroup(Number(b.dataset.openGroup), g?.name);
    }));
    list.querySelectorAll('[data-dm]').forEach((b) => b.addEventListener('click', (e) => {
      e.stopPropagation();
      openDm(Number(b.dataset.dm), b.dataset.name);
    }));
    list.querySelectorAll('[data-call-friend]').forEach((b) => b.addEventListener('click', (e) => {
      e.stopPropagation();
      callDmPeer(Number(b.dataset.callFriend), false);
    }));
    list.querySelectorAll('[data-star]').forEach((b) => b.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = Number(b.dataset.star);
      if (state.starredFriends.has(id)) state.starredFriends.delete(id);
      else state.starredFriends.add(id);
      try { localStorage.setItem('jinglei-chat.starredFriends', JSON.stringify([...state.starredFriends])); } catch { /* 隐私模式忽略 */ }
      renderContacts();
    }));
    // P17：群聊行走独立逻辑，不能错误落到个人资料页
    list.querySelectorAll('[data-contact-group]').forEach((row) => row.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      const gid = Number(row.dataset.contactGroup);
      const g = state.groupList.find((x) => Number(x.id) === gid);
      openGroup(gid, g?.name);
    }));
    // P8 需求7：点击好友进入个人资料页（备注 + 发起沟通）
    list.querySelectorAll('.contact-row[data-friend]').forEach((row) => row.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      openContactProfile(Number(row.dataset.friend));
    }));
  }

  // ---------- P8 需求7：联系人个人资料页 ----------
  let profilePeerId = null;
  function openContactProfile(peerId) {
    const page = el('contactProfile');
    const listPage = el('viewContacts');
    if (!page) return;
    profilePeerId = peerId;
    const f = state.friends.find((x) => Number(x.id) === peerId);
    const shown = f ? (f.remark || f.name) : '';
    setText('cpName', shown || '—');
    setText('cpAccount', f ? (f.phone || f.email || '') : '');
    setText('cpPhone', f?.phone || '—');
    setText('cpEmail', f?.email || '—');
    setText('cpUid', String(peerId));
    const onlineTag = el('cpOnline');
    if (onlineTag) {
      onlineTag.textContent = f?.online ? '在线' : '离线';
      onlineTag.classList.toggle('on', Boolean(f?.online));
    }
    const avatar = el('cpAvatar');
    if (avatar) {
      if (window.jingleiChatUtil?.setAvatar) window.jingleiChatUtil.setAvatar(avatar, f || { name: shown }, shown);
      else avatar.textContent = avatarChar(shown);
    }
    // 备注输入：先用列表已有数据，再向服务端拉完整资料
    const remarkInput = el('cpRemark');
    const noteInput = el('cpNote');
    if (remarkInput) remarkInput.value = f?.remark || '';
    if (noteInput) noteInput.value = f?.note || '';
    page.classList.remove('hidden');
    listPage?.classList.add('hidden');
    onViewChanged?.('contact-profile-open');
    send({ type: 'friend-profile', peerId });
    window.JingleiNavigation?.enter?.('contact-profile');
  }
  function closeContactProfile() {
    const page = el('contactProfile');
    if (!page || page.classList.contains('hidden')) return;
    page.classList.add('hidden');
    el('viewContacts')?.classList.remove('hidden');
    onViewChanged?.('contact-profile-close');
    window.JingleiNavigation?.leave?.('contact-profile');
  }
  function saveContactRemark() {
    if (!profilePeerId) return;
    send({
      type: 'friend-remark', peerId: profilePeerId,
      remark: el('cpRemark')?.value ?? '', note: el('cpNote')?.value ?? '',
    });
  }
  function setText(id, v) { const n = el(id); if (n) n.textContent = v; }

  function renderSearchResult() {
    const box = el('contactSearchResult');
    if (!box) return;
    if (!state.searchResult.length) {
      box.innerHTML = '<div class="conv-empty">没有匹配的用户<br>可尝试手机号 / 邮箱 / 姓名</div>';
      return;
    }
    box.innerHTML = state.searchResult.map((u) => `
      <div class="contact-row">
        ${avatarOf(u, 'contact-avatar', u.name)}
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
    const fromList = state.dmList.reduce((n, c) => n + (c.unread || 0), 0)
      + state.groupList.filter((g) => Number(g.id) !== state.currentGroupId).reduce((n, g) => n + (g.unread || 0), 0);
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
      case 'group-message':
        if (msg.dissolved) {
          if (state.currentGroupId === Number(msg.groupId)) { say('该群聊已解散'); closeGroup(); closeDm(); }
          return true;
        }
        if (msg.scope === 'grp') pushGroupMessage(msg.groupId, msg.message);
        return true;
      case 'group-history-result': {
        if (state.currentGroupId !== Number(msg.groupId)) return true;
        state.groupMessages = (msg.messages || []).map((m) => ({ ...m, mine: m.senderId === state.myUserId }));
        renderGroup();
        const last = state.groupMessages[state.groupMessages.length - 1];
        if (last) send({ type: 'group-read', groupId: Number(msg.groupId), seq: last.seq });
        return true;
      }
      case 'group-list-result':
        state.groupList = msg.groups || [];
        renderConvList();
        renderContacts();
        updateBadges();
        // 群成员可能变化（如@智能体自动入群），刷新当前打开的群详情，避免邀请列表包含已入群成员
        if (state.currentGroupId) send({ type: 'group-detail', groupId: state.currentGroupId });
        if (state.pendingGroupCreate && !state.currentGroupId && state.groupList.length) {
          state.pendingGroupCreate = false;
          const g = state.groupList[0];
          openGroup(g.id, g.name);
        }
        return true;
      case 'group-detail-result': {
        const gid = Number(msg.groupId || msg.group?.id);
        // 不再用「无 currentGroupId 就自动进群」兜底：关闭群聊后的延迟回包会错误地重新打开群窗。
        // 进入群聊统一由 openGroup 显式触发（会话列表 / 通讯录）。
        if (state.currentGroupId !== gid) return true;
        if (msg.dissolved || !msg.group) { closeGroup(); closeDm(); return true; }
        state.groupDetail = msg.group;
        const sub = el('chatSub'); if (sub) sub.textContent = `群聊 · ${msg.group.memberCount} 人`;
        renderGroup();
        if (!el('groupDetailView')?.classList.contains('hidden')) renderGroupDetail(msg.group);
        return true;
      }
      case 'group-kicked': {
        if (Number(state.currentGroupId) !== Number(msg.groupId)) return true;
        notify('你已被移出该群聊');
        closeGroup();
        closeDm();
        return true;
      }
      case 'chat-history-result': {
        const incoming = (msg.messages || []).map((m) => ({ ...m, mine: m.senderId === state.myUserId }));
        const isOlderPage = Boolean(msg.beforeSeq);
        if (msg.scope === 'room') {
          window.JingleiLocal?.merge?.('room', getRoomId() || 'current', incoming, { replace: !isOlderPage }).catch(() => {});
          if (isOlderPage) {
            const known = new Set(state.roomMessages.map((m) => m.seq));
            state.roomMessages = [...incoming.filter((m) => !known.has(m.seq)), ...state.roomMessages];
          } else {
            state.roomMessages = incoming;
          }
          state.roomHasMore = Boolean(msg.hasMore);
          renderRoom({ keepScroll: isOlderPage });
        } else if (msg.scope === 'dm') {
          const pid = Number(msg.peerId);
          window.JingleiLocal?.merge?.('dm', pid, incoming.map((m) => ({ ...m, peer: pid })), { replace: !isOlderPage }).catch(() => {});
          if (isOlderPage) {
            const arr = state.dmMessages.get(pid) || [];
            const known = new Set(arr.map((m) => m.seq));
            state.dmMessages.set(pid, [...incoming.filter((m) => !known.has(m.seq)), ...arr]);
          } else {
            state.dmMessages.set(pid, incoming);
          }
          state.dmHasMore.set(pid, Boolean(msg.hasMore));
          if (state.currentDm === pid) { renderDm({ keepScroll: isOlderPage }); if (!isOlderPage) markRead(pid); }
        }
        return true;
      }
      case 'dm-list-result':
        state.dmList = msg.conversations || [];
        renderConvList();
        updateBadges();
        return true;
      case 'friend-list-result':
        state.friends = msg.friends || [];
        renderContacts();
        updateBadges();
        // P19：通知原生信使刷新联系人名映射，后台通知才能显示正确昵称
        window.dispatchEvent(new CustomEvent('jinglei-chat:friends'));
        return true;
      // P8：好友资料回包——填充个人资料页备注
      case 'friend-profile-result':
        if (msg.profile) {
          const p = msg.profile;
          const f = state.friends.find((x) => Number(x.id) === Number(p.id));
          if (f) { f.remark = p.remark || ''; f.note = p.note || ''; }
          const remarkInput = el('cpRemark');
          const noteInput = el('cpNote');
          if (remarkInput && !remarkInput.value) remarkInput.value = p.remark || '';
          if (noteInput && !noteInput.value) noteInput.value = p.note || '';
          const phoneEl = el('cpPhone'); if (phoneEl) phoneEl.textContent = p.phone || '—';
          const emailEl = el('cpEmail'); if (emailEl) emailEl.textContent = p.email || '—';
          const nameEl = el('cpName');
          if (nameEl && p.remark) nameEl.textContent = p.remark;
        }
        return true;
      // P8：备注保存回包
      case 'friend-remark-result':
        if (msg.ok && Number(msg.peerId) === profilePeerId) {
          const f = state.friends.find((x) => Number(x.id) === Number(msg.peerId));
          if (f) {
            f.remark = el('cpRemark')?.value?.trim() || '';
            f.note = el('cpNote')?.value || '';
          }
          renderContacts();
          const nameEl = el('cpName');
          if (nameEl) nameEl.textContent = f?.remark || f?.name || '';
          say('备注已保存');
        }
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
        announceMessage('好友申请', `${msg.from?.name || '有人'} 请求添加你为好友`, `${msg.from?.name || '有人'} 请求添加你为好友`);
        return true;
      case 'friend-accepted':
        send({ type: 'friend-list' });
        send({ type: 'dm-list' });
        send({ type: 'friend-pending' });
        announceMessage('好友申请已通过', `${msg.from?.name || '对方'} 已同意你的好友申请，现在可以聊天了`, `${msg.from?.name || '对方'} 已同意你的好友申请`);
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

  /** 拉取可 @ 的智能体列表；失败时静默降级为没有 @ 功能 */
  async function loadAgents() {
    try {
      const res = await fetch('/api/agents', { credentials: 'same-origin' });
      if (!res.ok) return;
      const data = await res.json();
      state.agents = Array.isArray(data.agents) ? data.agents : [];
    } catch { /* 离线或未部署时不影响普通聊天 */ }
  }

  function closeAgentMention() {
    const box = el('agentMention');
    if (box) box.classList.add('hidden');
  }

  /** 输入 @ 后弹出智能体选择；只在 caret 前匹配独立的 @ 词 */
  function updateAgentMention(input) {
    const box = el('agentMention');
    if (!box || !input) return;
    const value = input.value || '';
    const caret = input.selectionStart ?? value.length;
    const match = value.slice(0, caret).match(/(^|\s)@([^\s@]*)$/);
    if (!match) {
      state.mentionTarget = null;
      closeAgentMention();
      return;
    }
    const query = match[2].toLowerCase();
    const matches = state.agents.filter((a) => {
      const name = String(a.name || '').toLowerCase();
      return !query || name.includes(query) || String(a.description || '').toLowerCase().includes(query);
    });
    if (!matches.length) {
      box.innerHTML = '<div class="agent-mention-empty">没有匹配的智能体</div>';
      box.classList.remove('hidden');
      return;
    }
    box.innerHTML = matches.map((a) => `
      <button type="button" class="agent-mention-item" data-agent-id="${Number(a.userId)}">
        <span class="agent-mention-name">${esc(a.name || '智能体')}</span>
        <span class="agent-mention-desc">${esc(a.description || 'AI 智能体')}</span>
      </button>`).join('');
    box.classList.remove('hidden');
  }

  /** 选中 @ 候选：实时按当前 caret 切片替换，事件委托避免每次渲染重复绑定 */
  function pickAgentMention(input, button) {
    const agent = state.agents.find((a) => Number(a.userId) === Number(button.dataset.agentId));
    if (!agent || !input) return;
    const value = input.value || '';
    const caret = input.selectionStart ?? value.length;
    const match = value.slice(0, caret).match(/(^|\s)@([^\s@]*)$/);
    const start = match ? caret - match[0].length : caret;
    input.value = `${value.slice(0, start)}@${agent.name} ${value.slice(caret)}`;
    const pos = start + agent.name.length + 2;
    input.setSelectionRange(pos, pos);
    state.mentionTarget = agent;
    closeAgentMention();
    input.focus();
  }

  /** 兜底：即使没点选下拉候选，正文里的 @名称 也要能路由到智能体 */
  function resolveMentionFromText(text) {
    if (!state.agents?.length) return null;
    const match = String(text || '').match(/(?:^|\s)@([\p{L}\p{N}_-]+)/u);
    if (!match) return null;
    const query = match[1].toLowerCase();
    return state.agents.find((a) => String(a.name || '').toLowerCase() === query)
      || state.agents.find((a) => String(a.name || '').toLowerCase().includes(query))
      || null;
  }

  /** 判断 PCM 片段是否真有声音：采样数 > 0，且存在高于静音阈值的样本 */
  function hasAudibleSamples(chunks, threshold = 0.01) {
    let samples = 0;
    let peak = 0;
    for (const chunk of chunks || []) {
      if (!chunk?.length) continue;
      samples += chunk.length;
      for (let i = 0; i < chunk.length; i += 1) {
        const abs = Math.abs(chunk[i]);
        if (abs > peak) peak = abs;
      }
    }
    return samples > 0 && peak > threshold;
  }

  /** 只有 44 字节头的 WAV 没有任何采样，不能当音频发出去（后端会回 EMPTY_AUDIO） */
  function hasWavSamples(wav) {
    return Boolean(wav && wav.size > 44);
  }

  /** 把录音的 PCM 片段编码成 16bit 单声道 WAV（智谱 GLM-ASR 接受 WAV） */
  function encodeWav(chunks, sampleRate) {
    const length = chunks.reduce((n, c) => n + c.length, 0);
    if (!length) return null;
    // P32：VAD 只在超阈值时保存 chunk，首字/尾字容易被削掉；qwen/whisper 对静音边界敏感。
    // 首尾各补 120ms 静音，让识别更完整（用户反馈「话听不完整」）。
    const pad = Math.round(sampleRate * 0.12);
    const total = length + pad * 2;
    const buffer = new ArrayBuffer(44 + total * 2);
    const view = new DataView(buffer);
    const write = (offset, text) => {
      for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
    };
    write(0, 'RIFF'); view.setUint32(4, 36 + total * 2, true); write(8, 'WAVE');
    write(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
    view.setUint16(22, 1, true); view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true); view.setUint16(32, 2, true);
    view.setUint16(34, 16, true); write(36, 'data'); view.setUint32(40, total * 2, true);
    let offset = 44 + pad * 2; // 前导静音为 0，DataView 初始化即静音
    for (const chunk of chunks) {
      for (let i = 0; i < chunk.length; i += 1) {
        const sample = Math.max(-1, Math.min(1, chunk[i]));
        view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
        offset += 2;
      }
    }
    return new Blob([buffer], { type: 'audio/wav' });
  }

  async function startVoice(mode = 'voice') {
    if (state.voice) return;
    if (!navigator.mediaDevices?.getUserMedia) { say('当前浏览器不支持语音输入'); return; }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const ctx = new AudioCtx();
      const source = ctx.createMediaStreamSource(stream);
      const processor = ctx.createScriptProcessor(4096, 1, 1);
      const chunks = [];
      processor.onaudioprocess = (e) => chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
      source.connect(processor);
      processor.connect(ctx.destination);
      state.voice = { stream, ctx, source, processor, chunks, mode };
      const btn = el(mode === 'asr' ? 'chatVoiceBtn' : 'chatVoiceSendBtn');
      btn?.classList.add('recording');
      say(mode === 'asr' ? '正在录音，再次点击转成文字' : '正在录音，再次点击发送语音');
    } catch (err) {
      say('无法使用麦克风：' + (err?.message || '未知错误'));
    }
  }

  async function stopVoice() {
    const voice = state.voice;
    state.voice = null;
    el('chatVoiceBtn')?.classList.remove('recording');
    el('chatVoiceSendBtn')?.classList.remove('recording');
    if (!voice) return;
    const sampleRate = voice.ctx.sampleRate;
    const chunks = voice.chunks;
    voice.processor.disconnect();
    voice.source.disconnect();
    voice.stream.getTracks().forEach((t) => t.stop());
    await voice.ctx.close();
    const samples = chunks.reduce((n, c) => n + c.length, 0);
    if (!samples) { say('没有录到声音'); return; }
    const durationMs = Math.round(samples / sampleRate * 1000);
    const wav = encodeWav(chunks, sampleRate);

    if (voice.mode === 'asr') {
      try {
        const tr = await fetch('/api/agents/transcribe', {
          method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wav,
        });
        if (!tr.ok) throw new Error(tr.status === 429 ? '当前人数较多' : '服务异常');
        const text = String((await tr.json()).text || '').trim();
        if (!text) { say('没有识别到文字，请再试一次'); return; }
        const input = el('chatInput');
        if (input) {
          input.value = (input.value.trim() ? `${input.value.trim()} ` : '') + text;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.focus();
        }
        say('已转成文字，可编辑后发送');
      } catch (err) {
        say(`语音转文字暂不可用（${err?.message || '网络错误'}），请稍后再试`);
      }
      return;
    }

    // 1) 先上传音频——这是语音消息的本体，不依赖 ASR。
    let url;
    try {
      const q = new URLSearchParams({ name: 'voice.wav', mime: 'audio/wav' });
      const up = await fetch(`/api/chat/upload?${q}`, {
        method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wav,
      });
      if (!up.ok) throw new Error(`上传失败（${up.status}）`);
      url = (await up.json()).url;
    } catch (err) {
      say('语音发送失败：' + (err?.message || '网络错误'));
      return;
    }

    // 2) 后台尽力转写：成功则让智能体/会话能读到文字；429 或未配置时静默降级，不影响收发。
    let transcript = '';
    try {
      const tr = await fetch('/api/agents/transcribe', {
        method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wav,
      });
      if (tr.ok) transcript = String((await tr.json()).text || '').trim();
    } catch { /* 转写失败不影响语音消息本身 */ }

    const meta = { durationMs, size: wav.size, mime: 'audio/wav' };
    if (transcript) meta.transcript = transcript;
    if (state.currentGroupId) sendGroup('voice', url, meta);
    else sendDm('voice', url, meta);
  }

  /** 语音气泡点击播放；同一时间只播一条 */
  let voiceAudio = null;
  let playingVoiceUrl = null;
  function playVoice(url, button) {
    if (voiceAudio && button?.classList.contains('playing')) {
      voiceAudio.pause(); voiceAudio = null; playingVoiceUrl = null; button.classList.remove('playing'); return;
    }
    if (voiceAudio) { voiceAudio.pause(); voiceAudio = null; }
    document.querySelectorAll('.chat-voice-bubble.playing').forEach((b) => b.classList.remove('playing'));
    const audio = new Audio(url);
    voiceAudio = audio;
    playingVoiceUrl = url;
    button?.classList.add('playing');
    const cleanup = () => {
      button?.classList.remove('playing');
      document.querySelectorAll('.chat-voice-bubble.playing').forEach((b) => b.classList.remove('playing'));
      if (voiceAudio === audio) { voiceAudio = null; playingVoiceUrl = null; }
    };
    audio.onended = cleanup;
    audio.onerror = () => { cleanup(); say('语音加载失败：文件不存在或登录已失效'); };
    audio.play().catch((err) => {
      cleanup();
      // 切换/停止导致的 AbortError 不是播放失败，不打扰用户
      if (err?.name !== 'AbortError') say('语音播放失败，请检查文件是否有效');
    });
  }

  // ---------- AI 语音电话：说话 → ASR → 智能体回复 → TTS，半双工但像电话一样连续 ----------
  // P32：静音断句等待从 700ms 调回 1100ms——用户反馈「话没说完就被切断、模型答非所问」。
  // 700ms 对中文自然停顿（思考、换气）太短，容易把一句话切成两半；qwen ASR 已把识别段耗时降到 0.6s，
  // 稍微延长断句对整体延迟影响很小，却显著提升「听完整」。急用的入口仍在：点波形/按空格立即成句。
  const AI_VAD_SILENCE_MS = Number(window.AI_VAD_SILENCE_MS) > 0 ? Number(window.AI_VAD_SILENCE_MS) : 1100;
  const aiCall = {
    active: false, peerId: 0, name: '', video: false, stream: null, ctx: null, source: null,
    processor: null, chunks: [], speaking: false, lastVoiceAt: 0, busy: false, audio: null,
    playing: false, playSeq: 0, // P32：播放期间不吃麦克风、不提前释放 busy，避免「播一点就断」
    startedAt: 0, answered: false, // 通话记录：发起时间与是否产生有效对话
  };

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '');
      reader.onerror = () => reject(reader.error || new Error('音频读取失败'));
      reader.readAsDataURL(blob);
    });
  }

  /** 抓当前摄像头一帧 JPEG（缩到 640 宽），让智能体“看到”用户正在拍的东西。 */
  function captureAiFrame() {
    const video = el('aiCallVideo');
    if (!aiCall.video || !video || video.readyState < 2 || !video.videoWidth) return '';
    const scale = Math.min(1, 640 / video.videoWidth);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    canvas.getContext('2d')?.drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.62);
  }

  // P29：通话记录里去掉 Markdown 记号（**、`、# 等），与后端 TTS 清洗保持一致；
  // 仅去除格式符号、保留文字，输出仍走 textContent，不拼 HTML。
  function stripSpeechMarks(text) {
    return String(text == null ? '' : text)
      .replace(/`([^`]*)`/g, '$1')
      .replace(/\*\*\*([^*]+)\*\*\*/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/^\s{0,3}#{1,6}\s+/gm, '')
      .replace(/^\s{0,3}>\s?/gm, '')
      .replace(/^\s*[-*+]\s+/gm, '');
  }

  function aiCallLog(who, text, meta = {}) {
    const box = el('aiCallLog');
    if (!box || !text) return;
    const p = document.createElement('p');
    const b = document.createElement('b');
    b.textContent = `${who}：`;
    // 用户可控文本一律走 textContent，绝不拼 HTML 字符串；证据字段只写成 data-*。
    p.append(b, document.createTextNode(stripSpeechMarks(text).slice(0, 240)));
    if (meta.turn != null) p.dataset.turn = String(meta.turn);
    if (meta.vision != null) p.dataset.vision = String(Boolean(meta.vision));
    if (meta.historyCount != null) p.dataset.historyCount = String(meta.historyCount);
    box.appendChild(p);
    box.scrollTop = box.scrollHeight;
  }

  function aiCallStatus(text) {
    const node = el('aiCallStatus');
    if (node) node.textContent = text;
    el('aiCallWave')?.classList.toggle('active', /正在听|说话/.test(text));
  }

  /**
   * P29 提速：用户说完、LLM 开始思考前，先用 Web Audio 合成一声轻微的「收到」提示音，
   * 消除 6~20 秒思考期的死寂感。不依赖音频文件/CSP，音量克制，失败静默。
   */
  function playAiAckTone() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      const t0 = ctx.currentTime;
      [[880, 0, 0.09], [1174, 0.1, 0.11]].forEach(([freq, offset, dur]) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.0001, t0 + offset);
        gain.gain.exponentialRampToValueAtTime(0.05, t0 + offset + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + offset + dur);
        osc.connect(gain).connect(ctx.destination);
        osc.start(t0 + offset);
        osc.stop(t0 + offset + dur + 0.02);
      });
      setTimeout(() => ctx.close().catch(() => {}), 500);
    } catch { /* 提示音失败不影响通话 */ }
  }

  async function aiVoiceTurn(wav, question = '') {
    if (!aiCall.active || aiCall.busy) return;
    // 空音频（只有 WAV 头 / 没有采样）不发请求：后端会回 400 EMPTY_AUDIO。
    // 直接忽略这一帧并继续聆听，不打扰用户。
    if (!hasWavSamples(wav) && !question) return;
    aiCall.busy = true;
    let terminalStatus = false;
    aiCallStatus(question ? '正在看画面…' : '正在思考…');
    // 立即给一声「收到」，消除思考期死寂；typeof 守卫兼容单测里只抽取本函数体的场景。
    if (typeof playAiAckTone === 'function') playAiAckTone();
    try {
      const payload = { audio: wav ? await blobToBase64(wav) : '', mimeType: 'audio/wav' };
      if (question) payload.question = question;
      const frame = captureAiFrame();
      if (frame) payload.frame = frame;
      const q = new URLSearchParams({ agentUserId: String(aiCall.peerId) });
      const res = await fetch(`/api/agents/voice-turn?${q}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
      if (data.text) aiCallLog('我', data.text);
      else if (question) aiCallLog('我', question);
      if (data.reply) {
        aiCall.answered = true; // 有一轮有效对话即视为接通，通话记录显示时长
        // P29：把后端证据字段挂到通话记录节点，便于双端截图/脚本逐轮核对。
        aiCallLog(aiCall.name, data.reply, {
          turn: data.turn, vision: data.vision, historyCount: data.historyCount,
        });
      }
      if (data.pendingApproval) {
        aiCallStatus('这一步需要你确认，已发到聊天窗口');
        terminalStatus = true;
        return;
      }
      if (data.audio) {
        if (aiCall.audio) { aiCall.audio.pause(); aiCall.audio = null; }
        const audio = new Audio(`data:${data.contentType || 'audio/mpeg'};base64,${data.audio}`);
        const seq = ++aiCall.playSeq;
        aiCall.audio = audio;
        aiCall.playing = true;
        const release = () => {
          if (seq !== aiCall.playSeq) return; // 新一轮/挂断已接管，别误清状态
          aiCall.playing = false;
          if (aiCall.audio === audio) aiCall.audio = null;
          if (aiCall.active) aiCallStatus('请说话…');
          if (!aiCall.busy && aiCall.active) aiCallStatus('请说话…');
        };
        audio.onended = release;
        audio.onerror = () => {
          release();
          const errCode = audio.error?.code || 'UNKNOWN';
          console.warn('[voice] TTS 音频解码/播放失败', errCode, String(data.contentType || ''));
          aiCallStatus(`语音播放失败（AUDIO_${errCode}），文字已显示在通话记录中`);
          terminalStatus = true;
        };
        await audio.play();
        aiCallStatus('正在播放回复…');
        // P32：关键修复——play() 只表示「开始播」，旧代码立刻 busy=false，
        // 导致 VAD 把扬声器回音当用户说话，pause() 掉音频，表现为「只播一点」。
        // 保持 busy 直到 onended/error 释放；用户仍可点波形/空格强制打断（见 flushAiVoice）。
        await new Promise((resolve) => {
          const done = () => { clearTimeout(timer); clearInterval(poll); resolve(); };
          // 主动打断（点波形/空格/挂断）会 pause 且改 playSeq，不能傻等 ended 到兜底超时。
          const poll = setInterval(() => {
            if (seq !== aiCall.playSeq || aiCall.audio !== audio) done();
          }, 120);
          // 兜底：极长音频也不永久卡住 busy（TTS 上限 200 字，正常 <30s）
          const timer = setTimeout(done, 45000);
          audio.addEventListener('ended', done, { once: true });
          audio.addEventListener('error', done, { once: true });
        });
      } else {
        // P29 A4-3：显示后端给出的具体错误码，不再用统一文案掩盖静默降级。
        aiCallStatus(`语音合成暂不可用（${data.ttsCode || 'TTS_UNAVAILABLE'}），文字已显示在通话记录中`);
        terminalStatus = true;
      }
    } catch (err) {
      terminalStatus = true;
      // P32：任何播放异常（自动播放策略/解码失败/pause 打断）都必须释放 playing，
      // 否则 finally 见 playing=true 就不会清 busy，整通电话会永久卡在「正在播放」。
      aiCall.playing = false;
      aiCall.playSeq += 1;
      if (aiCall.audio) { aiCall.audio.pause(); aiCall.audio = null; }
      const raw = String(err?.message || '').trim();
      // 用户插话会 pause() 正在播放的回复，play() 会以 AbortError 拒绝；这是正常打断，不是错误。
      if (err?.name === 'AbortError' || /interrupted by a call to pause/i.test(raw)) return;
      // 后端错误码（EMPTY_AUDIO / RATE_LIMITED 等）是技术文案，不能原样展示给用户。
      const friendly = {
        EMPTY_AUDIO: '没听清，请再说一遍',
        RATE_LIMITED: '当前人数较多，请稍后再试',
        '429': '当前人数较多，请稍后再试',
        UNAUTHORIZED: '登录已失效，请重新登录',
        AGENT_NOT_FOUND: '智能体当前不可用',
        BAD_REQUEST: '请求有误，请重试',
      };
      const message = friendly[raw]
        || (/^[A-Z][A-Z0-9_]*$/.test(raw) ? '语音通话暂时不可用，请稍后再试' : (raw || '网络错误'));
      aiCallStatus(message);
    } finally {
      // P32：有音频时 busy 由 audio.onended/error 释放；无音频才立即释放。
      if (!aiCall.playing) {
        aiCall.busy = false;
        // 不要把“需要确认 / 合成不可用 / 网络异常”等终态覆盖成“请说话”，否则用户看不到原因。
        if (aiCall.active && !aiCall.audio && !terminalStatus) aiCallStatus('请说话…');
      }
    }
  }

  function flushAiVoice() {
    const chunks = aiCall.chunks;
    aiCall.chunks = [];
    if (!chunks.length || !aiCall.ctx) return;
    const samples = chunks.reduce((n, c) => n + c.length, 0);
    if (samples < aiCall.ctx.sampleRate * 0.25) return; // 太短当噪音丢弃
    // 全是静音/空采样就丢弃这一帧，继续聆听下一句，绝不给后端发空音频。
    if (!hasAudibleSamples(chunks)) return;
    void aiVoiceTurn(encodeWav(chunks, aiCall.ctx.sampleRate));
  }

  async function startAiCall(peerId, name, video = false) {
    if (aiCall.active) return;
    if (!navigator.mediaDevices?.getUserMedia) { say('当前浏览器不支持麦克风或摄像头'); return; }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: video ? { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } } : false,
      });
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const ctx = new AudioCtx();
      const source = ctx.createMediaStreamSource(stream);
      const processor = ctx.createScriptProcessor(4096, 1, 1);
      Object.assign(aiCall, {
        active: true, peerId: Number(peerId), name: name || '智能体', video: Boolean(video),
        stream, ctx, source, processor, chunks: [], speaking: false,
        lastVoiceAt: Date.now(), busy: false, audio: null,
        startedAt: Date.now(), answered: false,
      });
      processor.onaudioprocess = (e) => {
        if (!aiCall.active) return;
        const data = e.inputBuffer.getChannelData(0);
        let sum = 0;
        for (let i = 0; i < data.length; i += 1) sum += data[i] * data[i];
        const rms = Math.sqrt(sum / data.length);
        const now = Date.now();
        if (rms > 0.035) {
          aiCall.lastVoiceAt = now;
          // P32：TTS 播放期间扬声器回音会被麦克风采到，旧逻辑据此 pause() 音频，
          // 表现为「只播一点/不播」。播放期间只认用户主动打断（点波形/空格），
          // 不因回音中断，也不把回音采进下一轮 ASR。
          if (aiCall.playing) return;
          aiCall.speaking = true;
          if (!aiCall.busy) aiCall.chunks.push(new Float32Array(data));
          el('aiCallWave')?.classList.add('active');
        } else {
          aiCall.speaking = false;
          el('aiCallWave')?.classList.remove('active');
          if (aiCall.chunks.length && now - aiCall.lastVoiceAt > AI_VAD_SILENCE_MS) flushAiVoice();
        }
      };
      source.connect(processor);
      processor.connect(ctx.destination);
      await ctx.resume?.();
      el('aiCallOverlay')?.classList.remove('hidden');
      el('aiCallName').textContent = aiCall.name;
      el('aiCallAvatar').textContent = String(aiCall.name || 'AI').slice(0, 2);
      el('aiCallLog').innerHTML = '';
      const card = el('aiCallOverlay')?.querySelector('.ai-call-card');
      const wrap = el('aiCallVideoWrap');
      const videoEl = el('aiCallVideo');
      wrap?.classList.toggle('hidden', !aiCall.video);
      card?.classList.toggle('ai-call-card-video', Boolean(video));
      el('aiCallAskVision')?.classList.toggle('hidden', !aiCall.video);
      if (video && videoEl) {
        videoEl.srcObject = stream;
        try { await videoEl.play(); } catch { /* 自动播放策略下仍可显示首帧 */ }
      }
      aiCallStatus(video ? '视频已接通，说话或直接点「问它看到什么」' : '请说话…');
    } catch (err) {
      say(`无法开启${video ? '视频' : '语音'}通话：` + (err?.message || '麦克风/摄像头不可用'));
    }
  }

  function stopAiCall() {
    if (!aiCall.active) return;
    aiCall.active = false;
    // 与普通 1v1 通话一致：挂断上报 call-end，服务端给双方落通话记录 + 会话内通话卡片。
    const peerUserId = Number(aiCall.peerId);
    if (peerUserId && aiCall.startedAt) {
      sendQ({ type: 'call-end', peerId: peerUserId, kind: aiCall.video ? 'video' : 'voice',
        startedAt: aiCall.startedAt,
        durationSec: aiCall.answered ? Math.max(0, Math.round((Date.now() - aiCall.startedAt) / 1000)) : 0,
        answered: aiCall.answered });
    }
    aiCall.playSeq += 1;
    if (aiCall.audio) { aiCall.audio.pause(); aiCall.audio = null; }
    aiCall.playing = false;
    try { aiCall.processor?.disconnect(); aiCall.source?.disconnect(); } catch { /* ignore */ }
    aiCall.stream?.getTracks().forEach((t) => t.stop());
    aiCall.ctx?.close().catch(() => {});
    Object.assign(aiCall, { stream: null, ctx: null, source: null, processor: null, chunks: [], video: false, startedAt: 0, answered: false });
    if (el('aiCallVideo')) el('aiCallVideo').srcObject = null;
    el('aiCallVideoWrap')?.classList.add('hidden');
    el('aiCallAskVision')?.classList.add('hidden');
    el('aiCallOverlay')?.querySelector('.ai-call-card')?.classList.remove('ai-call-card-video');
    el('aiCallOverlay')?.classList.add('hidden');
  }

  async function speakAgentReply(text) {
    if (!text || localStorage.getItem('jingleiAgentTts') === '0') return;
    try {
      const res = await fetch('/api/agents/tts', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: String(text).slice(0, 500) }),
      });
      if (!res.ok) return;
      const url = URL.createObjectURL(await res.blob());
      const audio = new Audio(url);
      audio.onended = () => URL.revokeObjectURL(url);
      await audio.play();
    } catch { /* 播报失败不影响文字消息 */ }
  }

  function sendDm(kind, content, meta, toUserId) {
    const target = Number(toUserId || state.currentDm);
    if (!target) { say('请先选择一个会话'); return; }
    send({ type: 'dm-send', toUserId: target, kind, content, meta, clientMid: mid() });
  }

  function sendGroup(kind, content, meta) {
    const gid = Number(state.currentGroupId);
    if (!gid) { say('请先选择一个群聊'); return; }
    send({ type: 'group-send', groupId: gid, kind, content, meta, clientMid: mid() });
  }

  /** P19：向群里广播群通话邀请卡片，成员点击即可加入 */
  function sendGroupCallCard(gid, roomId, video, groupName) {
    send({ type: 'group-send', groupId: Number(gid), kind: 'group-call',
      content: `${state.me?.name || '群成员'}发起了群${video ? '视频' : '语音'}通话`,
      meta: { roomId: String(roomId), video: Boolean(video), groupName: groupName || '' },
      clientMid: mid() });
  }

  function sendRoom(kind, content, meta) {
    const roomId = getRoomId();
    if (!roomId) { say('请先加入会议'); return; }
    send({ type: 'chat-send', roomId, kind, content, meta, clientMid: mid() });
  }

  function sendFile(url, name, size, scope, mime) {
    const meta = { name, size, mime };
    if (scope === 'room') sendRoom('file', url, meta);
    else if (scope === 'grp') sendGroup('file', url, meta);
    else sendDm('file', url, meta);
  }

  /** P45：HTTP 上传附件（支持 200MB），聊天里只传 URL；XHR 用于实时上传进度 */
  const CHAT_FILE_MAX = 200 * 1024 * 1024;
  function uploadChatFile(file, onProgress) {
    return new Promise((resolve) => {
      if (file.size > CHAT_FILE_MAX) { say(`「${file.name}」超过 200MB`); resolve(null); return; }
      if (!file.size) { say(`「${file.name}」是空文件`); resolve(null); return; }
      const query = `name=${encodeURIComponent(file.name)}&mime=${encodeURIComponent(file.type || 'application/octet-stream')}`;
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `/api/chat/upload?${query}`, true);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable && onProgress) onProgress(Math.min(99, Math.round(e.loaded / e.total * 100)));
      };
      xhr.onload = () => {
        let data = {};
        try { data = JSON.parse(xhr.responseText || '{}'); } catch { /* 非 JSON 响应 */ }
        if (xhr.status >= 200 && xhr.status < 300 && data.url) {
          onProgress?.(100);
          resolve({ url: data.url, name: data.name, size: data.size, mime: data.mime, image: Boolean(data.image), video: Boolean(data.video) });
        } else {
          say(data.message || `「${file.name}」上传失败`);
          resolve(null);
        }
      };
      xhr.onerror = () => { say(`「${file.name}」上传失败`); resolve(null); };
      xhr.send(file);
    });
  }

  function chatTargetList(toRoom) {
    if (toRoom) return state.roomMessages;
    if (state.currentGroupId) return state.groupMessages;
    return state.currentDm ? state.dmMessages.get(state.currentDm) : null;
  }

  /** 选文件后立即插入「上传中」消息，展示每个文件进度；完成后替换为正式消息 */
  async function sendChatFiles(files, toRoom) {
    const list = [...(files || [])];
    if (!list.length) return;
    const target = chatTargetList(toRoom);
    if (!target) { say('请先选择一个会话'); return; }
    const tempMid = `up-${mid()}`;
    const optimistic = {
      clientMid: tempMid, temp: true, mine: true, senderId: state.myUserId,
      kind: 'uploading', content: `[${list.length}个附件]`, createdAt: new Date().toISOString(),
      meta: {
        status: 'uploading',
        files: list.map((f) => ({
          name: f.name, size: f.size, mime: f.type || 'application/octet-stream',
          image: /^image\//i.test(f.type || ''), video: /^video\//i.test(f.type || ''),
          progress: 0, localUrl: URL.createObjectURL(f),
        })),
      },
    };
    target.push(optimistic);
    const scope = toRoom ? 'room' : (state.currentGroupId ? 'grp' : 'dm');
    const rerender = () => (scope === 'room' ? renderRoom() : (scope === 'grp' ? renderGroup() : renderDm()));
    rerender();
    let lastPaint = 0;
    const tick = () => {
      const now = Date.now();
      if (now - lastPaint < 120) return;
      lastPaint = now;
      rerender();
    };
    try {
      const results = await Promise.all(list.map((f, i) => uploadChatFile(f, (p) => {
        optimistic.meta.files[i].progress = p;
        tick();
      })));
      if (results.some((r) => !r)) {
        optimistic.meta.status = 'failed';
        rerender();
        return;
      }
      const idx = target.findIndex((m) => m.clientMid === tempMid);
      if (idx >= 0) target.splice(idx, 1);
      optimistic.meta.files.forEach((f) => { if (f.localUrl) URL.revokeObjectURL(f.localUrl); });
      rerender();
      const uploaded = results;
      if (uploaded.length === 1) {
        const item = uploaded[0];
        if (item.image) {
          if (scope === 'room') sendRoom('image', item.url, { name: item.name });
          else if (scope === 'grp') sendGroup('image', item.url, { name: item.name });
          else sendDm('image', item.url, { name: item.name });
        } else if (item.video) {
          const meta = { name: item.name, size: item.size, mime: item.mime };
          if (scope === 'room') sendRoom('video', item.url, meta);
          else if (scope === 'grp') sendGroup('video', item.url, meta);
          else sendDm('video', item.url, meta);
        } else {
          sendFile(item.url, item.name, item.size, scope, item.mime);
        }
        return;
      }
      const meta = { files: uploaded, count: uploaded.length };
      if (scope === 'room') sendRoom('files', `[${uploaded.length}个附件]`, meta);
      else if (scope === 'grp') sendGroup('files', `[${uploaded.length}个附件]`, meta);
      else sendDm('files', `[${uploaded.length}个附件]`, meta);
    } catch (err) {
      optimistic.meta.status = 'failed';
      rerender();
      say(`上传失败：${err.message}`);
    }
  }

  // 丰富的表情库（8 类，80+）
  const EMOJI_GROUPS = [
    { name: '笑脸', list: ['😀','😃','😄','😁','😆','😅','😂','🤣','😊','😇','🙂','🙃','😉','😍','🥰','😘','😗','😙','🤗','🤔','🤨','😐','😑','😶','😏','😒','😞','😔','😟','😕','🙁','😣','😖','😫','😩','🥺','😢','😭','😤','😠','😡','🤯','😳','🥵','🥶','😱','😨','😰','😥','😓','😬','🤥','😴','🤤'] },
    { name: '手势', list: ['👍','👎','👌','✌️','🤞','🤟','🤘','👏','🙌','🤝','🙏','💪','👊','✊','🤛','🤜','🫶','👋','🤙','🖐️','🖖','☝️'] },
    { name: '心意', list: ['❤️','🧡','💛','💚','💙','💜','🖤','🤍','💕','💞','💓','💗','💖','💘','💝','💟','❣️','💔','💯','💢','💥','💫'] },
    { name: '动物', list: ['🐶','🐱','🐭','🐹','🐰','🦊','🐻','🐼','🐨','🐯','🦁','🐮','🐷','🐸','🐵','🦄','🐝','🦋','🐢','🐙','🦖','🐳'] },
    { name: '食物', list: ['🍎','🍊','🍋','🍉','🍇','🍓','🍑','🍍','🥑','🥝','🍅','🌽','🍕','🍔','🍟','🌮','🍣','🍜','🍰','🍩','☕','🍺','🧋'] },
    { name: '庆祝', list: ['🎉','🎊','🎈','🎁','🥳','🎂','🍾','🏆','⭐','🌟','✨','🔥','💐','🌹','🌸','🌈','☀️','🌙','⚡','🌊'] },
    { name: '办公', list: ['✅','❌','⭕','❗','❓','💡','📌','📎','📝','📅','📊','📈','💰','🔔','🔕','⏰','🔒','🔑','💻','📱','🖥️'] },
    { name: '其他', list: ['👀','👌','🤌','🧠','🫡','🤖','👻','💀','🎯','🚀','✈️','🚗','🏠','🌍','♻️','🎉','❤️','👍','😂','🙏'] },
  ];

  function buildEmojiPicker(picker, onPick) {
    if (!picker || picker.childElementCount) return;
    let html = '<div class="emoji-tabs">' + EMOJI_GROUPS.map((g, i) => `<button type="button" data-egroup="${i}" class="${i === 0 ? 'active' : ''}">${g.name}</button>`).join('') + '</div>';
    html += '<div class="emoji-grid">' + EMOJI_GROUPS[0].list.map((e) => `<button type="button" data-emoji="${e}">${e}</button>`).join('') + '</div>';
    picker.innerHTML = html;
    picker.querySelectorAll('[data-egroup]').forEach((tab) => tab.addEventListener('click', () => {
      picker.querySelectorAll('[data-egroup]').forEach((t) => t.classList.toggle('active', t === tab));
      const g = EMOJI_GROUPS[Number(tab.dataset.egroup)];
      picker.querySelector('.emoji-grid').innerHTML = g.list.map((e) => `<button type="button" data-emoji="${e}">${e}</button>`).join('');
      bindEmojiButtons(picker, onPick);
    }));
    bindEmojiButtons(picker, onPick);
  }

  function bindEmojiButtons(picker, onPick) {
    picker.querySelectorAll('[data-emoji]').forEach((b) => b.addEventListener('click', () => {
      onPick(b.dataset.emoji);
      picker.classList.add('hidden');
    }));
  }

  /** P8：textarea 多行输入——Enter 提交，Shift+Enter / Ctrl+Enter 换行；输入时自动增高 */
  function bindMultilineSubmit(textarea, form) {
    if (!textarea || !form) return;
    textarea.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event('submit', { cancelable: true }));
      }
    });
    textarea.addEventListener('input', () => {
      textarea.style.height = 'auto';
      textarea.style.height = `${Math.min(textarea.scrollHeight, 180)}px`;
    });
  }

  /** LangGraph 人工确认：确认/取消都走后端审批接口，结果由 WS 推回同一会话 */
  async function decideApproval(id, decision, btn) {
    const box = btn?.closest?.('.chat-approval');
    if (!id || !btn || !box || box.dataset.approvalState) return;
    // 后端要等模型恢复图执行才返回（可能几十秒），先锁住整张卡片并给出即时反馈。
    decidedApprovals.add(String(id));
    box.dataset.approvalState = 'deciding';
    const previous = box.innerHTML;
    box.innerHTML = `<div class="chat-approval-done">${decision === 'approve' ? '已确认，正在执行…' : '已取消'}</div>`;
    try {
      let token = '';
      try { token = localStorage.getItem('jinglei-session-token') || ''; } catch { /* ignore */ }
      const res = await fetch(`/api/agents/approvals/${encodeURIComponent(id)}/decide`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', ...(token ? { 'x-session-token': token } : {}) },
        body: JSON.stringify({ decision }),
      });
      if (!res.ok) {
        const detail = await res.json().catch(() => ({}));
        const err = new Error(detail.message || detail.error || `HTTP ${res.status}`);
        err.code = detail.error || '';
        err.status = res.status;
        throw err;
      }
      box.dataset.approvalState = 'decided';
    } catch (err) {
      const terminal = ['EXPIRED', 'NOT_FOUND', 'ALREADY_DECIDED', 'UNAUTHORIZED'].includes(err?.code);
      if (terminal) {
        decidedApprovals.add(String(id));
        box.dataset.approvalState = 'expired';
        const hint = err.code === 'UNAUTHORIZED' ? '登录已失效，请重新登录后再操作'
          : err.code === 'ALREADY_DECIDED' ? '这条审批已经处理过了'
            : '这条审批已过期，请让智能体重新发起';
        box.innerHTML = `<div class="chat-approval-done expired">${hint}</div>`;
        return;
      }
      // 仅网络/服务异常才恢复按钮，避免用户以为已生效。
      decidedApprovals.delete(String(id));
      box.dataset.approvalState = '';
      box.innerHTML = previous;
      btn.textContent = `操作失败：${err?.message || '重试'}`;
    }
  }

  // ---------- 绑定 UI ----------
  function bindUI() {
    el('aiCallHangup')?.addEventListener('click', stopAiCall);
    el('aiCallAskVision')?.addEventListener('click', () => {
      if (!aiCall.active || !aiCall.video) return;
      aiCallStatus('正在看画面…');
      void aiVoiceTurn(null, '请描述你现在看到的画面，并说明可能在哪里、能做什么。');
    });
    // P29 提速：点波形立即把已采到的语音送出去，不必等静音断句计时。
    const wave = el('aiCallWave');
    if (wave) {
      wave.title = '说完点这里立即发送';
      wave.style.cursor = 'pointer';
      wave.addEventListener('click', () => {
        if (!aiCall.active) return;
        // P32：播放中用户主动点波形=明确打断，停掉 TTS 再听下一句（与回音自动打断区分）。
        if (aiCall.playing) {
          aiCall.playSeq += 1;
          if (aiCall.audio) { aiCall.audio.pause(); aiCall.audio = null; }
          aiCall.playing = false;
          aiCall.busy = false;
          aiCall.chunks = [];
          aiCallStatus('请说话…');
          return;
        }
        if (aiCall.chunks.length) flushAiVoice();
      });
    }
    // 通话中按空格/回车也可强制成句（输入框上下文不拦截）。
    document.addEventListener('keydown', (e) => {
      if (!aiCall.active || e.repeat) return;
      const tag = (e.target?.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || e.target?.isContentEditable) return;
      if (e.code === 'Space' || e.code === 'Enter') {
        if (aiCall.playing) {
          e.preventDefault();
          el('aiCallWave')?.click(); // 与点波形共用打断逻辑
          return;
        }
        if (aiCall.chunks.length) { e.preventDefault(); flushAiVoice(); }
      }
    });

    // 语音气泡是动态渲染的：事件委托只绑定一次，避免每次 renderDm 重复绑定导致播放被立刻暂停
    el('chatLog')?.addEventListener('click', (e) => {
      const approvalBtn = e.target.closest?.('[data-approval-decision]');
      if (approvalBtn) {
        const box = approvalBtn.closest('.chat-approval');
        decideApproval(box?.dataset.approvalId, approvalBtn.dataset.approvalDecision, approvalBtn);
        return;
      }
      const bubble = e.target.closest?.('.chat-voice-bubble');
      if (bubble?.dataset.voiceUrl) { playVoice(bubble.dataset.voiceUrl, bubble); return; }
      const callCard = e.target.closest?.('[data-group-call]');
      if (callCard?.dataset.groupCall) {
        onGroupCall?.join?.(callCard.dataset.groupCall, callCard.dataset.groupCallVideo === '1');
        return;
      }
      const thinkToggle = e.target.closest?.('.chat-think-toggle');
      if (thinkToggle) {
        const box = thinkToggle.closest('.chat-think');
        const body = box?.querySelector('.chat-think-body');
        const hidden = body?.classList.toggle('hidden');
        thinkToggle.setAttribute('aria-expanded', hidden ? 'false' : 'true');
        thinkToggle.querySelector('span')?.replaceWith(Object.assign(document.createElement('span'), { textContent: hidden ? '展开' : '收起' }));
      }
    });
    // 私聊窗口
    const form = el('chatForm');
    form?.addEventListener('submit', (e) => {
      e.preventDefault();
      const input = el('chatInput');
      const v = input?.value;
      if (input && v && v.trim()) {
        // 正文解析优先：避免「先点选 A、又手动改成 @B」时路由到旧目标
        const target = resolveMentionFromText(v.trim()) || state.mentionTarget;
        const meta = target ? { mention: target.userId, mentionName: target.name } : undefined;
        // 原地回复：在哪个会话 @，智能体就在哪个会话回答，不跳到智能体单聊
        if (state.currentGroupId) sendGroup('text', v.trim(), meta);
        else sendDm('text', v.trim(), meta);
      }
      state.mentionTarget = null;
      closeAgentMention();
      if (input) { input.value = ''; input.style.height = ''; }
    });
    // P8 需求8：多行输入——Enter 发送，Shift+Enter 换行
    bindMultilineSubmit(el('chatInput'), form);
    el('chatInput')?.addEventListener('input', (e) => updateAgentMention(e.target));
    el('chatInput')?.addEventListener('paste', (e) => {
      const files = [...(e.clipboardData?.files || [])];
      if (!files.length) return;
      e.preventDefault();
      void sendChatFiles(files, !!getRoomId());
    });
    el('chatInput')?.addEventListener('blur', () => {
      // 等点击选中事件先执行，再收起候选框（mousedown 已 preventDefault，通常不会触发）
      setTimeout(() => closeAgentMention(), 200);
    });
    // 事件委托：候选列表每次 input 重建，统一在容器上处理点击；
    // mousedown preventDefault 阻止输入框 blur 抢先隐藏候选框（真机点击选不中的根因）
    const mentionBox = el('agentMention');
    mentionBox?.addEventListener('mousedown', (e) => { if (e.target.closest('[data-agent-id]')) e.preventDefault(); });
    mentionBox?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-agent-id]');
      if (btn) pickAgentMention(el('chatInput'), btn);
    });
    void loadAgents();
    const emojiBtn = el('chatEmojiBtn');
    emojiBtn?.addEventListener('click', () => {
      const picker = el('chatEmojiPicker');
      if (!picker) return;
      picker.classList.toggle('hidden');
      buildEmojiPicker(picker, (emoji) => {
        if (state.currentGroupId) sendGroup('emoji', emoji);
        else sendDm('emoji', emoji);
      });
    });
    el('chatVoiceBtn')?.addEventListener('click', () => {
      if (state.voice?.mode === 'asr') void stopVoice();
      else if (!state.voice) void startVoice('asr');
    });
    el('chatVoiceSendBtn')?.addEventListener('click', () => {
      if (state.voice?.mode === 'voice') void stopVoice();
      else if (!state.voice) void startVoice('voice');
    });
    const imgInput = el('chatImageInput');
    imgInput?.addEventListener('change', () => {
      sendChatFiles(imgInput.files, false);
      imgInput.value = '';
    });
    const fileInput = el('chatFileInput');
    fileInput?.addEventListener('change', () => {
      sendChatFiles(fileInput.files, false);
      fileInput.value = '';
    });
    el('chatBackBtn')?.addEventListener('click', () => {
      if (!window.JingleiNavigation?.back?.()) closeDm();
    });
    el('groupCreateBtn')?.addEventListener('click', () => openGroupModal('create'));
    el('groupMemberSearch')?.addEventListener('input', () => renderGroupPicker(el('groupMemberPicker'), [], 'data-member', el('groupMemberSearch')));
    el('gdMemberSearch')?.addEventListener('input', () => { if (state.groupDetail) renderGroupMemberList(state.groupDetail); });
    el('gdInviteSearch')?.addEventListener('input', renderGroupInviteList);
    el('groupInfoBtn')?.addEventListener('click', () => openGroupModal('detail'));
    el('groupCallVoice')?.addEventListener('click', () => onGroupCall?.start?.(state.currentGroupId, false));
    el('groupCallVideo')?.addEventListener('click', () => onGroupCall?.start?.(state.currentGroupId, true));
    el('groupModalClose')?.addEventListener('click', () => {
      el('groupModal')?.classList.add('hidden');
      window.FormHost?.close?.('group');
    });
    el('groupCreateSubmit')?.addEventListener('click', createGroupFromModal);
    el('gdDissolveBtn')?.addEventListener('click', dissolveCurrentGroup);
    // P19：群资料编辑
    el('gdEditBtn')?.addEventListener('click', () => {
      const g = state.groupDetail;
      if (!g) return;
      el('gdEditName').value = g.name || '';
      el('gdEditDesc').value = g.description || '';
      el('gdEditPanel')?.classList.remove('hidden');
    });
    el('gdEditCancel')?.addEventListener('click', () => el('gdEditPanel')?.classList.add('hidden'));
    el('gdEditSave')?.addEventListener('click', () => {
      const name = el('gdEditName')?.value?.trim();
      if (!name) { say('请输入群名称'); return; }
      send({ type: 'group-update', groupId: state.currentGroupId, name, description: el('gdEditDesc')?.value?.trim() || '' });
      el('gdEditPanel')?.classList.add('hidden');
    });
    // P19：独立邀请弹窗（移动端全屏子页面）
    const openInvite = () => {
      el('groupInviteModal')?.classList.remove('hidden');
      if (el('gdInviteSearch')) el('gdInviteSearch').value = '';
      renderGroupInviteList();
    };
    const closeInvite = () => el('groupInviteModal')?.classList.add('hidden');
    el('gdInviteBtn')?.addEventListener('click', openInvite);
    el('gdInviteBack')?.addEventListener('click', closeInvite);
    el('gdInviteClose')?.addEventListener('click', closeInvite);
    el('gdInviteSubmit')?.addEventListener('click', () => {
      const ids = [...document.querySelectorAll('#gdInviteList input[data-gd-invite]:checked')].map((x) => Number(x.value));
      if (!ids.length) { say('请先勾选要邀请的好友'); return; }
      send({ type: 'group-invite', groupId: state.currentGroupId, memberIds: ids });
      closeInvite();
    });
    el('convFilter')?.addEventListener('input', renderConvList);
    // P8 需求9：启动时清掉浏览器对搜索框的自动填充（误当用户名）
    {
      const cf = el('convFilter');
      if (cf) {
        cf.value = '';
        cf.addEventListener('change', () => { cf.dataset.touched = '1'; });
        new MutationObserver(() => {
          if (cf.value && cf.dataset.touched !== '1' && document.activeElement !== cf) cf.value = '';
        }).observe(cf, { attributes: true, attributeFilter: ['value'] });
      }
    }
    // P8 需求9：通讯录本地搜索
    el('contactFilter')?.addEventListener('input', (e) => {
      state.contactFilter = e.target?.value || '';
      renderContacts();
    });

    // P8 需求7：联系人个人资料页操作
    el('contactProfileBack')?.addEventListener('click', () => {
      if (!window.JingleiNavigation?.back?.()) closeContactProfile();
    });
    el('cpSave')?.addEventListener('click', saveContactRemark);
    el('cpChat')?.addEventListener('click', () => {
      if (!profilePeerId) return;
      const f = state.friends.find((x) => Number(x.id) === profilePeerId);
      closeContactProfile();
      openDm(profilePeerId, f?.remark || f?.name || '');
    });
    el('cpVideo')?.addEventListener('click', () => { if (profilePeerId) callDmPeer(profilePeerId, true); });
    el('cpVoice')?.addEventListener('click', () => { if (profilePeerId) callDmPeer(profilePeerId, false); });

    // 呼叫按钮（聊天窗口头部）：智能体也用同一组按钮
    el('dmCallVoice')?.addEventListener('click', () => {
      if (state.currentDm) callDmPeer(state.currentDm, false, state.currentDmName);
    });
    el('dmCallVideo')?.addEventListener('click', () => {
      if (state.currentDm) callDmPeer(state.currentDm, true, state.currentDmName);
    });

    // 通讯录
    el('contactsBtn')?.addEventListener('click', () => {
      // P28：移动端好友申请进子页面；PC 保持原有 contactsPanel 页内切换。
      if (window.FormHost && window.JingleiNavigation?.isMobile?.()) {
        const client = window.__voiceClient;
        if (client) {
          client._addFriendOpen = true;
          client._switchNav?.('contacts');
          client._syncMobileMain?.();
        }
        window.FormHost.openExisting({
          key: 'addfriend', title: '添加好友', node: el('contactsPanel'),
          onClose: () => {
            const c = window.__voiceClient;
            if (c) { c._addFriendOpen = false; c._syncMobileMain?.(); }
          },
        });
        return;
      }
      onViewChanged?.('addfriend-open');
    });
    el('contactsClose')?.addEventListener('click', () => {
      if (!window.JingleiNavigation?.back?.()) onViewChanged?.('addfriend-close');
    });
    el('contactSearchBtn')?.addEventListener('click', () => {
      const q = el('contactSearchInput')?.value.trim();
      if (q) send({ type: 'friend-search', q });
    });
    el('contactSearchInput')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') el('contactSearchBtn')?.click();
    });

    // 会议群聊抽屉（与私聊功能一致：文字/图片/文件/表情）
    const meetForm = el('meetChatForm');
    meetForm?.addEventListener('submit', (e) => {
      e.preventDefault();
      const input = el('meetChatInput');
      const v = input?.value;
      if (input && v && v.trim()) sendRoom('text', v.trim());
      if (input) input.value = '';
    });
    bindMultilineSubmit(el('meetChatInput'), meetForm);
    // T-7：会议聊天也支持 Ctrl+V 粘贴截图/视频直接发送
    el('meetChatInput')?.addEventListener('paste', (e) => {
      const files = [...(e.clipboardData?.files || [])];
      if (!files.length) return;
      e.preventDefault();
      void sendChatFiles(files, true);
    });
    el('meetChatEmojiBtn')?.addEventListener('click', () => {
      const picker = el('meetChatEmojiPicker');
      if (!picker) return;
      picker.classList.toggle('hidden');
      buildEmojiPicker(picker, (emoji) => sendRoom('emoji', emoji));
    });
    el('meetChatImageInput')?.addEventListener('change', (e) => {
      sendChatFiles(e.target.files, true);
      e.target.value = '';
    });
    el('meetChatFileInput')?.addEventListener('change', (e) => {
      sendChatFiles(e.target.files, true);
      e.target.value = '';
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
    void loadAgents();
  }

  function onRoomJoined() {
    const roomId = getRoomId();
    if (roomId && !state.roomHistoryLoaded.has(roomId)) {
      state.roomHistoryLoaded.add(roomId);
      send({ type: 'chat-history', roomId, limit: PAGE_SIZE });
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
    closeContactProfile, sendGroupCallCard,
    getState: () => state,
    setMyUserId: (id) => { state.myUserId = id; window.JingleiLocal?.init?.(id).catch(() => {}); },
    setMe: (u) => { state.me = u || null; },
    updateBadges,
  };
}

window.createChatUI = createChatUI;
