/**
 * 静雷聊天 · React Native 客户端（阶段1骨架）
 * 验证目标：登录 → session Cookie 持久化 → ws 握手 → 收发信令
 */
import React, { useEffect, useState } from 'react';
import { StatusBar, View, ActivityIndicator, StyleSheet } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import LoginScreen from './src/screens/LoginScreen';
import HomeScreen from './src/screens/HomeScreen';
import { authService } from './src/services/auth';
import { LocalUser } from './src/storage';
import { signaling } from './src/services/signaling';

function AppContent() {
  const [user, setUser] = useState<LocalUser | null>(null);
  const [restoring, setRestoring] = useState(true);

  useEffect(() => {
    // 启动时尝试恢复会话：优先本地缓存，再用 /api/me 校验有效性
    (async () => {
      const restored = await authService.restore();
      setUser(restored);
      setRestoring(false);
    })();
    return () => signaling.disconnect();
  }, []);

  if (restoring) {
    return (
      <View style={styles.loading}>
        <ActivityIndicator size="large" color="#2563eb" />
      </View>
    );
  }

  return user ? (
    <HomeScreen user={user} onLogout={() => setUser(null)} />
  ) : (
    <LoginScreen onLogin={(u) => setUser(u)} />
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
