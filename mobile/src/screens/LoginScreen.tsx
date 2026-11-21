/**
 * 登录页 —— 最小实现：账号 + 密码 → session Cookie 落本地。
 * 注册/找回密码等功能后续阶段补齐，这里先打通主链路。
 */
import React, { useEffect, useState } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, StyleSheet, ActivityIndicator, Alert, KeyboardAvoidingView, Platform,
} from 'react-native';
import { authService } from '../services/auth';
import { config } from '../config';

interface Props {
  onLogin: (user: any) => void;
}

export default function LoginScreen({ onLogin }: Props) {
  const [account, setAccount] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [showServer, setShowServer] = useState(false);
  const [server, setServer] = useState('');

  useEffect(() => {
    config.getApiBase().then(setServer);
  }, []);

  const handleLogin = async () => {
    if (!account.trim() || !password) {
      Alert.alert('提示', '请输入账号和密码');
      return;
    }
    setBusy(true);
    // 每次登录都保存当前填写的服务器地址（真机可连局域网/公网地址）
    await config.setApiBase(server);
    try {
      const user = await authService.login(account.trim(), password);
      onLogin(user);
    } catch (e: any) {
      Alert.alert('登录失败', e?.message || '请检查账号密码和服务器地址');
    } finally {
      setBusy(false);
    }
  };

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <View style={styles.card}>
        <Text style={styles.title}>静雷聊天</Text>
        <Text style={styles.subtitle}>安全 · 实时 · 自由沟通</Text>

        <TextInput
          style={styles.input}
          placeholder="手机号或邮箱"
          value={account}
          onChangeText={setAccount}
          autoCapitalize="none"
          keyboardType="email-address"
          autoComplete="off"
        />
        <TextInput
          style={styles.input}
          placeholder="密码"
          value={password}
          onChangeText={setPassword}
          secureTextEntry
          autoComplete="off"
        />

        <TouchableOpacity style={styles.button} onPress={handleLogin} disabled={busy}>
          {busy ? <ActivityIndicator color="#fff" /> : <Text style={styles.buttonText}>登录</Text>}
        </TouchableOpacity>

        <TouchableOpacity onPress={() => setShowServer((v) => !v)}>
          <Text style={styles.serverToggle}>服务器设置 {showServer ? '▲' : '▼'}</Text>
        </TouchableOpacity>
        {showServer && (
          <View style={styles.serverBox}>
            <TextInput
              style={styles.input}
              placeholder="http://192.168.1.100:3000"
              value={server}
              onChangeText={setServer}
              autoCapitalize="none"
              keyboardType="url"
            />
            <Text style={styles.serverTip}>模拟器默认 10.0.2.2:3000；真机请填服务器局域网或公网地址</Text>
          </View>
        )}
        <Text style={styles.hint}>首次使用请联系管理员开通账号</Text>
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, justifyContent: 'center', backgroundColor: '#f5f6f8', padding: 24 },
  card: { backgroundColor: '#fff', borderRadius: 16, padding: 28, shadowColor: '#000', shadowOpacity: 0.06, shadowRadius: 12, elevation: 3 },
  title: { fontSize: 28, fontWeight: '700', textAlign: 'center', color: '#1a1a1a' },
  subtitle: { fontSize: 13, color: '#888', textAlign: 'center', marginBottom: 32 },
  input: { borderWidth: 1, borderColor: '#e0e0e0', borderRadius: 10, paddingHorizontal: 14, paddingVertical: 12, fontSize: 15, marginBottom: 14, backgroundColor: '#fafafa' },
  button: { backgroundColor: '#2563eb', borderRadius: 10, paddingVertical: 14, alignItems: 'center', marginTop: 8 },
  buttonText: { color: '#fff', fontSize: 16, fontWeight: '600' },
  serverToggle: { color: '#888', fontSize: 12, textAlign: 'center', marginTop: 16 },
  serverBox: { marginTop: 10 },
  serverTip: { fontSize: 11, color: '#aaa', marginTop: -6, marginBottom: 6 },
  hint: { fontSize: 12, color: '#aaa', textAlign: 'center', marginTop: 12 },
});
