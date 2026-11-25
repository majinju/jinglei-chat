'use strict';
/**
 * 从 Web 端通用图标 public/logo.svg 生成安卓启动器图标与启动页图片。
 * 用法：node scripts/dev/gen-android-assets.js
 * 依赖：playwright-core + 系统 Edge（与端到端测试脚本相同）。
 */
const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const SVG_PATH = path.join(ROOT, 'public', 'logo.svg');
const RES = path.join(ROOT, 'capacitor', 'android', 'app', 'src', 'main', 'res');
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';

const DENSITIES = {
  mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192,
};
// Adaptive foreground 画布为 108dp，安全可视区域直径约 66dp。
const FOREGROUND_RATIO = 66 / 108;

function pngSize(file) {
  const buf = fs.readFileSync(file);
  return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
}

function svgMarkup() {
  const src = fs.readFileSync(SVG_PATH, 'utf8');
  return src.replace(/<svg\s/, '<svg width="100%" height="100%" ');
}

async function render(page, { width, height, svg, background, round, logoRatio, output }) {
  await page.setViewportSize({ width, height });
  const radius = round ? '50%' : '0';
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    *{margin:0;padding:0;box-sizing:border-box}
    html,body{width:${width}px;height:${height}px;overflow:hidden;background:${background}}
    .frame{width:100%;height:100%;display:flex;align-items:center;justify-content:center;border-radius:${radius};overflow:hidden}
    .logo{width:${logoRatio}%;height:${logoRatio}%;display:flex;align-items:center;justify-content:center}
    .logo svg{width:100%;height:100%;display:block}
  </style></head><body><div class="frame"><div class="logo">${svg}</div></div></body></html>`;
  await page.setContent(html, { waitUntil: 'load' });
  await page.waitForTimeout(120);
  await page.screenshot({ path: output, omitBackground: background === 'transparent' });
}

async function main() {
  const svg = svgMarkup();
  const browser = await chromium.launch({ executablePath: EDGE, headless: true });
  const page = await browser.newPage({ viewport: { width: 48, height: 48 }, deviceScaleFactor: 1 });

  try {
    for (const [density, px] of Object.entries(DENSITIES)) {
      const dir = path.join(RES, `mipmap-${density}`);
      // 旧设备的方形/圆形启动器图标：白底 + Web logo
      await render(page, {
        width: px, height: px, svg, background: '#FFFFFF', round: false, logoRatio: 88,
        output: path.join(dir, 'ic_launcher.png'),
      });
      await render(page, {
        width: px, height: px, svg, background: '#FFFFFF', round: true, logoRatio: 82,
        output: path.join(dir, 'ic_launcher_round.png'),
      });
      // Android 8+ 自适应图标前景：透明底，仅绘制 logo，背景由 @color/ic_launcher_background 提供
      await render(page, {
        width: px * (108 / 48), height: px * (108 / 48), svg,
        background: 'transparent', round: false, logoRatio: FOREGROUND_RATIO * 100,
        output: path.join(dir, 'ic_launcher_foreground.png'),
      });
      console.log(`mipmap-${density}: ${px}px / foreground ${px * (108 / 48)}px`);
    }

    // 启动页：按原图尺寸渲染同一 logo，保留白底
    for (const dir of fs.readdirSync(RES).filter((d) => d === 'drawable' || /^drawable-(land|port)-/.test(d))) {
      const full = path.join(RES, dir, 'splash.png');
      if (!fs.existsSync(full)) continue;
      const [w, h] = pngSize(full);
      const logoRatio = Math.round((Math.min(w, h) * 0.3 / Math.min(w, h)) * 100);
      await render(page, {
        width: w, height: h, svg, background: '#FFFFFF', round: false, logoRatio,
        output: full,
      });
      console.log(`${dir}/splash.png: ${w}x${h}`);
    }
  } finally {
    await browser.close();
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
