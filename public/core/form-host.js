'use strict';

/**
 * P28 表单宿主：全站唯一「PC Modal / 移动子页」容器适配层。
 * ------------------------------------------------------------------
 * 只负责容器形态与导航协同，业务逻辑（校验 + 提交）仍由各入口原函数提供，
 * 双端共用同一份实现。所有用户可控文本一律 textContent，不拼 innerHTML。
 *
 * @typedef {{key:string, title:string,
 *   mount(bodyEl:HTMLElement, api:{close():void,busy(b:boolean):void}):void|Function,
 *   onClose?:Function}} FormSpec
 */
(() => {
  const active = new Map(); // key -> { spec, container, body, mobile, cleanup }
  const nav = () => window.JingleiNavigation;

  function open(spec) {
    if (!spec || !spec.key) return;
    const key = String(spec.key);
    if (active.has(key)) return; // 同 key 不重复入栈
    const mobile = Boolean(nav()?.isMobile?.());
    const container = document.createElement('div');
    container.className = mobile ? 'form-subpage' : 'modal-layer';
    container.dataset.formKey = key;

    let body;
    if (mobile) {
      const head = document.createElement('header');
      head.className = 'form-subpage-head';
      const back = document.createElement('button');
      back.type = 'button';
      back.className = 'icon-btn form-subpage-back';
      back.setAttribute('aria-label', '返回');
      back.textContent = '‹';
      back.addEventListener('click', () => nav()?.back?.());
      const title = document.createElement('h3');
      title.className = 'form-subpage-title';
      title.textContent = String(spec.title || '');
      head.append(back, title);
      body = document.createElement('div');
      body.className = 'form-subpage-body';
      container.append(head, body);
    } else {
      const card = document.createElement('div');
      card.className = 'modal-card';
      card.setAttribute('role', 'dialog');
      card.setAttribute('aria-modal', 'true');
      const head = document.createElement('div');
      head.className = 'modal-head';
      const title = document.createElement('h3');
      title.textContent = String(spec.title || '');
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'icon-btn form-host-close';
      closeBtn.setAttribute('aria-label', '关闭');
      closeBtn.textContent = '×';
      closeBtn.addEventListener('click', () => close(key));
      head.append(title, closeBtn);
      body = document.createElement('div');
      body.className = 'settings-body form-host-body';
      card.append(head, body);
      container.append(card);
      container.addEventListener('click', (e) => { if (e.target === container) close(key); });
    }

    document.body.appendChild(container);
    const rec = { spec, container, body, mobile, cleanup: null };
    active.set(key, rec);
    if (mobile) nav()?.enter?.(`form:${key}`, { formKey: key });

    const api = {
      close: () => close(key),
      busy: (busy) => container.classList.toggle('form-busy', Boolean(busy)),
    };
    try {
      const result = spec.mount?.(body, api);
      if (typeof result === 'function') rec.cleanup = result;
    } catch (err) {
      close(key, { fromNav: true });
      throw err;
    }
  }

  /** 把已有 DOM 节点搬进宿主；关闭时原位还原（节点上的事件监听器因此天然保留）。 */
  function openExisting(opts = {}) {
    const node = opts.node;
    if (!node) return;
    const parent = node.parentNode;
    const next = node.nextSibling;
    open({
      key: opts.key,
      title: opts.title,
      mount(bodyEl) {
        bodyEl.appendChild(node);
        return () => { if (parent) parent.insertBefore(node, next); };
      },
      onClose: opts.onClose,
    });
  }

  function close(key, options = {}) {
    const normalized = String(key || '');
    const rec = active.get(normalized);
    if (!rec) return false;
    // 移动子页由业务主动关闭时，先让导航栈 pop，再由 fromNav 分支统一清理，
    // 避免「业务关一次 + back 再关一次」重复消费层级。
    if (rec.mobile && !options.fromNav) {
      const stack = nav()?.stack || [];
      if (stack.some((entry) => entry.formKey === normalized)) {
        nav()?.back?.();
        return true;
      }
    }
    active.delete(normalized);
    try { rec.cleanup?.(); } catch { /* 还原失败不应阻断关闭 */ }
    try { rec.spec.onClose?.(); } catch { /* 同上 */ }
    rec.container.remove();
    return true;
  }

  /** 仅 PC 生效：移动子页返回 false，交给 back 栈 pop。 */
  function closeTop() {
    const keys = [...active.keys()];
    const last = keys[keys.length - 1];
    if (!last) return false;
    const rec = active.get(last);
    if (rec.mobile) return false;
    return close(last);
  }

  function isOpen() {
    return active.size > 0;
  }

  window.FormHost = { open, openExisting, close, closeTop, isOpen };
})();
