/**
 * 静雷聊天 · React Native 客户端
 * 全功能对齐版：登录/注册 → 聊天/通讯录/会议/聊聊 → 设置
 */
import React, { useEffect, useState } from 'react';
import { StatusBar, View, ActivityIndicator, StyleSheet } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import LoginScreen from './src/screens/LoginScreen';
import MainScreen from './src/screens/MainScreen';
import { authService } from './src/services/auth';
import { signaling } from './src/services/signaling';
import { store } from './src/store';
import { LocalUser } from './src/storage';
import { theme } from './src/theme';

function AppContent() {
  const [user, setUser] = useState<LocalUser | null>(null);
  const [restoring, setRestoring] = useState(true);

  useEffect(() => {
    (async () => {
      await theme.load();
      const restored = await authService.restore();
      setUser(restored);
      setRestoring(false);
    })();
    return () => {
      signaling.disconnect();
      store.reset();
    };
  }, []);

  if (restoring) {
    return <View style={styles.loading}><ActivityIndicator size="large" color="#2563eb" /></View>;
  }

  const content = user ? (
    <MainScreen
      user={user}
      onLogout={() => {
        store.reset();
        setUser(null);
      }}
    />
  ) : (
    <LoginScreen onLogin={(u) => setUser(u)} />
  );

  // 顶部留出系统状态栏安全区：避免标题/返回箭头被状态栏遮挡、点不到。
  // 底部不设，让底部标签栏贴底（各页面内部处理手势条 padding）。
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: '#f2f4f8' }} edges={['top']}>
      {content}
    </SafeAreaView>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <StatusBar barStyle="dark-content" />
      <AppContent />
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  loading: { flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: '#f5f6f8' },
});
