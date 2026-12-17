/**
 * 首页会议：多人会议/白板/文件/会议录制 UI
 *
 * 从原 app.js 拆出的首页专属方法：以原型注入的方式挂回 VoiceClient，
 * 方法体逐字保留、零逻辑改动。轻量通话页（/widget.html）不加载本文件。
 */
(() => {
  const { prototype } = VoiceClient;


  // ---------------- 多人会议 ----------------

  prototype._ensureMeeting = function (mode = 'mesh') {
    const Klass = mode === 'sfu' && window.SfuClientSession ? SfuClientSession : MeetingSession;
    if (this.meeting && this.meeting instanceof Klass) return this.meeting;
    // 切换模式：销毁旧会话，重建新会话
    if (this.meeting) {
      try { this.meeting.leave(); } catch { /* 忽略 */ }
    }
    this.meeting = new Klass({
      send: (payload) => this.send(payload),
      iceServers: this.iceServers,
      onChange: () => this._renderMeeting(),
      onEvent: (event) => this._onMeetingEvent(event),
    });
    return this.meeting;
  };


  /** 会议号校验（存在/有效/密码），返回 {ok,reason,topic} —— 加入前先走服务校验 */
  prototype._checkMeeting = function (roomId, password) {
    return new Promise((resolve) => {
      if (!this.waitForResponse) return resolve({ ok: true }); // 测试桩无此能力时放行
      this.waitForResponse('meeting-check-result', { type: 'meeting-check', roomId, password }, 10000)
        // 校验异常/超时不再 fail-open：服务端 room-join 侧另有权威校验，
        // 前端此处放行会让加密会议在前端层面失去门禁（即便服务端最终拒绝，UI 也会卡在入会态）。
        .then(resolve).catch(() => resolve({ ok: false, reason: '会议校验超时，请检查网络后重试' }));
    });
  };


  prototype._joinMeeting = async function (event) {
    if (event) event.preventDefault();
    if (this.state !== 'idle' || this.pc) {
      this.showToast('请先结束当前通话再加入会议');
      return;
    }
    if (this.meetingActive) return;
    let roomId = String(this.dom.meetRoomInput.value || '').trim().toUpperCase();
    if (!roomId) { this.showToast('请输入会议号'); return; }
    const password = String(this.dom.meetPassword?.value || '').trim();
    // 加入已有会议：必须校验会议号存在 + 密码正确（需求 14/18）
    const check = await this._checkMeeting(roomId, password);
    if (check && check.ok === false) {
      const reason = check.reason || (check.needPassword ? '该会议设置了密码，请输入会议密码' : '无法加入该会议');
      if (check.needPassword) {
        this.dom.meetPassword.classList.remove('hidden');
        this.dom.meetPassword.focus();
      }
      this.showToast(reason);
      if (this.dom.meetCheckHint) {
        this.dom.meetCheckHint.textContent = reason;
        this.dom.meetCheckHint.classList.remove('hidden');
      }
      return;
    }
    const video = this.dom.joinMeetVideo?.checked === true;   // 默认不开启
    const audio = this.dom.joinMeetAudio?.checked === true;   // 默认静音
    await this._doJoin(roomId, check?.topic, { video, audio });
  };


  /** 真正执行入会（校验通过后调用）；opts.video/audio 覆盖入会音视频选项 */
  prototype._doJoin = async function (roomId, topic, opts = {}) {
    const video = opts.video ?? this.dom.meetVideo?.checked === true;
    const audio = opts.audio ?? this.dom.meetAudio?.checked === true;
    const mode = this.dom.meetMode?.value || 'mesh';
    const name = this.dom.meetName.value.trim() || this.authUser?.name || this.id;
    if (this.dom.meetCheckHint) this.dom.meetCheckHint.classList.add('hidden');
    const meeting = this._ensureMeeting(mode);
    meeting.iceServers = this.iceServers;
    meeting.topic = topic || '';
    // 必须先标记激活：SFU 的 join() 内部要等待 sfu-join 应答，
    // 若此时 meetingActive 仍为 false，应答会被 VoiceClient 当普通消息丢弃
    this.meetingActive = true;
    this.files = new FileTransfer({
      send: (payload) => this.send(payload),
      selfId: this.id,
      onChange: () => this._renderFiles(),
      onEvent: (e) => this._onFileEvent(e),
    });
    const ok = await meeting.join(roomId, { mode, video, audio, name });
    if (!ok) {
      this.meetingActive = false;
      return;
    }
    // 通知服务层写会议实际开始时间（幂等）
    this.send({ type: 'meeting-start', roomId });
    // 入会成功后切到会议视图，会议舞台可见
    this._switchNav('meet');
    this._setMeetMenuCollapsed(true);
    this.dom.meetJoinBtn.disabled = true;
    this.dom.meetLeaveBtn.classList.remove('hidden');
    this.dom.meetStage.classList.remove('hidden');
    this.dom.meetEmpty.classList.add('hidden');
    this.dom.meetRoomLabel.textContent = topic ? `${topic} · ${roomId}` : `会议 ${roomId}`;
    this.dom.meetModeLabel.textContent = mode === 'sfu' ? 'SFU 中转' : 'P2P Mesh';
    this.dom.meetHint.textContent = '会议中：可共享屏幕、使用白板、传文件';
    this.setStatus('meeting');
    this._acquireWakeLock();
    this._startMeetingFrameWatch();
    this._renderMeeting();
  };


  /** P8 需求6：发起会议——先填名称/密码/选项，点「发起会议」才创建并入会 */
  prototype._startNewMeeting = async function () {
    if (this.meetingActive) { this.showToast('你已在会议中'); return; }
    if (this.state !== 'idle' || this.pc) { this.showToast('请先结束当前通话再发起会议'); return; }
    const topic = String(this.dom.meetNewTopic?.value || '').trim() || `${APP_NAME}会议`;
    const password = String(this.dom.meetNewPassword?.value || '').trim();
    try {
      const res = await fetch('/api/meetings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic, password, scheduledStart: Date.now() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || '发起会议失败');
      const roomId = data.meeting.roomId;
      const video = this.dom.meetVideo?.checked === true;
      const audio = this.dom.meetAudio?.checked === true;
      this.showToast(`已创建会议 ${roomId}`);
      await this._doJoin(roomId, topic, { video, audio });
    } catch (err) {
      this.showToast(err.message || '发起会议失败');
    }
  };


  /** P8 需求6：会议页四标签切换 */
  prototype._showMeetTab = function (name) {
    this.dom.meetTabs?.querySelectorAll('.meet-tab').forEach((b) => {
      b.classList.toggle('active', b.dataset.mtab === name);
    });
    document.querySelectorAll('.meet-pane').forEach((p) => {
      p.classList.toggle('hidden', p.dataset.mpane !== name);
    });
    if (name === 'mine') this._loadMyMeetings();
  };

  /** P28：移动端把「预定/我的会议」 pane 搬进 form-host 子页，提交逻辑仍走原函数。 */
  prototype._openMobileMeetPane = function (key, title, pane) {
    if (!pane || !window.FormHost || !window.JingleiNavigation?.isMobile?.()) return false;
    this._showMeetTab('start');
    pane.classList.remove('hidden');
    window.FormHost.openExisting({
      key, title, node: pane,
      onClose: () => this._showMeetTab('start'),
    });
    return true;
  };


  /** 预定会议（需求 16）：主题/时间范围/密码 */
  prototype._submitSchedule = async function () {
    const topic = String(this.dom.schedTopic?.value || '').trim() || `${APP_NAME}会议`;
    const start = this.dom.schedStart?.value;
    const end = this.dom.schedEnd?.value;
    const password = String(this.dom.schedPassword?.value || '').trim();
    if (!start || !end) { this.showToast('请选择开始和结束时间'); return; }
    const scheduledStart = new Date(start).getTime();
    const scheduledEnd = new Date(end).getTime();
    if (!scheduledStart || !scheduledEnd || scheduledEnd <= scheduledStart) {
      this.showToast('结束时间需晚于开始时间'); return;
    }
    try {
      const res = await fetch('/api/meetings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic, scheduledStart, scheduledEnd, password }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || '预定失败');
      this.showToast(`已预定会议 ${data.meeting.roomId}`);
      this.dom.schedTopic.value = '';
      this.dom.schedPassword.value = '';
      if (window.FormHost?.isOpen?.() && window.JingleiNavigation?.isMobile?.()) {
        window.FormHost.close('meeting-sched');
        this._openMobileMeetPane('meeting-mine', '我的会议', document.getElementById('meetTabMine'));
      } else {
        this._showMeetTab('mine');
      }
    } catch (err) {
      this.showToast(err.message || '预定会议失败');
    }
  };


  /** P8 需求6：我的会议——按时间倒序，含预定/进行中/历史，可看录像；分页查询（P8 修复） */
  prototype._loadMyMeetings = async function (page = 1) {
    const box = this.dom.myMeetingList;
    if (!box) return;
    try {
      const pageSize = 10;
      const [mRes, rRes] = await Promise.all([
        fetch(`/api/meetings?page=${page}&pageSize=${pageSize}`),
        fetch('/api/records?scope=meeting&pageSize=100'),
      ]);
      const data = await mRes.json();
      const records = rRes.ok ? (await rRes.json()).records || [] : [];
      const meetings = data.meetings || [];
      const pages = data.pages || 1;
      if (!meetings.length) { box.innerHTML = '<p class="hint">暂无会议</p>'; return; }
      const recFor = (roomId) => records.filter((r) => r.roomId === roomId && r.hasFile);
      box.innerHTML = meetings.map((m) => {
        const time = m.scheduledStart
          ? new Date(m.scheduledStart).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
          : '未定时';
        const statusMap = { live: ['进行中', 'mm-live'], scheduled: ['预定中', 'mm-sched'], ended: ['已结束', 'mm-ended'] };
        const [statusLabel, statusCls] = statusMap[m.status] || ['预定中', 'mm-sched'];
        const joinable = m.status === 'live' || m.status === 'scheduled';
        const recs = recFor(m.roomId);
        return `<div class="my-meeting-row${joinable ? ' joinable' : ''}" data-join-room="${escapeHtml(m.roomId)}" role="button" tabindex="0">
          <div class="mm-main">
            <span class="mm-topic">${escapeHtml(m.topic || `${APP_NAME}会议`)}</span>
            <span class="mm-room">${escapeHtml(m.roomId)}</span>
            <span class="mm-time">${escapeHtml(time)}</span>
          </div>
          <span class="mm-status ${statusCls}">${statusLabel}${m.hasPassword ? ' · 密码' : ''}</span>
          ${recs.length ? `<span class="mm-recs">${recs.map((r) => `<a class="mm-rec" href="/api/records/${r.id}/media" target="_blank" rel="noopener">▶ ${r.kind === 'meeting-video' ? '录像' : '录音'} ${escapeHtml(new Date(r.startedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }))}</a>`).join('')}</span>` : ''}
        </div>`;
      }).join('') + (pages > 1 ? `<div class="mm-pager">
          <button data-mm-page="${page - 1}" ${page <= 1 ? 'disabled' : ''} type="button">上一页</button>
          <span>第 ${page} / ${pages} 页 · 共 ${data.total} 场</span>
          <button data-mm-page="${page + 1}" ${page >= pages ? 'disabled' : ''} type="button">下一页</button>
        </div>` : '');
      box.querySelectorAll('[data-join-room]').forEach((row) => {
        if (!row.classList.contains('joinable')) return;
        const goJoin = () => {
          const roomId = row.dataset.joinRoom;
          this._showMeetTab('join');
          this.dom.meetRoomInput.value = roomId;
          const target = meetings.find((v) => v.roomId === roomId);
          if (target?.hasPassword) {
            this.dom.meetPassword.focus();
            this.showToast('该会议设置了密码，请输入后加入');
          } else {
            this.dom.meetJoinBtn?.focus();
          }
        };
        row.addEventListener('click', (e) => {
          if (e.target.closest('.mm-rec')) return; // 点录像不触发加入
          goJoin();
        });
        row.addEventListener('keydown', (e) => { if (e.key === 'Enter') goJoin(); });
      });
      box.querySelectorAll('[data-mm-page]').forEach((b) => {
        b.addEventListener('click', () => this._loadMyMeetings(Number(b.dataset.mmPage)));
      });
    } catch { /* 列表加载失败不打断主流程 */ }
  };


  /**
   * P12：收起会议菜单 = 整个列表列一起收起，把宽度全部让给会议画面。
   * 收起后按钮留在舞台顶栏，随时可展开；切到聊天/通讯录时列表列自动恢复。
   */
  prototype._setMeetMenuCollapsed = function (collapsed) {
    this._meetMenuCollapsed = Boolean(collapsed);
    const view = document.getElementById('viewMeet');
    view?.classList.toggle('menu-collapsed', this._meetMenuCollapsed);
    const btn = document.getElementById('meetMenuToggle');
    if (btn) {
      btn.classList.toggle('hidden', !this.meetingActive);
      const label = btn.querySelector('span') || btn;
      label.textContent = this._meetMenuCollapsed ? '展开菜单' : '收起菜单';
      btn.title = this._meetMenuCollapsed ? '展开会议菜单' : '收起菜单，画面铺满';
      btn.setAttribute('aria-expanded', this._meetMenuCollapsed ? 'false' : 'true');
    }
    this._syncMeetFocus();
  };


  /** 会议进行中且菜单收起时，隐藏整列列表栏，让舞台铺满 rail 以外的全部宽度 */
  prototype._syncMeetFocus = function () {
    const focus = Boolean(this.meetingActive && this._meetMenuCollapsed && this.activeNav === 'meet');
    this.dom.appShell?.classList.toggle('meet-focus', focus);
  };


  prototype._leaveMeeting = async function () {
    if (!this.meetingActive) return;
    // 自己正在共享时离会：先停掉屏幕流。_stopScreenShare 已内含 share-stop 广播，
    // 不要再单独广播，避免重复；await 保证停流/广播在 leave 之前完成。
    if (this.sharing || this.sharerId === this.id) await this._stopScreenShare();
    this.sharing = false;
    this.sharerId = null;
    this._setToolText(this.dom.shareBtn, '共享屏幕');
    this.dom.shareBtn.classList.remove('on');
    this.dom.meetStage.classList.remove('sharing');
    this.board?.close();
    this.board = null;
    this.dom.boardPanel.classList.add('hidden');
    this._setToolText(this.dom.boardBtn, '白板');
    this.dom.boardBtn.classList.remove('on');
    this.files?.dispose();
    this.files = null;
    this._clearFileIncoming();
    this.dom.filePanel.classList.add('hidden');
    this._setToolText(this.dom.fileBtn, '传文件');
    this.dom.fileBtn.classList.remove('on');
    if (this._desktopPipOpen) {
      window.desktopFloat?.close();
      this._desktopPipOpen = false;
    }
    if (this.pipWindow) {
      try { this.pipWindow.close(); } catch { /* 忽略 */ }
      this.pipWindow = null;
    }
    clearInterval(this._pipStreamUpdater);
    const inPagePip = document.getElementById('inPagePip');
    if (inPagePip) inPagePip.classList.add('hidden');
    this._setToolText(this.dom.pipBtn, '悬浮窗');
    const leftRoom = this.meeting?.roomId;
    // 离会时若仍在录制：flush + 等待上传完成，再释放会议媒体，避免空文件
    await this._stopMeetingRecord();
    this.meeting?.leave();
    this._stopMeetingFrameWatch();
    for (const entry of this._meetTiles.values()) {
      entry.active = false;
      if (entry.frameCb !== null && typeof entry.video.cancelVideoFrameCallback === 'function') {
        try { entry.video.cancelVideoFrameCallback(entry.frameCb); } catch { /* ignore */ }
      }
    }
    this._meetTiles.clear();
    this._meetAudioKey = '';
    if (this.dom.meetMixAudio) this.dom.meetMixAudio.srcObject = null;
    this.meetingActive = false;
    this._setMeetMenuCollapsed(false);
    // 通知服务层：最后一人离会时写会议结束时间（服务端幂等判定）
    if (leftRoom) this.sendQuiet({ type: 'meeting-end', roomId: leftRoom });
    this.dom.meetJoinBtn.disabled = false;
    this.dom.meetLeaveBtn.classList.add('hidden');
    this.dom.meetStage.classList.add('hidden');
    // P41：离会后恢复会议入口（从应用中心进入的仍是主区域卡片）
    if (this.activeNav === 'meet' || this.activeApp === 'meet') {
      this.dom.viewMeet.classList.remove('hidden');
      this.dom.meetEmpty.classList.add('hidden');
    } else if (this.activeNav === 'meet') {
      this.dom.meetEmpty.classList.remove('hidden');
    }
    this.dom.meetHint.textContent = '快速会议自动生成会议号；同一会议号即可互见。';
    this.setStatus('idle');
    this._releaseWakeLock();
    this._syncMobileMain();
  };


  prototype._onMeetingEvent = function (event) {
    switch (event.kind) {
      case 'error': this.showToast(event.message, 5000); break;
      case 'warn': this.showToast(event.message, 4000); break;
      case 'info': this.showToast(event.message, 3000); break;
      case 'peer-joined': this.showToast(`${event.name || event.id} 加入了会议`); break;
      case 'peer-left': this.showToast(`成员 ${event.id} 离开了会议`);
        // 共享者异常离会（未发 share-stop）：清掉共享状态与共享 tile
        if (this.sharerId === event.id) {
          this.sharerId = null;
          this._renderMeeting();
        }
        break;
      case 'mode-changed':
        this.meeting?.setMode(event.mode);
        this.dom.meetModeLabel.textContent = event.mode === 'sfu' ? 'SFU 中转' : 'P2P Mesh';
        this.showToast(`会议已切换到 ${event.mode === 'sfu' ? 'SFU 中转' : 'P2P Mesh'} 模式`, 4000);
        break;
      case 'peer-failed': this.showToast(`与 ${event.id} 的连接失败，可尝试切换会议模式`, 5000); break;
      case 'screen-share-stopped':
        // 用户点浏览器"停止共享"或轨道意外结束：同步 UI 并通知对端
        this._stopScreenShare();
        break;
      case 'signal': {
        const data = event.data;
        if (typeof data?.kind === 'string' && (data.kind === 'share-start' || data.kind === 'share-stop')) {
          // Mesh 模式：MeetingSession.onMessage 消费 room-signal 后以 signal 事件转发到这里
          this._onShareSignal(event.from, data);
        } else if (typeof data?.kind === 'string' && data.kind.startsWith('wb-') && this.board) {
          this.board.onMessage(event.from, data);
        } else if (typeof data?.kind === 'string' && data.kind.startsWith('ft-') && this.files) {
          this.files.onMessage(event.from, data);
        }
        break;
      }
      default: break;
    }
  };


  /** 从当前会议画面抓一帧，供 Electron 悬浮窗展示 */
  prototype._captureMeetingFrame = function () {
    const pick = () => {
      const remoteTiles = [...this.dom.meetGrid.querySelectorAll('.meet-tile:not(.tile-local) video')];
      for (const video of remoteTiles) if (video.videoWidth > 0) return video;
      const share = this.dom.meetGrid.querySelector('#meetShareVideo');
      if (share && share.videoWidth > 0) return share;
      const local = this.dom.meetGrid.querySelector('#meetLocalVideo');
      return local && local.videoWidth > 0 ? local : null;
    };
    const video = pick();
    if (!video) return null;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 360;
      canvas.height = 203;
      canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/jpeg', 0.7);
    } catch {
      return null;
    }
  };


  /** 悬浮窗：Chrome/Edge 用 Document PiP 弹系统级置顶小窗，其余降级为页面内固定小窗 */
  prototype._togglePip = async function () {
    if (!this.meetingActive) return;
    // Electron 桌面壳：启用真·系统级置顶窗口，画面用首帧快照通过 IPC 传入
    if (window.desktopFloat) {
      if (this._desktopPipOpen) {
        window.desktopFloat.close();
        this._desktopPipOpen = false;
        this._setToolText(this.dom.pipBtn, '悬浮窗');
      } else {
        const frame = this._captureMeetingFrame();
        window.desktopFloat.open(frame, { roomId: this.meeting.roomId, id: this.id });
        this._desktopPipOpen = true;
        this._setToolText(this.dom.pipBtn, '关闭悬浮窗');
        // 每秒刷新画面快照
        this._pipStreamUpdater = setInterval(() => {
          window.desktopFloat.open(this._captureMeetingFrame(), { roomId: this.meeting.roomId });
        }, 1000);
      }
      return;
    }
    if (this.pipWindow) {
      try { await this.pipWindow.close(); } catch { /* 忽略 */ }
      this.pipWindow = null;
      clearInterval(this._pipStreamUpdater);
      this._setToolText(this.dom.pipBtn, '悬浮窗');
      return;
    }
    const existingPip = document.getElementById('inPagePip');
    if (existingPip && !existingPip.classList.contains('hidden')) {
      existingPip.classList.add('hidden');
      existingPip.querySelector('video').srcObject = null;
      this._setToolText(this.dom.pipBtn, '悬浮窗');
      return;
    }
    // 优先使用 Document Picture-in-Picture（真正的系统级置顶）
    const docPip = window.documentPictureInPicture;
    if (docPip && typeof docPip.requestWindow === 'function') {
      try {
        const pip = await docPip.requestWindow({ width: 360, height: 260 });
        this.pipWindow = pip;
        pip.document.body.innerHTML = `
          <style>
            body { margin: 0; background: #10131c; color: #fff; font-family: system-ui, sans-serif; height: 100vh; display: flex; flex-direction: column; }
            .pip-video { flex: 1; width: 100%; object-fit: cover; background: #000; }
            .pip-bar { display: flex; gap: 6px; padding: 8px; justify-content: center; }
            .pip-bar button { flex: 1; padding: 7px 4px; border: 0; border-radius: 7px; font-size: 12px; cursor: pointer; background: #313a52; color: #fff; }
            .pip-bar button.danger { background: #dc2626; }
          </style>
          <video class="pip-video" autoplay playsinline></video>
          <div class="pip-bar">
            <button id="pMic">静音</button><button id="pCam">关摄像头</button><button id="pLeave" class="danger">离开</button>
          </div>`;
        pip.document.getElementById('pMic').onclick = () => {
          const on = this.meeting?.toggleMic();
          if (on !== null && on !== undefined) {
            pip.document.getElementById('pMic').textContent = on ? '静音' : '取消静音';
            this._renderMeeting();
          }
        };
        pip.document.getElementById('pCam').onclick = async () => {
          const on = await this.meeting?.toggleCamera();
          if (on !== null && on !== undefined) {
            pip.document.getElementById('pCam').textContent = on ? '关摄像头' : '开摄像头';
            this._renderMeeting();
          }
        };
        pip.document.getElementById('pLeave').onclick = () => {
          this._leaveMeeting();
          pip.close();
        };
        // 把当前第一个远端视频流放进小窗（画面跟随主演讲者）
        const updatePipStream = () => {
          const video = pip.document.querySelector('.pip-video');
          if (!video) return;
          const streams = this.meeting?.remoteStreams() ?? [];
          const withVideo = streams.find((s) => s.hasVideo) ?? streams[0];
          const stream = withVideo?.stream ?? this.meeting?.screenStream ?? this.meeting?.localStream;
          if (stream && video.srcObject !== stream) video.srcObject = stream;
        };
        updatePipStream();
        this._pipStreamUpdater = setInterval(updatePipStream, 1000);
        pip.addEventListener('pagehide', () => {
          clearInterval(this._pipStreamUpdater);
          this.pipWindow = null;
          this._setToolText(this.dom.pipBtn, '悬浮窗');
        });
        this._setToolText(this.dom.pipBtn, '关闭悬浮窗');
        return;
      } catch (err) {
        console.warn('[PiP] Document PiP 不可用，降级为页内悬浮窗', err);
      }
    }
    // 降级：页面内固定小窗（切后台时浏览器仍可能冻结，但同屏多任务时可用）
    let panel = document.getElementById('inPagePip');
    if (!panel) {
      panel = document.createElement('div');
      panel.id = 'inPagePip';
      panel.className = 'inpage-pip';
      panel.innerHTML = `<video autoplay playsinline muted></video>
        <button id="inPagePipClose" class="pip-close" type="button">×</button>`;
      document.body.appendChild(panel);
      panel.querySelector('#inPagePipClose').onclick = () => this._togglePip();
    }
    const streams = this.meeting?.remoteStreams() ?? [];
    panel.querySelector('video').srcObject = streams[0]?.stream ?? this.meeting?.localStream;
    panel.classList.remove('hidden');
    this._setToolText(this.dom.pipBtn, '关闭悬浮窗');
  };


  prototype._toggleFilePanel = function (show = null) {
    if (!this.meetingActive) return;
    const next = show === null ? this.dom.filePanel.classList.contains('hidden') : show;
    this.dom.filePanel.classList.toggle('hidden', !next);
    this._setToolText(this.dom.fileBtn, next ? '关闭文件' : '传文件');
    this.dom.fileBtn.classList.toggle('on', next);
    // 更新目标下拉列表（房间内其他成员）
    if (next) {
      const peers = this.meeting.remoteStreams();
      this.dom.fileTarget.innerHTML = '<option value="">所有人</option>'
        + peers.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name || p.id)}</option>`).join('');
    }
  };


  prototype._onFileEvent = function (event) {
    switch (event.kind) {
      case 'pending-add':
        this.showToast(`已选择文件「${event.name}」，点击「发送」后开始传输`, 4000);
        break;
      case 'incoming-offer':
        this.showToast(`${event.from} 发送文件「${event.name}」(${Math.ceil(event.size / 1024)} KB)`, 8000);
        this._showFileIncoming(event);
        break;
      case 'recv-done':
        this._clearFileIncoming();
        this.showToast(`已接收文件：${event.name}`, 4000);
        break;
      case 'send-done': this.showToast(`文件已发送：${event.name}`, 3000); break;
      case 'send-rejected': this.showToast('对方拒绝了文件传输'); break;
      case 'canceled': this._clearFileIncoming(); break;
      case 'error': this.showToast(event.message, 5000); break;
      default: break;
    }
  };


  /**
   * 收到 ft-offer 时，在页面上常驻显示一个固定位置的接收卡片。
   * 即使 #filePanel 隐藏，接收方也能看到并点击 [data-accept] 接受文件。
   * 注意：卡片容器在 DOM 中位于 #filePanel 之前，因此 [data-accept] first()
   * 命中的是这个常驻卡片，不会与面板内（隐藏）的接收行冲突。
   */
  prototype._showFileIncoming = function (event) {
    const box = this.dom.fileIncoming;
    if (!box || !this.files || !this.meetingActive) return;
    const card = document.createElement('div');
    card.className = 'file-incoming-card';
    card.innerHTML = `
      <div class="file-incoming-info">
        <span class="file-incoming-name">📄 ${escapeHtml(event.name)}</span>
        <span class="file-incoming-meta">${Math.ceil(event.size / 1024)} KB · 来自 ${escapeHtml(event.from)}</span>
      </div>
      <div class="file-incoming-actions">
        <button class="btn btn-primary" data-accept="${escapeHtml(event.id)}" type="button">接收</button>
        <button class="btn btn-ghost" data-reject="${escapeHtml(event.id)}" type="button">拒绝</button>
      </div>`;
    card.querySelector('[data-accept]').addEventListener('click', () => {
      this.files?.accept(event.id);
      this._clearFileIncoming();
      this._toggleFilePanel(true);
    });
    card.querySelector('[data-reject]').addEventListener('click', () => {
      this.files?.reject(event.id);
      this._clearFileIncoming();
    });
    box.appendChild(card);
    box.classList.remove('hidden');
  };


  prototype._clearFileIncoming = function () {
    const box = this.dom.fileIncoming;
    if (!box) return;
    box.innerHTML = '';
    box.classList.add('hidden');
  };


  prototype._renderFiles = function () {
    if (!this.files || !this.meetingActive) return;
    const rows = [];
    // 待发送：用户已选文件但尚未确认，显示「发送」按钮
    for (const [id, task] of this.files.pending) {
      rows.push(`<div class="file-row"><span class="file-name">… ${escapeHtml(task.name)}（待发送）</span>
        <button class="btn btn-primary" data-send="${escapeHtml(id)}" type="button">发送</button>
        <button class="btn btn-ghost" data-cancel="${escapeHtml(id)}" type="button">取消</button></div>`);
    }
    for (const [id, task] of this.files.sending) {
      const pct = Math.round((task.index / task.chunks) * 100);
      rows.push(`<div class="file-row"><span class="file-name">↑ ${escapeHtml(task.name)}</span>
        <span class="file-bar"><span style="width:${pct}%"></span></span><span>${pct}%</span>
        <button class="btn btn-ghost" data-cancel="${escapeHtml(id)}" type="button">取消</button></div>`);
    }
    for (const [id, task] of this.files.receiving) {
      const pct = Math.round((task.received / task.chunks) * 100);
      rows.push(`<div class="file-row"><span class="file-name">↓ ${escapeHtml(task.name)}</span>
        <span class="file-bar"><span style="width:${pct}%"></span></span><span>${pct}%</span>
        <button class="btn btn-ghost" data-accept="${escapeHtml(id)}" type="button">接收</button>
        <button class="btn btn-ghost" data-cancel="${escapeHtml(id)}" type="button">取消</button></div>`);
    }
    this.dom.fileList.innerHTML = rows.join('') || '<span class="empty">暂无传输任务</span>';
    for (const btn of this.dom.fileList.querySelectorAll('[data-send]')) {
      btn.addEventListener('click', () => this.files.sendPending(btn.dataset.send));
    }
    for (const btn of this.dom.fileList.querySelectorAll('[data-accept]')) {
      btn.addEventListener('click', () => this.files.accept(btn.dataset.accept));
    }
    for (const btn of this.dom.fileList.querySelectorAll('[data-cancel]')) {
      btn.addEventListener('click', () => this.files.cancel(btn.dataset.cancel));
    }
  };


  prototype._toggleBoard = function (show = null) {
    if (!this.meetingActive) return;
    const next = show === null ? this.dom.boardPanel.classList.contains('hidden') : show;
    this.dom.boardPanel.classList.toggle('hidden', !next);
    this._setToolText(this.dom.boardBtn, next ? '关闭白板' : '白板');
    this.dom.boardBtn.classList.toggle('on', next);
    if (next) {
      if (!this.board) {
        this.board = new Whiteboard({
          send: (payload) => this.send(payload),
          onChange: () => {},
        });
        this.board.open(this.dom.boardCanvas);
      }
      // 面板从 hidden 变为可见后，canvas 才有正确的尺寸
      requestAnimationFrame(() => {
        this.board?._resize();
        this.board?.sync();
      });
    }
  };


  /** 会议群聊抽屉开关（会议舞台右侧）；打开时加载会议历史并通知 ChatUI */
  prototype._toggleChat = function (show) {
    const panel = document.getElementById('chatPanel');
    if (!panel) return;
    panel.classList.toggle('hidden', !show);
    this.dom.chatBtn?.classList.toggle('on', show);
    if (show) {
      this.chat?.setMyUserId(this.authUser?.id);
      this.chat?.onRoomJoined();
      const title = document.getElementById('meetChatTitle');
      if (title) title.textContent = `会议聊天 · ${this.meeting?.roomId || ''}`;
    }
  };


  /**
   * 共享信令唯一入口：Mesh 走 _onMeetingEvent 的 signal 分支，SFU 走 onMessage
   * 的 room-signal 分支，统一在这里处理并用 sharerId 做幂等去重。
   */
  prototype._onShareSignal = function (from, data) {
    if (!this.meetingActive) return;
    const sharerId = data?.sharerId || from;
    if (!sharerId) return;
    if (data.kind === 'share-start') {
      if (this.sharerId === sharerId) return;
      this.sharerId = sharerId;
      this._renderMeeting();
    } else if (data.kind === 'share-stop') {
      // 只清匹配的共享者，避免误伤后来开始共享的其他人
      if (this.sharerId !== sharerId) return;
      this.sharerId = null;
      this._renderMeeting();
    }
  };


  /** 广播"我开始共享"（不带 to，房间内全员） */
  prototype._broadcastShareStart = function () {
    this.send({ type: 'room-signal', data: { kind: 'share-start', sharerId: this.id, name: this.id } });
  };


  /** 广播"我停止共享" */
  prototype._broadcastShareStop = function () {
    this.send({ type: 'room-signal', data: { kind: 'share-stop', sharerId: this.id } });
  };


  /** 停止共享的统一入口：停轨 + 清状态 + 通知对端（重复调用安全） */
  prototype._stopScreenShare = async function () {
    if (!this.meeting) return;
    await this.meeting.stopScreenShare();
    if (this.sharing || this.sharerId === this.id) {
      this.sharing = false;
      this.sharerId = null;
      this._broadcastShareStop();
      this._renderMeeting();
    }
  };


  /** P9：会议底部工具栏显隐 */
  prototype._toggleMeetTools = function (show) {
    const stage = this.dom.meetStage;
    if (!stage) return;
    const next = show === undefined ? stage.classList.contains('tools-hidden') : show;
    stage.classList.toggle('tools-hidden', !next);
    const toggleBtn = document.getElementById('meetToolsToggle');
    const showBtn = document.getElementById('meetToolsShow');
    if (showBtn) showBtn.classList.toggle('hidden', next);
    if (toggleBtn) {
      const span = toggleBtn.querySelector('span:not(.tool-icon)');
      if (span) span.textContent = next ? '收起' : '工具';
    }
  };


  /** 会议舞台全屏切换 */
  prototype._toggleFullscreen = function () {
    const stage = this.dom.meetStage;
    if (!stage) return;
    if (!document.fullscreenElement) {
      stage.requestFullscreen?.().catch(() => this.showToast('浏览器不支持全屏'));
    } else {
      document.exitFullscreen?.();
    }
  };


  /** 切换布局：宫格 ↔ 演讲者 */
  prototype._toggleLayout = function () {
    this.meetingLayout = this.meetingLayout === 'speaker' ? 'grid' : 'speaker';
    this._updateLayoutBtn();
    this._renderMeeting();
  };


  prototype._updateLayoutBtn = function () {
    if (!this.dom.meetLayoutBtn) return;
    this._setToolText(this.dom.meetLayoutBtn, this.meetingLayout === 'speaker' ? '宫格' : '演讲者');
    this.dom.meetLayoutBtn.classList.toggle('on', this.meetingLayout === 'speaker');
  };


  /** P9：同步"成员"按钮的显示文案/状态（共享时默认隐藏成员，可点此显示） */
  prototype._syncMembersBtn = function () {
    if (!this.dom.meetMembersBtn) return;
    this.dom.meetMembersBtn.classList.toggle('on', Boolean(this.membersHidden));
    this._setToolText(this.dom.meetMembersBtn, this.membersHidden ? '显示成员' : '成员');
  };


  /** 会议录制：画布合成真实会议画面 + 混合音频，空文件不再落库 */
  prototype._toggleMeetingRecord = async function () {
    if (this._meetRecorder) {
      await this._stopMeetingRecord();
      return;
    }
    if (!this.meetingActive) { this.showToast('请先加入会议'); return; }
    try {
      if (typeof MediaRecorder === 'undefined') {
        this.showToast('当前浏览器不支持录制');
        return;
      }
      const remoteStreams = this.meeting.remoteStreams?.() || [];
      const hasPicture = [...(this.dom.meetGrid?.querySelectorAll('video') || [])]
        .some((v) => v.videoWidth > 0)
        || Boolean(this.meeting.localStream?.getVideoTracks().length);
      const audioTracks = [
        ...(this.meeting.localStream?.getAudioTracks() || []),
        ...remoteStreams.flatMap((p) => p.stream?.getAudioTracks() || []),
      ].filter((t) => t.readyState === 'live');
      if (!hasPicture && !audioTracks.length) {
        this.showToast('当前会议没有可录制的画面或声音，请先开摄像头/麦克风', 4000);
        return;
      }

      const canvas = document.createElement('canvas');
      canvas.width = 1280; canvas.height = 720;
      const ctx = canvas.getContext('2d');
      this._meetRecordingActive = true;
      const draw = () => {
        if (!this._meetRecordingActive) return;
        const W = canvas.width, H = canvas.height;
        ctx.fillStyle = '#080b0f'; ctx.fillRect(0, 0, W, H);
        const shareVideo = this.dom.meetGrid?.querySelector('#meetShareVideo');
        const spotVideo = this.dom.meetGrid?.querySelector('.meet-tile.spotlight video');
        const localVideo = this.dom.meetGrid?.querySelector('#meetLocalVideo');
        const mainVideo = (shareVideo?.videoWidth ? shareVideo : null)
          || (spotVideo?.videoWidth ? spotVideo : null)
          || (localVideo?.videoWidth ? localVideo : null);
        if (mainVideo) {
          try { ctx.drawImage(mainVideo, 0, 0, W, H); } catch { /* 换轨瞬间忽略 */ }
        } else {
          ctx.fillStyle = '#5c7292'; ctx.font = '28px sans-serif';
          ctx.fillText(`会议 ${this.meeting?.roomId || ''} · 语音录制`, 40, 80);
        }
        ctx.fillStyle = 'rgba(8,11,15,.72)'; ctx.fillRect(0, 0, W, 52);
        ctx.fillStyle = '#ff5f5f'; ctx.beginPath(); ctx.arc(34, 26, 8, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#e9eef3'; ctx.font = '22px sans-serif';
        const sec = Math.floor((Date.now() - (this._meetRecStartedAt || Date.now())) / 1000);
        ctx.fillText(`会议 ${this.meeting?.roomId || ''} · 录制中 ${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`, 54, 34);
      };

      const canvasStream = canvas.captureStream(15);
      // 用 Web Audio 混合多方音频，避免 MediaStream 多音频轨在播放器里只播第一路
      if (audioTracks.length) {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (Ctx) {
          try {
            this._meetAudioCtx = this._meetAudioCtx || new Ctx();
            if (this._meetAudioCtx.state === 'suspended') this._meetAudioCtx.resume().catch(() => {});
            const dest = this._meetAudioCtx.createMediaStreamDestination();
            for (const track of audioTracks) {
              this._meetAudioCtx.createMediaStreamSource(new MediaStream([track])).connect(dest);
            }
            dest.stream.getAudioTracks().forEach((t) => canvasStream.addTrack(t));
            this._meetAudioDest = dest;
          } catch (err) {
            console.warn('[会议录制] 音频混流失败，继续录制画面', err);
          }
        }
      }
      const mimeCandidates = [
        'video/webm;codecs=vp8,opus', 'video/webm;codecs=vp8',
        'video/webm', 'video/mp4',
      ];
      const mime = mimeCandidates.find((m) => MediaRecorder.isTypeSupported?.(m)) || '';
      const rec = new MediaRecorder(canvasStream, mime ? { mimeType: mime } : undefined);
      const chunks = [];
      const recRoomId = this.meeting?.roomId || '';
      const recStartedAt = Date.now();
      rec.ondataavailable = (e) => { if (e.data?.size) chunks.push(e.data); };
      rec.onstop = async () => {
        this._meetRecordingActive = false;
        clearInterval(this._meetDrawTimer);
        this._meetDrawTimer = null;
        this._meetRecorder = null;
        try { this._meetAudioDest = null; } catch { /* ignore */ }
        this.dom.meetRecordBtn.classList.remove('on', 'recording');
        this._setToolText(this.dom.meetRecordBtn, '录制');
        const blob = new Blob(chunks, { type: mime || 'video/webm' });
        if (blob.size < 1024) {
          this.showToast('录制时间过短，未生成有效文件', 4000);
          return;
        }
        await this._uploadRecording(blob, 'meeting', { roomId: recRoomId }, 'meeting-video', recStartedAt, mime);
        await window.SettingsPanel?.refreshRecords?.();
      };
      // 先画首帧再 captureStream，确保第一帧不是空白
      draw();
      this._meetDrawTimer = setInterval(draw, 66);
      this._meetRecorder = rec;
      this._meetRecRoomId = recRoomId;
      this._meetRecStartedAt = recStartedAt;
      rec.start(250);
      this.dom.meetRecordBtn.classList.add('on', 'recording');
      this._setToolText(this.dom.meetRecordBtn, '停止录制');
      this.showToast('开始录制会议');
    } catch (err) {
      this._meetRecordingActive = false;
      this.showToast('无法开始录制：' + err.message);
    }
  };


  /** 停止会议录制：flush 最后一段并等待落库完成 */
  prototype._stopMeetingRecord = async function () {
    const rec = this._meetRecorder;
    if (!rec) return;
    try { rec.requestData?.(); } catch { /* ignore */ }
    this._meetRecorder = null;
    await new Promise((resolve) => {
      const original = rec.onstop;
      rec.onstop = async (...args) => {
        try { await original?.(...args); } finally { resolve(); }
      };
      try { rec.stop(); } catch { resolve(); }
    });
  };


  /** 上传录音/录像文件；校验有效性并把 MIME 告诉服务端，避免 mp4 被存成 webm */
  prototype._uploadRecording = async function (blob, scope, meta, kind, startedAt, mimeType) {
    if (!blob || blob.size < 1024) {
      this.showToast('录制内容为空，未保存文件', 4000);
      return false;
    }
    try {
      const start = startedAt || this._meetRecStartedAt || Date.now();
      const durationSec = Math.max(1, Math.round((Date.now() - start) / 1000));
      const q = new URLSearchParams({ scope, kind, startedAt: String(start), durationSec: String(durationSec) });
      if (meta.peerId) q.set('peerId', String(meta.peerId));
      if (meta.roomId) q.set('roomId', String(meta.roomId));
      if (mimeType || blob.type) q.set('mime', mimeType || blob.type);
      const res = await fetch(`/api/records/upload?${q}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: blob,
      });
      if (!res.ok) {
        const detail = await res.json().catch(() => ({}));
        throw new Error(detail.message || '上传失败');
      }
      this.showToast('录制已保存到录音录像记录');
      return true;
    } catch (err) {
      this.showToast(err.message || '录制保存失败', 4000);
      return false;
    }
  };


  /** 增量创建会议 tile：video 元素一旦创建就不再销毁，只换 srcObject */
  prototype._ensureMeetTile = function (key, { local = false, share = false } = {}) {
    let entry = this._meetTiles.get(key);
    if (entry) return entry;
    const tile = document.createElement('div');
    tile.className = `meet-tile${local ? ' tile-local' : ''}${share ? ' tile-share' : ''}`;
    tile.dataset.focus = key;
    if (!local && !share) tile.dataset.peer = key;
    tile.title = '点击放大';
    tile.innerHTML = '<video autoplay playsinline muted></video>'
      + '<span class="tile-name"></span>'
      + '<span class="tile-off hidden"></span>'
      + '<span class="tile-sharing-hint hidden">正在共享屏幕</span>';
    const video = tile.querySelector('video');
    video.id = local ? 'meetLocalVideo' : share ? 'meetShareVideo' : `meetVideo-${key}`;
    entry = {
      key, tile, video,
      nameEl: tile.querySelector('.tile-name'),
      offEl: tile.querySelector('.tile-off'),
      hintEl: tile.querySelector('.tile-sharing-hint'),
      stream: null, trackId: null, frameAt: performance.now(), misses: 0,
      active: true, frameCb: null,
    };
    tile.addEventListener('click', (e) => {
      if (e.target.closest('.tile-name') || share) return;
      this.spotlightId = this.spotlightId === key ? null : key;
      if (this.meetingLayout !== 'speaker') {
        this.meetingLayout = 'speaker';
        this._updateLayoutBtn();
      }
      this._renderMeeting();
    });
    // 帧活性检测：视频元素复用后回调持续有效，切后台/换轨都能自愈
    if (typeof video.requestVideoFrameCallback === 'function') {
      const loop = () => {
        if (!entry.active) return;
        entry.frameAt = performance.now();
        entry.misses = 0;
        entry.frameCb = video.requestVideoFrameCallback(loop);
      };
      entry.frameCb = video.requestVideoFrameCallback(loop);
    }
    this._meetTiles.set(key, entry);
    return entry;
  };


  prototype._attachMeetVideo = function (entry, stream) {
    const track = stream?.getVideoTracks().find((t) => t.readyState === 'live') || stream?.getVideoTracks()[0];
    if (!track) {
      if (entry.video.srcObject) {
        entry.video.srcObject = null;
        entry.trackId = null;
      }
      return;
    }
    if (entry.trackId !== track.id || entry.video.srcObject !== stream) {
      entry.video.srcObject = stream;
      entry.trackId = track.id;
      entry.frameAt = performance.now();
      entry.misses = 0;
      const p = entry.video.play();
      if (p?.catch) p.catch(() => {});
    }
  };


  prototype._updateMeetAudio = function (remoteStreams) {
    const audio = this.dom.meetMixAudio;
    if (!audio) return;
    const tracks = remoteStreams
      .flatMap((p) => p.stream?.getAudioTracks() || [])
      .filter((t) => t.readyState === 'live');
    const key = tracks.map((t) => t.id).join(',');
    if (key === this._meetAudioKey) return;
    this._meetAudioKey = key;
    if (!tracks.length) {
      audio.srcObject = null;
      return;
    }
    audio.srcObject = new MediaStream(tracks);
    const p = audio.play();
    if (p?.catch) p.catch(() => {});
  };


  prototype._startMeetingFrameWatch = function () {
    this._stopMeetingFrameWatch();
    this._meetFrameTimer = setInterval(() => this._checkMeetingFrames(), 2000);
  };


  prototype._stopMeetingFrameWatch = function () {
    if (this._meetFrameTimer) clearInterval(this._meetFrameTimer);
    this._meetFrameTimer = null;
  };


  /** 检测远端视频是否停止出帧，分级恢复：play → requestFrame → replaceTrack 同轨刷新 */
  prototype._checkMeetingFrames = function () {
    if (!this.meetingActive || document.hidden) return;
    for (const entry of this._meetTiles.values()) {
      if (!entry.tile.isConnected || !entry.video.srcObject || !entry.trackId) continue;
      const track = entry.video.srcObject.getVideoTracks().find((t) => t.id === entry.trackId);
      if (!track || track.readyState !== 'live' || !track.enabled) continue;
      if (performance.now() - entry.frameAt < 2500) continue;
      entry.misses += 1;
      try {
        const p = entry.video.play();
        if (p?.catch) p.catch(() => {});
        track.requestFrame?.();
      } catch { /* 忽略浏览器差异 */ }
      if (entry.misses === 2 && typeof this.meeting?.refreshTrack === 'function') {
        Promise.resolve(this.meeting.refreshTrack(track)).catch(() => {});
      }
    }
  };


  prototype._renderMeeting = function () {
    if (!this.meetingActive || !this.meeting) return;
    const streams = this.meeting.remoteStreams();
    this.dom.meetCount.textContent = `${streams.length + 1} 人`;
    const localStream = this.meeting.localStream;
    const hasVideo = Boolean(localStream?.getVideoTracks().length);
    const camOn = hasVideo && this.meeting.videoEnabled !== false;
    this._setToolText(this.dom.meetCamBtn, camOn ? '关闭摄像头' : '开启摄像头');
    this.dom.meetCamBtn.classList.toggle('on', !camOn);
    this.dom.meetCamBtn.querySelector('.tool-off-mark')?.classList.toggle('visible', !camOn);
    const micMuted = localStream?.getAudioTracks()[0]?.enabled === false;
    this._setToolText(this.dom.meetMicBtn, micMuted ? '取消静音' : '静音');
    this.dom.meetMicBtn.classList.toggle('on', micMuted);
    this.dom.meetMicBtn.querySelector('.tool-off-mark')?.classList.toggle('visible', micMuted);
    this.dom.meetMicBtn.classList.toggle('is-muted', micMuted);

    const sharerId = this.sharerId;
    const isSelfSharing = Boolean(sharerId) && sharerId === this.id;
    const isRemoteSharing = Boolean(sharerId) && !isSelfSharing;
    if (Boolean(sharerId) !== Boolean(this._lastSharerId)) {
      this.membersHidden = Boolean(sharerId);
      this._lastSharerId = sharerId || null;
      this._syncMembersBtn?.();
    }
    this.dom.meetStage.classList.toggle('sharing', Boolean(sharerId));
    const layout = this.meetingLayout === 'speaker' ? 'speaker' : 'grid';
    this.dom.meetGrid.classList.toggle('layout-speaker', layout === 'speaker');
    this.dom.meetGrid.classList.toggle('layout-grid', layout === 'grid');
    this.dom.meetStage.classList.toggle('members-hidden', Boolean(this.membersHidden));

    // 共享画面 tile（复用，不重建）
    let shareEntry = null;
    if (sharerId) {
      shareEntry = this._ensureMeetTile('share', { share: true });
      shareEntry.tile.dataset.sharer = sharerId;
      shareEntry.nameEl.textContent = isSelfSharing ? '我正在共享屏幕' : `${sharerId} 正在共享屏幕`;
      let shareStream = null;
      if (isSelfSharing) {
        shareStream = this.meeting.screenStream;
      } else {
        if (this.meeting.mode === 'sfu' && typeof this.meeting.getScreenStream === 'function') {
          shareStream = this.meeting.getScreenStream(sharerId);
        }
        if (!shareStream) {
          const peer = streams.find((s) => s.id === sharerId);
          const tracks = peer?.stream?.getVideoTracks() ?? [];
          const latest = tracks[tracks.length - 1];
          if (latest) shareStream = new MediaStream([latest]);
        }
      }
      this._attachMeetVideo(shareEntry, shareStream);
    }

    // 本地 tile
    const localEntry = this._ensureMeetTile('local', { local: true });
    localEntry.nameEl.textContent = `我（${this.id}）`;
    localEntry.tile.classList.toggle('cam-off', !camOn);
    localEntry.offEl.classList.toggle('hidden', camOn);
    localEntry.offEl.textContent = '摄像头已关';
    this._attachMeetVideo(localEntry, hasVideo ? localStream : null);

    // 远端 tile
    const peerEntries = [];
    for (const peer of streams) {
      const entry = this._ensureMeetTile(peer.id);
      const sharerTile = isRemoteSharing && peer.id === sharerId;
      entry.nameEl.textContent = peer.name || peer.id;
      entry.tile.classList.toggle('tile-sharing-src', sharerTile);
      entry.hintEl.classList.toggle('hidden', !sharerTile);
      entry.offEl.classList.toggle('hidden', sharerTile || Boolean(peer.hasVideo));
      entry.offEl.textContent = '无画面';
      this._attachMeetVideo(entry, sharerTile ? null : peer.stream);
      peerEntries.push(entry);
    }

    // 清理已离会成员的 tile（含 frame callback）
    const wanted = new Set(['local', ...streams.map((s) => s.id)]);
    if (sharerId) wanted.add('share');
    for (const [key, entry] of [...this._meetTiles]) {
      if (wanted.has(key)) continue;
      entry.active = false;
      if (entry.frameCb !== null && typeof entry.video.cancelVideoFrameCallback === 'function') {
        try { entry.video.cancelVideoFrameCallback(entry.frameCb); } catch { /* ignore */ }
      }
      this._meetTiles.delete(key);
    }

    // 远端音频统一走一个 audio 元素，避免移动端 video 因带音轨被拦截自动播放
    this._updateMeetAudio(streams);

    // 组织 DOM：主画面 + 成员条；移动 DOM 节点不会销毁 video 解码器
    if (!this._meetMemberStrip) this._meetMemberStrip = document.createElement('div');
    const strip = this._meetMemberStrip;
    strip.className = 'member-filmstrip';
    for (const entry of this._meetTiles.values()) entry.tile.classList.remove('spotlight');

    let mainEntry = null;
    let stripEntries = [localEntry, ...peerEntries];
    if (sharerId && shareEntry) {
      mainEntry = shareEntry;
    } else if (layout === 'speaker') {
      const focusKey = this.spotlightId && this._meetTiles.has(this.spotlightId)
        ? this.spotlightId
        : (peerEntries.find((e) => e.trackId)?.key || 'local');
      this.spotlightId = focusKey;
      mainEntry = this._meetTiles.get(focusKey);
      stripEntries = stripEntries.filter((e) => e.key !== focusKey);
      if (mainEntry) mainEntry.tile.classList.add('spotlight');
    }
    strip.replaceChildren(...stripEntries.map((e) => e.tile));
    const children = mainEntry ? [mainEntry.tile, strip] : [strip];
    this.dom.meetGrid.replaceChildren(...children);
  };


  /** 首页专属：多人会议、白板、文件传输与共享控件 */
  prototype._bindMeetTools = function () {
    this.dom.meetTabs?.querySelectorAll('.meet-tab').forEach((b) => {
      b.addEventListener('click', () => {
        const tab = b.dataset.mtab;
        if (tab === 'sched' && this._openMobileMeetPane('meeting-sched', '预定会议', document.getElementById('meetTabSched'))) return;
        if (tab === 'mine' && this._openMobileMeetPane('meeting-mine', '我的会议', document.getElementById('meetTabMine'))) return;
        this._showMeetTab(tab);
      });
    });
    this.dom.meetJoinBtn?.addEventListener('click', () => this._joinMeeting());
    this.dom.meetRoomInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this._joinMeeting();
    });
    this.dom.meetStartBtn?.addEventListener('click', () => this._startNewMeeting());
    this.dom.schedCancel?.addEventListener('click', () => this._showMeetTab('start'));
    this.dom.schedSubmit?.addEventListener('click', () => this._submitSchedule());
    document.getElementById('meetMenuToggle')?.addEventListener('click', () => {
      const view = document.getElementById('viewMeet');
      this._setMeetMenuCollapsed(!view?.classList.contains('menu-collapsed'));
    });
    this.dom.meetLeaveBtn.addEventListener('click', () => this._leaveMeeting());
    this.dom.meetLeaveBtn2.addEventListener('click', () => this._leaveMeeting());
    this.dom.meetMicBtn.addEventListener('click', () => {
      const enabled = this.meeting?.toggleMic();
      if (enabled !== null && enabled !== undefined) this._renderMeeting();
    });
    this.dom.meetCamBtn.addEventListener('click', async () => {
      const enabled = await this.meeting?.toggleCamera();
      if (enabled !== null && enabled !== undefined) this._renderMeeting();
    });
    this.dom.meetFullBtn?.addEventListener('click', () => this._toggleFullscreen());
    this.dom.meetLayoutBtn?.addEventListener('click', () => this._toggleLayout());
    this.dom.meetMembersBtn?.addEventListener('click', () => {
      this.membersHidden = !this.membersHidden;
      this._syncMembersBtn();
      this._renderMeeting();
    });
    this.dom.meetRecordBtn?.addEventListener('click', () => this._toggleMeetingRecord());
    document.getElementById('meetToolsToggle')?.addEventListener('click', () => this._toggleMeetTools(false));
    document.getElementById('meetToolsShow')?.addEventListener('click', () => this._toggleMeetTools(true));
    this.dom.pipBtn.addEventListener('click', () => this._togglePip());
    this.dom.fileBtn.addEventListener('click', () => this._toggleFilePanel());
    this.dom.filePick.addEventListener('click', () => this.dom.fileInput.click());
    this.dom.fileInput.addEventListener('change', () => {
      const file = this.dom.fileInput.files?.[0];
      if (file) this.files?.prepareFile(file, this.dom.fileTarget.value || null);
      this.dom.fileInput.value = '';
    });
    this.dom.boardBtn.addEventListener('click', () => this._toggleBoard());
    this.dom.boardClose.addEventListener('click', () => this._toggleBoard(false));
    document.getElementById('meetChatBtn')?.addEventListener('click', () => {
      const panel = document.getElementById('chatPanel');
      this._toggleChat(panel?.classList.contains('hidden'));
    });
    document.getElementById('chatBtn')?.addEventListener('click', () => this._toggleChat(true));
    document.getElementById('chatClose')?.addEventListener('click', () => this._toggleChat(false));
    this.dom.boardUndo.addEventListener('click', () => this.board?.undo());
    this.dom.boardRedo?.addEventListener('click', () => this.board?.redo());
    this.dom.boardClear.addEventListener('click', () => this.board?.clear());
    this.dom.boardColor.addEventListener('input', () => {
      if (this.board) this.board.color = this.dom.boardColor.value;
    });
    this.dom.boardWidth.addEventListener('input', () => {
      if (this.board) this.board.width = Number(this.dom.boardWidth.value);
    });
    this.dom.shareBtn.addEventListener('click', async () => {
      if (!this.meetingActive) return;
      if (this.sharing) {
        await this._stopScreenShare();
      } else {
        const ok = await this.meeting.startScreenShare();
        if (ok) {
          this.sharing = true;
          this.sharerId = this.id;
          this._setToolText(this.dom.shareBtn, '停止共享');
          this.dom.shareBtn.classList.add('on');
          this._broadcastShareStart();
          this._renderMeeting();
        }
      }
    });
  };

})();
