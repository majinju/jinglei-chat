# 值守中心配置对接接口（第三方标准）

值守中心的配置能力已完整对外开放，第三方系统（呼叫中心后台、运维平台、网关管理平台）可用 API 密钥直接读写，与网页「应用 → 值守中心」配置页完全等价。

接口前缀：`/api/open/v1/duty/`，鉴权头：`x-api-key: <DUTY_PROVISION_SECRET>`。
通用接口说明见 [OPEN-API.md](./OPEN-API.md)。

## 数据模型

- **呼叫标志（flag）**：大屏/第三方只知道一个标志（如 `duty`），不保存值守账号。含 `name` 显示名、`defaultGroup` 默认组、`enabled` 是否启用。
- **账号组（group）**：一个标志下可多组，含 `priority` 优先级。
- **成员（member）**：账号加入某组，`on_duty` 决定是否振铃。账号为 `users` 表标准账号。
- **呼叫方路由（caller）**：同一标志按呼叫方账号（网关编号）指定不同组；未配置走默认组。

路由优先级：先按 `callerAccount` 精确匹配组 → 否则用 `defaultGroup` → 组内按 `on_duty=1` 且终端在线（`idle`）筛选 → 首个接听者获得会话，其他终端收到「已在别处接听」。

## 接口清单

### 读取配置
```
GET /api/open/v1/duty/config
```
返回：
```json
{
  "admin": true,
  "flags": [{"flag":"duty","name":"值守中心","default_group":"default","enabled":true}],
  "groups": [{"id":1,"flag":"duty","name":"default","priority":0}],
  "members": [{"id":1,"group_id":1,"user_id":1,"onDuty":true,"group_name":"default","user_name":"管理员"}],
  "callers": [{"flag":"duty","caller_account":"GW-001","group_name":"default"}]
}
```

### 标志
```
POST /api/open/v1/duty/flag
{"flag":"duty","name":"值守中心","defaultGroup":"default","enabled":true}
```
保存即新建或更新；会自动创建默认组，幂等。

### 账号组
```
POST /api/open/v1/duty/group
{"flag":"duty","name":"fire-group","priority":10}
```
`priority` 越大越优先。标志须先存在。

### 成员
```
POST /api/open/v1/duty/member
{"flag":"duty","group":"default","userId":12,"priority":0}
```
加入组默认 `on_duty=1`。账号不能是网关账号/系统账号。

```
DELETE /api/open/v1/duty/member?flag=duty&group=default&userId=12
```

### 呼叫方路由
```
POST /api/open/v1/duty/caller
{"flag":"duty","callerAccount":"GW-A1B2C3","group":"fire-group"}
```
同一 `(flag, callerAccount)` 覆盖更新。

```
DELETE /api/open/v1/duty/caller?flag=duty&callerAccount=GW-A1B2C3
```

### 上下岗（以账号指定）
```
POST /api/open/v1/duty/status
{"account":"13800000000","flag":"duty","onDuty":false}
```
`onDuty` 布尔；`flag` 省略则对该账号所有组生效。账号须已在某组中，否则返回 `NO_MEMBER`。

> 值守员本人也可在网页「应用 → 值守中心 → 我的值守状态」自助上/下岗，与本接口等价。

## 端到端示例（用 curl 完成一次值守配置）

```bash
KEY='<你的密钥>'
BASE='https://trimdata.cn:2006/api/open/v1'
H="-H x-api-key:$KEY -H Content-Type:application/json"

# 1. 建立标志与默认组
curl -s $H -X POST $BASE/duty/flag -d '{"flag":"duty","name":"值守中心","defaultGroup":"default"}'

# 2. 查值守员账号 userId
curl -s $H "$BASE/account/lookup?account=13800000000"

# 3. 加入值守组
curl -s $H -X POST $BASE/duty/member -d '{"flag":"duty","group":"default","userId":1}'

# 4. 为某网关指定专属组
curl -s $H -X POST $BASE/duty/group -d '{"flag":"duty","name":"gw-a-group","priority":5}'
curl -s $H -X POST $BASE/duty/caller -d '{"flag":"duty","callerAccount":"GW-A1B2C3","group":"gw-a-group"}'

# 5. 读取核对
curl -s $H $BASE/duty/config
```

## 权限与校验

- 配置写接口仅凭 API 密钥鉴权，适合服务端对服务端调用；**不要把密钥下发给浏览器**。
- 普通登录用户在网页端读配置只能看到公开字段，写操作由服务端判定管理员权限。
- 所有写操作返回 `200 { "ok": true }`；参数非法返回 `400` 并带 `code`。
