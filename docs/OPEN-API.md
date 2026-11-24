# webth 第三方标准接入接口（Open API v1）

本文描述聊天系统 `webth` 对外提供的**标准第三方接入机制**，供网关大屏、坐席系统、呼叫中心等外部系统对接语音/视频通话与值守中心配置。

## 1. 设计模型

采用 **REST 控制面 + 浏览器媒体面** 两层：

| 层 | 职责 | 载体 |
| --- | --- | --- |
| REST 控制面 | 账号登记/查找、登录票据、发起呼叫、值守配置、通话记录 | `HTTPS JSON`，`x-api-key` 鉴权 |
| 浏览器媒体面 | WebRTC 音视频采集/协商/接听/挂断 | webth 网页客户端（可 iframe 内嵌） |

> 为什么分两层：语音/视频的 SDP 协商、ICE、音视频设备权限必须由浏览器完成，无法用纯 REST 实现。第三方系统在服务端用 REST 完成控制，在浏览器端加载 webth 客户端完成媒体，二者通过**一次性票据**关联到同一标准账号。

**账号体系统一**：所有账号（真人、网关编号、第三方坐席工号）都是 `users` 表标准账号，用手机号/编号字段作为登录账号。网关编号由 `wg.py` 初始化时按规则生成，初始化即在该系统创建同名账号。

## 2. 鉴权

- 所有 `/api/open/v1/*` 接口要求在请求头携带 `x-api-key`，值为服务端配置的共享密钥 `DUTY_PROVISION_SECRET`。
- 密钥只在第三方**服务端**保存，**禁止**下发到浏览器或写入前端代码。
- 密钥错误返回 `401 { "error": "BAD_KEY" }`。
- 未配置密钥时全部返回 `503 { "error": "OPEN_API_DISABLED" }`。

```bash
curl -X POST https://trimdata.cn:2006/api/open/v1/account \
  -H 'Content-Type: application/json' \
  -H 'x-api-key: <你的密钥>' \
  -d '{"account":"GW-A1B2C3","name":"1号网关"}'
```

## 3. 账号接口

### 3.1 账号登记（幂等）
`POST /api/open/v1/account`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `account` | string | 登录账号（网关编号/工号），`^[A-Za-z0-9][A-Za-z0-9_@.-]{0,63}$` |
| `name` | string | 显示名称，可选 |
| `password` | string | 初始密码，可选；留空则随机 |
| `gateway` | bool | 是否标记为网关账号，可选，默认 false |

响应：`200 { "user": { "id": 197, "phone": "GW-A1B2C3", ... } }`。重复登记返回同一账号，不覆盖密码。

> **网关接入约定**：`wg.py` 初始化步骤 23 用本接口，以网关编号（SN）为 `account`、`gateway:true` 自动创建账号，无需人工操作。

### 3.2 账号查找
`GET /api/open/v1/account/lookup?account=<账号>`

响应：`200 { "userId": 197, "account": "GW-A1B2C3", "name": "1号网关" }`；不存在返回 `400 { "error": "NO_USER" }`。

## 4. 登录票据与浏览器接入

### 4.1 签发一次性票据
`POST /api/open/v1/ticket`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `account` | string | 以哪个账号登录 |
| `flag` | string | 登录后自动按标志呼叫（如 `duty`），与 `callTarget` 二选一 |
| `callTarget` | string | 登录后按账号直呼（对方账号），与 `flag` 二选一 |
| `video` | bool | 是否视频呼叫 |

响应：
```json
{
  "ticket": "48位十六进制",
  "expiresIn": 90,
  "webUrl": "/?ticket=...&autocall=duty"
}
```

### 4.2 浏览器打开
第三方取得 `webUrl` 后，拼上服务地址在浏览器（或 iframe）打开：

```
https://trimdata.cn:2006/?ticket=<ticket>&autocall=duty
```

- 页面自动用票据兑换会话（`HttpOnly Cookie`），地址栏票据随即清除。
- 连接建立后，按 `autocall` 自动呼叫标志，或按 `autocallUser` 自动呼叫指定账号。
- 票据**一次性**、90 秒过期，用完即失效。

**典型接入流程（网关大屏呼叫值守中心）**：
1. 大屏点「呼叫值守中心」→ 请求本系统网关后端 `/api/duty/ticket`。
2. 网关后端用密钥调 `POST /api/open/v1/ticket`（`account`=网关编号，`flag`=duty）。
3. 网关后端把 `webUrl` 返回大屏，大屏新窗口/iframe 打开。
4. 页面自动登录为网关账号并呼叫 `duty` 标志；值守端来电、接听、通话；媒体由 webth 客户端承载。

## 5. 呼叫接口（服务端发起）

### 5.1 发起呼叫
`POST /api/open/v1/call`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `from` | string | 呼叫方账号（须在线，至少一个终端在线） |
| `flag` | string | 按标志呼叫：由值守路由选出在岗账号（与 `toAccount` 二选一） |
| `toAccount` | string | 按账号直呼：指定被叫账号（与 `flag` 二选一） |
| `video` | bool | 视频呼叫 |

响应：`200 { "ok": true, "callId": "...", "from": "...", "target": {...} }`

错误：`CALLER_OFFLINE`（呼叫方不在线）、`NO_ONLINE_AGENT`（标志下无在岗）、`TARGET_OFFLINE`（被叫不在线）、`NO_FROM`/`NO_TARGET`（账号不存在）。

> 服务端发起呼叫后，被叫端收到来电弹窗；**接听/挂断/音视频**在被叫的 webth 客户端完成（同普通通话）。这是 WebRTC 的固有限制，非缺陷。

### 5.2 通话记录
`GET /api/open/v1/records?account=<账号>&q=<关键字>&limit=20`

响应：`200 { "userId": 197, "records": [ ... ] }`。

## 6. 值守中心配置接口

第三方可用 API 密钥直接管理值守配置（无需浏览器会话）。标志、账号组、成员、按呼叫方路由的语义与网页配置页一致。

| 操作 | 方法与路径 | Body / 参数 |
| --- | --- | --- |
| 读配置 | `GET /api/open/v1/duty/config` | — |
| 保存标志 | `POST /api/open/v1/duty/flag` | `{flag,name,defaultGroup,enabled}` |
| 新建/更新组 | `POST /api/open/v1/duty/group` | `{flag,name,priority}` |
| 加入成员 | `POST /api/open/v1/duty/member` | `{flag,group,userId,priority?}` |
| 移除成员 | `DELETE /api/open/v1/duty/member?flag=&group=&userId=` | — |
| 保存呼叫方路由 | `POST /api/open/v1/duty/caller` | `{flag,callerAccount,group}` |
| 移除路由 | `DELETE /api/open/v1/duty/caller?flag=&callerAccount=` | — |
| 设置账号上下岗 | `POST /api/open/v1/duty/status` | `{account,flag,onDuty}` |

- `userId` 可通过 `账号查找` 接口获得。
- 标志 / 组名格式：`^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$`。

## 7. 错误码

| code | HTTP | 含义 |
| --- | --- | --- |
| `BAD_KEY` | 401 | API 密钥无效 |
| `NO_KEY` | 401 | 服务端未配置密钥 |
| `BAD_ACCOUNT` | 400 | 账号格式不合法 |
| `ACCOUNT_CONFLICT` | 400 | 账号被非接入账号占用 |
| `NO_USER` | 400 | 账号不存在 |
| `BAD_TICKET` / `EXPIRED_TICKET` | 400 | 票据无效/已过期/已用 |
| `CALLER_OFFLINE` | 400 | 呼叫方不在线 |
| `NO_ONLINE_AGENT` | 400 | 标志下无在线在岗账号 |
| `TARGET_OFFLINE` | 400 | 被叫账号不在线 |
| `NO_FLAG` / `NO_GROUP` | 400 | 标志/账号组不存在 |

## 8. 网关接入迁移说明

网关侧**不再维护任何值守账号配置**，只需在 `/opt/mygateway/.env` 保存：
- `DUTY_SERVER`：本系统地址（如 `https://trimdata.cn:2006`）
- `DUTY_GATEWAY_TOKEN`：API 密钥（与 `DUTY_PROVISION_SECRET` 同值）
- `DUTY_FLAG`：呼叫标志（默认 `duty`）
- `DUTY_GATEWAY_NO`：网关编号（留空则取 `/etc/mygateway.conf` 的 `sn`）

大屏「呼叫值守中心」按钮 → 网关后端 `/api/duty/ticket` → 本文 §4.1 票据接口 → 浏览器打开 `webUrl`，即完成标准接入。初始化建号见 §3.1 网关约定。
