/**
 * 认证页 —— 登录 / 注册 / 找回密码 三态，服务器地址运行时配置。
 * 对齐 Web 端 auth-ui.js：send-code / register / login / forgot / reset。
 */
import React, { useEffect, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, ActivityIndicator, Alert, KeyboardAvoidingView, Platform, ScrollView,
} from 'react-native';
import { authService } from '../services/auth';
import { config } from '../config';
import { Field, PrimaryButton } from '../components/ui';
import { THEMES } from '../theme';

type Mode = 'login' | 'register' | 'forgot';
const t = THEMES[0];

export default function LoginScreen({ onLogin }: { onLogin: (user: any) => void }) {
  const [mode, setMode] = useState<Mode>('login');
  const [account, setAccount] = useState('');
  const [password, setPassword] = useState('');
  // 注册 / 找回
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [devCode, setDevCode] = useState('');
  const [countdown, setCountdown] = useState(0);
  const [busy, setBusy] = useState(false);
  const [showServer, setShowServer] = useState(false);
  const [server, setServer] = useState('');

  useEffect(() => {
    config.getApiBase().then(setServer);
  }, []);
  useEffect(() => {
    if (countdown <= 0) return;
    const timer = setInterval(() => setCountdown((c) => Math.max(0, c - 1)), 1000);
    return () => clearInterval(timer);
  }, [countdown]);

  const persistServer = async () => { await config.setApiBase(server); };

  const handleSendCode = async (kind: 'register' | 'forgot' | 'profile') => {
    const targetEmail = kind === 'register' ? email : (kind === 'forgot' ? email : account);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(targetEmail)) {
      Alert.alert('提示', '请先填写有效邮箱');
      return;
    }
    setBusy(true);
    await persistServer();
    try {
      const res = kind === 'forgot' ? await authService.forgot(targetEmail) : await authService.sendCode(targetEmail);
      if (res?.devCode) setDevCode(res.devCode);
      setCountdown(60);
      Alert.alert('已发送', `验证码已发送至 ${targetEmail}${res?.devCode ? `\n演示验证码：${res.devCode}` : ''}`);
    } catch (e: any) {
      Alert.alert('发送失败', e?.message || '请稍后重试');
    } finally {
      setBusy(false);
    }
  };

  const handleSubmit = async () => {
    setBusy(true);
    await persistServer();
    try {
      if (mode === 'login') {
        if (!account.trim() || !password) { Alert.alert('提示', '请输入账号和密码'); return; }
        const user = await authService.login(account.trim(), password);
        onLogin(user);
      } else if (mode === 'register') {
        if (!phone.trim() || !email.trim() || !password || !code.trim()) { Alert.alert('提示', '请填写完整信息'); return; }
        const user = await authService.register({ phone: phone.trim(), email: email.trim(), name: name.trim() || undefined, password, code: code.trim() });
        onLogin(user);
      } else {
        if (!email.trim() || !code.trim() || !password) { Alert.alert('提示', '请填写邮箱、验证码和新密码'); return; }
        await authService.reset(email.trim(), code.trim(), password);
        Alert.alert('成功', '密码已重置，请登录');
        setMode('login');
      }
    } catch (e: any) {
      Alert.alert('操作失败', e?.message || '请检查输入和服务器地址');
    } finally {
      setBusy(false);
    }
  };

  const switchMode = (m: Mode) => { setMode(m); setDevCode(''); setCountdown(0); };

  return (
    <KeyboardAvoidingView style={styles.container} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        <View style={styles.card}>
          <Text style={styles.title}>静雷聊天</Text>
          <Text style={styles.subtitle}>安全 · 实时 · 自由沟通</Text>

          {/* Tab 切换 */}
          <View style={styles.tabs}>
            {(['login', 'register', 'forgot'] as Mode[]).map((m) => (
              <TouchableOpacity key={m} onPress={() => switchMode(m)} style={[styles.tab, mode === m && styles.tabActive]}>
                <Text style={[styles.tabText, mode === m && styles.tabTextActive]}>
                  {m === 'login' ? '登录' : m === 'register' ? '注册' : '找回密码'}
                </Text>
              </TouchableOpacity>
            ))}
          </View>

          {mode === 'login' && (
            <>
              <Field label="账号" value={account} onChangeText={setAccount} placeholder="手机号或邮箱" t={t} keyboardType="email-address" />
              <Field label="密码" value={password} onChangeText={setPassword} placeholder="密码" secure t={t} />
            </>
          )}

          {mode === 'register' && (
            <>
              <Field label="手机号" value={phone} onChangeText={setPhone} placeholder="手机号" t={t} keyboardType="phone-pad" />
              <Field label="邮箱" value={email} onChangeText={setEmail} placeholder="邮箱" t={t} keyboardType="email-address" />
              <Field label="昵称（选填）" value={name} onChangeText={setName} placeholder="昵称" t={t} />
              <Field label="密码" value={password} onChangeText={setPassword} placeholder="至少6位" secure t={t} />
              <View style={styles.codeRow}>
                <View style={{ flex: 1 }}><Field label="邮箱验证码" value={code} onChangeText={setCode} placeholder="6位验证码" t={t} keyboardType="numeric" /></View>
                <TouchableOpacity style={styles.codeBtn} onPress={() => handleSendCode('register')} disabled={countdown > 0 || busy}>
                  <Text style={styles.codeBtnText}>{countdown > 0 ? `${countdown}s` : '获取'}</Text>
                </TouchableOpacity>
              </View>
            </>
          )}

          {mode === 'forgot' && (
            <>
              <Field label="邮箱" value={email} onChangeText={setEmail} placeholder="注册邮箱" t={t} keyboardType="email-address" />
              <View style={styles.codeRow}>
                <View style={{ flex: 1 }}><Field label="验证码" value={code} onChangeText={setCode} placeholder="6位验证码" t={t} keyboardType="numeric" /></View>
                <TouchableOpacity style={styles.codeBtn} onPress={() => handleSendCode('forgot')} disabled={countdown > 0 || busy}>
                  <Text style={styles.codeBtnText}>{countdown > 0 ? `${countdown}s` : '获取'}</Text>
                </TouchableOpacity>
              </View>
              <Field label="新密码" value={password} onChangeText={setPassword} placeholder="至少6位" secure t={t} />
            </>
          )}

          {devCode ? <Text style={styles.devCode}>演示验证码：{devCode}</Text> : null}

          <PrimaryButton title={mode === 'login' ? '登录' : mode === 'register' ? '注册并登录' : '重置密码'} onPress={handleSubmit} loading={busy} t={t} style={{ marginTop: 8 }} />

          <TouchableOpacity onPress={() => setShowServer((v) => !v)} style={styles.serverToggle}>
            <Text style={styles.serverToggleText}>服务器设置 {showServer ? '▲' : '▼'}</Text>
          </TouchableOpacity>
          {showServer && (
            <View style={styles.serverBox}>
              <Field value={server} onChangeText={setServer} placeholder="https://example.com:2006" t={t} keyboardType="url" />
              <Text style={styles.serverTip}>默认线上体验环境；本地开发：安卓模拟器填 10.0.2.2:3000，真机填电脑局域网地址</Text>
            </View>
          )}
          <Text style={styles.hint}>首次使用请向管理员申请账号</Text>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f2f4f8' },
  scroll: { flexGrow: 1, justifyContent: 'center', padding: 24 },
  card: { backgroundColor: '#fff', borderRadius: 16, padding: 26, shadowColor: '#000', shadowOpacity: 0.06, shadowRadius: 12, elevation: 3 },
  title: { fontSize: 28, fontWeight: '700', textAlign: 'center', color: '#1a1a1a' },
  subtitle: { fontSize: 13, color: '#888', textAlign: 'center', marginBottom: 22 },
  tabs: { flexDirection: 'row', backgroundColor: '#f2f4f8', borderRadius: 9, padding: 3, marginBottom: 20 },
  tab: { flex: 1, paddingVertical: 8, alignItems: 'center', borderRadius: 7 },
  tabActive: { backgroundColor: '#fff', shadowColor: '#000', shadowOpacity: 0.08, shadowRadius: 3, elevation: 2 },
  tabText: { fontSize: 13, color: '#888' },
  tabTextActive: { color: '#2563eb', fontWeight: '600' },
  codeRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 8 },
  codeBtn: { backgroundColor: '#2563eb', borderRadius: 9, paddingVertical: 12, paddingHorizontal: 14, marginBottom: 12 },
  codeBtnText: { color: '#fff', fontSize: 13, fontWeight: '600' },
  devCode: { color: '#b45309', fontSize: 12, textAlign: 'center', marginBottom: 8 },
  serverToggle: { marginTop: 16, alignItems: 'center' },
  serverToggleText: { color: '#888', fontSize: 12 },
  serverBox: { marginTop: 10, paddingTop: 10, borderTopWidth: 1, borderTopColor: '#eee' },
  serverTip: { fontSize: 11, color: '#aaa', marginTop: -6 },
  hint: { fontSize: 12, color: '#aaa', textAlign: 'center', marginTop: 14 },
});
