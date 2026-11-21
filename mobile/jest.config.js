module.exports = {
  preset: '@react-native/jest-preset',
  setupFilesAfterEnv: ['<rootDir>/jest.setup.js'],
  // RN 生态的第三方包多为 ESM 源码（如 @react-native-async-storage/async-storage），
  // Jest 默认不转换 node_modules，导致 "Cannot use import statement outside a module"。
  // 将这些包加入转换白名单；新增 RN 依赖若报同类错误，按包名追加即可。
  transformIgnorePatterns: [
    'node_modules/(?!((jest-)?react-native|@react-native(-community)?|'
      + '@react-native-async-storage|@react-native-safe-area-context|'
      + 'react-native-image-picker|react-native-webrtc|react-native-video|'
      + 'react-native-fs|react-native-share|react-native-svg|'
      + 'react-native-document-picker|react-native-audio-recorder-player|'
      + 'lucide-react-native|mediasoup-client)/)',
  ],
  // lucide-react-native 在 react-native 环境解析到 ESM .mjs，Jest 不转换 .mjs；
  // 测试环境显式指向 CJS 构建，避免 "Cannot use import statement outside a module"。
  moduleNameMapper: {
    '^lucide-react-native$': '<rootDir>/node_modules/lucide-react-native/dist/cjs/lucide-react-native.js',
    '^lucide-react-native/icons$': '<rootDir>/node_modules/lucide-react-native/dist/cjs/icons/index.js',
  },
};
