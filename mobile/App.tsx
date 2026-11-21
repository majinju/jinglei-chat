/**
 * 静雷聊天 · React Native 客户端入口
 * 主题恢复 → 会话恢复 → 登录 / 主框架。
 */
import React, { useEffect, useState } from 'react';
import { StatusBar, View, ActivityIndicator, StyleSheet } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import LoginScreen from './src/screens/LoginScreen';
import MainScreen from './src/screens/MainScreen';
import { authService } from './src/services/auth';
import { signaling } from './src/services/signaling';
import { store } from './src/store';
import { theme } from './src/theme';
import { LocalUser } from './src/storage';
import { useTheme } from './src/components/ui';

function AppContent() {
  const t = useTheme();
  const [user, setUser] = useState<LocalUser | null>(null);
  const [restoring, setRestoring] = useState(true);

  useEffect(() => {
    (async () => {
      await theme.load();
      setUser(await authService.restore());
      setRestoring(false);
    })();
    return () => {
      signaling.disconnect();
      store.reset();
    };
  }, []);

  if (restoring) {
    return (
      <View style={[styles.loading, { backgroundColor: t.bg }]}>
        <ActivityIndicator size="large" color={t.primary} />
      </View>
    );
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

  return (
    <SafeAreaView style={[styles.root, { backgroundColor: t.bg }]} edges={['top']}>
      <StatusBar barStyle={t.id === 'graphite' ? 'light-content' : 'dark-content'} animated />
      {content}
    </SafeAreaView>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <AppContent />
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  loading: { flex: 1, justifyContent: 'center', alignItems: 'center' },
});
