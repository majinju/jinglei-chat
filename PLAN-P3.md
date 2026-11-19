# P3 实施计划：聊天与关系（群聊 + 私聊 + 通讯录 + 好友）

> 目标：会议内群聊（文字/表情/图片/文件）+ 历史持久化；一对一私聊 + 通讯录 + 好友申请-同意制。
> 依据：DESIGN.md 4.2 / 4.2b / 5.1 / 6；用户决策 #4、#12（好友申请-同意制）。
> 方法：TDD RED→GREEN；阶段末 push→服务器重建→真机验收（准则 8.0）。
> 前置：P2 鉴权已上线，所有用户操作带 userId（来自会话，不信客户端自报）。

---

## 任务 1：db 扩展（消息/会话/好友/通讯录查询）

- **文件路径**：`lib/db.js`、`test/db-chat.test.js`（新）
- **要做**：基于第 6 节表结构补充：
  1. `upsertConversation(db, {type, roomId, userA, userB})` → conv_id（room 用 `room:<id>`，dm 用 `dm:<小>:<大>`，规范化去重）；
  2. `appendMessage(db, {convId, senderId, kind, content, meta, clientMid, seq, createdAt})` —— client_mid 去重；
  3. `listMessages(db, convId, {limit, beforeSeq})` —— 按 seq 倒序取最近 N 条再正序返回；
  4. `nextSeq(db, convId)` —— 并发安全取下一个 seq；
  5. 好友：`sendFriendRequest(db, a, b)`（规范化 a<b，记录 requester）、`acceptFriendRequest(db, a, b)`、`blockFriend(db, a, b)`、`listFriends(db, userId)`、`friendStatus(db, a, b)`；
  6. 通讯录分组：`createContactGroup` / `listContactGroups` / `addFriendToGroup`；
  7. `findUsersByQuery(db, q)` —— 按手机/邮箱/姓名模糊搜索（通讯录加好友用）。
- **验证**：RED→GREEN 覆盖会话去重、消息去重与排序、好友申请/同意/拉黑状态机、搜索。

## 任务 2：ChatService（信令层聊天路由）

- **文件路径**：`lib/services/chat.js`（新）、`test/chat.test.js`（新）
- **要做**：
  1. `createChatService({ db, hub })` 维护在线连接映射（userId → socket），在 server 的 WS connection 中登记/注销；
  2. 处理消息类型（在 signaling 之前拦截，或作为 hub 的扩展处理）：
     - 群聊：`chat-send` `{convId(room), kind, content, meta, clientMid}` → 落库 → 广播给房间成员 + 回执 `chat-ack`；`chat-history` `{convId, limit}` → `chat-history-result`；
     - 私聊：`dm-send` `{toUserId, kind, content, clientMid}` → 校验互为好友 → 落库 → 推给对方在线连接（离线留库）+ `dm-ack`；`dm-history` `{peerId, limit}`；
     - 好友：`friend-search` `{q}` → 结果；`friend-request` `{toUserId}` → 写 pending + 推通知；`friend-accept` / `friend-reject` / `friend-block`；`friend-list` → 好友列表；
     - 通讯录：`contact-groups` 相关；
  3. 身份一律取连接的 userId，忽略客户端自报 from；
  4. 未加好友发私聊返回权限错误。
- **验证**：RED→GREEN 用假 socket/hub 覆盖群聊广播、私聊离线落库、好友全流程与权限拒绝。

## 任务 3：server.js 接入 ChatService

- **文件路径**：`server.js`、`test/chat-integration.test.js`（新）
- **要做**：createApp 组装 chatService；WS connection 时以 userId 登记；收到 chat/dm/friend 类型消息先交 chatService.handle，返回 true 则不再进 signaling；断开时注销。确保现有信令/媒体行为不变。
- **验证**：全量 npm test 无回归；集成测试覆盖两个 WS 客户端经 ChatService 收发群聊/私聊消息。

## 任务 4：前端聊天 UI

- **文件路径**：`public/chat.js`（新）、`public/contacts.js`（新）、`public/index.html`、`public/styles.css`、`public/app.js`
- **要做**：
  1. 会议内"聊天"面板：消息气泡（自己/他人区分）、文字输入（Enter 发送/Shift+Enter 换行）、emoji 选择器、图片选择（复用文件分片）、文件按钮复用现有 filetransfer；
  2. 历史加载：进会议按 room 拉最近 100 条；新消息增量追加；clientMid 去重防重；
  3. 通讯录面板：搜索用户 → 加好友 → 待处理申请（同意/拒绝）→ 好友列表（在线状态）→ 私聊/呼叫入口；
  4. 私聊窗口：与好友一对一，消息类型复用群聊；
  5. app.js onMessage 分流 chat/dm/friend 给对应模块；门面不变。
- **验证**：真实 UI 测试（两浏览器上下文）覆盖发消息实时到达 + 刷新历史 + 好友全流程。

## 任务 5：部署 + 真机验收

- push → 服务器重建 → 真机浏览器：两设备/两窗口入会群聊、刷新历史、图片/文件落地、加好友→私聊、离线补推。
- **只有真机全绿才算 P3 完成**（准则 8.0）。

---

## P3 完成标准
- [ ] chat 单测 + 集成测试 + 真实 UI 测试 GREEN，全量无回归；
- [ ] 部署真机完成群聊/私聊/好友全流程验证；
- [ ] 验收结论注明证据来自部署真机。
