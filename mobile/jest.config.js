module.exports = {
  preset: '@react-native/jest-preset',
  // RN 生态的第三方包多为 ESM 源码（如 @react-native-async-storage/async-storage），
  // Jest 默认不转换 node_modules，导致 "Cannot use import statement outside a module"。
  // 将这些包加入转换白名单；新增 RN 依赖若报同类错误，按包名追加即可。
  transformIgnorePatterns: [
    'node_modules/(?!((jest-)?react-native|@react-native(-community)?|'
      + '@react-native-async-storage|@react-native-safe-area-context|'
      + 'react-native-image-picker)/)',
  ],
};
