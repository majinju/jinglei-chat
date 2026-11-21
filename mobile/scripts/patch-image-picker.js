/**
 * 构建修补：react-native-image-picker 默认 compileSdk=35，其 androidJdkImage 转换会对
 * android-35/core-for-system-modules.jar 触发 jlink 错误（模块名 'core.for.system.modules'
 * 中 'for' 是 Java 保留字）。改为跟随主工程 compileSdk(36) 规避。
 * 在 postinstall 自动执行，保证换机器 / 重装依赖后仍可构建。
 */
const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, '..', 'node_modules', 'react-native-image-picker', 'android', 'build.gradle');
if (!fs.existsSync(file)) {
  console.log('[patch-image-picker] 未安装 image-picker，跳过');
  process.exit(0);
}
let src = fs.readFileSync(file, 'utf8');
if (src.includes('rootProject.ext.compileSdkVersion')) {
  console.log('[patch-image-picker] 已打补丁，跳过');
  process.exit(0);
}
const before = src;
src = src.replace(/compileSdkVersion\s+35\b/, 'compileSdkVersion rootProject.ext.compileSdkVersion');
if (src === before) {
  console.warn('[patch-image-picker] 未匹配到 compileSdkVersion 35，请人工检查');
  process.exit(0);
}
fs.writeFileSync(file, src, 'utf8');
console.log('[patch-image-picker] 已修补 compileSdk 35 -> rootProject.ext.compileSdkVersion');
