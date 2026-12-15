'use strict';

/**
 * P8 需求10：聊聊（朋友圈式动态）
 * ------------------------------------------------------------------
 * - 发布图文动态（文字 + 最多 9 图，客户端压缩）；
 * - 好友可见（自己 + 好友的动态）；
 * - 点赞（切换）、评论（可删自己的/作者的）、删除自己的动态；
 * - 图片点击放大（简单灯箱，左右切换）。
 * 数据经 /api/moments*，落 MySQL jinglei-chat（经写穿门面）。
 */
(function () {
  let meId = null;
  let meName = '';
  const previewImages = [];

  function el(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }
  function avatarChar(name) { return (String(name || '友').trim()[0] || '友').toUpperCase(); }
  function fmtTime(ts) {
    const d = new Date(Number(ts));
    const diff = Date.now() - Number(ts);
    if (diff < 60_000) return '刚刚';
    if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
    if (diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`;
    return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  // ---------- 图片压缩与上传 ----------
  function compressImage(file, maxSize = 1280, quality = 0.8) {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          const scale = Math.min(1, maxSize / Math.max(img.width, img.height));
          const canvas = document.createElement('canvas');
          canvas.width = Math.round(img.width * scale);
          canvas.height = Math.round(img.height * scale);
          canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
          canvas.toBlob((blob) => resolve(blob), 'image/jpeg', quality);
        };
        img.onerror = () => resolve(null);
        img.src = String(reader.result);
      };
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(file);
    });
  }

  // 单个媒体文件二进制上传，换取服务端 URL（data URL 会被 64KB body 上限拒绝）
  async function uploadMedia(blob) {
    const res = await fetch('/api/moments/upload', {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: blob,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || '图片上传失败');
    return data.url;
  }

  // T-7：视频 URL 识别（mp4/webm/mov 后缀）
  function isVideoUrl(src) { return /\.(mp4|webm|mov)$/i.test(String(src || '')); }
  function isVideoFile(f) { return /^video\//i.test(f.type || '') || /\.(mp4|webm|mov)$/i.test(f.name || ''); }

  // ---------- 灯箱 ----------
  let lbSrcs = [];
  let lbIdx = 0;
  function ensureLightbox() {
    if (el('momentsLb')) return;
    const lb = document.createElement('div');
    lb.id = 'momentsLb';
    lb.className = 'img-lightbox hidden';
    lb.innerHTML = `
      <button class="lb-close" type="button" aria-label="关闭">×</button>
      <button class="lb-nav lb-prev" type="button" aria-label="上一张">‹</button>
      <img class="lb-img" alt="">
      <button class="lb-nav lb-next" type="button" aria-label="下一张">›</button>
      <div class="lb-count"></div>`;
    lb.addEventListener('click', (e) => {
      if (e.target === lb || e.target.classList.contains('lb-close')) lb.classList.add('hidden');
      else if (e.target.classList.contains('lb-prev')) stepLb(-1);
      else if (e.target.classList.contains('lb-next')) stepLb(1);
    });
    document.addEventListener('keydown', (e) => {
      if (el('momentsLb')?.classList.contains('hidden')) return;
      if (e.key === 'Escape') el('momentsLb').classList.add('hidden');
      else if (e.key === 'ArrowLeft') stepLb(-1);
      else if (e.key === 'ArrowRight') stepLb(1);
    });
    document.body.appendChild(lb);
  }
  function stepLb(delta) {
    if (!lbSrcs.length) return;
    lbIdx = (lbIdx + delta + lbSrcs.length) % lbSrcs.length;
    renderLb();
  }
  function renderLb() {
    const lb = el('momentsLb');
    lb.querySelector('.lb-img').src = lbSrcs[lbIdx];
    lb.querySelector('.lb-count').textContent = `${lbIdx + 1} / ${lbSrcs.length}`;
    const single = lbSrcs.length < 2;
    lb.querySelector('.lb-prev').style.display = single ? 'none' : '';
    lb.querySelector('.lb-next').style.display = single ? 'none' : '';
  }
  function openLightbox(srcs, idx) {
    ensureLightbox();
    lbSrcs = srcs;
    lbIdx = idx;
    renderLb();
    el('momentsLb').classList.remove('hidden');
  }

  // ---------- 渲染 ----------
  function mediaItemHtml(src, i) {
    // T-7：视频动态用 <video> 内联播放，图片仍走灯箱
    return isVideoUrl(src)
      ? `<video class="mp-video" data-mp-video="${i}" src="${esc(src)}" controls preload="metadata" playsinline></video>`
      : `<img class="mp-img" data-mp-img="${i}" src="${esc(src)}" alt="">`;
  }
  function imageGridHtml(images) {
    if (!images.length) return '';
    const cls = images.length === 1 ? 'mp-grid one' : images.length === 2 || images.length === 4 ? 'mp-grid two' : 'mp-grid';
    return `<div class="${cls}">${images.map(mediaItemHtml).join('')}</div>`;
  }

  function postHtml(p) {
    const mine = Number(p.userId) === Number(meId);
    const liked = p.likes.some((l) => Number(l.userId) === Number(meId));
    const likeNames = p.likes.map((l) => esc(l.name)).join('、');
    const comments = p.comments.map((c) => `
      <div class="mp-comment" data-cid="${Number(c.id)}">
        <b>${esc(c.name)}</b>：${esc(c.content)}
        ${mine || Number(c.userId) === Number(meId)
        ? `<button class="mp-cmt-del" data-del-cmt="${Number(c.id)}" type="button" title="删除评论">×</button>` : ''}
      </div>`).join('');
    return `
      <article class="mp-post" data-post="${Number(p.id)}">
        <span class="mp-avatar">${esc(avatarChar(p.author))}</span>
        <div class="mp-main">
          <div class="mp-head">
            <b class="mp-author">${esc(p.author || '用户')}</b>
            <span class="mp-time">${fmtTime(p.createdAt)}</span>
            ${mine ? `<button class="mp-del" data-del-post="${Number(p.id)}" type="button" title="删除动态">删除</button>` : ''}
          </div>
          ${p.content ? `<p class="mp-content">${esc(p.content)}</p>` : ''}
          ${imageGridHtml(p.images)}
          <div class="mp-actions">
            <button class="mp-act${liked ? ' liked' : ''}" data-like="${Number(p.id)}" type="button">
              ${liked ? '♥ 已赞' : '♡ 点赞'}${p.likes.length ? ` ${p.likes.length}` : ''}
            </button>
            <button class="mp-act" data-cmt-btn="${Number(p.id)}" type="button">💬 评论${p.comments.length ? ` ${p.comments.length}` : ''}</button>
          </div>
          ${p.likes.length ? `<div class="mp-likes">${liked ? '<span class="mp-like-me">♥</span> ' : ''}${likeNames}</div>` : ''}
          ${p.comments.length ? `<div class="mp-comments">${comments}</div>` : ''}
          <form class="mp-cmt-form hidden" data-cmt-form="${Number(p.id)}">
            <input class="mp-cmt-input" maxlength="500" placeholder="友善评论… 输入 @智能体 可让机器人回复" autocomplete="off">
            <button class="btn btn-ghost btn-sm" type="submit">发送</button>
          </form>
        </div>
      </article>`;
  }

  function renderFeed(posts) {
    const feed = el('momentsFeed');
    if (!feed) return;
    if (!posts.length) {
      feed.innerHTML = '<p class="hint">还没有动态，发布第一条「聊聊」吧～<br>你与好友的动态会出现在这里</p>';
      return;
    }
    feed.innerHTML = posts.map(postHtml).join('');
    // 点赞
    feed.querySelectorAll('[data-like]').forEach((b) => b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        const res = await fetch(`/api/moments/${b.dataset.like}/like`, { method: 'POST' });
        if (res.ok) load();
      } finally { b.disabled = false; }
    }));
    // 评论开关
    feed.querySelectorAll('[data-cmt-btn]').forEach((b) => b.addEventListener('click', () => {
      const form = feed.querySelector(`[data-cmt-form="${b.dataset.cmtBtn}"]`);
      if (form) {
        form.classList.toggle('hidden');
        if (!form.classList.contains('hidden')) form.querySelector('.mp-cmt-input')?.focus();
      }
    }));
    // 提交评论
    feed.querySelectorAll('[data-cmt-form]').forEach((form) => form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const input = form.querySelector('.mp-cmt-input');
      const v = input?.value?.trim();
      if (!v) return;
      input.value = '';
      const res = await fetch(`/api/moments/${form.dataset.cmtForm}/comment`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: v }),
      });
      if (res.ok) {
        load();
        if (/@/.test(v)) setTimeout(load, 2500);
      }
    }));
    // 删除评论
    feed.querySelectorAll('[data-del-cmt]').forEach((b) => b.addEventListener('click', async () => {
      const post = b.closest('[data-post]')?.dataset.post;
      const res = await fetch(`/api/moments/${post}/comment/${b.dataset.delCmt}`, { method: 'DELETE' });
      if (res.ok) load();
    }));
    // 删除动态
    feed.querySelectorAll('[data-del-post]').forEach((b) => b.addEventListener('click', async () => {
      if (!window.confirm('确定删除这条动态吗？')) return;
      const res = await fetch(`/api/moments/${b.dataset.delPost}`, { method: 'DELETE' });
      if (res.ok) load();
    }));
    // 图片灯箱
    feed.querySelectorAll('.mp-post').forEach((post) => {
      const imgs = [...post.querySelectorAll('.mp-img')].map((i) => i.src);
      post.querySelectorAll('.mp-img').forEach((img) => img.addEventListener('click', () => {
        openLightbox(imgs, Number(img.dataset.mpImg));
      }));
    });
  }

  async function load() {
    try {
      const res = await fetch('/api/moments');
      if (!res.ok) return;
      const data = await res.json();
      meId = data.me ?? meId;
      renderFeed(data.posts || []);
    } catch { /* 静默 */ }
  }

  async function publish() {
    const textEl = el('momentsText');
    const content = textEl?.value?.trim() || '';
    if (!content && !previewImages.length) return;
    const btn = el('momentsPublish');
    if (btn) { btn.disabled = true; btn.textContent = '发布中…'; }
    try {
      const res = await fetch('/api/moments', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content, images: previewImages }),
      });
      if (res.ok) {
        textEl.value = '';
        previewImages.length = 0;
        renderPreview();
        load();
        if (/@/.test(content)) setTimeout(load, 2500); // 等 @ 的机器人评论落库
      } else {
        const data = await res.json().catch(() => ({}));
        alert(data.message || '发布失败');
      }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '发布'; }
    }
  }

  function renderPreview() {
    const box = el('momentsPreview');
    const count = el('momentsImgCount');
    if (count) count.textContent = previewImages.length ? `${previewImages.length}/9` : '';
    if (!box) return;
    box.innerHTML = previewImages.map((src, i) => `
      <span class="mp-preview-item">
        ${isVideoUrl(src)
          ? `<video src="${esc(src)}" muted preload="metadata" playsinline></video><span class="mp-preview-tag">视频</span>`
          : `<img src="${esc(src)}" alt="">`}
        <button type="button" data-rm-img="${i}" title="移除">×</button>
      </span>`).join('');
    box.querySelectorAll('[data-rm-img]').forEach((b) => b.addEventListener('click', () => {
      previewImages.splice(Number(b.dataset.rmImg), 1);
      renderPreview();
    }));
  }

  function bind() {
    el('momentsPublish')?.addEventListener('click', publish);
    el('momentsText')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); publish(); }
    });
    el('momentsRefresh')?.addEventListener('click', load);
    // T-7：选择图片/视频后上传（视频跳过压缩，原样上传）
    async function addMomentFiles(fileList) {
      const files = [...(fileList || [])].slice(0, 9 - previewImages.length);
      if (!files.length) return;
      const countEl = el('momentsImgCount');
      if (countEl) countEl.textContent = '上传中…';
      try {
        for (const f of files) {
          if (previewImages.length >= 9) break;
          const blob = isVideoFile(f) ? f : await compressImage(f);
          if (!blob) continue;
          const url = await uploadMedia(blob);
          previewImages.push(url);
        }
      } catch (err) {
        alert(err.message || '上传失败');
      } finally {
        renderPreview();
      }
    }
    el('momentsImages')?.addEventListener('change', async (e) => {
      const files = [...(e.target?.files || [])];
      e.target.value = '';
      await addMomentFiles(files);
    });
    // T-7：发布框支持 Ctrl+V 粘贴截图/视频直接上传
    el('momentsText')?.addEventListener('paste', (e) => {
      const files = [...(e.clipboardData?.files || [])];
      if (!files.length) return;
      e.preventDefault();
      void addMomentFiles(files);
    });
  }

  window.createMoments = function createMoments({ myUserId, myName } = {}) {
    meId = myUserId ?? meId;
    meName = myName ?? meName;
    bind();
    return {
      load,
      onMessage(msg) {
        if (msg?.type === 'moments-updated') { load(); return true; }
        return false;
      },
      setMe(id, name) { meId = id; meName = name; },
    };
  };
})();
