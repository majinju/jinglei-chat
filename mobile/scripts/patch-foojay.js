/**
 * 构建修补：RN 0.88 的 @react-native/gradle-plugin 在 settings.gradle.kts 里
 * 引入 org.gradle.toolchains.foojay-resolver-convention 插件，用于自动下载
 * JDK toolchain。但 plugins.gradle.org 在国内网络常不可达（303 重定向到被墙 CDN），
 * 会导致 assembleRelease 卡在插件解析阶段：
 *   Plugin [id: 'org.gradle.toolchains.foojay-resolver-convention', version: '1.0.0'] was not found
 *
 * 本机构建已显式安装 JDK 21（主）+ JDK 17（toolchain），不需要自动下载，
 * 因此注释掉该插件。Gradle 通过 org.gradle.java.installations.paths 发现本地 JDK：
 *   ./gradlew assembleRelease -Dorg.gradle.java.installations.paths=<jdk17>,<jdk21>
 *
 * 在 postinstall 自动执行，保证换机器 / 重装依赖后仍可构建。
 */
const fs = require('fs');
const path = require('path');

const file = path.join(
  __dirname, '..', 'node_modules', '@react-native', 'gradle-plugin', 'settings.gradle.kts',
);
if (!fs.existsSync(file)) {
  console.log('[patch-foojay] 未找到 RN gradle-plugin settings，跳过');
  process.exit(0);
}
let src = fs.readFileSync(file, 'utf8');
if (!/^\s*plugins\s*\{\s*id\(["']org\.gradle\.toolchains\.foojay-resolver-convention/m.test(src)) {
  console.log('[patch-foojay] 已打补丁或不适用，跳过');
  process.exit(0);
}
src = src.replace(
  /^(\s*)plugins\s*\{\s*id\(["']org\.gradle\.toolchains\.foojay-resolver-convention[^\n]*$/m,
  '$1// [local-patch] 已禁用 foojay-resolver：本机已装 JDK 17/21，见 scripts/patch-foojay.js',
);
fs.writeFileSync(file, src, 'utf8');
console.log('[patch-foojay] 已注释 foojay-resolver-convention 插件');
