'use strict';

/** 应用中心分组折叠：静态契约检查（结构 / ARIA / 内联脚本 / CSS / 状态逻辑） */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const html = read('public/index.html');
const css = read('public/styles.css');
const js = read('public/app.js');
const pkg = JSON.parse(read('package.json'));
const navHtml = html.slice(html.indexOf('<div class="apps-groups" id="appsNav">'), html.indexOf('</aside>'));
const componentCss = css.slice(css.indexOf('/* 应用中心 IA：三组平铺'), css.indexOf('.apps-nav-item {'));

test('应用中心分组结构：三组标题按钮 + panel + ARIA 关联齐全', () => {
  const groups = [
    ['collab', 'Collab', '沟通协作', 'appMeet'],
    ['business', 'Business', '业务支撑', 'appDuty'],
    ['admin', 'Admin', '管理后台', 'appAgents'],
  ];
  groups.forEach(([id, cap, title, firstApp]) => {
    assert.match(navHtml, new RegExp(`data-group="${id}"[\\s\\S]*?aria-labelledby="appsGroup${cap}Title"`), `${id} section 命名`);
    assert.match(navHtml, new RegExp(`id="appsGroup${cap}Toggle"[^>]*aria-expanded="(?:true|false)"[^>]*aria-controls="appsGroup${cap}Panel"`), `${id} toggle ARIA`);
    assert.match(navHtml, new RegExp(`id="appsGroup${cap}Panel"[^>]*role="region"[^>]*aria-labelledby="appsGroup${cap}Toggle"`), `${id} panel 关联`);
    assert.match(navHtml, new RegExp(`class="apps-group-title" id="appsGroup${cap}Title">${title}<`), `${id} 标题 id 语义保留`);
    assert.match(navHtml, new RegExp(`class="apps-group-sub">[^<]+`), `${id} 折叠态保留副标题`);
    assert.ok(navHtml.includes(`id="${firstApp}"`), `${id} 首个应用 id 保留`);
  });
  // h3 包 button，不能把 h3 塞进 button；section/h3 上不出现 aria-expanded
  assert.match(navHtml, /<h3>\s*<button type="button" class="apps-group-toggle"/);
  assert.doesNotMatch(navHtml, /<button[^>]*class="apps-group-toggle"[^>]*>[\s\S]{0,300}?<h3/);
  assert.doesNotMatch(navHtml, /<section[^>]*data-group="(?:collab|business|admin)"[^>]*aria-expanded/);
  assert.doesNotMatch(navHtml, /<h3[^>]*aria-expanded/);
  assert.equal((navHtml.match(/aria-controls="appsGroup(?:Collab|Business|Admin)Panel"/g) || []).length, 3);
});

test('chevron：单路径线性 SVG，aria-hidden / focusable / pointer-events 齐全', () => {
  const chevrons = navHtml.match(/<svg class="apps-group-chevron"[^>]*>[\s\S]*?<\/svg>/g) || [];
  assert.equal(chevrons.length, 3, '三组各一个 chevron');
  chevrons.forEach((svg) => {
    assert.match(svg, /viewBox="0 0 24 24" width="18" height="18"/);
    assert.match(svg, /fill="none" stroke="currentColor" stroke-width="1\.8" stroke-linecap="round" stroke-linejoin="round"/);
    assert.match(svg, /aria-hidden="true" focusable="false"/);
    assert.match(svg, /<path d="M9 6l6 6-6 6"\/><\/svg>$/);
  });
  assert.match(css, /\.apps-group-chevron \{[\s\S]*?pointer-events: none/);
  assert.match(css, /\[data-expanded="true"\] \.apps-group-chevron \{[\s\S]*?transform: rotate\(90deg\); color: var\(--text\)/);
});

test('首帧同步：#appsNav 之后紧跟内联脚本，只同步 DOM 不写存储', () => {
  const marker = html.indexOf('<div class="apps-groups" id="appsNav">');
  const syncAt = html.indexOf('<!-- 首帧同步');
  assert.ok(syncAt > marker, '内联脚本位于 #appsNav 之后');
  assert.match(html.slice(0, syncAt), /<\/div>\s*$/, '脚本紧跟 #appsNav 结束标签');
  const inline = html.slice(html.indexOf('<script>', syncAt), html.indexOf('</script>', syncAt));
  assert.match(inline, /localStorage\.getItem\('jinglei-chat\.apps\.groupsExpanded'\)/);
  assert.match(inline, /JSON\.parse/);
  assert.match(inline, /Array\.isArray\(saved\)/);
  assert.match(inline, /typeof saved\[id\] === 'boolean'/);
  assert.match(inline, /classList\.add\('no-transition'\)/);
  assert.match(inline, /classList\.contains\('hidden'\)/, '隐藏组强制折叠');
  assert.match(inline, /setAttribute\('aria-expanded'/);
  assert.match(inline, /setAttribute\('inert', ''\)/);
  assert.doesNotMatch(inline, /localStorage\.setItem/, '首帧脚本不得写回存储');
});

test('CSS：两态盒模型一致、grid 折叠动画、内描边焦点、hover/移动/reduced-motion', () => {
  assert.match(componentCss, /\.apps-group-head \{\s*border-bottom: 1px solid transparent/);
  assert.match(componentCss, /\[data-expanded="true"\] \.apps-group-head \{ border-bottom-color: var\(--line\); \}/);
  assert.match(componentCss, /\.apps-group-toggle \{[\s\S]*?min-height: 56px; padding: 12px 14px;[\s\S]*?touch-action: manipulation/);
  assert.match(componentCss, /\.apps-group-txt \{[\s\S]*?min-width: 0/);
  assert.match(componentCss, /text-overflow: ellipsis/);
  assert.match(componentCss, /grid-template-rows: 0fr/);
  assert.match(componentCss, /grid-template-rows: 1fr/);
  assert.match(componentCss, /visibility 0s linear 240ms/);
  assert.match(componentCss, /opacity 160ms var\(--ease-out\) 40ms/);
  assert.match(componentCss, /transform 240ms var\(--ease-out\)/);
  assert.match(componentCss, /grid-template-rows 240ms var\(--ease-out\)/);
  assert.match(componentCss, /\.apps-group-panel-inner \{ min-height: 0; overflow: hidden; \}/);
  assert.match(componentCss, /@media \(hover: hover\)/);
  assert.match(componentCss, /:focus-visible \{ outline: 2px solid var\(--accent\); outline-offset: -2px; \}/);
  assert.match(componentCss, /:active:not\(:disabled\) \{ background: var\(--surface-3\); \}/);
  assert.match(componentCss, /transform: scale\(\.92\); transition-duration: 120ms/);
  assert.match(componentCss, /\.apps-groups\.no-transition[\s\S]*?transition: none;/);
  assert.match(css, /@media \(max-width: 920px\) \{[\s\S]*?\.apps-group-toggle \{ min-height: 56px; padding: 14px 16px; \}/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?transition-delay: 0s !important/);
  // 颜色全走变量；本组件不新增 Aurora Edge 冷青签名（不写死 HEX）
  assert.doesNotMatch(componentCss, /--aurora|#[0-9a-fA-F]{3,8}\b/);
});

test('app.js：状态读取/持久化/焦点救援/权限联动逻辑齐全', () => {
  assert.match(js, /jinglei-chat\.apps\.groupsExpanded/);
  assert.match(js, /const DEFAULTS = \{ collab: true, business: false, admin: false \}/);
  assert.match(js, /JSON\.parse\(raw\)[\s\S]{0,200}?Array\.isArray\(parsed\)/);
  assert.match(js, /if \(typeof parsed\[id\] === 'boolean'\) out\[id\] = parsed\[id\]/);
  assert.match(js, /payload\[id\] = Boolean\(state\[id\]\)/);
  assert.match(js, /groups\[id\]\.section\.classList\.contains\('hidden'\)[\s\S]{0,120}?return/);
  assert.match(js, /panel\.setAttribute\('inert', ''\)/);
  assert.match(js, /data-apps-prev-tabindex|appsPrevTabindex/);
  assert.match(js, /group\.toggle\?\.focus\(\{ preventScroll: true \}\)/);
  assert.match(js, /toggle\.addEventListener\('click'/);
  assert.doesNotMatch(js, /apps-group-toggle[\s\S]{0,300}?addEventListener\('keydown'/);
  assert.match(js, /requestAnimationFrame\(\(\) => nav\.classList\.remove\('no-transition'\)\)/);
  assert.match(js, /appsGroupFold\.rescue\('admin'\)/);
  assert.match(js, /appsGroupFold\.rescue\('business'\)/);
  assert.match(js, /appsGroupFold\.sync\(\)/);
  assert.match(js, /toggle\.disabled = !hasItems/);
});

test('npm test 已收录分组折叠单测', () => {
  assert.match(pkg.scripts.test, /test\/unit\/apps-groups\.test\.js/);
});
