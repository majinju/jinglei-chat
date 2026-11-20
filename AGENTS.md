# AGENTS.md — webth 开发指引

面向后续 AI Agent 与开发者，简明列出约定。详细设计见 `docs/DESIGN.md`，阶段计划见 `docs/PLAN-P0.md` ~ `PLAN-P5.md`，历史界面截图也在 `docs/`。

## 项目定位

WebRTC 实时通信演示：1:1 语音/视频/录音 + 多人会议（Mesh/SFU）+ 白板 + 桌面共享 + 文件传输 + 悬浮窗。
技术栈：Node.js 原生 HTTP + `ws` 信令 + WebRTC + `mediasoup`（SFU）+ SQLite（权限/聊天）+ 原生前端 JS。

## 目录结构

- `server.js` — 启动编排（HTTP/WS/SFU 组装）
- `lib/` — 服务端模块（signaling / sfu / db / services）
- `public/` — 前端（app.js 门面 + core/ + features/ + `theme.js` 主题 + `settings.js` 设置面板）
- `desktop/` — Electron 置顶悬浮窗
- `docs/` — 设计文档（DESIGN）、阶段计划（PLAN-P0~P5）、历史界面截图
- `scripts/` — 证书、HTTPS、隧道、nginx UDP 配置片段、coturn TURN 配置
- `test/` — 单元 / 集成 / E2E / 部署验证 / 真实UI测试

## 开发要求

1. **模块化**：业务职责分层，不往 `app.js`/`server.js` 堆逻辑；模块间用注入的 `send/onChange/onEvent` 通信。
2. **配置外置**：密钥、公网 IP、SMTP 凭据一律走环境变量，提供 `.env.example`，禁止硬编码。
3. **安全**：文件名/用户输入的 HTML 属性输出必须 `escapeHtml`；网络入参（如文件 chunks）必须校验；密码用 bcrypt 哈希。
4. **YAGNI/DRY**：只做被要求的，重复逻辑抽取但不过度抽象。
5. **页面 tab 结构**：`main.grid` 中 `.id-card` 为两组功能共用；`#panelMeeting`（会议表单 + `#meetStage`）与 `#panelCall`（拨号卡 + `#statusCard` + `#recordCard`）由 `.main-tabs` 的 `#tabMeeting`/`#tabCall` 切换（默认会议 tab，由 `VoiceClient._switchTab()` 控制）。切 tab 只控制可见性，绝不中断通话/会议；自动化测试操作隐藏面板内元素前需先点对应 tab。
6. **P7 约定**：会议/私聊文件统一从聊天输入框发送（`#meetChatFileInput` / `#chatFileInput`），独立 `#fileBtn/#filePanel` 仅为兼容保留且默认隐藏；通话记录落库必须用账号 `userId`（`peerUserId`），不是信令终端 `peerId`；「发起新会议」必须在 `meeting-start` 时补写 `meetings` 表，否则会议号唯一性约束失效。
7. **P8 约定**：
   - **数据层**：生产权威存储为服务器 MySQL `webth` 库（`lib/mysql-store.js`：内存 SQLite 查询镜像 + 写穿队列 + 首次 SQLite backfill + 幂等补列）。**新增表/列必须同时更新**：db.js 的 DDL/补列、mysql-store.js 的 `TABLES`、`MYSQL_DDL`、`SQLITE_DDL`（镜像内联 DDL）与 `MYSQL_EXTRA_COLUMNS`（已有表补列），四处缺一会静默回退 SQLite 或丢数据。
   - **会议页**：四标签「发起/加入/预定/我的会议」（`_showMeetTab`）；发起不点击不创建；加入必须过 `meeting-check`；`昵称/模式` 在加入面板。
   - **设置**：二级菜单页 `#settingsPage`（个人资料/系统设置/记录/关于），手机号与邮箱修改走 `#profileEditModal`（先邮箱验证码→新值→按钮）；退出登录在系统设置分区。
   - **聊聊**：`public/moments.js` + `/api/moments*`，数据经写穿落 MySQL；移动端全屏页带 `#momentsBack` 返回（否则遮住 rail 无法退出）。
   - **测试兼容**：`npm test` 中 e2e/p3/sfu 进入会议前需先点 `[data-mtab="join"]`（加入面板默认隐藏）。

## 测试

> **行为准则（最高优先级，2026-11-19 用户确立）：测试以「部署到服务器上、通过浏览器真实测试」的结果为准。**
> 本地 `npm test`、直调内部 API、假设备、headless 断言一律只作为**开发自测/回归信号**，**不得作为验收依据**，也不得据此宣称某阶段"通过"。
> 任何功能（尤其媒体画面、协作信令、文件落地、权限流程、聊天）的最终判定，必须来自部署环境 `https://example.com:2006` 上的真实浏览器点击与像素/落地/端到端证据。
> 本地绿灯只能说明"没自测出回归"，真机绿灯才算"做完了"。每条阶段验收结论都要注明证据来自本地还是真机。

> 教训：旧测试用假设备 + 直调内部 API + 只查状态字段，导致"黑屏/文件失效"假绿。
> 新测试必须走**真实 UI 点击 + 像素/文件落地校验**。

- 本地全量：`npm test`（49 项，串行）—— 仅开发自测，**不是验收**
- 真实 UI：`npm run test:real-ui`（需本机 Chrome，走 locator 点击 + 截图 + 文件落地）—— 仅本机真机自测
- **部署验证（验收依据）**：`npm run test:deployed`（需 `DEPLOY_URL=https://example.com:2006`）+ `node test/public-p0-verify.js`（公网综合 5 项）+ `npm run test:p6b`（界面/设置/主题/搜索 24 项）+ `npm run test:p6c`（好友申请双向/提示条可读/移动端会议/资料只读 24 项）+ `npm run test:p8`（P8 十项需求，58 项真机断言，含 MySQL 落库证据）—— **阶段通过以这里的真机结果为准**
  - P8 真机截图与断言输出：`test-artifacts/p8-deployed/`（01~12 张截图 + 终端日志）
  - P8 本地等价自检：`npm run test:p8:local`（本地真实浏览器 60 项）；另有 `npm run test:p7:api`（后端 13 项）。
  - P8 部署结果（2026-11-20）：真机 **58/58 通过**；本地全量 **104/104**、P8 本地浏览器 **60/60**；数据落库证据（users/friendships 备注/meetings/moments_posts/moments_comments）均经服务器 MySQL webth 直查确认。
  - **P8 修复轮（2026-11-20，提交 700274d）**：用户真机反馈 10 项已修——①聊天/会议聊天工具栏独立一行、发送按钮叠输入框右下角（`.chat-form-v2` 样式曾缺失，本轮补齐）②资料页底部按钮防溢出 ③通讯录搜索框并入标题行 ④我的会议分页（`/api/meetings?page&pageSize` + `countMeetings`）⑤**过期预定会议展示为已结束**（`listMeetings` 输出有效状态，与 `isRoomActive` 的「结束 1h 后失效」一致——G4UVZL 案例根因：列表显示预定中但加入报不存在）⑥会议聊天按钮 toggle（原先恒 `_toggleChat(true)`）⑦**离会自动停录并上传**（`_leaveMeeting` 停 `_meetRecorder`；录制开始即固定 roomId）⑧会议舞台/人数/room 文字强制亮色（浅色主题不再看不清）⑨**聊聊带图发布改服务端上传**：`POST /api/moments/upload` 二进制→`/api/moments/img/<file>`；原 data URL 方案撞 64KB JSON body 上限 + `createMomentPost` 只收 `data:` 前缀两处 bug ⑩移动端点头像先出设置二级菜单页（`#settingsMenu` 覆盖层，窄屏 JS 判定）。
  - 修复轮验收：本地全量 **104/104**、P8 本地 **60/60**、修复专项本地 **10/10 + 视觉 9/9**（`test:p8fix:local`）、公网 **58/58 + 修复专项 16/16**（`npm run test:p8fix`）；带图动态 URL 与图片文件均经服务器 MySQL/磁盘确认。
  - 历史：P7 真机 **77/77**（脚本 `test/p7-deployed.js` 面向 P7 界面，P8 起 UI 变更后部分选择器失效，仅作历史记录）。
  - **P9（v3.2，2026-11-20）**：用户 6 项真机反馈全部修复并部署验收——①一级菜单常驻（聊聊/设置页底留 rail 高度 + 切页关设置）②呼叫状态自愈（超时真挂断+发起前 reset-call+来电弹窗 z-index 200）③**被叫等 offer 无 pc 时健康检查不得误杀**（真机 getUserMedia 慢必现，P8 引入的 bug）④通话记录未接通也写（时间/时长）⑤系统账号禁登录（`isSystemAccount`+吊销存量会话，消除多人共享身份串消息）⑥会议录像真实画面（setInterval 15fps 出帧+flush+总是落库）+工具条显隐+共享主画面布局。真机 **36/36**（`test/p9-deployed.js` 17 + `p9-call-deployed.js` 12 + `p9-record-deployed.js` 7）；本地 104/104；P8 回归 58/58。提交 `dd47e2e`~`2828e8d`。
  - **P10（v3.3，2026-11-20）**：用户 8 项真机反馈全部修复并部署验收——①通知开关统一系统通知与页面 toast（只弹一次）②**同账号多终端同时振铃**（`callId/ringTargets/ringCount`，别处接听后其他终端 `answered-elsewhere`）③手机通话全屏 `100dvh`④桌面设置页不遮左侧 rail⑤录像上传去掉 `keepalive` + 服务端先写文件后落库（有效文件 136KB~223KB）⑥tile 固定 16:9 + `object-fit:contain` + 成员条⑦会议 video 复用 / `replaceTrack` 开关摄像头 / 远端混音 / 帧活性自愈⑧按钮矩阵与手机-桌面交叉验收。真机 **41/41**（`test/p10-deployed.js`）；回归 P8 58/58 + 16/16、P9 36/36；本地 105 项 81 pass / 24 skip / 0 fail。提交 `31ad1c8`、`5b779e8`、`fd1e0c0`、`3e9efe7`。
  - **P11（v3.4，2026-11-20）**：用户 4 项新需求全部修复并部署验收——①真实头像上传/落库/全站刷新②手机设置二级菜单全宽（修复 PC `left:64px` 反盖）③PC 会议二级菜单默认收起、可展开/收起④通话控件微信式悬浮无背景、5 秒自动隐藏/轻触显示，PC 改右侧 390px 全高面板且聊天区收窄。真机 **30/30**（`test/p11-deployed.js`）；回归 P10 41/41、P9 36/36、P8 58/58 + 16/16；本地 105 项 81 pass / 24 skip / 0 fail。提交 `e9231b1`、`5f04e81`。
  - **P12（v3.5，2026-11-20）**：用户 3 项反馈全部修复并部署验收——①**通话页移除录音文件列表**（录音仍上传落库，只保留在设置-录音录像记录）②通话按钮改为会议同风格线性 SVG 图标，`_renderCallControls()` 由真实状态统一渲染（静音/关摄像头/录音中→红色圆底+斜杠/停止图标+反向文案），两端结构一致，手机远端画面 `cover` 真正铺满全屏③**会议「收起菜单」改为整列收起**：隐藏 `.listpanel` 且网格改 `64px minmax(0,1fr)`，舞台 1216/1280，切聊聊自动还原、离会复位。真机 **29/29**（`test/p12-deployed.js`）；回归 P11 30/30、P10 41/41、P9 36/36、P8 58/58 + 16/16；本地 105 项 81 pass / 24 skip / 0 fail。提交 `a133807`、`285b51f`、`7f76525`、`2ee24ff`。
  - **P13（v3.6，2026-11-20）**：用户反馈「会议退出就不能再进了，其他人还都在里面」——根因是 `_leaveMeeting()` 无条件发 `meeting-end`，而 `chat.js` 收到就 `endMeeting()`，绕过了 signaling「房间空才结束」的判断，任何人离会都会把整场会议置为 `ended`。修复三层：①`meeting-end` 仅在房间无成员时才写库②`meeting-check` 与 `/api/meetings/check` 加「房间仍有人即放行」③`_onRoomJoin` 每次入会都调幂等的 `onRoomStart`，把误置 `ended` 的记录自愈回 `live`。真机 **22/22**（`test/p13-deployed.js`：A 离会后库仍 live、B 继续在会、A 可用同号重进、最后一人离会才 ended）；回归 P12 29/29、P11 30/30、P10 41/41、P9 36/36、P8 58/58 + 16/16；本地 106 项 82 pass / 24 skip / 0 fail。提交 `703efc2`。
- 环境变量：`CHROME_PATH`（Chrome 路径）、`DEPLOY_URL`（测试目标地址）、`DEPLOY_MYSQL_PWD`（P9/P10 真机脚本读验证码）

## 本地启动

```bash
npm install
npm start                       # HTTP :3000，含 SFU
npm run test:real-ui            # 真实 UI 回归
```

> P6b 起**本地默认也开启鉴权**（与生产一致，先登录再使用）；纯信令调试可用 `AUTH_ENABLED=0 npm start` 关闭。
> 本地库中的管理员账号见 `data/webth.db`（默认 `admin@example.com` / 手机 `13800000000`），密码为初始化时的 SEED_PASSWORD。

## 部署服务端测试

部署在 `root@192.0.2.10:/data/webth`，Docker + 宝塔 nginx HTTPS 反代（2006）+ frp 内网穿透。

1. 服务器拉取：`cd /data/webth && git fetch origin main && git reset --hard origin/main`
2. 重建：`docker compose up -d --build`（mediasoup worker 首次编译约 15 分钟）
   - **镜像源不可用时的离线部署**：服务器 Docker 拉不到 `node:20-bookworm-slim`（DNS/加速源超时）时，用现有运行镜像作运行时基础、只覆盖代码（无依赖变更时有效）：
     ```bash
     docker tag webth:local webth:snapshot-<旧提交>
     printf "FROM webth:snapshot-<旧提交>\nWORKDIR /app\nCOPY package.json ./\nCOPY server.js ./\nCOPY lib/ ./lib/\nCOPY public/ ./public/\n" > Dockerfile.overlay
     docker build -f Dockerfile.overlay -t webth:local .
     docker compose up -d --force-recreate --no-build
     ```
   - 纯静态改动也必须重建镜像，否则旧镜像继续运行
   - **新增 npm 依赖时**（如 P8 的 mysql2）：本地把依赖闭包打 tar 上传，overlay 构建 COPY 进 `node_modules`（P8 用 `Dockerfile.p8` + `_p8mods/`）：
     ```bash
     # 本地：tar czf /tmp/webth-nodemods.tar.gz -C node_modules <依赖闭包列表>
     # 服务器：mkdir -p _p8mods && tar xzf /tmp/webth-nodemods.tar.gz -C _p8mods
     printf "FROM webth:snapshot-<旧提交>\nWORKDIR /app\nCOPY package.json ./\nCOPY server.js ./\nCOPY lib/ ./lib/\nCOPY public/ ./public/\nCOPY _p8mods/ ./node_modules/\n" > Dockerfile.p8
     ```
7. **MySQL（P8 起，权威存储）**：容器 `mysql`（mysql:8.0，主库 `webth`，专用账号 `webth`，凭据在服务器 `/data/webth/.env` 的 `MYSQL_*`）。webth 容器经 docker 网络 `docker network connect webth_default mysql` 以主机名 `mysql` 连接（重建 webth 容器不影响；重建 mysql 容器后需重新 connect）。启动日志必须见 `[MySQL] 已连接 mysql:3306/webth，内存镜像就绪`；若出现 `回退 SQLite` 说明初始化抛错（常见原因：镜像内联 DDL 与 db.js 不一致），必须修复而不是放任回退。
3. nginx HTTPS 反代：2006 → 容器 3006；HTTP 静态与 WSS 信令走此端口。
4. **公网视频（关键坑）**：WebRTC 媒体走 UDP，HTTPS 反代转不了。
   - nginx `stream{}` 已配 UDP `40000-40015` 同端口透传到容器（片段见 `scripts/nginx-udp-webth.conf`）；
   - frpc（另一台服务器）已由用户映射 **UDP 40000-40030 同端口**；
   - SFU 公告地址 `SFU_ANNOUNCED_IP=example.com`（ICE 候选指向域名，靠 frp 透传）。
5. **TURN/coturn（P5+）**：compose 内 `webth-coturn` 服务——监听 **UDP 40016**、中继段 **40017-40030**（`external-ip=example.com`，凭据走服务器 `.env`）。用户 frp 已映射整段 40000-40030，无需 nginx 透传这两个段。
6. 验证：`curl -k https://example.com:2006/` 应 200；`docker logs webth` 应见 `[SFU] mediasoup worker 已启动`；真机公网双设备入会视频非黑屏；`iceTransportPolicy:'relay'` 可从 `turn:example.com:40016` 拿到 relay 候选。

## 公网的坑（必记）

- `example.com` 解析到 CDN 节点，**CDN 只转 HTTP/TCP，WebRTC 的 UDP 媒体穿不过** → 必须 frp 同端口 UDP 映射绕过。
- 只映射 2006（HTTPS）能通信令、能入会，但**媒体黑屏**——缺的是 UDP 段映射。
- mediasoup 每个 transport 随机占用端口段内一个 UDP 端口，故整段 40000-40015 都要透传且端口不变。
- TURN 端口同理：coturn relay 候选公告的端口必须是公网可直达端口，因此用 40016（监听）+ 40017-40030（中继），不做端口翻译。
- 本地测试用 `SFU_ANNOUNCED_IP=127.0.0.1` 避免绕外网；公网部署才用域名。
- 生产开启鉴权后，WS 握手必须带有效 session cookie；真机验证脚本需先真实登录。

## P10 约定（必记）

- **多终端呼叫**：服务端按 userId 找**所有在线终端**并同时振铃；一次呼叫只有一个 `callId`。首个 `accept` 的终端拿到会话，其余振铃终端收到 `hangup { reason:'answered-elsewhere' }` 并立即收起来电 UI。`reset-call` 只能在服务端确实处于通话状态时转发，空闲终端收到不得误挂当前通话。
- **通知去重**：系统 `Notification` 和页面 toast 都走 `notifyMessage()`；「浏览器消息通知」关闭时两者都不弹，开启时同一条消息只弹一次。禁止在 `chat.js` 里同时 `say()` + `WebthNotify.push()`。
- **录像上传**：`fetch` 上传录像**不得加 `keepalive:true`**（请求体约 64KB 上限，稍大 blob 直接 `Failed to fetch`）；客户端 blob `<1024B` 不上传，服务端 `<1024B` 返回 `EMPTY_FILE`；必须**先写文件成功再落库**，避免「有记录无文件」。Node body 上限与 nginx `client_max_body_size` 均为 100MB。
- **会议视频**：tile 必须复用 DOM/video，禁止 `innerHTML` 全量重建；Mesh 连接保存固定 `videoSender`（`replaceTrack(null)` 后 `sender.track` 为 null，不能靠 `track.kind` 反查）；SFU 用 `producer.pause()/resume()`。tile 全部 `muted`，远端音频统一走 `#meetMixAudio`。帧停滞按 `play() → requestFrame() → refreshTrack()` 分级自愈。
- **无摄像头环境的真机测试**：部署机没有物理摄像头时，允许在真实浏览器内注入 `canvas.captureStream(15)` 作为视频源，但必须在验收记录中注明；WebRTC/信令/文件落地仍走公网真实环境，不得用纯状态断言替代。
- **部署兜底**：优先走标准流程 `git push` → 服务器 `git fetch origin main && git reset --hard origin/main` → `Dockerfile.p8` 重建 → `docker compose up -d --force-recreate webth`。只有 push 认证真的失败时，才用 `git bundle create --all` → `scp` → 服务器 `git fetch/reset --hard` 应急；认证恢复后必须回到标准流程并补推远端。**不要因为一次认证失败就长期改用 bundle**（P12 那轮的 `Failed to authenticate user` 属临时凭据失效，P13 已恢复并成功推送）。

## P11 约定（必记）

- **头像**：只存服务端 URL `users.avatar_url`，文件落 `<data>/avatars/` 并随 `webth-data:/data` 卷持久化；上传走二进制 `POST /api/me/avatar`（≤5MB、魔数校验），禁止 base64 走 JSON body。读取路由 `/api/avatar/:name` 必须校验 `数字_字母数字下划线.扩展名`（文件名有两段下划线，正则不能漏 `_`）。所有头像渲染统一用 `webthUtil.avatarHtml/setAvatar`，只接受本站 URL。
- **响应式覆盖顺序**：`.settings-page` 基础规则写在前面，但 `max-width:920px` 的覆盖也在前面，`max-width:720px` 必须再次显式 `left:0;right:0`，否则后写的基础 `inset:0 0 0 64px` 会反盖，手机设置页左侧露出上一页。
- **会议菜单**：PC 入会默认 `#viewMeet.menu-collapsed`，`#meetMenuToggle` 可反复切换；离会必须恢复。（P12 起「收起」= 整列收起，见下节）
- **通话界面**：1:1 呼叫时 `body.call-active` 让 `.app` 收窄 390px，`#panelCall` 固定右侧手机宽度全高；移动端保持全屏。控件用 `.call-ctl` 圆形图标 + 文字，按钮组与按钮本身背景透明；`_showCallUi()` 重置 5 秒定时器，`controls-hidden` 只淡出控件不遮画面。

## P12 约定（必记）

- **会议收起 = 整列收起**：`_setMeetMenuCollapsed(true)` 给 `#appShell` 加 `meet-focus`，CSS 必须同时 `display:none` 掉 `.listpanel` **并把网格改成两列** `64px minmax(0,1fr)`。只写 `64px 0 1fr` 会让主区域落进 0 宽的第二列，表现为画面挤成一条/按钮点不到。
- **收起状态跟随导航**：`meet-focus` 只在「会议进行中 + 已收起 + 当前 nav=meet」时生效；`_switchNav()` 末尾统一调 `_syncMeetFocus()`，否则切到聊聊会把聊天列表一起吞掉。展开按钮放在会议舞台 `stage-top`，不要放回列表头（收起后列表整列都没了）。
- **通话按钮状态统一渲染**：图标/文案/`aria-pressed`/红色关闭态全部由 `_renderCallControls()` 从真实状态推导，禁止各事件里零散 `_setToolText`。图标用 `ico-a`（常态）/`ico-b`（关闭或录音态）双 SVG，隐藏规则必须写成 `.call-ctl .call-ico .ico-b`，否则被 `.call-ico svg { display:block }` 反盖导致双图标重叠。
- **通话控件对比度**：圆底用深色半透明 `rgba(8,14,22,.44)` + 白色描边 + 文字阴影；不要用 `rgba(255,255,255,.16)`，亮色视频上会糊成一片。
- **通话页信息瘦身**：录音文件不在通话页展示，只在设置-录音录像记录里查看；`_saveRecording()` 只负责上传，不要往通话层插 DOM。
- **手机视频全屏**：竖屏下 `object-fit:contain` 会把 16:9 画面缩成一条，手机媒体查询内必须 `cover` 且 `.video-panel` 绝对定位铺满整屏，顶部状态栏加渐变压暗。

## P13 约定（必记）

- **会议生命周期只由「房间里是否还有人」决定**：`endMeeting()` 唯一的合法触发点是 `signaling._leaveRoom()` 在 `room.members.size === 0` 时回调 `onRoomEnd`。任何客户端消息（含 `meeting-end`）都不得直接结束会议，必须先用 `hasRoomMembers(roomId)` 判断；否则单人离会就会把整场会议置为 `ended`，其他人虽还在流上，但刷新/重连/新成员加入一律被拒。
- **入会校验看「内存 + 数据库」两个来源**：`isRoomActive(db, roomId) || hasRoomMembers(roomId)`。只信 `meetings.status` 会把「有人在场但状态被误置」的会议判死；WS 的 `meeting-check` 与 HTTP 的 `/api/meetings/check` 必须同口径（后者通过 `createApiHandler({ isRoomLive })` 注入）。
- **`onRoomStart` 每次入会都调用**：`startMeeting` 幂等且 `started_at = COALESCE(started_at, ?)` 保留首次值，因此可安全地在每次 `room-join` 触发，用于把误置 `ended` 的记录自愈回 `live`；不要退回「仅首人入会」的写法。
- **`apiHandler` 必须在 `hub` 之后赋值**：它需要 `hub.rooms` 判断内存房间，`server.js` 里用 `let apiHandler` 声明、hub 创建后再 `createApiHandler(...)`，`requestHandler` 只在请求到来时引用。
- **验收基线**：`test/p13-deployed.js` 必须覆盖「A 离会 → 库仍 live → B 仍在会 → A 同号重进 → 最后一人离会才 ended」完整链路；只断言「能加入/能离开」不算通过。
