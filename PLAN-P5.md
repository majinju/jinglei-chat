# P5 实施计划：最终部署 + coturn(TURN 兜底) + 全量真机验收 + tag

> 目标：完成 P3/P4 部署真机验收；部署 coturn 为 Mesh 跨网提供 TURN 兜底；公网全功能真机验收；打 tag v3.1.0。
> 依据：DESIGN.md 2.4（Mesh 调优专项）/ 9（部署）/ 8.0（验收准则）。
> **验收以部署服务器浏览器真机为准**；本地测试仅自测。

---

## 任务 1：P3/P4 部署真机验收

- push P3/P4 → 服务器 reset + 重建 → 真机验证：
  - P3：两设备群聊实时 + 刷新历史 + 图片/文件落地 + 加好友→私聊 + 离线补推；
  - P4：Mesh 不开视频入会→共享屏幕对端可见（像素证据）；白板重做；SFU 全回归。

## 任务 2：coturn 部署（TURN 兜底）

- **网络约束**（AGENTS.md）：WebRTC 媒体走 UDP，HTTPS 反代转不了；frp 在**另一台服务器**；
  SFU 已用 UDP 40000-40015 同端口映射。coturn 需类似映射。
- **方案**：webth 同机 Docker 部署 coturn：
  1. `docker-compose.yml` 增加 coturn 服务：`intranet-relay` 镜像或 `coturn/coturn`，
     listening-port 3478（TCP+UDP）、relay 端口段 40100-40120、lt-cred-mech、realm example.com；
  2. 生成 TURN 静态凭据（user/pass），写入服务器 `.env`（TURN_URL / TURN_USERNAME / TURN_CREDENTIAL）；
  3. frp 映射：需用户/运维在 frpc 服务器追加 UDP 3478（及 relay 段）同端口映射到本服务器——**这是外部依赖，需用户配合**；
  4. 服务端 welcome 下发 ICE 已支持 TURN（config.ice.turn），前端零改动即可收集 relay 候选。
- **验收**：`turnutils_uclient` 自测 relay 可用；浏览器 `chrome://webrtc-internals` 或 ICE 候选显示 `relay`；跨网 Mesh 视频可见。

## 任务 3：全量真机验收 + tag

- 公网 `https://example.com:2006` 全功能真机：登录/注册、会议（SFU 主用 + Mesh）、
  聊天（群聊+私聊+好友）、白板、文件、共享、TURN 兜底；
- 跑 `npm test`（本地）+ 部署真机脚本（P0 综合 + P2 + P3）全绿；
- 打 tag `v3.1.0`；更新 DESIGN.md 状态与工作日志。

---

## 需用户配合的外部依赖
1. **frp UDP 映射**（coturn 3478 + relay 段）：frpc 在另一台服务器，我无访问权，需你或运维追加映射。
   - 若暂不配 frp，coturn 仅局域网可用，公网 Mesh 仍不通——但公网主用 SFU 不受影响。
2. 最终真人双设备确认（视频画面/共享/聊天真实可见）——自动化真机测试通过后仍需你人工确认一次。

## 完成标准
- [ ] P3/P4 真机验收通过（证据来自部署环境）；
- [ ] coturn 部署并自测 relay 可用（frp 映射视用户配合情况）；
- [ ] 全量真机验收通过，tag v3.1.0；
- [ ] DESIGN.md / 工作日志更新，验收结论注明真机证据。
