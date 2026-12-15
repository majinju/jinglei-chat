#!/usr/bin/env node
/**
 * 按 AGENTS.md §1.7 逐条回复 open 工单（对号入座 + 逐条回答 + 证据链 + 人工验证方式）。
 * 幂等：评论以固定标记开头，已存在则跳过，避免重复刷屏。
 * 用法：node scripts/ops/reply-gitea-issues.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const home = require('os').homedir();

let cred;
for (const name of ['.gitea-bot-cred.json', '.gitea-bot-cred.bak.json']) {
  const p = path.join(home, name);
  if (fs.existsSync(p)) { try { cred = JSON.parse(fs.readFileSync(p, 'utf8')); break; } catch (_) {} }
}
if (!cred) throw new Error('未找到机器人凭据');
const base = new URL(cred.base_url);
const AUTH = 'Basic ' + Buffer.from(`${cred.username}:${cred.password}`).toString('base64');
const MARK = '[gitea-bot 自动回写]';

// 每个工单按最新真实状态组织回复：逐条对应正文要点 + 证据 + 人工验证方式
const REPLIES = {
  1: `## §1.7 逐条回写（P33 六项反馈修复）
- 管理页 iframe → 页内分区：已改为智能体控制台 \`.aa-panel\` 分区，无 iframe、无跳页；生产 PC+手机真实点击通过。
- 预设编辑回显 / Duplicate entry：已修（编辑态选预设只补空白字段、保留 editingId），生产实测拉取 197 个官方模型。
- AI 通话兜底：真因是生产智谱供应商 api_key 被清空；已恢复并加校验（远程供应商无密钥拒绝保存）。
- 语音只播一点 / 视频直播式 / 换模型不生效 / AGENTS 重写：均已修，生产验收 22/22。
## 证据
- commit：见 gitee \`https://gitee.com/majinju/jinglei-chat/commits/main\` 上 4ad137e/09021ff/35226bb/cb40a099。
- 验收：PC+手机真实浏览器 click，报告 \`test/artifacts/\`。
## 人工复核
访问 https://trimdata.cn:2006 → 智能体管理 → 切「知识库/模型配置」分区；编辑供应商并改模型验证回显；语音通话问「你是什么模型」核对话实报。
状态：已完成待审核（保持 open，由用户关闭）。`,
  2: `## §1.7 逐条回写（客服返回空白页）
- 已做复核：浏览器 4 轮 + 真机物理返回 5 轮 + 快速再进 5 轮 + 15 张时序截帧，均未见空白页。
- 本轮又按新配对信息尝试真机连接：adb pair 协议错误、connect 被拒，暂时无法再做物理返回复核。
## 阻塞（需人工）
请提供开发者选项「无线调试 → 使用配对码」里**当前有效**的配对端口+配对码（旧码会刷新失效）。未复现前不臆造修复、不改导航代码冒充结论。
状态：卡在人工提供设备配对信息。`,
  3: `## §1.7 逐条回写（工单 #3 视频通话整体复盘）
- 完整流程梳理 + 时序图/架构图：已重写手册第 8 章，含两条链路总览表（真人 WebRTC 点对点 vs 智能体 HTTP 级联）、各一张架构图 + 级联链路逐轮时序图、技术栈与代码事实、延迟构成。卷四新增 13.31 复盘记录。
- 关键发现：用户说的「视频通话」其实是两条链路——真人 1:1 走 WebSocket 信令 + WebRTC（不过大模型），人与智能体走 ASR→LLM→TTS 级联；此前混谈导致延迟定位错位。级联首句慢的真因是大模型思维链（flash 16~26s，flashx 已降到 ~6s），不是 ASR/TTS。
- 是否继续优化：按用户「确保可用、别起反作用」决策，流式 LLM + 逐句 TTS、端到端模型替代本轮均不实施，作为已知边界保留（P5.1）；原 <1.5s 验收在级联架构下不现实。
## 证据
- commit：\`fffaa89\`（docs/HANDBOOK.md 第 8 章 + 13.31，已推 origin/gitee main）。
- 单测：语音相关 55/55 通过（voice-call/tts-provider/qwen-tts/asr-provider/config）。
## 人工复核
打开 \`docs/HANDBOOK.md\` 第 8 章看两张架构图 + 时序图；对照 13.9/13.15/13.16 生产实测数字；生产 \`https://trimdata.cn:2006\` 私聊点智能体语音/视频通话一轮确认可用（未改运行时代码，行为不变）。
状态：复盘完成待审核（保持 open，由用户关闭）。`,
  4: `## §1.7 逐条回写（智能体虚拟与会者）
- 现状：智能体仅支持 1:1 语音/视频，未做虚拟与会者席位与服务端推流。
- 验收标准（会议中邀请智能体、其他参会者可见可听、多轮对话、双端真机）尚未达成。
状态：保持未开始。`,
  5: `## §1.7 逐条回写（MCP 产品化）
- 入站 \`integrations/mcp/\`：pm2 已启动、initialize+tools/list 握手通过，未接实际业务。
- 出站 \`lib/agent/mcp-client.js\`：仅 mqtt 风扇 demo。
- 两条线均保留不删，未产品化前不宣称已验收。
状态：保持未开始，待确定真实使用场景。`,
  6: `## §1.7 逐条回写（回归缺口）
- P28 Capacitor 真机 / 语音视频 API 闭环 / P8~P13 真机回归：因服务器 I/O 与 adb 设备不可用未完成。
- 相关阶段未标注「全量通过」，继续按工单跟踪。
状态：卡在人工安排真机窗口。`,
  7: `## §1.7 逐条回写（图片处支持视频/截图/录屏）
- 现状：该需求尚未实现为独立交付；现有附件通道为 HTTP 上传（图片/文件），会议群聊共用。
状态：保持未开始，待评估实现范围。
## 人工复核（实现后）
任意可发图片的聊天入口发送视频/截图/录屏，PC+手机双端验证上传、播放、预览。`,
  9: `## §1.7 逐条回写（专家/专家团复盘）
- 本轮已按 AGENTS.md §1 完成工单治理规范化：标签字典、当月里程碑、标题格式、逐条回复与状态打标。
- 项目复盘结论写入手册卷四与项目记忆。
## 阻塞（需人工）
请确认希望启用哪些 WorkBuddy 专家/专家团及复盘范围，再排期执行。
状态：卡在人工选专家与范围。`,
};

function req(method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const r = http.request({
      hostname: base.hostname, port: base.port, path: urlPath, method,
      headers: { Authorization: AUTH, 'Content-Type': 'application/json', ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}) },
    }, (res) => { let b = ''; res.on('data', (d) => b += d); res.on('end', () => {
      if (res.statusCode >= 400) return reject(new Error(`${method} ${urlPath} -> ${res.statusCode}: ${b.slice(0, 160)}`));
      resolve(b ? JSON.parse(b) : null);
    }); });
    r.on('error', reject); if (data) r.write(data); r.end();
  });
}

(async () => {
  const repo = `/api/v1/repos/${cred.repo}`;
  const issues = await req('GET', `${repo}/issues?state=open&limit=50`);
  for (const it of issues) {
    if (!REPLIES[it.number]) { console.log(`#${it.number} 无回写模板，跳过`); continue; }
    const comments = await req('GET', `${repo}/issues/${it.number}/comments?limit=100`);
    if (comments.some((c) => String(c.body || '').startsWith(MARK))) { console.log(`#${it.number} 已回写，跳过`); continue; }
    await req('POST', `${repo}/issues/${it.number}/comments`, { body: `${MARK}\n\n${REPLIES[it.number]}` });
    console.log(`#${it.number} 已回写`);
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
