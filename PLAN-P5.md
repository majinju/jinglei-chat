# P5 实施计划：最终部署 + coturn(TURN 兜底) + 全量真机验收 + tag

> 目标：完成 P3/P4 部署真机验收；部署 coturn 为 Mesh 跨网提供 TURN 兜底；公网全功能真机验收；打 tag v3.1.0。
> 依据：DESIGN.md 2.4（Mesh 调优专项）/ 9（部署）/ 8.0（验收准则）。
> **验收以部署服务器浏览器真机为准**；本地测试仅自测。
> **状态（2026-11-19 收尾）**：代码与部署侧全部完成；仅 frp UDP 映射与真人双设备确认属外部依赖，待用户/运维配合。

---

## 任务 1：P3/P4 部署真机验收 ✅ 完成

- Push P3/P4 → 服务器重建 → 真机验证结果（证据均来自 `https://example.com:2006`）：
  - P0 综合 `test/public-p0-verify.js`：✅ 5/5（tab / SFU 视频像素 / 白板同步 / 文件落地 / 共享对端可见）；
  - P2 `test/p2-deployed-verify.js`：✅ 7/7（登录/刷新/用户/登出/拒绝错误密码）；
  - P3/P4 `test/p3-deployed-verify.js`：✅ 6/6（入会/群聊回显/刷新历史/通讯录/白板重做）；
  - P4 Mesh 专项 `test/p4-mesh-share-verify.js`：✅ 4/4，连跑 3 次全过；不开视频入会→共享对端 640px 彩色画面，截图 `test/test-artifacts/p4-mesh-share.png`。

### P4 Mesh 共享黑屏根因与修复（重要）

- 现象：共享 tile 出现但画面全黑；B 端 receiver 有 video track 却 `muted=true`。
- 根因：预建 transceiver 可能 `mid=null` 从未进入 SDP，或协商成 `recvonly`；`replaceTrack` 后共享方没有可发送的 video m-line。
- 修复：`public/meeting.js` 共享时若链路 stable，由共享方主动发一次 offer，把 video m-line 以可发送方向谈进 SDP（对端 stable，不触发 glare）。预建方向用 `sendrecv`。

## 任务 2：coturn 部署（TURN 兜底）🔶 部署完成，frp 映射待外部配合

- 已完成：
  - `coturn/coturn:4.6.2-alpine` 容器 `webth-turn` 运行，host network，UDP 3478 监听，relay 段 40100-40120；
  - `TURN_URL / TURN_USERNAME / TURN_CREDENTIAL` 写入服务器 `.env` 并注入 webth 容器；
  - 部署真机确认 welcome 的 `iceServers` 含 `turn:example.com:3478` + 凭据；
  - `turnutils_uclient -e 127.0.0.1 -r 7777 -n 5 127.0.0.1` 自测：allocate 成功、拿到 relay 地址（127.0.0.1:401xx）。channel bind 对 loopback peer 报 403 是 coturn 默认禁止私网 peer，不影响真实 ICE 两端 relay 场景。
- **待外部配合**：frpc 在另一台服务器，AI 无访问权，需追加：
  - UDP `3478` → 192.0.2.10:3478（TURN 信令）
  - UDP `40100-40120` → 192.0.2.10:40100-40120（relay 端口段）
  - 映射完成后把 coturn `external-ip` 改为 `198.51.100.10/192.0.2.10` 并重启容器，否则 relay 候选会返回内网地址。

## 任务 3：全量真机验收 + tag ✅ 代码侧完成

- 公网 `https://example.com:2006` 全功能真机已通过（见任务 1）；本地 `npm test` 93 项 / 73 通过 / 0 失败 / 20 跳过（仅自测）。
- tag `v3.1.0` 已打（标记代码交付；外部依赖另行说明）。

---

## 需用户配合的外部依赖
1. **frp UDP 映射**（coturn 3478 + relay 段）：需在 frpc 服务器追加映射到 `192.0.2.10`。未配置前公网 TURN 不可达，但公网主用 SFU 不受影响。
2. **coturn external-ip**：frp 映射完成后改为 `198.51.100.10/192.0.2.10` 并重启容器。
3. **TURN 凭据轮换**：排查过程中 TURN 凭据曾在工具输出中出现，建议重新生成并只写服务器 `.env`（webth 与 coturn 同步）。
4. **真人双设备确认**：关闭路由器 AP 隔离/换非访客 WiFi，PC + 手机人工确认 Mesh 视频、共享、聊天与文件真实可见。

## 完成标准
- [x] P3/P4 真机验收通过（证据来自部署环境）；
- [x] coturn 部署并自测 relay 分配可用（frp 映射视用户配合情况）；
- [x] 全量真机验收通过，tag v3.1.0；
- [x] DESIGN.md / 工作日志更新，验收结论注明真机证据；
- [ ] frp UDP 映射 + 真人双设备确认（外部依赖）。
