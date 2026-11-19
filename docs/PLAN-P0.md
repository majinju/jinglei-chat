# P0 实施计划：修复测试体系 + 文件传输交互 + 公网 UDP 配置

> 目标：让"测试真的能测出黑屏和文件失效"，并把这两个缺陷从根上修掉。
> 每任务遵循 TDD：先写失败测试（RED）→ 最小实现（GREEN）→ 提交。

---

## 任务 1：修复测试体系——新增"真实 UI + 像素/落地校验"测试

- **文件路径**：`test/real-ui.test.js`（新）
- **要做的**：
  1. 用 `playwright-core` + 本机 Chrome，`--use-fake-device-for-media-stream`；
  2. 测试 A「远端视频真实渲染」：两人加入会议 → 等 `meetGrid` 出现远端 tile → **读取远端 video 的 `videoWidth>0 && readyState>=2 && !paused && currentTime 递增`**，并断言离屏 canvas 采样像素非全黑（min/max 有差异）；截图存 `test-artifacts/`；
  3. 测试 B「文件传输真实 UI」：**必须点 `#fileBtn` → `#filePick` → setInputFiles → 断言发送列表出现"待发送"行且有"发送"按钮 → 点发送 → 对端点 `#fileBtn` 打开面板 → 点"接收" → 等下载事件 → 校验内容一致**；全程用 `locator.click()`，禁止直调内部方法；
  4. 测试 C「白板真实绘制」：打开白板 → `scrollIntoViewIfNeeded()` → 鼠标画线 → 断言 `strokes.length>0` 且对端同步。
- **验证**：`DEPLOY_URL=... npm run test:real-ui` 应先 RED（因文件交互还是旧逻辑），修复后 GREEN。

## 任务 2：文件传输交互重构（RED→GREEN）

- **文件路径**：`public/filetransfer.js`、`public/app.js`、`public/index.html`、`public/styles.css`
- **要做的**：
  1. `sendFile()` 拆成两步：`prepareFile(file)` 只登记到 `pending` 列表并返回 id（发 `ft-offer` 延后）；新增 `sendPending(id)` 才真正发 offer 并进入 sending；
  2. UI：`filePick` 选文件后，在 `#fileList` 渲染"待发送"行（文件名 + 「发送」按钮 `data-send` + 「取消」）；点「发送」调 `sendPending`；
  3. 接收提示**常驻可见**：收到 `ft-offer` 时，即使 `#filePanel` 隐藏，也在聊天/会议区用 toast + 固定"接收卡片"提示（`data-accept`），点击后自动打开面板并接受；
  4. 进度条按 `index/chunks` 实时刷新（现有逻辑可用，确保 `onChange` 每次分片都触发）。
- **验证**：任务 1 的测试 B 从 RED 转 GREEN；旧 `test/e2e.test.js` 中文件测试需相应改为点击"发送"（保持不回归）。

## 任务 3：公网 UDP 配置（服务器侧 + 配置）

- **文件路径**：`docker-compose.yml`、`lib/sfu.js`、`lib/config.js`（新）、`scripts/nginx-udp.conf`（新，供复制）
- **要做的**：
  1. `SFU_RTC_MIN_PORT=40000`、`SFU_RTC_MAX_PORT=40015`（16 个）写进 docker-compose，UDP 映射 `40000-40015:40000-40015/udp`；
  2. 新增 `scripts/nginx-udp.conf`：nginx `stream{}` 里 `server { listen 40000 udp; proxy_pass 127.0.0.1:40000; }` … 到 40015（16 个 server 块），附注释说明部署位置；
  3. 服务器：应用 nginx UDP 配置 → `nginx -t` → reload；重启容器；确认 `ss -lunp` 有 UDP 监听、HTTPS 2006 仍 200。
  4. SFU 公告 IP 改为 `example.com`（通过 `SFU_ANNOUNCED_IP` 环境变量）。
- **验证**：从公网两台设备（或本机模拟不同 IP）用 SFU 模式入会，视频画面可见；我先把服务器侧配好并给出"你需要映射的 UDP 端口清单：40000-40015"，等你 frpc 配完做真机验证。

## 任务 4：测试命令与文档入口

- **文件路径**：`package.json`、`AGENTS.md`（先写骨架）
- **要做的**：
  1. `package.json` 新增 `test:real-ui` 脚本；
  2. `AGENTS.md` 骨架：开发要求 / 本地测试 / 部署服务端测试 / 公网的坑（CDN+UDP）章节标题，内容随后各阶段补全。
- **验证**：`npm run test:real-ui` 可执行；`AGENTS.md` 存在。

---

## P0 完成标准

- [ ] `test/real-ui.test.js` 三个测试 GREEN，含截图与文件落地证据；
- [ ] 文件传输真人点击路径可用（发送按钮 + 接收卡片 + 进度到 100%）；
- [ ] 服务器 UDP 40000-40015 已映射并监听，nginx UDP 配置就位，给出 frpc 映射清单；
- [ ] 全量 `npm test`（原有 47 项）不回归；
- [ ] P0 结束给出"frpc 需映射 UDP 40000-40015"的明确清单，等用户配置后真机验证。
