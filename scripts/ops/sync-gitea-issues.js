#!/usr/bin/env node
/**
 * Gitea 工单元数据规范化（AGENTS.md §1.3/§1.4/§1.7），幂等。
 * 读取 ~/.gitea-bot-cred{,.bak}.json（§1.7 凭据），对 open 工单：
 *   - 标题补 [T-编号][分类] 前缀
 *   - 挂当月里程碑、打恰一个优先级标签、按实际进度打状态标签
 * 不新建工单、不关闭工单（§1.9/§1.10）。
 * 用法：node scripts/ops/sync-gitea-issues.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

const home = require('os').homedir();
let cred;
for (const name of ['.gitea-bot-cred.json', '.gitea-bot-cred.bak.json']) {
  const p = path.join(home, name);
  if (fs.existsSync(p)) {
    try { cred = JSON.parse(fs.readFileSync(p, 'utf8')); break; } catch (_) { /* next */ }
  }
}
if (!cred) throw new Error('未找到机器人凭据文件');
const base = new URL(cred.base_url);
const AUTH = 'Basic ' + Buffer.from(`${cred.username}:${cred.password}`).toString('base64');

// 标题分类映射（§1.3）
const CATEGORY = {
  1: '纠错', 2: '待查', 3: '架构', 4: '功能', 5: '部署', 6: '回归', 7: '功能', 8: '文档', 9: '复盘',
};
// 优先级（§1.4）：已完成/未落地架构类一般为「一般」；回归缺口与偶发 bug 为「重要」
const PRIORITY = { 1: '一般', 2: '重要', 3: '一般', 4: '一般', 5: '一般', 6: '重要', 7: '一般', 9: '一般' };
// 状态：已交付待审核→状态-开发完成；卡用户决策→状态-人工回复
const STATUS = { 1: '状态-开发完成', 2: '状态-人工回复', 6: '状态-人工回复', 9: '状态-人工回复' };
const MILESTONE_TITLE = '2026年12月';

function req(method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const r = http.request({
      hostname: base.hostname, port: base.port, path: urlPath, method,
      headers: { Authorization: AUTH, 'Content-Type': 'application/json', ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}) },
    }, (res) => {
      let buf = ''; res.on('data', (d) => buf += d);
      res.on('end', () => {
        if (res.statusCode >= 400) return reject(new Error(`${method} ${urlPath} -> ${res.statusCode}: ${buf.slice(0, 200)}`));
        resolve(buf ? JSON.parse(buf) : null);
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

(async () => {
  const repo = `/api/v1/repos/${cred.repo}`;
  const milestones = await req('GET', `${repo}/milestones?state=all`);
  const ms = milestones.find((m) => m.title === MILESTONE_TITLE);
  if (!ms) throw new Error(`里程碑 ${MILESTONE_TITLE} 不存在，请先创建`);
  const issues = await req('GET', `${repo}/issues?state=open&limit=50`);
  for (const it of issues) {
    const n = it.number;
    const wantTitle = /^\[T-\d+\]/.test(it.title) ? it.title : `[T-${n}][${CATEGORY[n] || '其他'}] ${it.title}`;
    const curLabels = (it.labels || []).map((l) => l.name);
    const wantLabels = new Set(curLabels.filter((x) => !x.startsWith('优先级-') && !x.startsWith('状态-')));
    // 旧编号映射表覆盖不到的新工单：保留已打上的优先级/状态标签，禁止清空（2026-12-15 根因：曾把 #10-#12 标签整组剥掉）
    if (PRIORITY[n]) wantLabels.add(`优先级-${PRIORITY[n]}`);
    else curLabels.filter((x) => x.startsWith('优先级-')).forEach((x) => wantLabels.add(x));
    if (STATUS[n]) wantLabels.add(STATUS[n]);
    else curLabels.filter((x) => x.startsWith('状态-')).forEach((x) => wantLabels.add(x));
    const needTitle = it.title !== wantTitle;
    const needMs = (it.milestone?.id || it.milestone?.number) !== ms.id;
    const needLabels = [...wantLabels].sort().join(',') !== curLabels.slice().sort().join(',');
    if (!needTitle && !needMs && !needLabels) { console.log(`#${n} 已规范，跳过`); continue; }
    const patch = {};
    if (needTitle) patch.title = wantTitle;
    if (needMs) patch.milestone = ms.id;
    if (Object.keys(patch).length) await req('PATCH', `${repo}/issues/${n}`, patch);
    // 标签必须用专用端点 PUT /issues/:n/labels；PATCH 的 labels 字段会被 Gitea 忽略
    if (needLabels) await req('PUT', `${repo}/issues/${n}/labels`, { labels: [...wantLabels] });
    console.log(`#${n} 已规范: title=${needTitle} milestone=${needMs} labels=${needLabels}`);
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
