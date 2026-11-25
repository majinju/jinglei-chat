# 测试目录约定

所有测试与验收脚本集中在本目录，按**执行方式**分类，不混放：

| 目录 | 内容 | 运行方式 |
| --- | --- | --- |
| `unit/` | 纯逻辑单测（鉴权、DB、信令、票据、守卫等） | `npm test` / `npm run test:unit` |
| `integration/` | HTTP 层、响应头、配置等跨模块测试 | `npm test` / `npm run test:integration` |
| `e2e/` | 浏览器端到端、SFU、部署后验收 | `npm run test:e2e` / `test:deployed` / `test:real-ui` |
| `desktop/` | Electron 桌面端冒烟与服务器地址切换 | `npm run test:desktop` / `test:desktop:server` |
| `acceptance/` | 线上真机验收（需 SSH/MySQL 等部署环境） | `npm run test:acceptance`、`acceptance:10` ~ `13` |
| `manual/` | 按需运行的真机/诊断脚本（P17~P36），**不进默认测试套件** | 手动 `node test/manual/<脚本>.js` |
| `artifacts/` | 截图、日志、临时数据（`.gitignore` 忽略，不入仓库） | 由上述脚本自动写入 |

约定：
- 新增自动化测试必须归入 `unit/` / `integration/` / `e2e/` 并接入 `package.json` 的对应 script；
- 一次性诊断脚本放 `manual/`，不得放进默认 `npm test`；
- 测试产物一律写 `test/artifacts/`，不要散落到仓库根目录或 `test/` 根下；
- 用例命名统一 `*.test.js`（Node 内置 test runner 可识别），非测试脚本用普通 `.js`。
