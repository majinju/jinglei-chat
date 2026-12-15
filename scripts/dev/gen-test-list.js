#!/usr/bin/env node
/**
 * 生成 docs/test/README.md 活清单（AGENTS.md §2.12，Node.js 版）。
 * 从 test/{unit,integration,e2e,acceptance}/ 下的 *.test.js 提取 test('名称') 生成表格，
 * 每条用例定位到 `文件#test名称`。新增/删除用例后重跑本脚本即可同步。
 * 用法：node scripts/dev/gen-test-list.js          生成
 *       node scripts/dev/gen-test-list.js --check  校验文档是否过期（CI 可挂）
 */
'use strict';
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '../..');
const CHECK = process.argv.includes('--check');
const DIRS = ['unit', 'integration', 'e2e', 'acceptance'];
const LAYER = {
  unit: '(a) 单元', integration: '(b) 集成', e2e: '(c) 真实环境', acceptance: '(c) 部署验收',
};

function collect() {
  const rows = [];
  for (const dir of DIRS) {
    const abs = path.join(root, 'test', dir);
    if (!fs.existsSync(abs)) continue;
    for (const f of fs.readdirSync(abs).filter((x) => x.endsWith('.test.js')).sort()) {
      const rel = `test/${dir}/${f}`;
      const src = fs.readFileSync(path.join(abs, f), 'utf8');
      const re = /^\s*test\(\s*['"`]([^'"`]+)['"`]/gm;
      let m;
      while ((m = re.exec(src))) {
        rows.push({ id: `${dir}:${f.replace(/\.test\.js$/, '')}#${m[1]}`, layer: LAYER[dir], file: f, name: m[1] });
      }
    }
  }
  return rows;
}

function render(rows) {
  const byLayer = {};
  for (const r of rows) (byLayer[r.layer] ||= []).push(r);
  let out = '# 测试用例活清单\n\n';
  out += '> 本文件由 `node scripts/dev/gen-test-list.js` 按 AGENTS.md §2.12 自动生成，是**活清单**而非交付物。\n';
  out += '> 每条用例可定位到 `文件#test名称`；新增/删除用例后重跑生成脚本，`--check` 校验是否过期。\n\n';
  out += '## 运行\n\n```bash\nnode --test test/unit          # 单元\nnode --test test/integration   # 集成（需 Docker/临时实例）\n';
  out += 'DEPLOY_URL=https://trimdata.cn:2006 node --test test/acceptance   # 部署后真实环境（凭据由环境变量注入，见 §P8.2）\n```\n\n';
  out += '## 统计\n\n| 层 | 用例数 |\n|---|---:|\n';
  for (const layer of Object.keys(byLayer)) out += `| ${layer} | ${byLayer[layer].length} |\n`;
  out += `| **合计** | **${rows.length}** |\n\n`;
  for (const layer of Object.keys(byLayer)) {
    out += `## ${layer}\n\n| 编号（文件#用例名） | 断言/用途 |\n|---|---|\n`;
    for (const r of byLayer[layer]) {
      out += `| \`${r.id}\` | ${r.name} |\n`;
    }
    out += '\n';
  }
  return out;
}

const rows = collect();
const content = render(rows);
const outPath = path.join(root, 'docs/test/README.md');
if (CHECK) {
  const cur = fs.existsSync(outPath) ? fs.readFileSync(outPath, 'utf8') : '';
  if (cur.replace(/\r\n/g, '\n') !== content) {
    console.error('FAIL: docs/test/README.md 与测试源码不一致，请运行 node scripts/dev/gen-test-list.js');
    process.exit(1);
  }
  console.log(`OK: 活清单与 ${rows.length} 条用例一致。`);
} else {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, content, 'utf8');
  console.log(`已生成 docs/test/README.md（${rows.length} 条用例）。`);
}
