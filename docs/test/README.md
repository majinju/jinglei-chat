# 测试用例活清单

> 本文件由 `node scripts/dev/gen-test-list.js` 按 AGENTS.md §2.12 自动生成，是**活清单**而非交付物。
> 每条用例可定位到 `文件#test名称`；新增/删除用例后重跑生成脚本，`--check` 校验是否过期。

## 运行

```bash
node --test test/unit          # 单元
node --test test/integration   # 集成（需 Docker/临时实例）
DEPLOY_URL=https://trimdata.cn:2006 node --test test/acceptance   # 部署后真实环境（凭据由环境变量注入，见 §P8.2）
```

## 统计

| 层 | 用例数 |
|---|---:|
| (a) 单元 | 369 |
| (b) 集成 | 10 |
| (c) 真实环境 | 23 |
| (c) 部署验收 | 3 |
| **合计** | **405** |

## (a) 单元

| 编号（文件#用例名） | 断言/用途 |
|---|---|
| `unit:account-type#account_type：新库 users 含 account_type、无旧列、普通账号默认 1` | account_type：新库 users 含 account_type、无旧列、普通账号默认 1 |
| `unit:account-type#account_type：老库回填 is_system=1→2 / is_gateway=1→4 后删旧列，且可重复迁移` | account_type：老库回填 is_system=1→2 / is_gateway=1→4 后删旧列，且可重复迁移 |
| `unit:account-type#account_type：对外对象、分页列表与好友资料统一返回 accountType` | account_type：对外对象、分页列表与好友资料统一返回 accountType |
| `unit:account-type#account_type：密码登录只允许普通账号，拒绝系统/智能体/网关` | account_type：密码登录只允许普通账号，拒绝系统/智能体/网关 |
| `unit:account-type#account_type：票据兑换拒绝系统/智能体账号，允许网关账号` | account_type：票据兑换拒绝系统/智能体账号，允许网关账号 |
| `unit:account-type#account_type：网关候选与客服人员候选按 account_type 过滤` | account_type：网关候选与客服人员候选按 account_type 过滤 |
| `unit:account-type#account_type：管理员删除保护仅允许删除普通账号` | account_type：管理员删除保护仅允许删除普通账号 |
| `unit:account-type#account_type：MySQL DDL 与各服务源码不再残留旧列` | account_type：MySQL DDL 与各服务源码不再残留旧列 |
| `unit:account-type#account_type：MySQL 老库回填后删旧列，旧列不存在时跳过（mock 驱动）` | account_type：MySQL 老库回填后删旧列，旧列不存在时跳过（mock 驱动） |
| `unit:agent-dm-hook#普通用户不触发智能体引擎` | 普通用户不触发智能体引擎 |
| `unit:agent-dm-hook#智能体回复落库并推送给发起用户` | 智能体回复落库并推送给发起用户 |
| `unit:agent-dm-hook#群聊 @智能体：回复落在群会话并推送给所有群成员` | 群聊 @智能体：回复落在群会话并推送给所有群成员 |
| `unit:agent-dm-hook#群聊 @未入群机器人不触发（无自动入群能力时）` | 群聊 @未入群机器人不触发（无自动入群能力时） |
| `unit:agent-dm-hook#群聊 @未入群机器人时自动入群并回复` | 群聊 @未入群机器人时自动入群并回复 |
| `unit:agent-dm-hook#普通会话中 @智能体：原地回复并推送给会话双方` | 普通会话中 @智能体：原地回复并推送给会话双方 |
| `unit:agent-dm-hook#工具动作以独立消息回写会话` | 工具动作以独立消息回写会话 |
| `unit:agent-dm-hook#思考过程写入 meta.think，不污染可见正文` | 思考过程写入 meta.think，不污染可见正文 |
| `unit:agent-dm-hook#停用的智能体不生成回复` | 停用的智能体不生成回复 |
| `unit:agent-dm-hook#非文本消息不触发智能体` | 非文本消息不触发智能体 |
| `unit:agent-dm-hook#按智能体白名单构造的工具注册表必须注入引擎` | 按智能体白名单构造的工具注册表必须注入引擎 |
| `unit:agent-engine#reply 用系统提示词与会话历史构造上下文` | reply 用系统提示词与会话历史构造上下文 |
| `unit:agent-engine#reply 执行工具调用后再生成最终回复` | reply 执行工具调用后再生成最终回复 |
| `unit:agent-engine#LLM 失败时返回友好回执而不是抛错` | LLM 失败时返回友好回执而不是抛错 |
| `unit:agent-engine#maxHistory 限制送入模型的上下文长度` | maxHistory 限制送入模型的上下文长度 |
| `unit:agent-engine#工具动作消息以可读摘要进入上下文` | 工具动作消息以可读摘要进入上下文 |
| `unit:agent-engine#模型把工具调用写成纯文本标签时仍执行工具，并清洗回复` | 模型把工具调用写成纯文本标签时仍执行工具，并清洗回复 |
| `unit:agent-engine#纯文本里编造的非白名单工具不得执行` | 纯文本里编造的非白名单工具不得执行 |
| `unit:agent-memory#记忆按用户与智能体隔离` | 记忆按用户与智能体隔离 |
| `unit:agent-memory#记忆增删改查与归属校验` | 记忆增删改查与归属校验 |
| `unit:agent-memory#promptFor 只注入当前用户+当前智能体的记忆` | promptFor 只注入当前用户+当前智能体的记忆 |
| `unit:agent-memory#引擎回复时把该用户记忆拼入 system prompt` | 引擎回复时把该用户记忆拼入 system prompt |
| `unit:agent-memory#无记忆时 system prompt 保持原样` | 无记忆时 system prompt 保持原样 |
| `unit:agent-memory#记忆读取失败时回复降级为无记忆，不抛错` | 记忆读取失败时回复降级为无记忆，不抛错 |
| `unit:agent-store#智能体 CRUD 与 JSON 字段解析` | 智能体 CRUD 与 JSON 字段解析 |
| `unit:agent-store#技能与 MCP 服务 CRUD` | 技能与 MCP 服务 CRUD |
| `unit:approval-store#待确认记录只有会话参与者可以审批` | 待确认记录只有会话参与者可以审批 |
| `unit:approval-store#超时记录不再出现在待确认列表` | 超时记录不再出现在待确认列表 |
| `unit:approval-store#findPending 按会话和工具名定位，resolve 写入决策人` | findPending 按会话和工具名定位，resolve 写入决策人 |
| `unit:apps-groups#应用中心分组结构：三组标题按钮 + panel + ARIA 关联齐全` | 应用中心分组结构：三组标题按钮 + panel + ARIA 关联齐全 |
| `unit:apps-groups#chevron：单路径线性 SVG，aria-hidden / focusable / pointer-events 齐全` | chevron：单路径线性 SVG，aria-hidden / focusable / pointer-events 齐全 |
| `unit:apps-groups#首帧同步：#appsNav 之后紧跟内联脚本，只同步 DOM 不写存储` | 首帧同步：#appsNav 之后紧跟内联脚本，只同步 DOM 不写存储 |
| `unit:apps-groups#CSS：两态盒模型一致、grid 折叠动画、内描边焦点、hover/移动/reduced-motion` | CSS：两态盒模型一致、grid 折叠动画、内描边焦点、hover/移动/reduced-motion |
| `unit:apps-groups#app.js：状态读取/持久化/焦点救援/权限联动逻辑齐全` | app.js：状态读取/持久化/焦点救援/权限联动逻辑齐全 |
| `unit:apps-groups#npm test 已收录分组折叠单测` | npm test 已收录分组折叠单测 |
| `unit:asr-provider#本地成功：登录后上传音频并返回文本，不触碰云端` | 本地成功：登录后上传音频并返回文本，不触碰云端 |
| `unit:asr-provider#JWT 缓存：多次识别只登录一次` | JWT 缓存：多次识别只登录一次 |
| `unit:asr-provider#本地返回 401 时强制重新登录并重试，仍不走云端` | 本地返回 401 时强制重新登录并重试，仍不走云端 |
| `unit:asr-provider#本地失败回退云端智谱（harness 把错误包在 200 响应里）` | 本地失败回退云端智谱（harness 把错误包在 200 响应里） |
| `unit:asr-provider#本地 HTTP 500 也回退云端` | 本地 HTTP 500 也回退云端 |
| `unit:asr-provider#配置开关：ASR_PROVIDER=cloud 直接走云端，完全不访问 harness` | 配置开关：ASR_PROVIDER=cloud 直接走云端，完全不访问 harness |
| `unit:asr-provider#配置开关：ASR_FALLBACK_CLOUD=0 时本地失败直接抛错` | 配置开关：ASR_FALLBACK_CLOUD=0 时本地失败直接抛错 |
| `unit:asr-provider#未配置本地账号密码时回退云端，并保留可诊断错误` | 未配置本地账号密码时回退云端，并保留可诊断错误 |
| `unit:asr-provider#P29 失败路径回填 asrCode：本地失败可读，云端全失败收敛为 ASR_FAILED` | P29 失败路径回填 asrCode：本地失败可读，云端全失败收敛为 ASR_FAILED |
| `unit:asr-provider#fileExt：常见浏览器录音格式与 WAV 魔数兜底` | fileExt：常见浏览器录音格式与 WAV 魔数兜底 |
| `unit:asr-provider#API 调用点：transcribe 与 voice-turn 都走 provider，不再直连云端 service` | API 调用点：transcribe 与 voice-turn 都走 provider，不再直连云端 service |
| `unit:auth-http#auth-http: /api/config 白名单不含敏感项，演示模式可见` | auth-http: /api/config 白名单不含敏感项，演示模式可见 |
| `unit:auth-http#auth-http: 注册→me→登出→me 全链路` | auth-http: 注册→me→登出→me 全链路 |
| `unit:auth-http#auth-http: 手机号和邮箱都能登录，错密码 401` | auth-http: 手机号和邮箱都能登录，错密码 401 |
| `unit:auth-http#auth-http: 未登录 /api/me 返回 401` | auth-http: 未登录 /api/me 返回 401 |
| `unit:auth-http#auth-http: AUTH_ENABLED=0 时门禁关闭（开发/测试兼容）` | auth-http: AUTH_ENABLED=0 时门禁关闭（开发/测试兼容） |
| `unit:auth#auth: sendCode 生成6位码并发信，60s 内不可重发` | auth: sendCode 生成6位码并发信，60s 内不可重发 |
| `unit:auth#auth: register 验证码正确→建号；错误验证码被拒` | auth: register 验证码正确→建号；错误验证码被拒 |
| `unit:auth#auth: register 重复账号被拒` | auth: register 重复账号被拒 |
| `unit:auth#auth: login 手机号与邮箱都能登录，密码错误被拒` | auth: login 手机号与邮箱都能登录，密码错误被拒 |
| `unit:auth#auth: 会话签发/解析/撤销，过期失效` | auth: 会话签发/解析/撤销，过期失效 |
| `unit:auth#auth: 演示模式 sendCode 返回 devCode 供页面显示` | auth: 演示模式 sendCode 返回 devCode 供页面显示 |
| `unit:auth#auth: 忘记密码——未注册邮箱被拒，注册邮箱可收重置码` | auth: 忘记密码——未注册邮箱被拒，注册邮箱可收重置码 |
| `unit:auth#auth: 重置密码——新密码生效、旧密码失效、会话全部吊销` | auth: 重置密码——新密码生效、旧密码失效、会话全部吊销 |
| `unit:chat-video#T-7 mediaKind：mp4/webm 魔数识别，图片与随机数据不误判` | T-7 mediaKind：mp4/webm 魔数识别，图片与随机数据不误判 |
| `unit:chat-video#T-7 聊天上传：mp4 标记 video=true 且按 mp4 存储` | T-7 聊天上传：mp4 标记 video=true 且按 mp4 存储 |
| `unit:chat-video#T-7 聊天上传：webm 同样识别为视频` | T-7 聊天上传：webm 同样识别为视频 |
| `unit:chat-video#T-7 聊天上传：图片识别不被破坏（回归）` | T-7 聊天上传：图片识别不被破坏（回归） |
| `unit:chat-video#T-7 聊天文件读取：mp4 内联响应 Content-Type=video/mp4 可供 <video> 播放` | T-7 聊天文件读取：mp4 内联响应 Content-Type=video/mp4 可供 <video> 播放 |
| `unit:chat-video#T-7 聊天上传：危险扩展名仍被拒绝（回归）` | T-7 聊天上传：危险扩展名仍被拒绝（回归） |
| `unit:chat-video#T-7 朋友圈上传：mp4 可上传并返回视频 URL` | T-7 朋友圈上传：mp4 可上传并返回视频 URL |
| `unit:chat-video#T-7 朋友圈上传：webm 可上传` | T-7 朋友圈上传：webm 可上传 |
| `unit:chat-video#T-7 朋友圈读取：视频按 video/mp4 内联返回` | T-7 朋友圈读取：视频按 video/mp4 内联返回 |
| `unit:chat-video#T-7 朋友圈发布：视频 URL 不被 createMomentPost 白名单过滤（走查发现的第三个同类缺陷）` | T-7 朋友圈发布：视频 URL 不被 createMomentPost 白名单过滤（走查发现的第三个同类缺陷） |
| `unit:chat-video#T-7 朋友圈上传：非白名单垃圾数据仍被拒绝（回归）` | T-7 朋友圈上传：非白名单垃圾数据仍被拒绝（回归） |
| `unit:chat-video#T-7 前端契约：三处发图入口接受 video/*，气泡有视频渲染分支` | T-7 前端契约：三处发图入口接受 video/*，气泡有视频渲染分支 |
| `unit:chat#chat: 群聊发送落库并广播给房间成员` | chat: 群聊发送落库并广播给房间成员 |
| `unit:chat#chat: 群聊历史返回` | chat: 群聊历史返回 |
| `unit:chat#chat: 私聊需互为好友，在线直推 + 离线落库` | chat: 私聊需互为好友，在线直推 + 离线落库 |
| `unit:chat#chat: 好友搜索→申请→同意→列表全流程` | chat: 好友搜索→申请→同意→列表全流程 |
| `unit:chat#chat: 好友申请方向区分（发起方不能同意自己）` | chat: 好友申请方向区分（发起方不能同意自己） |
| `unit:chat#chat: 撤回自己发出的申请` | chat: 撤回自己发出的申请 |
| `unit:chat#chat: 未知非聊天类型不处理（交回 signaling）` | chat: 未知非聊天类型不处理（交回 signaling） |
| `unit:chat#chat: 私聊历史分页——每页 20 条、hasMore、beforeSeq 向前翻页` | chat: 私聊历史分页——每页 20 条、hasMore、beforeSeq 向前翻页 |
| `unit:config#config: 默认值与历史 server.js 逐字一致` | config: 默认值与历史 server.js 逐字一致 |
| `unit:config#config: 环境变量覆盖与逗号拆分` | config: 环境变量覆盖与逗号拆分 |
| `unit:config#config: 非法数字回退到默认值` | config: 非法数字回退到默认值 |
| `unit:config#config: 演示模式开发环境可开、生产环境强制关闭` | config: 演示模式开发环境可开、生产环境强制关闭 |
| `unit:config#config: P2/P3 预留键（auth/mail/seed）结构齐全` | config: P2/P3 预留键（auth/mail/seed）结构齐全 |
| `unit:config#config: 种子账号默认值（姓名管理员，密码空由脚本生成）` | config: 种子账号默认值（姓名管理员，密码空由脚本生成） |
| `unit:config#config: P28 TTS 字段默认值与覆盖（与 ASR 同源、路径外置）` | config: P28 TTS 字段默认值与覆盖（与 ASR 同源、路径外置） |
| `unit:config#config: P29 语音诊断快照只含布尔/路径/模型名，不含任何密钥或 JWT` | config: P29 语音诊断快照只含布尔/路径/模型名，不含任何密钥或 JWT |
| `unit:config#config: harness 密码为空时 configured=false（TTS_LOCAL_NOT_CONFIGURED 根因可诊断）` | config: harness 密码为空时 configured=false（TTS_LOCAL_NOT_CONFIGURED 根因可诊断） |
| `unit:config#config: .env 文件加载，真实环境变量优先` | config: .env 文件加载，真实环境变量优先 |
| `unit:db-auth#db-auth: createUser + 双账号查询 + 唯一约束` | db-auth: createUser + 双账号查询 + 唯一约束 |
| `unit:db-auth#db-auth: 返回的 user 不含 password_hash` | db-auth: 返回的 user 不含 password_hash |
| `unit:db-auth#db-auth: 验证码正确/错误/过期/超限/发送间隔` | db-auth: 验证码正确/错误/过期/超限/发送间隔 |
| `unit:db-auth#db-auth: 会话 CRUD` | db-auth: 会话 CRUD |
| `unit:db-chat#db-chat: 群聊会话 upsert 去重 + 私聊会话规范化` | db-chat: 群聊会话 upsert 去重 + 私聊会话规范化 |
| `unit:db-chat#db-chat: 消息追加/排序/clientMid 去重/seq 递增` | db-chat: 消息追加/排序/clientMid 去重/seq 递增 |
| `unit:db-chat#db-chat: 好友申请-同意-拉黑状态机` | db-chat: 好友申请-同意-拉黑状态机 |
| `unit:db-chat#db-chat: 通讯录分组与成员` | db-chat: 通讯录分组与成员 |
| `unit:db-chat#db-chat: 按手机/邮箱/姓名搜索用户` | db-chat: 按手机/邮箱/姓名搜索用户 |
| `unit:db-chat#db-chat: 录音录像列表只返回有文件的记录，过滤无文件的通话历史` | db-chat: 录音录像列表只返回有文件的记录，过滤无文件的通话历史 |
| `unit:db#db: 迁移幂等，7 张表与关键索引齐全` | db: 迁移幂等，7 张表与关键索引齐全 |
| `unit:db#db: users 表字段与唯一约束正确` | db: users 表字段与唯一约束正确 |
| `unit:db#db: 种子管理员可建，bcrypt 可校验，幂等不重复` | db: 种子管理员可建，bcrypt 可校验，幂等不重复 |
| `unit:db#db: 未提供密码时生成强密码，仅返回一次明文` | db: 未提供密码时生成强密码，仅返回一次明文 |
| `unit:db#db: generateStrongPassword 每次不同且满足复杂度` | db: generateStrongPassword 每次不同且满足复杂度 |
| `unit:db#db: createDb 支持 DATA_DIR 落盘与外键/ WAL 开启` | db: createDb 支持 DATA_DIR 落盘与外键/ WAL 开启 |
| `unit:duty-flow#值守呼叫链路：网关账号 duty-call → 坐席 incoming` | 值守呼叫链路：网关账号 duty-call → 坐席 incoming |
| `unit:duty#客服：密钥建号 + 一次性票据自动登录` | 客服：密钥建号 + 一次性票据自动登录 |
| `unit:duty#客服：三层（服务单位/坐席/客服人员）与按设备路由` | 客服：三层（服务单位/坐席/客服人员）与按设备路由 |
| `unit:duty#客服：预检先行——没人在岗时换票直接失败（不再停在呼叫中）` | 客服：预检先行——没人在岗时换票直接失败（不再停在呼叫中） |
| `unit:duty#客服：服务单位列表分页与关键词（上万单位不吃内存）` | 客服：服务单位列表分页与关键词（上万单位不吃内存） |
| `unit:duty#客服：反向呼叫只限自己坐席绑定的网关（跨单位不行）` | 客服：反向呼叫只限自己坐席绑定的网关（跨单位不行） |
| `unit:duty#客服：反叫范围是「坐席」不是「单位」——同单位不同坐席互相不能呼` | 客服：反叫范围是「坐席」不是「单位」——同单位不同坐席互相不能呼 |
| `unit:duty#客服：坐席内人员分页、删除保护与设备解绑` | 客服：坐席内人员分页、删除保护与设备解绑 |
| `unit:duty#客服：duty-call 复用现有呼叫状态机` | 客服：duty-call 复用现有呼叫状态机 |
| `unit:duty#客服：无人接听的原因要说清楚——「没人值班」和「值班但都离线」不是一回事` | 客服：无人接听的原因要说清楚——「没人值班」和「值班但都离线」不是一回事 |
| `unit:flow-admin-page#流程编排页：管理员专用页面与拖拽脚本齐全` | 流程编排页：管理员专用页面与拖拽脚本齐全 |
| `unit:flow-admin-page#页面入口：管理页链接与管理员鉴权白名单` | 页面入口：管理页链接与管理员鉴权白名单 |
| `unit:flow-admin-page#AI 语音/视频电话：复用普通通话按钮，浮层支持摄像头画面` | AI 语音/视频电话：复用普通通话按钮，浮层支持摄像头画面 |
| `unit:flow-admin-page#语音电话后端：ASR → 智能体 → TTS 且落库为通话消息` | 语音电话后端：ASR → 智能体 → TTS 且落库为通话消息 |
| `unit:flow-admin-page#AI 通话与普通通话一致：挂断上报 call-end 生成通话记录` | AI 通话与普通通话一致：挂断上报 call-end 生成通话记录 |
| `unit:flow-admin-page#长内容显示：会话列表两行预览 + 全文 title + 正文保留换行` | 长内容显示：会话列表两行预览 + 全文 title + 正文保留换行 |
| `unit:flow-admin-page#审批恢复失败不再伪装成` | 审批恢复失败不再伪装成 |
| `unit:flow-engine#流程存储：按 agent_user_id 绑定，管理员配置与终端用户无关` | 流程存储：按 agent_user_id 绑定，管理员配置与终端用户无关 |
| `unit:flow-engine#可视化流程：开始 → 上下文 → 模型 → 结束 能返回模型回复` | 可视化流程：开始 → 上下文 → 模型 → 结束 能返回模型回复 |
| `unit:flow-engine#可视化流程：条件分支按模型文本走 match/else` | 可视化流程：条件分支按模型文本走 match/else |
| `unit:flow-engine#可视化流程：敏感工具先人工确认，确认记录带 flowId` | 可视化流程：敏感工具先人工确认，确认记录带 flowId |
| `unit:gateway-entry#网关来源识别：duty-client 暴露 fromGateway 与 backUrl` | 网关来源识别：duty-client 暴露 fromGateway 与 backUrl |
| `unit:gateway-entry#一级菜单提供「返回大屏」按钮，仅网关入口显示` | 一级菜单提供「返回大屏」按钮，仅网关入口显示 |
| `unit:gateway-entry#app.js：网关入口自动进会议加入标签并绑定返回大屏` | app.js：网关入口自动进会议加入标签并绑定返回大屏 |
| `unit:gateway-entry#返回大屏按钮只在会议应用相关的一级菜单中出现，不与普通用户混淆` | 返回大屏按钮只在会议应用相关的一级菜单中出现，不与普通用户混淆 |
| `unit:group-chat#group: 创建群、成员列表、群消息落库并广播` | group: 创建群、成员列表、群消息落库并广播 |
| `unit:group-chat#group: 非成员不能发消息，只有群主可解散` | group: 非成员不能发消息，只有群主可解散 |
| `unit:langgraph-engine#LangGraph：普通工具直接执行，不需要人工确认` | LangGraph：普通工具直接执行，不需要人工确认 |
| `unit:langgraph-engine#LangGraph：敏感工具在调用前中断，确认后才执行` | LangGraph：敏感工具在调用前中断，确认后才执行 |
| `unit:langgraph-engine#LangGraph：拒绝后不执行工具，并生成取消回执` | LangGraph：拒绝后不执行工具，并生成取消回执 |
| `unit:langgraph-engine#LangGraph：模型文本里的 <tool_call> 同样触发人工确认` | LangGraph：模型文本里的 <tool_call> 同样触发人工确认 |
| `unit:langgraph-engine#LangGraph：待确认提示不进入模型上下文，避免模型照抄而不调工具` | LangGraph：待确认提示不进入模型上下文，避免模型照抄而不调工具 |
| `unit:langgraph-engine#LangGraph：已确认/取消的审批回执与照抄的伪工具文本不进上下文` | LangGraph：已确认/取消的审批回执与照抄的伪工具文本不进上下文 |
| `unit:langgraph-engine#LangGraph：LLM 异常返回友好提示而不是抛错` | LangGraph：LLM 异常返回友好提示而不是抛错 |
| `unit:langgraph-persistence#审批记录跨实例恢复：重启后仍可列出并决策` | 审批记录跨实例恢复：重启后仍可列出并决策 |
| `unit:langgraph-persistence#checkpointer 跨实例恢复 checkpoint 与 pendingWrites` | checkpointer 跨实例恢复 checkpoint 与 pendingWrites |
| `unit:langgraph-persistence#模拟服务重启：新引擎凭持久化的审批与图状态恢复执行` | 模拟服务重启：新引擎凭持久化的审批与图状态恢复执行 |
| `unit:langgraph-persistence#checkpoint 丢失时凭审批记录里的工具调用仍能恢复执行` | checkpoint 丢失时凭审批记录里的工具调用仍能恢复执行 |
| `unit:llm-client#llm-client: 普通文本成功，校验请求体/头/URL 与默认参数` | llm-client: 普通文本成功，校验请求体/头/URL 与默认参数 |
| `unit:llm-client#llm-client: 把 content 里的 <think> 拆成 think，不混入可见答案` | llm-client: 把 content 里的 <think> 拆成 think，不混入可见答案 |
| `unit:llm-client#llm-client: 自定义 baseUrl 去尾斜杠，并映射 tools/tool_choice/temperature/maxTokens` | llm-client: 自定义 baseUrl 去尾斜杠，并映射 tools/tool_choice/temperature/maxTokens |
| `unit:llm-client#llm-client: tool_calls 解析为对象，解析失败保留原字符串并放 _raw` | llm-client: tool_calls 解析为对象，解析失败保留原字符串并放 _raw |
| `unit:llm-client#llm-client: 401 错误不泄露 apiKey / Authorization，响应体截断到 500 字符` | llm-client: 401 错误不泄露 apiKey / Authorization，响应体截断到 500 字符 |
| `unit:llm-client#llm-client: 超时抛出 LlmError code=TIMEOUT` | llm-client: 超时抛出 LlmError code=TIMEOUT |
| `unit:llm-client#llm-client: 调用方 signal 可中断请求（与外部 abort 组合）` | llm-client: 调用方 signal 可中断请求（与外部 abort 组合） |
| `unit:llm-client#llm-client: 缺少 apiKey 抛出 LlmError code=NO_KEY` | llm-client: 缺少 apiKey 抛出 LlmError code=NO_KEY |
| `unit:llm-client#llm-client: 非法 JSON 响应抛出 LlmError code=BAD_JSON` | llm-client: 非法 JSON 响应抛出 LlmError code=BAD_JSON |
| `unit:local-store-cache#空图片 blob 不写入原生缓存（相册空文件根因）` | 空图片 blob 不写入原生缓存（相册空文件根因） |
| `unit:local-store-cache#非空图片 blob 仍写入原生缓存（回归保护）` | 非空图片 blob 仍写入原生缓存（回归保护） |
| `unit:local-store-cache#初始化时投放 .nomedia 阻止相册收录缓存目录` | 初始化时投放 .nomedia 阻止相册收录缓存目录 |
| `unit:local-store-cache#缓存清理幂等：重复 init 不重复扫描原生目录` | 缓存清理幂等：重复 init 不重复扫描原生目录 |
| `unit:local-store-cache#原生写文件不得传 encoding:base64（真机灰色占位图根因）` | 原生写文件不得传 encoding:base64（真机灰色占位图根因） |
| `unit:local-store-cache#升级时清理历史 base64 文本伪图片（缓存可重建）` | 升级时清理历史 base64 文本伪图片（缓存可重建） |
| `unit:local-store-cache#升级迁移只执行一次（localStorage 标记持久化）` | 升级迁移只执行一次（localStorage 标记持久化） |
| `unit:mail#mail: formatCodeEmail 含验证码与有效期` | mail: formatCodeEmail 含验证码与有效期 |
| `unit:mail#mail: sendCode 用注入 transport 发给指定邮箱` | mail: sendCode 用注入 transport 发给指定邮箱 |
| `unit:mail#mail: 演示模式（demoMode=true）不发真实邮件` | mail: 演示模式（demoMode=true）不发真实邮件 |
| `unit:mail#mail: 发信失败抛出可识别错误` | mail: 发信失败抛出可识别错误 |
| `unit:mcp-client#mcp-client: 握手写入 initialize 与 initialized，忽略服务器 notification` | mcp-client: 握手写入 initialize 与 initialized，忽略服务器 notification |
| `unit:mcp-client#mcp-client: listTools 返回 tools 数组` | mcp-client: listTools 返回 tools 数组 |
| `unit:mcp-client#mcp-client: callTool 发送 name/arguments 并返回解析结果` | mcp-client: callTool 发送 name/arguments 并返回解析结果 |
| `unit:mcp-client#mcp-client: callTool 遇到 isError=true 时抛错` | mcp-client: callTool 遇到 isError=true 时抛错 |
| `unit:mcp-client#tools: definitions 遵守白名单，fan.set 定义完整` | tools: definitions 遵守白名单，fan.set 定义完整 |
| `unit:mcp-client#tools: fan.set 开机调用模板，关机仅提示且不乱发` | tools: fan.set 开机调用模板，关机仅提示且不乱发 |
| `unit:mcp-client#tools: 兼容模型生成的 power 参数别名` | tools: 兼容模型生成的 power 参数别名 |
| `unit:mcp-client#tools: 不在白名单的工具抛 ToolDeniedError` | tools: 不在白名单的工具抛 ToolDeniedError |
| `unit:mcp-client#mcp-client: 请求超时抛错，stderr 截断且不泄露完整敏感配置` | mcp-client: 请求超时抛错，stderr 截断且不泄露完整敏感配置 |
| `unit:mcp-http#HTTP MCP：初始化 → 浏览器认证 → 以该用户身份查询状态` | HTTP MCP：初始化 → 浏览器认证 → 以该用户身份查询状态 |
| `unit:mcp-http#HTTP MCP：认证回调即时注入已存在的会话，无需每个操作重新登录` | HTTP MCP：认证回调即时注入已存在的会话，无需每个操作重新登录 |
| `unit:mcp-http#HTTP MCP：反代子路径下认证页回调地址自动带前缀` | HTTP MCP：反代子路径下认证页回调地址自动带前缀 |
| `unit:mcp-server#MCP initialize / tools/list / ping 协议正确` | MCP initialize / tools/list / ping 协议正确 |
| `unit:mcp-server#在线登录后再通过 WS 收发消息` | 在线登录后再通过 WS 收发消息 |
| `unit:mcp-server#未登录时工具调用返回结构化错误而不是崩溃` | 未登录时工具调用返回结构化错误而不是崩溃 |
| `unit:mcp-server#通讯录与审批工具走正确接口` | 通讯录与审批工具走正确接口 |
| `unit:mcp-server#WS 地址由 HTTP 地址推导并带上会话令牌` | WS 地址由 HTTP 地址推导并带上会话令牌 |
| `unit:meeting-entry#会议入口：standby 票不预检坐席在线，签票兑换成可用会话` | 会议入口：standby 票不预检坐席在线，签票兑换成可用会话 |
| `unit:memory-tool#memory tool: 未勾选白名单时不提供定义` | memory tool: 未勾选白名单时不提供定义 |
| `unit:memory-tool#memory tool: 勾选后提供定义且描述包含主动维护` | memory tool: 勾选后提供定义且描述包含主动维护 |
| `unit:memory-tool#memory tool: add 写入当前用户/智能体并按规则淘汰最旧` | memory tool: add 写入当前用户/智能体并按规则淘汰最旧 |
| `unit:memory-tool#memory tool: list 可查看记忆，update/delete 校验归属` | memory tool: list 可查看记忆，update/delete 校验归属 |
| `unit:memory-tool#memory tool: 缺上下文或空内容返回可读错误，不抛异常` | memory tool: 缺上下文或空内容返回可读错误，不抛异常 |
| `unit:model-config#模型供应商 CRUD 与密钥掩码` | 模型供应商 CRUD 与密钥掩码 |
| `unit:model-config#按模型名解析对应供应商凭据` | 按模型名解析对应供应商凭据 |
| `unit:model-config#无密钥的远程供应商不得保存；历史脏数据回退环境变量凭据` | 无密钥的远程供应商不得保存；历史脏数据回退环境变量凭据 |
| `unit:model-config#P32：重名保存返回可读错误，不再暴露 Duplicate entry` | P32：重名保存返回可读错误，不再暴露 Duplicate entry |
| `unit:model-config#供应商预设：含阿里云且不含任何密钥，OpenAI 兼容 URL 可直接填充` | 供应商预设：含阿里云且不含任何密钥，OpenAI 兼容 URL 可直接填充 |
| `unit:native-bridge#浏览器模式下原生桥接安全降级` | 浏览器模式下原生桥接安全降级 |
| `unit:native-bridge#本地聊天记录可写入、去重并按 seq 排序` | 本地聊天记录可写入、去重并按 seq 排序 |
| `unit:openapi-page#对接规范页：未登录跳登录、普通客服 403、管理员 200` | 对接规范页：未登录跳登录、普通客服 403、管理员 200 |
| `unit:openapi-page#对接规范页：关掉鉴权（开发模式）时不拦，方便本地看文档` | 对接规范页：关掉鉴权（开发模式）时不拦，方便本地看文档 |
| `unit:openapi-page#服务单位清单是管理视图：普通客服不能全量拉取` | 服务单位清单是管理视图：普通客服不能全量拉取 |
| `unit:openapi-page#默认服务单位：空库播种 flag=default，与网关默认 DUTY_FLAG 对齐` | 默认服务单位：空库播种 flag=default，与网关默认 DUTY_FLAG 对齐 |
| `unit:openapi#Open API：密钥校验` | Open API：密钥校验 |
| `unit:openapi#Open API：账号登记幂等 + 查找` | Open API：账号登记幂等 + 查找 |
| `unit:openapi#Open API：设备账号票据可兑换为标准账号会话` | Open API：设备账号票据可兑换为标准账号会话 |
| `unit:openapi#Open API：按账号直呼票据带 autocallUser 参数与被叫 userId` | Open API：按账号直呼票据带 autocallUser 参数与被叫 userId |
| `unit:openapi#Open API：按标志呼叫经 duty 路由并调用信令层` | Open API：按标志呼叫经 duty 路由并调用信令层 |
| `unit:openapi#Open API：设置账号值守状态` | Open API：设置账号值守状态 |
| `unit:p29-ui-contract#P29 红线：P28 移动返回结构仍在（#settingsMenu / .form-subpage / 返回钩子）` | P29 红线：P28 移动返回结构仍在（#settingsMenu / .form-subpage / 返回钩子） |
| `unit:p29-ui-contract#P29 P0-2：PC 专属装饰统一挂 .pc-only-decor，920px 断点隐藏且 PC 规则不覆写` | P29 P0-2：PC 专属装饰统一挂 .pc-only-decor，920px 断点隐藏且 PC 规则不覆写 |
| `unit:p29-ui-contract#P29 P0-3：头像可点、首字兜底、面板未就绪时排队到 settings-ready` | P29 P0-3：头像可点、首字兜底、面板未就绪时排队到 settings-ready |
| `unit:p29-ui-contract#P29 Round1 防复发：头像图加载后仍是 44px，.avatar-image 不得用 height:auto 覆盖按钮高度` | P29 Round1 防复发：头像图加载后仍是 44px，.avatar-image 不得用 height:auto 覆盖按钮高度 |
| `unit:p29-ui-contract#P29 P0-4：移动端隐藏横向 .settings-nav，用左上角返回回分区菜单（无「切换分区」按钮）` | P29 P0-4：移动端隐藏横向 .settings-nav，用左上角返回回分区菜单（无「切换分区」按钮） |
| `unit:p29-ui-contract#P29 P0-4：客服 embed 隐藏顶部页签，独立页保留；支持 ?tab= 深链` | P29 P0-4：客服 embed 隐藏顶部页签，独立页保留；支持 ?tab= 深链 |
| `unit:p29-ui-contract#P29 P0-5：前端展示后端 ttsCode，证据写入 data-* 且用户文本仍用 textContent` | P29 P0-5：前端展示后端 ttsCode，证据写入 data-* 且用户文本仍用 textContent |
| `unit:p29-ui-contract#P29：断点与窄屏细则保持 920/430，未引入新依赖` | P29：断点与窄屏细则保持 920/430，未引入新依赖 |
| `unit:p29-ui-contract#P29/P32 提速+听完整：VAD 断句可配（默认1100ms）、立即发送入口、客服embed单列、聊聊宽屏居中、子应用隐藏切换条` | P29/P32 提速+听完整：VAD 断句可配（默认1100ms）、立即发送入口、客服embed单列、聊聊宽屏居中、子应用隐藏切换条 |
| `unit:p33-model-identity#P33：切换模型后智能体须如实报出当前模型名` | P33：切换模型后智能体须如实报出当前模型名 |
| `unit:p33-model-identity#P33：模型页选预设后保持编辑态，更新不会变新建` | P33：模型页选预设后保持编辑态，更新不会变新建 |
| `unit:p33-model-identity#P33：TTS 播放期间保持 busy，避免回音打断导致只播一点` | P33：TTS 播放期间保持 busy，避免回音打断导致只播一点 |
| `unit:p33-model-identity#P33：AI 视频为直播式全屏画面 + 文字浮层` | P33：AI 视频为直播式全屏画面 + 文字浮层 |
| `unit:p33-model-identity#P34：知识库/模型配置为控制台页内分区，不跳转不 iframe` | P34：知识库/模型配置为控制台页内分区，不跳转不 iframe |
| `unit:p33-model-identity#P34：编辑态选预设不清空字段，空密钥不抹掉凭据` | P34：编辑态选预设不清空字段，空密钥不抹掉凭据 |
| `unit:participation-store#双 DDL 同步：SQLite 与 MySQL 都建 agent_participations / agent_speech_events` | 双 DDL 同步：SQLite 与 MySQL 都建 agent_participations / agent_speech_events |
| `unit:participation-store#migrate 后新建表字段完整，重复迁移幂等` | migrate 后新建表字段完整，重复迁移幂等 |
| `unit:participation-store#活跃参会幂等，状态/发言时间/离开可更新` | 活跃参会幂等，状态/发言时间/离开可更新 |
| `unit:participation-store#发言轨迹记录用户文本与智能体回复及延迟字段` | 发言轨迹记录用户文本与智能体回复及延迟字段 |
| `unit:participation-store#afterGroupSend 旁路写参与记录与发言轨迹，且不影响原有回复与落库` | afterGroupSend 旁路写参与记录与发言轨迹，且不影响原有回复与落库 |
| `unit:participation-store#落库失败被吞掉，群回复流程照常完成` | 落库失败被吞掉，群回复流程照常完成 |
| `unit:participation-store#Hub 虚拟 peer 不进入 listPeers / 呼叫路由，只在 listVirtualPeers 可见` | Hub 虚拟 peer 不进入 listPeers / 呼叫路由，只在 listVirtualPeers 可见 |
| `unit:participation-store#前端群成员徽标：数据来自 participation 状态且复用现有样式变量` | 前端群成员徽标：数据来自 participation 状态且复用现有样式变量 |
| `unit:postmessage-origin#origin 归一化：拒绝通配符、路径、用户信息与非 http(s) 协议` | origin 归一化：拒绝通配符、路径、用户信息与非 http(s) 协议 |
| `unit:postmessage-origin#浏览器守卫：只接受可信父窗口，出站目标不使用通配符` | 浏览器守卫：只接受可信父窗口，出站目标不使用通配符 |
| `unit:postmessage-origin#票据：parentOrigin 与全局白名单在兑换时合并下发，非法声明被忽略` | 票据：parentOrigin 与全局白名单在兑换时合并下发，非法声明被忽略 |
| `unit:qwen-asr#qwen ASR：input_audio data URI + 取 message.content` | qwen ASR：input_audio data URI + 取 message.content |
| `unit:qwen-asr#qwen ASR：缺 key 抛错` | qwen ASR：缺 key 抛错 |
| `unit:qwen-asr#qwen ASR：HTTP 错误带 code` | qwen ASR：HTTP 错误带 code |
| `unit:qwen-asr#ASR provider qwen 模式：成功走 qwen` | ASR provider qwen 模式：成功走 qwen |
| `unit:qwen-asr#ASR provider qwen 模式：qwen 失败回退本地 harness` | ASR provider qwen 模式：qwen 失败回退本地 harness |
| `unit:qwen-tts#qwen TTS：专属端点 POST + 下载 audio.url，返回 wav` | qwen TTS：专属端点 POST + 下载 audio.url，返回 wav |
| `unit:qwen-tts#qwen TTS：缺 apiKey 直接抛错` | qwen TTS：缺 apiKey 直接抛错 |
| `unit:qwen-tts#qwen TTS：响应无 audio.url 时抛 TTS_QWEN_NO_URL` | qwen TTS：响应无 audio.url 时抛 TTS_QWEN_NO_URL |
| `unit:qwen-tts#TTS provider qwen 模式：qwen 成功时标记 fallback=qwen` | TTS provider qwen 模式：qwen 成功时标记 fallback=qwen |
| `unit:qwen-tts#TTS provider qwen 模式：qwen 失败回退本地 harness` | TTS provider qwen 模式：qwen 失败回退本地 harness |
| `unit:rag-client#rag: 缺配置时抛出 NO_CONFIG，不发请求` | rag: 缺配置时抛出 NO_CONFIG，不发请求 |
| `unit:rag-client#rag: query 走 Bearer 鉴权并返回答案与引用` | rag: query 走 Bearer 鉴权并返回答案与引用 |
| `unit:rag-client#rag: query 把 think 单独拆出，可见答案保持干净` | rag: query 把 think 单独拆出，可见答案保持干净 |
| `unit:rag-client#rag: query 非 2xx 抛 RagError，错误不泄露 apiKey` | rag: query 非 2xx 抛 RagError，错误不泄露 apiKey |
| `unit:rag-client#rag: 上游 500 原始 JSON 转成友好提示，不把内部错误抛给模型` | rag: 上游 500 原始 JSON 转成友好提示，不把内部错误抛给模型 |
| `unit:rag-client#rag: 上游普通错误只保留 error 字段，不泄漏其他内部字段` | rag: 上游普通错误只保留 error 字段，不泄漏其他内部字段 |
| `unit:rag-client#rag: 列出工作区与文档（AnythingLLM 文档在工作区详情里）` | rag: 列出工作区与文档（AnythingLLM 文档在工作区详情里） |
| `unit:rag-client#rag: 文档 metadata 是 JSON 字符串时解析标题与词数` | rag: 文档 metadata 是 JSON 字符串时解析标题与词数 |
| `unit:rag-client#rag: 文本入库走 /document/raw-text，带工作区与标题` | rag: 文本入库走 /document/raw-text，带工作区与标题 |
| `unit:rag-tool#rag tool: 未配置时不出现在工具定义里` | rag tool: 未配置时不出现在工具定义里 |
| `unit:rag-tool#rag tool: 配置后提供 OpenAI function 定义` | rag tool: 配置后提供 OpenAI function 定义 |
| `unit:rag-tool#rag tool: 白名单外拒绝` | rag tool: 白名单外拒绝 |
| `unit:rag-tool#rag tool: 调用返回答案与引用摘要` | rag tool: 调用返回答案与引用摘要 |
| `unit:rag-tool#rag tool: 检索失败返回可读错误而非抛异常` | rag tool: 检索失败返回可读错误而非抛异常 |
| `unit:room-access#注入 checkRoomAccess 拒绝时：不下发 room-joined，下发 room-join-denied` | 注入 checkRoomAccess 拒绝时：不下发 room-joined，下发 room-join-denied |
| `unit:room-access#checkRoomAccess 要求密码时：denied 携带 needPassword` | checkRoomAccess 要求密码时：denied 携带 needPassword |
| `unit:room-access#checkRoomAccess 通过时：正常入会` | checkRoomAccess 通过时：正常入会 |
| `unit:room-access#checkRoomAccess 抛错时：安全拒绝，不创建房间` | checkRoomAccess 抛错时：安全拒绝，不创建房间 |
| `unit:room-access#未注入 checkRoomAccess 时：保持原有放行行为（独立用法兼容）` | 未注入 checkRoomAccess 时：保持原有放行行为（独立用法兼容） |
| `unit:service-api#换票：没人在岗时当场失败，且不落地票据` | 换票：没人在岗时当场失败，且不落地票据 |
| `unit:service-api#换票：有人在岗在线才发 webUrl` | 换票：有人在岗在线才发 webUrl |
| `unit:service-api#换票：接入密钥不能用来登录管理员或真人账号` | 换票：接入密钥不能用来登录管理员或真人账号 |
| `unit:service-api#按标志呼叫：路由到坐席并交给信令层` | 按标志呼叫：路由到坐席并交给信令层 |
| `unit:service-api#按标志呼叫：无人可接时明确报错，不返回假成功` | 按标志呼叫：无人可接时明确报错，不返回假成功 |
| `unit:service-api#协议收口：界面与代码里不再有「模式」概念` | 协议收口：界面与代码里不再有「模式」概念 |
| `unit:service-api#反向呼叫：呼叫方自身不在线时给出「打开工作台」的明确指引，不混成「网关忙」` | 反向呼叫：呼叫方自身不在线时给出「打开工作台」的明确指引，不混成「网关忙」 |
| `unit:service-api#客服配置页：提示用浮层 toast、字段用选择器、页签进入即查询` | 客服配置页：提示用浮层 toast、字段用选择器、页签进入即查询 |
| `unit:signaling#接入时自动分配唯一 6 位编号，并携带在线列表` | 接入时自动分配唯一 6 位编号，并携带在线列表 |
| `unit:signaling#上线与离线广播：上线通知在线，掉线先进入休眠而非直接离线` | 上线与离线广播：上线通知在线，掉线先进入休眠而非直接离线 |
| `unit:signaling#休眠终端重新接入会复用原编号并广播恢复` | 休眠终端重新接入会复用原编号并广播恢复 |
| `unit:signaling#心跳超时转休眠，超过宽限期才判定离线` | 心跳超时转休眠，超过宽限期才判定离线 |
| `unit:signaling#同一终端标识重连必定复用原编号` | 同一终端标识重连必定复用原编号 |
| `unit:signaling#客户端主动上报前后台状态：休眠与唤醒` | 客户端主动上报前后台状态：休眠与唤醒 |
| `unit:signaling#完整呼叫流程：呼叫 → 接听 → SDP/ICE 转发 → 挂断` | 完整呼叫流程：呼叫 → 接听 → SDP/ICE 转发 → 挂断 |
| `unit:signaling#拒绝通话后双方回到空闲并可重新呼叫` | 拒绝通话后双方回到空闲并可重新呼叫 |
| `unit:signaling#忙线、自呼、空编号与不在线编号均被正确处理` | 忙线、自呼、空编号与不在线编号均被正确处理 |
| `unit:signaling#呼叫处于休眠状态的终端时给出提示但仍可发起` | 呼叫处于休眠状态的终端时给出提示但仍可发起 |
| `unit:signaling#通话中一方断开时先通知失联，宽限期后才真正挂断` | 通话中一方断开时先通知失联，宽限期后才真正挂断 |
| `unit:signaling#通话中信令失联超过宽限期后正式挂断` | 通话中信令失联超过宽限期后正式挂断 |
| `unit:signaling#通话中掉线后重连可恢复通话` | 通话中掉线后重连可恢复通话 |
| `unit:signaling#对端已断开时，复用编号不会继承残留的` | 对端已断开时，复用编号不会继承残留的 |
| `unit:signaling#客户端主动上报 reset-call 可清理残留通话状态` | 客户端主动上报 reset-call 可清理残留通话状态 |
| `unit:signaling#会议只有最后一人离会才结束，中途离会不得回收房间` | 会议只有最后一人离会才结束，中途离会不得回收房间 |
| `unit:signaling#非法信令返回错误而不影响在线状态` | 非法信令返回错误而不影响在线状态 |
| `unit:signaling#麦克风暂停/恢复状态会转发给通话对端` | 麦克风暂停/恢复状态会转发给通话对端 |
| `unit:signaling#视频通话标志随呼叫信令转发给被叫方` | 视频通话标志随呼叫信令转发给被叫方 |
| `unit:signaling#call-friend：按账号呼叫好友在线终端，复用标准呼叫流程` | call-friend：按账号呼叫好友在线终端，复用标准呼叫流程 |
| `unit:signaling#多终端振铃：同账号所有在线终端收到来电，首个接听者获得会话` | 多终端振铃：同账号所有在线终端收到来电，首个接听者获得会话 |
| `unit:signaling#房间加入：分配模式、同步已有成员、广播新人加入` | 房间加入：分配模式、同步已有成员、广播新人加入 |
| `unit:signaling#房间内 offer/ice 按 to 定向转发，且不发给房间外成员` | 房间内 offer/ice 按 to 定向转发，且不发给房间外成员 |
| `unit:signaling#room-signal 定向与广播两种路由` | room-signal 定向与广播两种路由 |
| `unit:signaling#房间模式切换广播给全体成员，离场广播且空房间回收` | 房间模式切换广播给全体成员，离场广播且空房间回收 |
| `unit:signaling#会议与 1:1 呼叫互斥` | 会议与 1:1 呼叫互斥 |
| `unit:signaling#P22：notifyOnly 终端不参与呼叫路由，避免来电被后台信使 WS 吞掉` | P22：notifyOnly 终端不参与呼叫路由，避免来电被后台信使 WS 吞掉 |
| `unit:signaling#P26：后台信使不得顶替普通终端编号（即使同一 clientKey）` | P26：后台信使不得顶替普通终端编号（即使同一 clientKey） |
| `unit:signaling#P26：原生上报后台后，休眠 WebView 不再抢占来电路由` | P26：原生上报后台后，休眠 WebView 不再抢占来电路由 |
| `unit:signaling#P36：后台信使 key 与 WebView 不一致时，bg-state 按 userId 兜底标记休眠并代振铃` | P36：后台信使 key 与 WebView 不一致时，bg-state 按 userId 兜底标记休眠并代振铃 |
| `unit:signaling#P36：JS 误发 wake 后，原生心跳再次上报后台能纠正状态` | P36：JS 误发 wake 后，原生心跳再次上报后台能纠正状态 |
| `unit:signaling#P26：WebView 带同一 key 重连时，后台来电转交到 WebView 并可接听` | P26：WebView 带同一 key 重连时，后台来电转交到 WebView 并可接听 |
| `unit:signaling#P22：振铃中某一终端断开不误挂主叫，全部终端不可达才提示离线` | P22：振铃中某一终端断开不误挂主叫，全部终端不可达才提示离线 |
| `unit:signaling#P27：后台信使断开不清掉来电，重连后接管并重新提醒` | P27：后台信使断开不清掉来电，重连后接管并重新提醒 |
| `unit:signaling#P27：后台信使振铃宽限期到期才通知主叫未接听` | P27：后台信使振铃宽限期到期才通知主叫未接听 |
| `unit:signaling#反向呼叫（apiCall）：坐席终端休眠（页签切后台）仍可发起，不误判为不在线` | 反向呼叫（apiCall）：坐席终端休眠（页签切后台）仍可发起，不误判为不在线 |
| `unit:signaling#反向呼叫（apiCall）：前台终端优先，多个终端里挑醒着的那个当主叫` | 反向呼叫（apiCall）：前台终端优先，多个终端里挑醒着的那个当主叫 |
| `unit:signaling#P35：后台来电转交 WebView 后短暂断连重连，主叫不被误挂且来电恢复` | P35：后台来电转交 WebView 后短暂断连重连，主叫不被误挂且来电恢复 |
| `unit:signaling#P36：后台来电在 WebView 重连时转交，welcome 带 resumedRing 不被当残留清掉` | P36：后台来电在 WebView 重连时转交，welcome 带 resumedRing 不被当残留清掉 |
| `unit:signaling#P37：WebView 用新 clientKey 重连时，后台来电仍能按 userId 兜底转交` | P37：WebView 用新 clientKey 重连时，后台来电仍能按 userId 兜底转交 |
| `unit:speech-text#剥离加粗/斜体/删除线记号，保留文字` | 剥离加粗/斜体/删除线记号，保留文字 |
| `unit:speech-text#剥离标题/引用/列表/代码围栏记号` | 剥离标题/引用/列表/代码围栏记号 |
| `unit:speech-text#链接与图片保留可读文字，去掉 URL` | 链接与图片保留可读文字，去掉 URL |
| `unit:speech-text#行内代码反引号被去掉` | 行内代码反引号被去掉 |
| `unit:speech-text#中文句读与普通文本不受破坏` | 中文句读与普通文本不受破坏 |
| `unit:speech-text#连续空行收敛，减少朗读长停顿` | 连续空行收敛，减少朗读长停顿 |
| `unit:tts-provider#JWT 缓存复用：两次合成只登录一次，Bearer 与 1000 字截断正确` | JWT 缓存复用：两次合成只登录一次，Bearer 与 1000 字截断正确 |
| `unit:tts-provider#200 包裹错误视为失败并回退云端（不能只看 res.ok）` | 200 包裹错误视为失败并回退云端（不能只看 res.ok） |
| `unit:tts-provider#401 时强制续期并重建 body 重试一次` | 401 时强制续期并重建 body 重试一次 |
| `unit:tts-provider#cloud 模式直接走云端；不可用（含云端失败）统一抛 TTS_UNAVAILABLE` | cloud 模式直接走云端；不可用（含云端失败）统一抛 TTS_UNAVAILABLE |
| `unit:tts-provider#P29 错误码映射：未配置/本地失败/云端也失败给出可诊断的对外码` | P29 错误码映射：未配置/本地失败/云端也失败给出可诊断的对外码 |
| `unit:tts-provider#P29 回退标记：走云端回退成功的包带 fallback=cloud，可写进 voice-turn 回包` | P29 回退标记：走云端回退成功的包带 fallback=cloud，可写进 voice-turn 回包 |
| `unit:tts-provider#网络失败：退避重试一次后回退云端 GLM-TTS` | 网络失败：退避重试一次后回退云端 GLM-TTS |
| `unit:user-admin#用户管理：分页列表含管理员/系统/普通标记` | 用户管理：分页列表含管理员/系统/普通标记 |
| `unit:user-admin#用户管理：搜索过滤` | 用户管理：搜索过滤 |
| `unit:user-admin#用户管理：编辑资料与删除` | 用户管理：编辑资料与删除 |
| `unit:voice-call#AI 语音电话：识别后的文本与回复都落到会话，返回可播放语音` | AI 语音电话：识别后的文本与回复都落到会话，返回可播放语音 |
| `unit:voice-call#AI 语音电话：TTS_UNAVAILABLE 记日志并回 audio:\` | AI 语音电话：TTS_UNAVAILABLE 记日志并回 audio:\ |
| `unit:voice-call#AI 语音电话：待人工确认时不播 TTS，回传审批信息` | AI 语音电话：待人工确认时不播 TTS，回传审批信息 |
| `unit:voice-call#AI 视频电话：摄像头画面经视觉模型后并入本轮提示词` | AI 视频电话：摄像头画面经视觉模型后并入本轮提示词 |
| `unit:voice-call#AI 视频电话：视觉模型失败时降级为纯语音，不阻断通话` | AI 视频电话：视觉模型失败时降级为纯语音，不阻断通话 |
| `unit:voice-call#AI 视频电话：智谱兼容接口使用标准 image_url.url 对象` | AI 视频电话：智谱兼容接口使用标准 image_url.url 对象 |
| `unit:voice-call#AI 语音电话：空音频返回友好提示，不把错误码暴露给前端` | AI 语音电话：空音频返回友好提示，不把错误码暴露给前端 |
| `unit:voice-call#「问它看到什么」：无音频但有 question 时跳过 ASR，直接用 question 回复` | 「问它看到什么」：无音频但有 question 时跳过 ASR，直接用 question 回复 |
| `unit:voice-call#「问它看到什么」：无音频也无 question 仍返回 EMPTY_AUDIO` | 「问它看到什么」：无音频也无 question 仍返回 EMPTY_AUDIO |
| `unit:voice-call#WAV 编码：没有采样时返回 null，不产生空音频 Blob` | WAV 编码：没有采样时返回 null，不产生空音频 Blob |
| `unit:voice-call#AI 通话成句：只有 WAV 头 / 无音频时不发 voice-turn 请求` | AI 通话成句：只有 WAV 头 / 无音频时不发 voice-turn 请求 |
| `unit:voice-call#AI 通话成句：静音帧直接丢弃，有声音的帧才发送` | AI 通话成句：静音帧直接丢弃，有声音的帧才发送 |
| `unit:voice-call#AI 通话成句：EMPTY_AUDIO 等技术码不展示给用户` | AI 通话成句：EMPTY_AUDIO 等技术码不展示给用户 |
| `unit:voice-call#AI 通话成句：限流与未知错误码也显示友好文案` | AI 通话成句：限流与未知错误码也显示友好文案 |
| `unit:voice-call#P29 voice-turn：旧 6 字段不变，新增 8 个证据字段均有确定值` | P29 voice-turn：旧 6 字段不变，新增 8 个证据字段均有确定值 |
| `unit:voice-call#P29 voice-turn：第 5 轮 historyCount=9 / turn=5 可从回包取证` | P29 voice-turn：第 5 轮 historyCount=9 / turn=5 可从回包取证 |
| `unit:voice-call#P29 voice-turn：audio:\` | P29 voice-turn：audio:\ |
| `unit:voice-call#P29 voice-turn：未回退云端时暴露本地根因码 TTS_LOCAL_NOT_CONFIGURED` | P29 voice-turn：未回退云端时暴露本地根因码 TTS_LOCAL_NOT_CONFIGURED |
| `unit:voice-call#P29 voice-turn：兜底文案标记 degraded=LLM_FALLBACK，不伪装正常回复` | P29 voice-turn：兜底文案标记 degraded=LLM_FALLBACK，不伪装正常回复 |
| `unit:voice-call#P29 voice-turn：视觉成功写 describeVideoFrame 日志；失败写 visionCode 不静默` | P29 voice-turn：视觉成功写 describeVideoFrame 日志；失败写 visionCode 不静默 |
| `unit:voice-call#P29 GET /api/agents/voice/config：登录可读、只回布尔/路径、不含密钥` | P29 GET /api/agents/voice/config：登录可读、只回布尔/路径、不含密钥 |
| `unit:voice-call#P29 GET /api/agents/voice/modes：共享 JWT 代理 harness，失败回 502 且不回传 token` | P29 GET /api/agents/voice/modes：共享 JWT 代理 harness，失败回 502 且不回传 token |
| `unit:voice-message#语音消息：有录音按钮与语音气泡样式` | 语音消息：有录音按钮与语音气泡样式 |
| `unit:voice-message#语音消息：录音走上传接口，发送 voice 类型消息` | 语音消息：录音走上传接口，发送 voice 类型消息 |
| `unit:voice-message#语音消息：气泡显示时长并可播放` | 语音消息：气泡显示时长并可播放 |
| `unit:voice-message#语音消息：会话列表预览显示语音标签` | 语音消息：会话列表预览显示语音标签 |
| `unit:voice-message#语音消息：WAV 不被误判成 webp` | 语音消息：WAV 不被误判成 webp |
| `unit:voice-message#语音消息：智能体收到语音时按转写文本处理` | 语音消息：智能体收到语音时按转写文本处理 |
| `unit:voice-rate-limit#ASR 遇到一次 429 后重试成功（不误报失败）` | ASR 遇到一次 429 后重试成功（不误报失败） |
| `unit:voice-rate-limit#ASR 持续 429 时抛出带 status 的限流错误` | ASR 持续 429 时抛出带 status 的限流错误 |
| `unit:voice-rate-limit#TTS 遇到一次 429 后重试成功` | TTS 遇到一次 429 后重试成功 |
| `unit:voice-rate-limit#非限流错误（401）不重试，直接失败` | 非限流错误（401）不重试，直接失败 |
| `unit:widget-page#专用页标记轻量模式，且提供通话核心必需的节点` | 专用页标记轻量模式，且提供通话核心必需的节点 |
| `unit:widget-page#通话核心按轻量模式跳过首页专属绑定` | 通话核心按轻量模式跳过首页专属绑定 |
| `unit:widget-page#专用页只加载必要脚本，不含 mediasoup/聊天/会议等重型模块` | 专用页只加载必要脚本，不含 mediasoup/聊天/会议等重型模块 |
| `unit:widget-page#专用页引用独立样式与模板变量` | 专用页引用独立样式与模板变量 |
| `unit:widget-page#签票返回的 webUrl 指向专用页并保留自动呼叫参数` | 签票返回的 webUrl 指向专用页并保留自动呼叫参数 |
| `unit:widget-page#服务端返回专用页时替换模板变量并允许访问` | 服务端返回专用页时替换模板变量并允许访问 |

## (b) 集成

| 编号（文件#用例名） | 断言/用途 |
|---|---|
| `integration:frame-headers#默认：仅允许同源嵌入（无白名单）` | 默认：仅允许同源嵌入（无白名单） |
| `integration:frame-headers#配置 FRAME_ANCESTORS：放开白名单并移除 X-Frame-Options` | 配置 FRAME_ANCESTORS：放开白名单并移除 X-Frame-Options |
| `integration:frame-headers#config 解析：FRAME_ANCESTORS 支持空格与逗号分隔` | config 解析：FRAME_ANCESTORS 支持空格与逗号分隔 |
| `integration:frame-headers#票据兑换：同时下发普通 Cookie 与分区 Cookie` | 票据兑换：同时下发普通 Cookie 与分区 Cookie |
| `integration:integration#静态资源可访问，且阻止目录穿越` | 静态资源可访问，且阻止目录穿越 |
| `integration:integration#真实 WebSocket 服务：自动编号与在线列表` | 真实 WebSocket 服务：自动编号与在线列表 |
| `integration:integration#真实 WebSocket 服务：端到端信令交换与忙线处理` | 真实 WebSocket 服务：端到端信令交换与忙线处理 |
| `integration:integration#真实 WebSocket 服务：断线进入休眠而非离线，编号保留并可复用` | 真实 WebSocket 服务：断线进入休眠而非离线，编号保留并可复用 |
| `integration:integration#真实 WebSocket 服务：拒绝通话与断线清理` | 真实 WebSocket 服务：拒绝通话与断线清理 |
| `integration:integration#未知 WebSocket 路径被拒绝，服务仍可继续工作` | 未知 WebSocket 路径被拒绝，服务仍可继续工作 |

## (c) 真实环境

| 编号（文件#用例名） | 断言/用途 |
|---|---|
| `e2e:e2e#三人加入同一会议后，彼此建立 WebRTC 连接并收到对端画面与声音` | 三人加入同一会议后，彼此建立 WebRTC 连接并收到对端画面与声音 |
| `e2e:e2e#多人白板：一端画笔迹，另一端实时同步` | 多人白板：一端画笔迹，另一端实时同步 |
| `e2e:e2e#会议文件传输：一端发送，另一端接收并落地文件` | 会议文件传输：一端发送，另一端接收并落地文件 |
| `e2e:gateway-entry-e2e#会议入口：自动登录 → 加入会议标签 → 返回大屏按钮` | 会议入口：自动登录 → 加入会议标签 → 返回大屏按钮 |
| `e2e:issue12-native-back##12 native back - 连续 3 轮原生返回每轮都触发 popstate 并回到应用中心` | #12 native back - 连续 3 轮原生返回每轮都触发 popstate 并回到应用中心 |
| `e2e:issue12-native-back##12 frameNav - iframe 导航不改写 src 属性且不产生联合历史条目` | #12 frameNav - iframe 导航不改写 src 属性且不产生联合历史条目 |
| `e2e:p40-navigation#PC：一级菜单只剩聊天/通讯录/应用中心，会议与聊聊位于应用中心前两项` | PC：一级菜单只剩聊天/通讯录/应用中心，会议与聊聊位于应用中心前两项 |
| `e2e:p40-navigation#手机：左右滑动切换一级菜单，左边缘右滑从会话/设置/聊聊返回上级` | 手机：左右滑动切换一级菜单，左边缘右滑从会话/设置/聊聊返回上级 |
| `e2e:p40-navigation#手机：四个一级菜单循环滑动，设置子页右滑回应用中心` | 手机：四个一级菜单循环滑动，设置子页右滑回应用中心 |
| `e2e:p40-navigation#手机：浏览器返回键从会话回到会话列表` | 手机：浏览器返回键从会话回到会话列表 |
| `e2e:p40-navigation#手机：设置分区点击切换且浏览器安装入口可见` | 手机：设置分区点击切换且浏览器安装入口可见 |
| `e2e:p40-navigation#手机：多附件合并为一条消息并可展开/下载全部` | 手机：多附件合并为一条消息并可展开/下载全部 |
| `e2e:p40-navigation#手机：点击语音/视频通话记录可发起对应呼叫` | 手机：点击语音/视频通话记录可发起对应呼叫 |
| `e2e:p40-navigation#PC：应用中心分组默认态/四处点击/独立多开/键盘不双触发/零布局跳动/持久化` | PC：应用中心分组默认态/四处点击/独立多开/键盘不双触发/零布局跳动/持久化 |
| `e2e:p40-navigation#手机：tap 折叠/手势隔离/返回保持折叠/switch 解耦` | 手机：tap 折叠/手势隔离/返回保持折叠/switch 解耦 |
| `e2e:p40-navigation#PC：权限解耦/隐藏组强制 inert/零可见项禁用/reduced-motion 降级` | PC：权限解耦/隐藏组强制 inert/零可见项禁用/reduced-motion 降级 |
| `e2e:p40-navigation#P28 A1-1~A1-4（JS 契约）：根级统一返回 false，Web 不弹提示、不劫持 history` | P28 A1-1~A1-4（JS 契约）：根级统一返回 false，Web 不弹提示、不劫持 history |
| `e2e:p40-navigation#P28 A1-5：Web 浏览器后退沿用 history 语义，根级 popstate 不弹退出提示` | P28 A1-5：Web 浏览器后退沿用 history 语义，根级 popstate 不弹退出提示 |
| `e2e:p40-navigation#P28 A1-4：移动表单子页返回只退一层，不与导航栈重复消费` | P28 A1-4：移动表单子页返回只退一层，不与导航栈重复消费 |
| `e2e:sfu-e2e#SFU 模式：三人加入会议后每人订阅到两条远端流并收到音频` | SFU 模式：三人加入会议后每人订阅到两条远端流并收到音频 |
| `e2e:sfu-e2e#屏幕共享：A 共享后 B 收到 share-start 信令并渲染独立共享 tile` | 屏幕共享：A 共享后 B 收到 share-start 信令并渲染独立共享 tile |
| `e2e:sfu-e2e#屏幕共享 Mesh 模式：B 经 _onMeetingEvent 的 signal 分支收到共享并渲染 tile` | 屏幕共享 Mesh 模式：B 经 _onMeetingEvent 的 signal 分支收到共享并渲染 tile |
| `e2e:widget-e2e#签票 → iframe 兑换 → WS 连接 → 状态回报父窗口` | 签票 → iframe 兑换 → WS 连接 → 状态回报父窗口 |

## (c) 部署验收

| 编号（文件#用例名） | 断言/用途 |
|---|---|
| `acceptance:deploy-smoke#部署末尾验收：PC+手机真实浏览器走查（p40，31 条检查）` | 部署末尾验收：PC+手机真实浏览器走查（p40，31 条检查） |
| `acceptance:mcp-e2e-deployed#MCP 部署验收：initialize + tools/list 暴露完整业务工具集` | MCP 部署验收：initialize + tools/list 暴露完整业务工具集 |
| `acceptance:mcp-e2e-deployed#MCP 部署验收：真实场景——读通讯录/会话、发消息、收发双端读回确认送达` | MCP 部署验收：真实场景——读通讯录/会话、发消息、收发双端读回确认送达 |

