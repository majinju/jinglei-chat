# AGENTS.md — 静雷聊天开发规约

## 总则

**第1条【目的】** 本规约是本项目开发、测试、部署的强制约定，适用于全体开发者与 AI Agent。

**第2条【权威文档】** 完整设计、子系统原理与历史问题的前因后果统一见 `docs/HANDBOOK.md`（唯一权威文档）。本规约只列规则，不记流水账；新问题作为手册「卷四·专项问题记录」新节追加，不得另建文档。

**第3条【项目定位】** WebRTC 实时通信演示：1:1 语音/视频/录音 + 多人会议（Mesh/SFU）+ 白板 + 桌面共享 + 文件传输 + 悬浮窗 + 客服值守 + 智能体语音/视频对话 + MCP 对接。技术栈：Node.js 原生 HTTP + `ws` 信令 + WebRTC + `mediasoup` + SQLite/MySQL（二选一）+ 原生前端 JS。

## 第一编 工程规范

### 第一章 结构与依赖

**第4条【目录】** `server.js` 负责启动编排；`lib/` 放服务端模块；`public/` 放前端（`app.js` 门面 + `core/` + `features/`）；`desktop/` 为 Electron 悬浮窗；`scripts/{dev,diag,ops}` 放脚本；`test/{unit,integration,e2e,acceptance,manual,artifacts}` 放测试，产物只写 `test/artifacts`；`integrations/mcp/` 为外部集成层。CI 唯一入口 `scripts/ops/ci.sh`。

**第5条【模块化】** 业务职责分层，不向 `app.js`/`server.js` 堆逻辑；模块间通过注入的 `send/onChange/onEvent` 通信。

**第6条【配置外置】** 密钥、公网 IP、SMTP 凭据一律走环境变量，提供 `.env.example`，禁止硬编码。

**第7条【安全】** 文件名与用户输入的 HTML 属性输出必须 `escapeHtml`；网络入参（如文件 chunks）必须校验；密码用 bcrypt 哈希。

**第8条【简约原则】** YAGNI/DRY：只做被要求的功能，重复逻辑抽取但不过度抽象。

### 第二章 数据与存储

**第9条【单一数据源】** SQLite 与 MySQL 二选一，无镜像、无双写。`MYSQL_HOST` 为空 → 本地 SQLite 唯一数据源；有值 → MySQL 直连唯一数据源。`lib/driver.js` 统一驱动（SQLite 同步、MySQL Promise，业务层一律 `await`）；`lib/schema-mysql.js` 放 MySQL DDL。

**第10条【DDL 同步】** 新增表/列必须同时改 `lib/db.js` 的 `DDL`+补列 与 `lib/schema-mysql.js` 的 `MYSQL_DDL`+`MYSQL_EXTRA_COLUMNS`。MySQL TEXT 列不许有 DEFAULT；`groups` 是保留字，实际表名 `chat_groups`。

**第11条【写操作串行】** 写操作用 `locked()` 全局串行，`appendMessage` 在锁内取 `MAX(seq)+1`；`chatService.handle()` 同步返回 boolean，实际处理进 `enqueue()` 串行队列，`flush()` 供测试等待；`server.js` 用 `ready` Promise 兜住异步初始化。

**第12条【热更新】** 直连 MySQL 下改库立即生效，不需重启容器；但关键数据变更（如管理员口令）必须重启复测，否则可能验证的是缓存。

**第13条【凭据与隐私】** 代码/文档/测试中手机号用 `138000000xx`、邮箱与域名用 `example.com`、IP 用保留段；真实值只允许出现在服务器 `.env`（不入库）。任何验收脚本不得把口令写成默认值，只能读环境变量。

**第14条【系统账号】** `seedSystemAccount` 默认 `system` / `system@example.com`，密码留空时随机生成；库里已有任意 `is_system=1` 账号则复用，不得按新默认值再建。账号类型：1 普通 / 2 系统 / 3 智能体 / 4 网关；系统账号禁登录，智能体禁登录且自动加好友。

**第15条【本地邮件】** 未配 SMTP 且 `NODE_ENV!=production` 时验证码写 `DATA_DIR/mail-outbox.log` 并打印控制台；生产未配 SMTP 时发信直接报错，禁止把验证码写日志。

### 第三章 会议与通话

**第16条【页面 tab】** `main.grid` 中 `.id-card` 为两组功能共用；`#panelMeeting` 与 `#panelCall` 由 `.main-tabs` 切换（默认会议 tab，`VoiceClient._switchTab()` 控制）。切 tab 只控制可见性，绝不中断通话/会议；自动化测试操作隐藏面板内元素前须先点对应 tab。

**第17条【会议四标签】** 发起/加入/预定/我的会议由 `_showMeetTab` 切换；发起不点击不创建；加入必须过 `meeting-check`；昵称/模式在加入面板；e2e/p3/sfu 测试进会议前须先点 `[data-mtab="join"]`。

**第18条【会议生命周期】** 会议结束只由「房间是否还有人」决定：`endMeeting()` 唯一合法触发点是 `signaling._leaveRoom()` 在 `room.members.size === 0` 时回调 `onRoomEnd`。任何客户端消息（含 `meeting-end`）不得直接结束会议，必须先 `hasRoomMembers(roomId)` 判断。

**第19条【入会校验】** `isRoomActive(db, roomId) || hasRoomMembers(roomId)`；WS `meeting-check` 与 HTTP `/api/meetings/check` 必须同口径（后者经 `createApiHandler({ isRoomLive })` 注入）。`apiHandler` 必须在 `hub` 之后赋值（`server.js` 用 `let apiHandler` 声明）。

**第20条【onRoomStart 幂等】** 每次 `room-join` 都调用 `onRoomStart`；`startMeeting` 幂等且 `started_at = COALESCE(started_at, ?)` 保留首次值，用于把误置 `ended` 的记录自愈回 `live`。

**第21条【多终端呼叫】** 服务端按 userId 找所有在线终端同时振铃，一次呼叫只有一个 `callId`；首个 `accept` 的终端拿到会话，其余收到 `hangup { reason:'answered-elsewhere' }`。`reset-call` 只在服务端确实处于通话状态时转发。`hub.callerClients(userId)` 与 `apiCall` 复用同一判定：在线 + 空闲 + 不在会议，前台优先但不要求前台。

**第22条【通知去重】** 系统 `Notification` 与页面 toast 统一走 `notifyMessage()`；「浏览器消息通知」关闭时两者都不弹，开启时同一条消息只弹一次。禁止 `chat.js` 里同时 `say()` + `JingleiNotify.push()`。

**第23条【录像上传】** `fetch` 上传录像不得加 `keepalive:true`；客户端 blob `<1024B` 不上传，服务端 `<1024B` 返回 `EMPTY_FILE`；必须先写文件成功再落库；Node body 与 nginx `client_max_body_size` 均为 100MB。

**第24条【会议视频】** tile 必须复用 DOM/video，禁止 `innerHTML` 全量重建；Mesh 保存固定 `videoSender`（`replaceTrack(null)` 后不能靠 `track.kind` 反查）；SFU 用 `producer.pause()/resume()`。tile 全部 `muted`，远端音频统一走 `#meetMixAudio`；帧停滞按 `play() → requestFrame() → refreshTrack()` 分级自愈。

**第25条【无摄像头测试】** 部署机无物理摄像头时允许在真实浏览器内注入 `canvas.captureStream(15)` 作视频源，但必须在验收记录中注明；不得用纯状态断言替代端到端验证。

**第26条【会议收起】** `_setMeetMenuCollapsed(true)` 给 `#appShell` 加 `meet-focus`，CSS 须同时 `display:none` 掉 `.listpanel` 并把网格改成 `64px minmax(0,1fr)`（写 `64px 0 1fr` 会把主区域落进 0 宽列）。`meet-focus` 只在「会议进行中 + 已收起 + 当前 nav=meet」时生效；`_switchNav()` 末尾统一调 `_syncMeetFocus()`。展开按钮放会议舞台 `stage-top`。

**第27条【通话界面】** 1:1 呼叫时 `body.call-active` 让 `.app` 收窄 390px，`#panelCall` 固定右侧手机宽度全高，移动端保持全屏。控件用 `.call-ctl` 圆形图标 + 文字、背景透明；`_showCallUi()` 重置 5 秒定时器，`controls-hidden` 只淡出控件不遮画面。

**第28条【控件状态】** 图标/文案/`aria-pressed`/红色关闭态全部由 `_renderCallControls()` 从真实状态推导，禁止各事件里零散 `_setToolText`。图标双 SVG 隐藏规则必须写成 `.call-ctl .call-ico .ico-b`，否则被 `.call-ico svg { display:block }` 反盖。圆底用 `rgba(8,14,22,.44)` + 白描边 + 文字阴影，不用浅色半透明。

**第29条【通话页瘦身】** 录音文件不在通话页展示，只在设置-录音录像记录查看；`_saveRecording()` 只负责上传，不往通话层插 DOM。手机媒体查询内视频必须 `cover` 且 `.video-panel` 绝对定位铺满，顶部状态栏加渐变压暗。

**第30条【消息分发】** 新增消息类型必须用与 case 一一对应的精确白名单 `HANDLED`，禁止用 `call-`/`meeting-` 前缀匹配判定归属（曾导致 `call-friend` 被聊天队列吞掉、来电静默失败）。

### 第四章 导航与页面

**第31条【一级菜单】** 只保留「聊天 / 通讯录 / 应用 / 设置」四项，左右滑动按此顺序循环（左滑下一个、右滑上一个）；应用中心右滑回通讯录、左滑进设置。会议/聊聊作为应用中心下级入口（PC：`#appMeet`/`#appMoments`；手机：`.apps-switch` 内入口）。`#navMeet`/`#navMoments` 仅保留隐藏按钮供旧脚本兼容。设置菜单页与分区页不注册滑动手势，分区只通过点击切换。

**第32条【返回】** 所有下级页面返回按钮走 `window.JingleiNavigation.back()`，同时支持浏览器返回与安卓实体返回（`OnBackPressedCallback` 先问 JS，未消费才走默认；根级两次返回 `finishAffinity()` 退出）。触摸返回用 `back({ useHistory:false })`（浏览器边缘手势自带 history.back，再调会退出页面）。History API 与页面内状态同步，时间窗去重防止连退两级。

**第33条【应用中心布局】** PC：会议/聊聊是应用中心下级页，一级导航保持 `apps`，左侧二级菜单保留；入会后 `_switchNav("meet")` 移除该类。手机：进应用中心只显示二级菜单（`.listpanel` 全宽、主区域隐藏）；点会议/聊聊/客服进入下级页，返回回二级菜单；`.apps-switch` 主区域切换条停用。

**第34条【设置页】** 二级菜单第一项是「个人设置」（头像进入直达该分区）；设置打开时头像 rail 高亮、一级菜单取消高亮，由 `_syncRail()` 统一同步。PC 入会默认 `#viewMeet.menu-collapsed`，离会恢复。浏览器系统设置隐藏原生能力/保活面板，只保留「客户端 → 安装客户端」；这些自检只在 APP 内展示。

**第35条【手势避让】** 输入区、iframe、视频、会议工具条、横向标签等区间忽略一级滑动；左边缘右滑为返回。分区手势阈值 48px / 2s；设置菜单态首项右滑关闭设置页，须阻止冒泡避免刚关闭又被一级导航打开。配置页右滑直达设置。

**第36条【附件】** 聊天附件走 HTTP 上传（`/api/chat/upload`，单文件 200MB，拒绝明确危险的可执行/安装类型），落 `<data>/chat/`，`/api/chat/file/*` 鉴权下载（含 Range）。多附件合并为一条 `files` 消息。上传时插入「上传中」气泡显示缩略图/进度条，XHR 实时上报，完成后替换为正式消息，失败保留失败态。会议群聊共用该通道。

**第37条【下载】** 上传时把原始文件名写同目录 `.name` 旁车文件，下载/内联按查询参数或旁车文件设置 `Content-Disposition`（`filename` + RFC 5987 `filename*`）；前端下载链接带 `name` 参数。安卓 WebView `<a download>` 不可靠，用 `JingleiNativeBridge.downloadFile` 带 WebView Cookie 同源请求并流式写系统下载目录（Android 10+ MediaStore），不把令牌放 URL。

**第38条【入口改动】** 任何导航/入口选择器改动必须同步测试；手机端必须用 `.apps-switch` 内入口（`.listpanel` 在 `mobile-main` 态隐藏）。

### 第五章 客服与开放对接

**第39条【概念统一】** 用户可见层一律「客服」/「客服中心」/「坐席」；数据库表 `duty_*`、API 路径 `/api/duty/*` 与 `/api/open/v1/*`、内部函数 `duty*` 保持不变，不做破坏性重命名。

**第40条【唯一协议】** 全网只有一份对接协议：`POST /api/open/v1/ticket`（`x-api-key`，体 `{account,flag,video}` → `{ticket,expiresIn,webUrl}`）。「直连」在网关侧唯一含义是 `DUTY_SERVER` 换个地址，路径/鉴权/请求体/解析全部不变。平台是否参与只看网关请求打到谁：打到服务方 = 平台零参与，打到本平台 = 平台在链路上。不得为某部署形态新增私有路径/私有头；`webUrl` 不得出现密钥。

**第41条【三层模型】** 服务单位 `duty_flags.flag` → 坐席 `duty_groups(flag,name)` → 客服人员 `duty_members(group_id,user_id)`。`duty_callers(flag, caller_account, group_name, device_user_id)` 绑定设备到单位/坐席，`flag` 默认 `default` 且只在空库时播种。三层只是本平台实现，不是协议门槛：第三方可两层或按技能/地域/班次路由，只要没人时回 409、有人时返回通话页即成立。

**第42条【换票安全】** `issueTicket` 经 `assertTicketAccount()`：管理员、系统账号、非设备账号一律 `FORBIDDEN_ACCOUNT`；确需真人账号换票由运维开 `OPEN_TICKET_ANY_ACCOUNT=1`（仍禁管理员/系统账号）。`account` 只代表接入方设备账号，服务端固定；目标 userId 在签票时解析落库，兑换时返回，前端直接用它呼叫，不从 URL 取密钥。

**第43条【呼叫前预检】** `duty.precheck()` 在签票前解析坐席→取在岗且空闲已唤醒的人；无人在岗/单位停用/单位不存在分别返回 `NO_ONLINE_AGENT`(409)/`UNIT_DISABLED`(409)/`NO_UNIT`(404)，不写 `duty_tickets`。预检与真正路由共用 `resolveSeat()`；提示须区分「没人在岗」与「有人值班但都不在线」，按长度停留 5~9s，失败复位后副标题保留「无人接听 · 点击重试」。

**第44条【分页】** 列表接口一律 `page/size/q` 服务端分页（`MAX_PAGE_SIZE=100`），统计走相关子查询；`listConfig` 只返回「我是谁 + 我在哪些坐席 + 单位总数」，禁止全量返回。索引：`duty_groups(flag)`、`duty_members(user_id/group_id)`、`duty_callers(flag/caller_account)`；MySQL 用 `ALTER TABLE ... ADD INDEX` 并忽略 `ER_DUP_KEYNAME`。

**第45条【反向呼叫】** `GET /api/duty/callable` 与 `POST /api/duty/call-gateway {account}` 用会话鉴权，范围由 `mySeatPairs()`（返回我的 `[flag,seat]` 对）与 `seatScopeSql()` 计算，只可呼本坐席下的设备（不是本单位——同单位不同坐席互呼视为越界）；越界 403 `OUT_OF_SCOPE`、设备离线 409 `DEVICE_OFFLINE`、呼叫方未开工作台 409 `CALLER_OFFLINE` 且优先提示本人。坐席在配置页点呼叫时工作台页签在后台也能承载通话。

**第46条【网关待命】** `issueTicket({standby:true})` 跳过预检、`webUrl` 带 `stay=1`；widget 模式自动接听并回报 `connected`；父窗口可用 `postMessage({type:'cs-call',flag})` 让待命页发起呼叫。网关大屏点「呼叫客服」不 `window.open`，在按钮上做状态机，隐藏 iframe（1px + `opacity:.01` + `z-index:-1`，须留在视口内）里的 `app.js` 通过 `postMessage({type:'cs-call-state', state, durationSec})` 回报状态；父窗口未发起过呼叫前不回报 idle、网关侧 `sawCalling` 未置位时忽略 idle。

**第47条【iframe 四约束】** 跨站 iframe 承载通话组件必须同时满足：① 顶级页面 HTTPS（HTTP 下浏览器禁用跨域 iframe 麦克风）② `FRAME_ANCESTORS` 白名单（否则 `frame-ancestors 'self'` + XFO 拒绝嵌入）③ 跨站会话同时返回 `session` 令牌（REST 走 `x-session-token`、WS 走 `?st=`）④ iframe 留在视口内（Chrome 会冻结移出视口的跨域 iframe）。

**第48条【配置页】** `duty.html` 左侧子导航「我的值班/服务单位/坐席与人员/设备接入」，右侧内容切页即加载（`state.loaded`），返回页签不重复请求。页内错误用右上角独立类名 `.duty-toast`（不可用全局 `.toast`，会被劫持到底部）。选择器一律可搜索点选（点选即填、输入即查、↑↓/Enter/Esc 可达）；必须手输的只有新建坐席名/单位标志。窄屏用 `minmax(0,1fr)` + `.duty-body{min-width:0}`，禁止 `1fr` 被 `min-width:640px` 撑破。

**第49条【接口文档权限】** `/openapi.html` 只给管理员：未登录 302 回首页、非管理员 403、开发模式（`AUTH_ENABLED=0`）放行。工作台「第三方对接」入口按 `cfg.admin` 显隐。文档只保留与网关之间的最小契约（HTTPS、frame-ancestors、`cs-call-state`/`cs-hangup`），按钮文案/来电提示/计时/挂断复位属于网关项目自己的事。

**第50条【应用中心重叠】** 非 `apps` 导航统一调 `_closeAppsPanel()`（隐藏 + 卸载 iframe）；应用页通话中切走时不卸载，移到 `.apps-frame-float`（fixed 1px、视口内、`z-index:-1`）继续承载媒体，回到应用页再放回容器。

### 第六章 智能体与语音

**第51条【模型配置】** 模型供应商编辑不得因选预设而丢失编辑态（清空 `editingId` 会把编辑变成 INSERT 并撞 `model_providers.name` 唯一键）；重名须返回友好错误。启停智能体保留 `agent.model`，不得用表单残留值覆盖。切换模型后智能体须如实报出当前模型名：两条引擎路径都注入「【当前模型】」提示并约束如实回答，语音回执带 `model` 字段作证据。

**第52条【语音链路】** ASR `ASR_PROVIDER` 三选一：`local`/`cloud`/`qwen`；TTS `TTS_PROVIDER` 三选一：`local`/`cloud`/`qwen`。Qwen ASR 走 chat completions 的 `input_audio` data URI（非 transcriptions），Qwen TTS 走 DashScope 专属 `SpeechSynthesizer` 端点并下载临时音频 URL；两者各重试一次再回退本地。VAD 静音断句默认 1100ms；WAV 首尾补静音提升识别完整度；TTS 播放期间保持 `busy`、忽略回音，避免只播一点；`glm-5.3-flashx` 不支持图片输入，视觉识别仍用 `glm-5.3-flash`。验收判据必须是工具回执 `.chat-action`（glm 常把 tool call 写成纯文本），待确认提示必须带 `meta.systemNotice` 且从上下文过滤。

**第53条【AI 视频布局】** 视频画面全屏铺底，对话文字浮在画面上方（直播式），下方滚动；语音态保持居中小卡片。TTS 播放须放行 CSP `data:`（`media-src 'self' blob: mediastream: data:`）；朗读文本经 `toSpeechText()` 清洗 markdown，落库仍存原文。

**第54条【管理页嵌入】** 智能体控制台的知识库/模型配置页以直接页面跳转打开（`?from=agents` 带返回链接），不再嵌套 iframe。

### 第七章 测试与验收

**第55条【最高准则】** 测试以「部署到服务器上、通过浏览器真实测试」的结果为准。本地 `npm test`、直调内部 API、假设备、headless 断言一律只作开发自测/回归信号，不得作为验收依据，不得据此宣称某阶段通过。本地绿灯只说明没自测出回归，真机绿灯才算做完；每条验收结论注明证据来自本地还是真机。

**第56条【双端准则】** 任何新增/修改的 UI 功能必须在 PC 浏览器与手机浏览器（含 Capacitor 安卓真机）双端逐个真实点击测试，全部通过才算完成。手机端须覆盖一级/二级菜单可点开、主区域显示、内嵌页可滚动、布局不溢出、通话控件可操作；PC 端须覆盖布局不错位、iframe 正常加载、滚动条正常。每轮验收记录分别列出两端证据（截图 + 断言数），缺一端视为未完成。

**第57条【真实性】** 新测试必须走真实 UI 点击 + 像素/文件落地校验，禁止用假设备 + 直调内部 API + 只查状态字段的假绿模式；`page.evaluate` 直接调内部函数不算点击。验收用体验账号与真实素材，测完清理临时账号与媒体。最终判定只认 `https://trimdata.cn:2006` 真机证据。

**第58条【命令】** 本地全量 `npm test`（串行）；真实 UI `npm run test:real-ui`；部署验收 `npm run test:deployed`（需 `DEPLOY_URL=https://trimdata.cn:2006`）；桌面 `npm run test:desktop`；CI 入口 `scripts/ops/ci.sh`。环境变量：`CHROME_PATH`、`DEPLOY_URL`、`DEPLOY_MYSQL_PWD`、`DEPLOY_SSH_HOST`。标准测试在 `test/*.test.js`，部署真机验收统一在 `test/acceptance/`，公共环境配置在 `_env.js`，产物只写 `test/artifacts`。

**第59条【桌面端】** 必须通过 `npm run desktop` 启动；直接 `electron desktop/main.js` 会踩 `ELECTRON_RUN_AS_NODE=1` 退化与 Windows `spawn('npm.cmd')` EINVAL 两个坑。桌面冒烟用随机端口 + 临时数据目录，须带 `--use-fake-device-for-media-stream --use-fake-ui-for-media-stream`；登录前 `/api/me` 401 属预期。

## 第二编 部署与运维

**第60条【环境】** 生产 `https://trimdata.cn:2006`，SSH `root@192.168.1.25`，代码在容器 `jinglei-chat` 的 `/app`，配置在 `/data/jinglei-chat/.env`；MySQL 容器 `mysql`（库 `jllt`）。服务器 curl 走失效代理，测本地端口须 `env -u http_proxy -u https_proxy ...`。

**第61条【发布流程】** 默认 `git push` 推 `origin`（内网 Gitea）与 `gitee`（公开，仅 main）；GitHub 网络不稳，仅需要时人工 `git push github main`。推前必查 `git remote -v`（pushurl 曾误指致私有外泄）。服务器取码后 overlay 重建：`docker build -f Dockerfile.overlay -t jinglei-chat:local .` → `docker compose up -d --force-recreate --no-build jinglei-chat`。服务器不能完整 build（依赖未变时走 `docker cp` + `docker commit` 亦可）；新增依赖须打 tar 上传并 COPY 进 `node_modules`。Gitee 502 因代理注入，推时 `env -u https_proxy -u HTTPS_PROXY -u http_proxy -u HTTP_PROXY git push gitee main`。

**第62条【构建参数】** 完整构建国内网络必须给源：`APT_MIRROR=mirrors.aliyun.com`、`NPM_REGISTRY=https://registry.npmmirror.com`、`BUILD_JOBS=2`（小内存机器给 1~2，否则 `cc1plus` OOM）。mediasoup worker 从 GitHub 下子项目（30~50MB）约 30 分钟，日志看不到进度但 `subprojects/packagecache/tmp*` 在长大。纯静态改动也必须重建镜像，否则旧镜像继续运行。

**第63条【网络】** 宝塔 nginx 2006 → 容器 3006，MCP 反代 `/jinglei-mcp/` → 3007。HTTPS 由 nginx 终结正式证书，项目内不附带自签证书。`trimdata.cn` 的 CDN 只转 TCP，WebRTC UDP 必须 frp 同端口映射（UDP 40000-40030）；SFU 公告 `SFU_ANNOUNCED_IP=trimdata.cn`，本地测试用 `127.0.0.1`。nginx stream 对 40000-40015 同端口透传，coturn 监听 40016、relay 40017-40030（`external-ip=trimdata.cn`）。只映射 2006 能通信令但媒体黑屏。

**第64条【校验】** 部署后 `curl -k https://trimdata.cn:2006/` 应 200；`docker logs jinglei-chat` 应见 `[MySQL] 已连接 mysql:3306/jllt（直连，无 SQLite 镜像）` 与 `[SFU] mediasoup worker 已启动`；`iceTransportPolicy:'relay'` 可从 `turn:trimdata.cn:40016` 拿到 relay 候选。生产开启鉴权后 WS 握手必须带有效 session cookie，真机脚本须先真实登录。

**第65条【MCP】** 入站 MCP（`integrations/mcp/`）把 IM 能力开放给外部 AI，独立 pm2 进程：`pm2 start integrations/mcp/ecosystem.config.js --env production && pm2 save`；pm2 daemon 重启会丢进程，需重启并 save。出站 MCP（`lib/agent/mcp-client.js`）供智能体调外部工具。两条线都不删，但未完成产品化，不得对外宣称「已验收」。

**第66条【真机调试】** 手机 `192.168.1.9`，adb 在 `F:/android-sdk/platform-tools/adb.exe`。Android 11+ 先 `adb pair <配对IP:端口> <6位码>` 再 mDNS 连接。Capacitor debug 包开 WebView 调试：`adb forward tcp:9223 localabstract:webview_devtools_remote_<PID>`，用 `test/manual/cdp.js` 直连 page websocket（Playwright `connectOverCDP` 连 WebView 会报 context 不支持）。原生壳逻辑改动必须重打包 APK，否则真机跑旧代码。

## 第三编 任务管理

**第67条【待办登记】** 所有待进行工作（用户反馈、缺陷、未完成需求、后续优化）必须在内网 Gitea 对应项目 `jingma/jinglei-chat`（`http://192.168.1.25:3000`）以 Issue 维护：一条事项一个 Issue，写清现象、复现路径、验收标准与关联提交；完成后关闭并引用提交号。禁止只靠聊天记录、本地清单或手册流水账跟踪待办。本条为强制约定，新增待办时先建 Issue 再动手。

## 附则

**第68条【历史与解释】** 阶段验收数字、提交号、历史问题细节见 `docs/HANDBOOK.md` 卷四；本规约不重复记录。规约与手册冲突时以本规约的强制约定为准，事实性历史以手册为准。修订本规约须保持条文编号稳定，新增规则另起条号，不覆盖旧条。
