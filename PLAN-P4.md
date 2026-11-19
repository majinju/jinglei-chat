# P4 实施计划：前端模块化 + 白板 UX + Mesh 共享协商修复

> 目标：app.js 按目标架构拆分为 core/features/ui 模块（门面不变）、白板 UX 改进、**修复 Mesh 下"入会未开视频时共享屏幕对端不可见"**（DESIGN.md 2.4 Mesh 调优专项）。
> 依据：DESIGN.md 3.2 / 4.4 / 2.4；用户二次确认 #5（Mesh 尽量调好）。
> 方法：TDD；门面 `window.__voiceClient` 必须保持；每步全量测试；阶段末真机验收。

---

## 任务 1：Mesh 共享屏幕协商修复（最高优先，用户痛点）

- **文件路径**：`public/meeting.js`、`public/app.js`
- **根因**（DESIGN 2.4）：入会未开视频时，共享屏幕 `addTrack` 触发 `onnegotiationneeded`，但 polite 方忽略 offer，导致对端看不到共享画面。
- **要做**：
  1. 共享屏幕走**显式重协商**：`replaceTrack` 到已有 transceiver（若媒体轨类型一致），避免触发新的 negotiationneeded；
  2. 无对应 transceiver 时，由 **polite 方主导 offer**（复用现有 perfect-negotiation 的 polite 规则），确保 offer 不被忽略；
  3. `share-start`/`share-stop` 信令在 Mesh 下确保对端收到并渲染共享 tile（P0 已修 SFU 路径，Mesh 路径需对齐）。
- **验证**：真实 UI 测试——不开视频入会 → 共享屏幕 → 对端出现共享画面（像素证据）；Mesh + SFU 两种模式都测。

## 任务 2：app.js 模块化拆分（门面不变）

- **文件路径**：`public/core/`、`public/features/`、`public/ui/`、`public/app.js`
- **要做**：按 DESIGN.md 3.2 把 app.js（~2050 行）拆分为：
  - `core/socket.js`（WS 收发 + 重连）、`core/state.js`（全局状态）；
  - `features/call.js`（1:1 呼叫）、`features/meeting.js`（会议编排）、`features/recording.js`、`features/pip.js`；
  - `ui/render.js`、`ui/toast.js`；
  - `app.js` 瘦身到编排 + 门面 `window.__voiceClient`。
- **约束**：门面对象的所有现有方法与事件保持兼容，现有测试不改一行；采用渐进式抽取（每次抽一个模块 + 全量测试），不做大爆炸重写。
- **验证**：全量 npm test 无回归；门面方法清单对比（抽取前后一致）。

## 任务 3：白板 UX 改进

- **文件路径**：`public/whiteboard.js`、`public/styles.css`、`public/index.html`
- **要做**：按 DESIGN 4.4：笔迹平滑、撤销/重做、清空确认、画笔颜色/粗细快捷选择、画布自适应。
- **验证**：真实 UI 测试（画线 → 对端同步 → 撤销 → 重做）。

## 任务 4：部署 + 真机验收

- push → 重建 → 真机：Mesh 不开视频共享对端可见；模块化后呼叫/会议/白板/文件/聊天全回归；SFU 主用模式无回归。
- **只有真机全绿才算 P4 完成**（准则 8.0）。

---

## P4 完成标准
- [ ] Mesh 共享协商修复，真机验证对端可见（像素证据）；
- [ ] app.js 模块化拆分完成，门面兼容，全量测试无回归；
- [ ] 白板 UX 改进并真机验证；
- [ ] 真机验收结论注明证据来自部署环境。
