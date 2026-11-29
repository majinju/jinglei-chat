# jinglei-chat 设计说明

本文描述当前实现的结构、数据模型、接口与安全边界。目标是让新维护者能在半小时内理解“哪个文件负责什么、数据落在哪、改动会影响谁”。

---

## 1. 总体架构

```
浏览器 / 手机 / Electron
   │  HTTPS（静态资源 + REST）         WSS（信令与聊天）
   ▼                                      ▼
nginx（TLS 终结、反代、UDP 透传） ──► server.js
                                         ├── lib/signaling.js  在线状态 / 1:1 呼叫 / 房间
                                         ├── lib/services/chat.js 聊天与关系（复用同一 WS）
                                         ├── lib/services/api.js  /api/*
                                         ├── lib/services/auth.js 账号与会话
                                         ├── lib/services/mail.js 验证码邮件
                                         ├── lib/sfu.js         mediasoup worker
                                         └── lib/db.js          数据层（SQLite / MySQL）
```

- **1:1 通话**默认 P2P（Mesh）；跨网打洞失败可由 TURN 中继。
- **多人会议**可选 Mesh（浏览器间直连）或 SFU（mediasoup 转发），运行时可切换。
- **信令与聊天共用一条 WebSocket**（`/ws`）：`SignalingHub` 管媒体信令，`ChatService` 管业务消息，服务端按消息类型分流。

## 2. 目录与职责

| 路径 | 职责 |
| --- | --- |
| `server.js` | 创建 HTTP(S)/WS 服务，装配 db、auth、api、chat、sfu、hub；静态资源与版本号注入 |
| `lib/config.js` | `.env` + 环境变量解析，全部默认值集中在此 |
| `lib/db.js` | 建表/迁移/种子，以及所有 SQL 读写函数（约 60 个导出，全部 async） |
| `lib/driver.js` | 驱动层：SQLite（同步）与 MySQL（Promise）二选一，接口在 await 语义下一致 |
| `lib/schema-mysql.js` | MySQL 方言 DDL |
| `lib/signaling.js` | 终端注册、休眠/离线判定、呼叫会话、房间成员与信号转发 |
| `lib/sfu.js` | mediasoup worker/router/transport 生命周期 |
| `lib/services/auth.js` | 注册、登录、会话、找回密码、登录防爆破 |
| `lib/services/api.js` | 全部 REST 路由（白名单字段，不返回凭据） |
| `lib/services/chat.js` | 好友、私聊、群聊、会议状态等 WS 业务消息 |
| `lib/services/mail.js` | SMTP 发信；未配置时开发环境落本地收件箱 |
| `public/` | 无构建步骤的前端；`app.js` 为主控制器 |
| `desktop/` | Electron 主进程、preload、悬浮窗页面 |
| `test/` | 标准测试；`acceptance/` 为部署后的真机验收 |

## 3. 配置

配置读取顺序：**真实环境变量 > `.env` 文件 > 代码默认值**。完整清单见 `.env.example`，实现见 `lib/config.js`。

几个容易踩的点：

- `NODE_ENV=production` 会强制关闭 `DEMO_SHOW_CODE`（验证码不回传前端）和本地邮件收件箱，并给会话 Cookie 加 `Secure`。
- `ENABLE_SFU=1` 才启动 mediasoup；纯聊天/1:1 场景可以不开。
- `DATA_DIR` 同时存放 SQLite、`avatars/`、`recordings/`、`moments/`、`mail-outbox.log`，备份时整目录拷走即可。
- 未配置 `SESSION_SECRET` 时会随机生成，重启后所有会话失效（本地开发可接受，生产务必固定）。

## 4. 数据模型

### 4.1 表清单（SQLite 与 MySQL 同名同义）

| 表 | 说明 | 关键字段 |
| --- | --- | --- |
| `users` | 用户 | `phone`/`email` 唯一，`password_hash`，`account_type`（1普通/2系统/3智能体/4网关），`avatar_url` |
| `email_codes` | 邮箱验证码 | `email` 主键，`code`、`expires_at`、`attempts`、`sent_at` |
| `sessions` | 登录会话 | `token` 主键，`user_id`，`expires_at` |
| `conversations` | 会话 | 私聊 `dm:<小id>:<大id>`，群/房间 `room:<roomId>` |
| `messages` | 消息 | `conv_id` + `seq`，`client_mid` 幂等去重 |
| `friendships` | 好友关系 | `(user_a,user_b)` 主键且 `a<b` 规范化，`status`，双向备注列 |
| `contact_groups` / `group_members` | 通讯录分组 | 用户维度 |
| `conv_reads` | 已读水位 | `(conv_id,user_id)` → `last_read_seq` |
| `meetings` | 会议 | `room_id` 唯一，`status`：`scheduled/live/ended` |
| `call_records` | 通话/录音记录 | 每参与者一条，`scope=dm/meeting`，`file_path` |
| `moments_posts` / `moments_likes` / `moments_comments` | 动态 | 可见性由好友关系推导 |

### 4.2 SQLite / MySQL：二选一（P16）

```
MYSQL_HOST 为空 ──► SQLite 文件库（DATA_DIR/jinglei-chat.db）  唯一数据源
MYSQL_HOST 有值 ──► MySQL 直连                                唯一数据源
```

**只有一套数据**。早期版本用过「MySQL 权威 + SQLite 内存镜像 + 异步写穿」，带来三个
实际问题：直接改库不生效（必须重启进程）、镜像 id 与 MySQL 自增 id 分叉、双写失败只
记日志导致数据不一致。P16 把镜像整个去掉。

**代价与实现**：
- `lib/db.js` 的 60 个导出全部改为 `async`；业务层 121 处调用加 `await`。
- SQLite 驱动（`better-sqlite3`）保持**同步返回**，`await` 对非 Promise 透明，所以本地
  测试可以直接 `db.prepare(...).get(...)` 断言；MySQL 驱动（`mysql2`）返回 Promise，
  同一份 SQL 经 `toMysqlSql` 转方言后执行。
- 写操作在 `db.js` 内用一把全局队列串行化：多处是「先读后写」（取 seq 再插入、查验证码
  再累加次数），并发交错会破坏 seq 单调性与未读数。
- WS 聊天消息同样串行：`chatService.handle()` 保持同步返回 `boolean`，实际处理进队列，
  因此 `server.js` 的 `ws.on('message')` 不需要变成 async。
- 不再需要 `syncAutoIncrement` 之类的补偿逻辑，也没有 `flush()`。

### 4.3 种子数据

- 启动时 `seedAdmin()` 幂等创建管理员（`SEED_*`），`seedSystemAccount()` 创建系统消息账号（`SYSTEM_*`，禁止登录）。
- `npm run seed:demo` 额外写入两个演示账号、好友关系、一段私聊和示例会议 `DEMO01`，用于新环境自检。
- 所有种子逻辑都是幂等的，可重复执行。

## 5. HTTP API

全部要求登录（除 `send-code` / `register` / `login` / `forgot` / `reset` / `config`），返回 JSON，敏感字段（密码哈希、SMTP 凭据）永不出现在响应中。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/config` | 前端开关：是否开启鉴权/注册、是否演示模式、应用名、版本 |
| GET | `/api/me` | 当前用户 |
| PATCH | `/api/me` | 改资料（改手机/邮箱需邮箱验证码 + 查重） |
| POST | `/api/me/avatar` | 上传头像（≤5MB，魔数校验） |
| GET | `/api/avatar/:name` | 读取头像（需登录） |
| POST | `/api/auth/send-code` | 注册验证码 |
| POST | `/api/auth/register` | 注册并登录 |
| POST | `/api/auth/login` | 登录（失败计数锁定） |
| GET | `/api/auth/forgot` → POST | 发送重置验证码 |
| POST | `/api/auth/reset` | 重置密码（吊销全部会话） |
| POST | `/api/auth/logout` | 退出 |
| GET/DELETE | `/api/records` | 通话/录音记录列表、删除 |
| POST | `/api/records/upload` | 上传录制文件（≤100MB） |
| GET | `/api/records/:id/media` / `/download` | 回放/下载（校验归属） |
| GET | `/api/meetings` | 会议列表（分页） |
| GET | `/api/meetings/check` | 会议号是否可加入 |
| GET | `/api/meetings/new-room` | 生成不重复会议号 |
| POST | `/api/meetings` | 预定/创建会议（可带密码） |
| GET/POST | `/api/moments` | 动态流 / 发布 |
| POST | `/api/moments/upload` | 动态图片上传（≤8MB） |
| GET | `/api/moments/img/:name` | 动态图片（需登录） |
| POST/DELETE | `/api/moments/:id/like`、`/comment` | 点赞、评论 |
| GET | `/api/chat/export` | 导出私聊记录 JSON |

## 6. WebSocket 协议

连接：`wss://host/ws?k=<clientKey>`，握手携带 `session` Cookie；鉴权开启时无有效会话直接 401。

**媒体信令**（`lib/signaling.js`）：`wake/sleep/ping`、`call`、`call-friend`、`accept`、`reject`、`hangup`、`reset-call`、`offer`、`answer`、`ice`、`mic-paused/mic-resumed`、`video-off`、`room-join`、`room-leave`、`room-mode`、`room-signal`。

**业务消息**（`lib/services/chat.js`）：`chat-send`、`chat-history`、`dm-list`、`dm-send`、`dm-read`、`friend-*`（申请/同意/拒绝/拉黑/备注/搜索/资料）、`contact-group-*`、`meeting-start`、`meeting-end`、`meeting-check`、`call-end`。

约定：
- 所有下行消息带 `type`，请求-响应型带 `reqId`，服务端回给**发起方当前连接**而不是账号的任意终端。
- 同一账号多终端时，1:1 呼叫向所有终端振铃（`ringTargets`），首个接听者获得会话，其余终端收 `answered-elsewhere`。
- 会议生命周期只由“房间里还有没有人”决定：`room.members.size === 0` 才 `endMeeting()`。

## 7. 安全设计

| 面 | 措施 |
| --- | --- |
| 口令 | `bcrypt` cost 10；注册/改密最少 6 位；系统账号随机口令且禁止登录 |
| 会话 | 32 字节随机 token；`HttpOnly` + `SameSite=Lax`；生产 `Secure`；24h 过期；改密吊销全部会话 |
| 验证码 | 6 位、5 分钟、5 次尝试、60 秒间隔、同邮箱 1 小时 12 封上限 |
| 爆破 | 同一账号连续失败 8 次锁定 5 分钟 |
| CSRF | 写请求校验 `Origin` 与 `Host` 同源；Cookie 为 `SameSite=Lax` |
| XSS | 前端统一 `escapeHtml`；HTML 响应 CSP（`script-src 'self' 'unsafe-inline'`，无外部脚本） |
| 上传 | 图片魔数校验 + 扩展名白名单；录制 100MB 上限；文件名服务端生成 |
| 路径 | 静态资源 `path.resolve` + 前缀校验；头像/图片名正则白名单 |
| 越权 | 所有记录/文件读取校验 `userId`；动态按好友关系过滤；系统账号禁止登录 |
| 隐私 | 仓库无真实手机号/邮箱/口令；`.env`、`data/`、截图不入库 |

已知取舍：短信验证码未接入（只有邮箱）；`/api/auth/forgot` 会区分“邮箱未注册”，存在账号枚举风险；限流为单进程内存态。

## 8. 测试体系

| 层 | 命令 | 覆盖 |
| --- | --- | --- |
| 单元 | `npm run test:unit` | 信令状态机、配置解析、数据层 CRUD |
| 集成 | `npm run test:integration` | HTTP API + WS + 数据库全链路（内存库） |
| 端到端 | `npm run test:e2e` | 本地起服务，真实 Chrome 双窗口通话/会议 |
| SFU | 含在 `npm test` | mediasoup 转发链路 |
| 桌面端 | `npm run test:desktop` | Electron 启动、登录、入会、悬浮窗 |
| 部署验收 | `test/acceptance/*` | 部署后的手机/桌面交叉操作（需 SSH + MySQL） |

标准测试不依赖外网与真实凭据；部署验收脚本通过环境变量拿目标地址与数据库口令。

## 9. 部署要点

1. `docker compose build && docker compose up -d`；容器 3000 → 宿主 3006。
2. nginx 终结 TLS 并反代 3006，需透传 `Upgrade`/`Connection`。
3. WebRTC 媒体：SFU 走 UDP `40000-40015`，TURN 走 `40016` + `40017-40030`，公网需同端口映射。
4. `SFU_ANNOUNCED_IP` 必须是客户端可达的地址，否则 ICE 候选不可用（表现为能入会但黑屏）。
5. 生产 `.env` 必填：`NODE_ENV=production`、`SFU_ANNOUNCED_IP`、`SEED_*`、`SESSION_SECRET`、`SMTP_*`、`MYSQL_*`（如用 MySQL）。

## 10. 后续可做

- 多实例：把在线状态、限流、写串行化状态外置到 Redis / 消息队列。
- 数据层：分页查询继续下沉到 SQL，减少不必要的数据载入。
- 短信验证码、OAuth 登录。
- 录制改为服务端录制（目前是浏览器端 `MediaRecorder`）。

## 11. P17：原生壳与小程序式本地存储

Web 端仍是唯一功能实现源；Capacitor 壳只加载线上站点，保证页面、协议与浏览器完全一致。原生增强集中在 `public/native-bridge.js` 与安卓自定义插件 `JingleiNativePlugin`：

| 能力 | 实现 | 浏览器回退 |
| --- | --- | --- |
| 摄像头/麦克风权限 | Capacitor WebView 权限回调 + 系统授权弹窗 | `getUserMedia` 按需申请 |
| 系统通知 | 安卓通知通道 + 点击回跳 WebView；后台/锁屏可见 | Web Notification |
| 本地键值 | Preferences 插件 | localStorage |
| 聊天记录 | IndexedDB 按会话缓存，历史与实时消息按 seq/clientMid 去重，打开会话先读本地 | 同左 |
| 图片/文件 | Blob 存 IndexedDB + 原生私有目录 `Documents/JingleiChat`，渲染替换为本地 blob URL | 仅 IndexedDB |
| 设备/网络/分享/震动 | Capacitor 官方插件 | Web API |

设置页「系统设置 → 原生能力 & 本地存储」展示运行模式、缓存统计，并提供权限申请与缓存清理。所有桥接 API 在浏览器环境安全降级；部署验收脚本 `test/manual/p17-native-deployed.js` 覆盖桥接加载、降级、键值存储、聊天记录缓存与设置页统计。

### P18 真机验收（2026-11-23，vivo V2303A / Android 16）

通过 WebView 调试协议（CDP）直连真机跑 `test/manual/p18-device-native.js`，18/18 全过。关键结论：

| 验收项 | 真机实测结果 |
| --- | --- |
| 原生桥接识别 | `isNative=true`、`platform=android`，12 个插件（含自定义 JingleiNative）全部注入 |
| 系统权限授权 | 首次 `prompt`，点系统弹窗「使用应用时允许」后 camera/microphone/notifications 三项均 `granted=true` |
| 系统通知 | 权限授予后，通知栏「静雷聊天」分组真实出现测试通知；官方 LocalNotifications 通道与自定义 JingleiNative 通道都可用 |
| 通知点击回跳 | 点通知后应用回前台，Web 层收到 `jinglei-notification-tap` 事件并携带 title/body/tag |
| 本地键值 | Preferences 原生读写通过 |
| 本地文件 | 写入 `Documents/JingleiChat/`，回读一致，删除成功（返回真实 `file://` URI） |
| 网络/设备/震动 | 分别返回 wifi / android / true |
| 聊天记录缓存 | IndexedDB 模块可用，设置页显示缓存统计 |

真机截图存于 `test/artifacts/p18-native-device/`。CDP 验证依赖：`adb forward tcp:9222 localabstract:webview_devtools_remote_<pid>`，PID 由 `adb shell ps | grep com.jinglei.chat.web` 获取。注意 adb 守护进程在部分环境会被反复重启，转发与连接须在同一条命令内连续执行。

### P19：后台消息通知（原生信使服务）+ 设置页留白修复

**设置页留白**：Capacitor 高 dpr 设备视口为 763px（实测 vivo V2303A），落在 720~920 之间。设置页移动端全宽规则原写在 `@media (max-width: 720px)` 未命中，而 920 断点里的 `left:0` 又被基础规则 `inset: 0 0 0 64px` 覆盖，导致设置页左侧露出 64px 底层页面。已将断点统一提升到 `@media (max-width: 920px)`，与主框架移动端断点一致。

**后台消息无通知的根因（实测）**：`test/p19-message-notify-diag.js` 真机诊断结论——
| 场景 | 消息到达 WebView | 弹出通知 |
| --- | --- | --- |
| App 前台 | 是（dm:1） | 是（notify:1） |
| App 后台（HOME/锁屏） | **否（dm:0）** | 否 |

WebView 退到后台被系统冻结，JS 与 WebSocket 停止运行，消息无法实时到达；回到前台 WS 重连后才补推历史——即"打开才能看到"。这是 WebView 架构固有限制，非通知代码 bug。

**解决方案：原生后台信使服务** `MessengerService.java`（前台服务 + OkHttp 长连接）：
1. App 登录后，Web 层把 sessionToken 写入 localStorage（登录 API 与 `/api/me` 响应新增 `sessionToken` 字段，Cookie 仍 HttpOnly）；
2. `native-bridge.startMessenger()` 把 token 与联系人映射交给原生插件，插件启动前台服务；
3. 服务用 OkHttp WebSocket 连接 `wss://trimdata.cn:2006/ws`，Header 带 session cookie，25s 心跳 + 指数退避重连 + PARTIAL_WAKE_LOCK 保活；
4. 收到 `dm-message`（非 ack、非自己）时，若 App 在后台（前端通过 `setAppForeground` 同步状态）则弹系统通知；前台则由 WebView 自己弹，避免重复；
5. 通知带发送者昵称（联系人映射）与点击回跳（复用 jinglei-notification-tap）。

前端接入点：`auth-ui.js`（存 token）、`native-bridge.js`（startMessenger/stopMessenger/setAppForeground）、`app.js`（登录后启动 + visibilitychange 同步前后台）、`chat.js`（好友列表更新派发 `jinglei-chat:friends`）。

### P20：前后台标志的原生生命周期兜底
`appInForeground` 初值 `true`，原先仅由 WebView 的 `visibilitychange` → `setAppForeground()` 更新。但按 HOME/锁屏后 WebView 线程很快被冻结，JS 事件可能来不及把标志置 `false`，原生服务会因 `if (appInForeground) return;` 误判为前台而跳过通知——仍有漏通知风险。

**修复**：`MainActivity` 覆写 `onPause()` / `onResume()`，直接以原生 Activity 生命周期维护 `MessengerService.appInForeground = false/true`，完全不依赖 WebView 线程；JS 侧同步保留作为双保险。

**验收脚本**：`test/manual/p20-background-notify.js` 自包含一键执行——自动检测在线设备 → 安装最新 debug APK → 启动 App → 取 PID 建 WebView forward → CDP 连入 → 前台基线（实时到达 + 通知）→ HOME 进后台发消息（原生服务弹系统通知）→ 回前台读探针。用法 `node test/manual/p20-background-notify.js`，可选 `ADB_SERIAL`/`SKIP_INSTALL=1` 等环境变量。前置：手机 USB 接入并授权调试。

**去重权衡结论**：曾尝试"后台 WebView 不弹、只由原生弹"以去重，但 vivo WebView 后台 `visibilityState` 不可靠、且熄屏时 WebView 仍能弹通知，反而引入漏通知风险，故回退为「Web 层总弹 + 原生服务兜底」。通知栏同 groupKey 会合并（Web tag=`jinglei-chat-dm`，原生 tag=`jinglei-dm-<senderId>`），宁可重复不可漏。真机 P20 最终 **7/7**（通知来源 web+native 双保险均命中）。

### P21：全功能真机深度验收
`test/manual/p21-full-regression.js`（CDP 驱动 Capacitor WebView）覆盖 Web 全部核心模块，真机 **24/24 通过**：登录与 WS 在线、四大标签导航（底部 rail `.active` 判定）、会话列表与搜索、私聊发送、IndexedDB 本地缓存、通讯录搜索与呼叫入口、发起会议、聊聊动态发布与点赞、设置四分栏、原生能力区、系统通知、头像。截图存 `test/artifacts/p21-full/`。踩坑：移动端底部导航用 `.active` 判定比文案更稳；会话列表项 class 是 `.conv-row`；从聊聊切回聊天可能停在会话详情（点 `#chatBackBtn` 返回列表）；`dumpsys notification` 需 `--noredact`。

### P22：真机反馈四项修复（状态栏 / 通知跳转 / 通话路由）

真机反馈 4 项问题，逐一定位并修复：

**① 聊天页顶部与状态栏重合**：Android 16 强制 edge-to-edge，WebView 绘制到状态栏下方，实测 `env(safe-area-inset-top)=39px` 但 `.app` 从 y=0 开始。修复：移动端 `.app` 加 `padding-top: env(safe-area-inset-top)`，设置页/登录页/聊聊页同步处理。真机验证聊天头部 top 从 0→39，标题与返回键完全可见。

**② 点系统通知不进对应会话**：两条断链——(a) 通知 tag 固定 `jinglei-chat-dm` 不含 peerId；(b) 原生 `MainActivity` 派发 `jinglei-notification-tap` 事件，但 Web 层无监听。修复：`chat.js→app.js→settings.js` 全链路把 peerId 编进 tag（`jinglei-dm-<peerId>`）；Web 层在 bootstrap 最早处注册监听并暂存冷启动意图；`MainActivity` 补 `onCreate` 冷启动派发（`postDelayed 1500ms`）。真机验证点击后 `currentDm=196`、直接打开对应会话。

**③④ 打视频误报"对方不在线"、接通后一直"连接中"**：根因是**原生后台信使的第二条 WS 污染了呼叫路由**。`MessengerService` 的 WS（无 `?k=`）带 userId 认证，服务端 `findAllClientsByUserId` 把它当作合法在线终端，可能被选为来电 primary；但它只解析 `dm-message`、忽略所有通话信令，导致来电被吞、对方误判离线；它重连断开时还会触发 `detach → hangup(peer-left)` 误挂主叫。
修复：
- `MessengerService` WS URL 加 `?notify=1`；`server.js` 解析该参数 → `ws.notifyOnly` → `hub.attach({notifyOnly})`。
- `findAllClientsByUserId(userId, includeNotify=false)` 默认排除 notifyOnly；消息推送（chat.js 两处）显式传 `true` 保证后台通知仍送达。
- `detach` 增强：振铃中某终端断开只从 `ringTargets` 剔除，全部不可达才发 `peer-left`；notifyOnly 终端断开不误挂主叫。
- 关于 TURN：生产早已部署 coturn 并通过 WS `welcome.iceServers` 下发 `turn:trimdata.cn:40016`（含凭据），跨网打洞有兜底；"一直连接中"确系信令路由错乱而非缺 TURN。

**测试资产**：`docs/TEST-CHECKLIST.md`（全系统测试清单）；`test/manual/p22-call-e2e.js`（CDP 驱动真机 + 模拟 B 双连接的通话端到端验收，7/7）；`test/unit/signaling.test.js` 新增 2 个 P22 用例（notifyOnly 不参与呼叫路由、振铃单终端断开不误挂）；截图 `test/artifacts/p22-*.png`。

### P23/P24：双 Web 端真实 WebRTC 对测
按用户"用 Web 端相互测试"的要求，用系统 Edge + 假媒体设备参数（`--use-fake-device-for-media-stream` / `--use-fake-ui-for-media-stream`），两个独立 browser context 分别登录体验账号 A/B，进行真实 WebRTC 端到端对测（非模拟信令，是两条真实浏览器 + 真实 RTCPeerConnection）：

- `test/p23-web2web-call.js` **7/7**：A 发起视频呼叫 → B 接听 → 双方 `state=connected` 且 `pc.connectionState=connected`（真正建立点对点连接）→ 挂断双方回 idle。截图显示"通话中"+视频流正常渲染。**这是问题3/4 修复的决定性验证**——不再是"对方离线/一直连接中"。
- `test/p24-web2web-misc.js` **8/8**：在线状态显示、双人消息收发、未读徽标出现与清零、来电拒接链路、拒接后双方回 idle。

价值：双 Web 对测绕开了"只有一台真机"的限制，能验证完整媒体层连通与双人交互，比单真机 + 模拟 WS 更接近真实用户场景。TURN 配置（生产 `turn:trimdata.cn:40016`）也在此环境下确认可用。

### P25：Web ↔ 安卓真机跨端通话对测
按用户"Web 和安卓端相互测试"要求，用 Web 浏览器（Edge 假媒体设备，登录 B）与安卓真机 WebView（CDP 控制，真实摄像头/麦克风权限，登录 A）双向真实 WebRTC 对测：

`test/p25-web-android-call.js` **11/11**：
- 方向1 Web→Android：Web 发起不报不在线 → 安卓 incoming → 接听 → 双方 `pc=connected` → 挂断回 idle
- 方向2 Android→Web：安卓发起不报不在线 → Web 收到来电 → 接听 → 双方 `pc=connected` → 挂断回 idle

这是最接近真实用户场景的验证：一端真实浏览器、一端原生壳 WebView（具备真实权限与音频路由），双向呼叫、接听、媒体协商、挂断全链路走通。至此通话问题（用户反馈 #3/#4）经真机信令 7/7、Web↔Web 7/7、Web↔Android 11/11 三重验证。

**测试踩坑**：脚本内用 `execSync` 调 adb forward 会触发 adb daemon 重启导致卡死——forward 必须在外部同一 shell 命令内先建好，脚本内只做 CDP 连接；安卓端接听用 CDP `evaluate(() => acceptBtn.click())` 派发，绕过锁屏/后台导致的物理不可见。

### P26：安卓退到后台，Web 呼叫误报「对方不在线」
复现：vivo V2303A 按 HOME 后，Web 呼叫 A 立即提示「对方已离线」。日志与真机探针确认两层根因：
1. 原生后台信使 WS（无 `clientKey`）在 WebView 主 WS 断开后，利用 `attach()` 的「任意休眠编号复用」逻辑**顶替了 WebView 终端编号**，又被标记 `notifyOnly`；呼叫路由排除 notifyOnly，于是账号看起来没有任何可呼叫终端。
2. 即使不顶替编号，WebView 的 `visibilitychange` 在 vivo 上不可靠，服务端仍把休眠 WebView 当活跃终端振铃；随后 WS 断开触发 `peer-left`，主叫同样看到离线。

修复：
- `attach()`：notifyOnly 连接永不复用普通终端编号、不写 `byKey`，只以 `linkedKey` 关联同一台设备。
- 路由：无活跃普通终端时，优先让带 `linkedKey` 的后台信使代振铃；主叫收到 `viaNotify=true` 的 `calling`，提示「对方在后台，已推送来电提醒」。
- `MessengerService`：原生 WS 带上 WebView 的 `clientKey`；Activity `onPause/onResume` 立即发送 `bg-state`，心跳也周期同步；收到 `incoming` 弹 `jinglei-call-<callId>` 来电通知，点击回前台。
- 转交：WebView 带同一 key 重连（或回前台 `wake`）时，服务端把代振铃来电转交回 WebView，并给主叫补发 `peerChanged` 的 `calling` 更新目标编号，保证 offer/ICE 发往正确终端。
- 稳定性：用 `wsGeneration` 隔离旧 WS 的关闭回调，避免重复 `startMessenger` 造成「建连-关闭-重连」风暴打断振铃。

**验收**：`test/p26-background-call.js` 真机 **9/9**（后台呼叫不报离线→原生来电通知→回前台 incoming→双方 `pc=connected`→挂断回 idle）；`test/unit/signaling.test.js` 新增 4 个 P26 用例（不顶替编号、后台上报、代振铃转交、转交后可接听）；`npm test` 113 项 89 pass / 0 fail / 24 skip。回归：P25 11/11、P23 7/7。

### P27：用户反馈四项收尾（来电全屏提醒 / 安全区 / 空录音记录 / 常驻通知）
1. **后台来电"通知刚出来就显示离线"**：生产日志显示原生后台信使 WS 会因重复 `startMessenger` 或网络抖动断开；旧逻辑在振铃终端断开时立刻给主叫发 `hangup(peer-left)`。修复：
   - `MessengerService.start()` 在配置未变时复用现有 WS，杜绝重复建连打断来电；
   - 信令层为后台信使代振铃增加 90s 宽限期：WS 断开不再立即挂主叫，新 WS 带相同 `clientKey` 重连时接管原 `callId` 并重新弹来电通知；到期才发 `hangup(no-answer)`；
   - 主叫端 `viaNotify` 呼叫振铃超时由 30s 延长到 95s，并将 `peerChanged` 更新与首次 `calling` 区分，避免二次计时重置；
   - 来电通知改用 `setFullScreenIntent` + `FLAG_ACTIVITY_NEW_TASK`，像微信一样直接把 App 拉到前台显示接听弹窗，不再要求用户先展开通知栏点击。
2. **聊聊/设置页顶部仍与状态栏重合**：`env(safe-area-inset-top)` 在 vivo 的 WebView 中可能恒为 0。新增原生 `getSafeInsets()`，用 Android `status_bar_height`/`navigation_bar_height` 资源换算为 CSS px，在 `native-bridge.js` 启动即写入 `--safe-top/--safe-bottom`；所有全屏面板的 padding/top 统一改为 `var(--safe-*, env(...))`，`moments-view` 的 `top:0` 也改用该变量。
3. **录音录像记录基本都是空文件**：核查生产库发现 `call_records` 里大量 `kind=video` 且 `file_path=NULL` 的记录，来自 `call-end` 写入的**通话历史**；它们与真实录音共用一张表，导致记录页展示大量无文件的空条目。修复：`_callRecordWhere` 统一过滤 `file_path IS NOT NULL AND <> ''`，计数与列表一致；界面文案明确"仅显示已成功保存的文件，通话历史见私聊会话"。通话历史本身仍保留在私聊消息中。
4. **常驻通知与微信的差异**：微信有厂商系统推送/白名单通道，普通应用在国内 ROM 上无法用轻量方式保证后台实时可达，前台服务通知是 Android 的硬性要求。优化：守护通道改为 `IMPORTANCE_MIN`（换 channel id 以便老设备升级）、通知 `PRIORITY_MIN` 且不显示时间；同时在"设置 - 原生能力"新增**后台守护开关**，用户可主动关闭常驻通知（关闭后消息/来电可能延迟或漏掉，界面有明确说明）。

**验证**：`npm test` 116 项 → 92 pass / 0 fail / 24 skip；新增 P27 信令 2 例（信使断开不清来电、重连接管、宽限期到期未接听）与 DB 1 例（过滤无文件通话记录）；`test/p24-web2web-misc.js` 修正断言：同账号多个终端同时振铃时，拒绝其中一端后主叫继续振铃属正确行为。生产 HEAD `def3c0e`，HTTPS 200，静态资源已包含 P27 改动。

### P28：安卓图标统一为 Web 端 logo / Web 端隐藏原生能力分区
1. **图标替换**：此前安卓启动器与启动页仍是 Capacitor 默认图标（蓝色 X / 机器人）。新增 `scripts/dev/gen-android-assets.js`，用系统 Edge 渲染 Web 端通用图标 `public/logo.svg`（蓝色圆环 + 闪电 + "静雷"），生成：
   - 各密度 `mipmap-*` 的 `ic_launcher.png`（白底方形）、`ic_launcher_round.png`（白底圆形）；
   - 自适应图标前景 `ic_launcher_foreground.png`（透明底，logo 缩至 66/108dp 安全区），背景色维持白色；
   - 全部 `drawable*` 下的 `splash.png`，启动页与桌面图标视觉统一。
   以后 logo 变更只需替换 `public/logo.svg` 并重跑该脚本。
2. **设置页分区收敛**：用户指出 Web 端不需要“原生能力 & 本地存储”。该分组现在默认带 `hidden`，仅 `JingleiNativeBridge.isNative` 为真（安卓客户端）时由 `renderNativePanel()` 显示；浏览器端不再展示原生模式说明、授权、后台守护与本地缓存统计，消息通知设置仍保留在系统设置中。

**验证**：`npm test` 116 项 → 92 pass / 0 fail / 24 skip；安卓 `assembleDebug` 构建成功。真机图标需设备连接后安装 APK 复核。

### P34：修复「代码更新第一次总失败」
- **现象**：Gitea 远程 `git fetch/push` 经常首次报 `Failed to authenticate user` / `Authentication failed`，重试即成功。
- **根因**：origin 使用 HTTP + Git Credential Manager 的 OAuth 凭据，access token 是 JWT 且仅 1 小时有效（`iat→exp` 实测）。GCM 的 `credential.<url>.provider=generic` 在 token 过期边界先把旧 token 交给 Git，服务端拒绝后才触发刷新，故首次失败、第二次成功。`.gitconfig` 中两条空值 `http.<url>.proxy =` 也加剧首次连接的不确定性。
- **解决方案**：改用 SSH key 认证。用本机 `~/.ssh/id_rsa.pub` 经 Gitea API `POST /api/v1/user/keys` 注册（title `workbuddy-surface-2026`）；Gitea sshd 映射宿主 3001 端口（`docker port gitea` 确认 22/tcp→3001，22 是系统 SSH、2222 是其他服务）；`git remote set-url origin ssh://git@192.168.1.25:3001/jingma/jinglei-chat.git`。
- **验证**：`ssh -p 3001 git@192.168.1.25` 返回 `Hi there, jingma!`；连续 5 次 `git ls-remote` 与 fetch / push dry-run 全部一次成功，无认证失败。PAT API 在本部署返回 404，故未采用 PAT 方案。

### P35：转交后 WebView 短暂断连导致后台呼叫误报离线（回归修复）
- **触发**：P30–P33 合入后在真机复跑 P26，出现 4/9：Web 呼叫后台安卓时主叫立刻收到 `peer-left`（"对方已离线"），尽管原生来电通知已弹出、服务端日志也显示转交成功。
- **根因**：`_handoffNotifyCall` 把来电从后台信使转交给 WebView 后，会 `_reset(pending)` 清掉信使状态，主叫的 `ringTargets` 此时只剩 WebView 一个终端。Android 因全屏来电 Intent / Activity 重建会让 WebView WebSocket 短暂断开，`detach` 对**非 notifyOnly 的 RINGING 终端**直接把它从 `ringTargets` 删除；集合变空即给主叫发 `hangup(peer-left)`。而 WebView 随即重连，却因来电状态已被 reset 无法恢复。
- **修复**（`lib/signaling.js` + `public/app.js`）：
  1. 转交时给 WebView 终端打 `handedOff=true` 标记；
  2. `detach` 对 `notifyOnly || handedOff` 的振铃终端一律进入 `notifyRingGraceMs`(90s) 宽限，不立即剔除、不发 peer-left；
  3. `sweep` 宽限期到期逻辑同时覆盖 `handedOff`，超时才发 `no-answer`；
  4. `_findPendingNotifyCall` 扩展为也能找出宽限期内断开的 `handedOff` 终端；
  5. `attach` 复用分支新增 `selfRing` 判断：宽限期内重连的 WebView 保留 ringing 状态并补发 `incoming`，`welcome` 带 `resumedRing=true`；客户端据此跳过 `reset-call`，避免刚恢复的来电被清掉；
  6. `_reset` 一并清除 `handedOff` 标记，防止状态残留。
- **验证**：新增信令单测 1 例（转交→断连→重连→接听全链路）；`npm test` 149 项 → 125 pass / 0 fail / 24 skip。真机 P26 后台来电 **9/9**（不报离线、原生通知、回前台 incoming、双方 `pc=connected`、挂断 idle）；P25 前台双向通话 **11/11** 回归通过。
