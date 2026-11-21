/**
 * 认证页 —— 品牌区 + 服务器设置 + 登录 / 注册 / 找回密码三态。
 * 对齐 Web public/auth-ui.js：send-code / register / login / forgot / reset。
 */
import React, { useEffect, useRef, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, ScrollView, KeyboardAvoidingView,
  Platform, ActivityIndicator, LayoutAnimation,
} from 'react-native';
import {
  AlertCircle, ChevronDown, ChevronUp, CircleCheck, LockKeyhole, Mail,
  Server as ServerIcon, ShieldCheck, Smartphone, UserRound,
} from 'lucide-react-native';
import { authService } from '../services/auth';
import { config } from '../config';
import { Field, PrimaryButton, useTheme } from '../components/ui';
import { spacing, radii } from '../theme';

type Mode = 'login' | 'register' | 'forgot';
const MODES: Array<{ key: Mode; label: string }> = [
  { key: 'login', label: '登录' },
  { key: 'register', label: '注册' },
  { key: 'forgot', label: '找回密码' },
];
const ONLINE_BASE = 'https://trimdata.cn:2006';
const LOCAL_BASE = 'http://10.0.2.2:3000';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export default function LoginScreen({ onLogin }: { onLogin: (user: any) => void }) {
  const t = useTheme();
  const [mode, setMode] = useState<Mode>('login');
  const [account, setAccount] = useState('');
  const [password, setPassword] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [devCode, setDevCode] = useState('');
  const [countdown, setCountdown] = useState(0);
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [showServer, setShowServer] = useState(false);
  const [server, setServer] = useState('');
  const [serverSaved, setServerSaved] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState('');
  const codeTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => { config.getApiBase().then(setServer); }, []);
  useEffect(() => {
    if (countdown <= 0) return;
    codeTimer.current = setInterval(() => setCountdown((c) => Math.max(0, c - 1)), 1000);
    return () => { if (codeTimer.current) clearInterval(codeTimer.current); };
  }, [countdown > 0]);

  const setVal = (key: string, value: string, setter: (v: string) => void) => {
    setter(value);
    setErrors((e) => (e[key] ? { ...e, [key]: '' } : e));
    setFormError('');
  };

  const switchMode = (m: Mode) => {
    LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
    setMode(m); setErrors({}); setFormError(''); setDevCode(''); setCountdown(0);
  };

  const applyServer = async (value = server) => {
    await config.setApiBase(value);
    setServer(value);
    setServerSaved(true);
    setTimeout(() => setServerSaved(false), 1800);
  };

  const handleSendCode = async () => {
    const target = email.trim();
    if (!EMAIL_RE.test(target)) {
      setErrors((e) => ({ ...e, email: '请输入有效的注册邮箱' }));
      return;
    }
    setSending(true); setFormError('');
    try {
      const res = mode === 'forgot'
        ? await authService.forgot(target)
        : await authService.sendCode(target);
      if (res?.devCode) setDevCode(res.devCode);
      setCountdown(60);
    } catch (e: any) {
      setFormError(e?.message || '验证码发送失败，请检查服务器地址');
    } finally { setSending(false); }
  };

  const validate = (): boolean => {
    const next: Record<string, string> = {};
    if (mode === 'login') {
      if (!account.trim()) next.account = '请输入账号';
      if (!password) next.password = '请输入密码';
    } else if (mode === 'register') {
      if (!phone.trim()) next.phone = '请输入手机号';
      if (!EMAIL_RE.test(email.trim())) next.email = '请输入有效邮箱';
      if (password.length < 6) next.password = '密码至少 6 位';
      if (!code.trim()) next.code = '请输入邮箱验证码';
    } else {
      if (!EMAIL_RE.test(email.trim())) next.email = '请输入注册邮箱';
      if (!code.trim()) next.code = '请输入验证码';
      if (password.length < 6) next.password = '新密码至少 6 位';
    }
    setErrors(next);
    return Object.keys(next).length === 0;
  };

  const handleSubmit = async () => {
    if (!validate()) return;
    setBusy(true); setFormError('');
    try {
      await applyServer();
      if (mode === 'login') {
        onLogin(await authService.login(account.trim(), password));
      } else if (mode === 'register') {
        onLogin(await authService.register({
          phone: phone.trim(), email: email.trim(),
          name: name.trim() || undefined, password, code: code.trim(),
        }));
      } else {
        await authService.reset(email.trim(), code.trim(), password);
        setFormError('');
        switchMode('login');
        setFormError('密码已重置，请登录');
      }
    } catch (e: any) {
      setFormError(e?.message || '操作失败，请检查输入与服务器地址');
    } finally { setBusy(false); }
  };

  return (
    <KeyboardAvoidingView style={[styles.root, { backgroundColor: t.bg }]} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        {/* 品牌区 */}
        <View style={[styles.brand, { backgroundColor: t.primary }]}>
          <View style={[styles.brandGlow, { backgroundColor: t.accent }]} />
          <View style={[styles.logo, { backgroundColor: 'rgba(255,255,255,0.16)' }]}>
            <ShieldCheck size={34} color="#fff" strokeWidth={1.8} />
          </View>
          <Text style={styles.brandTitle}>静雷聊天</Text>
          <Text style={styles.brandSub}>安全 · 实时 · 自由沟通</Text>
        </View>

        <View style={[styles.card, { backgroundColor: t.surface, borderColor: t.border }]}>
          {/* 三态切换 */}
          <View style={[styles.tabs, { backgroundColor: t.surfaceAlt }]}>
            {MODES.map((m) => (
              <TouchableOpacity
                key={m.key}
                onPress={() => switchMode(m.key)}
                style={[styles.tab, mode === m.key && { backgroundColor: t.surface }]}
                accessibilityRole="tab"
                accessibilityState={{ selected: mode === m.key }}
              >
                <Text style={[styles.tabText, { color: mode === m.key ? t.primary : t.textSub }]}>{m.label}</Text>
              </TouchableOpacity>
            ))}
          </View>

          {formError ? (
            <View style={[styles.errorBanner, { backgroundColor: `${t.danger}14` }]}>
              <AlertCircle size={16} color={t.danger} />
              <Text style={{ color: t.danger, fontSize: 13, flex: 1 }}>{formError}</Text>
            </View>
          ) : null}

          {mode === 'login' ? (
            <>
              <Field label="账号" value={account} onChangeText={(v) => setVal('account', v, setAccount)}
                placeholder="手机号或邮箱" t={t} error={errors.account}
                right={<UserRound size={18} color={t.textSub} />} />
              <Field label="密码" value={password} onChangeText={(v) => setVal('password', v, setPassword)}
                placeholder="请输入密码" secure t={t} error={errors.password}
                right={<LockKeyhole size={18} color={t.textSub} />} onSubmitEditing={handleSubmit} returnKeyType="go" />
            </>
          ) : null}

          {mode === 'register' ? (
            <>
              <Field label="手机号" value={phone} onChangeText={(v) => setVal('phone', v, setPhone)}
                placeholder="手机号" t={t} keyboardType="phone-pad" error={errors.phone}
                right={<Smartphone size={18} color={t.textSub} />} />
              <Field label="邮箱" value={email} onChangeText={(v) => setVal('email', v, setEmail)}
                placeholder="you@example.com" t={t} keyboardType="email-address" error={errors.email}
                right={<Mail size={18} color={t.textSub} />} />
              <Field label="昵称（选填）" value={name} onChangeText={setName} placeholder="怎么称呼你" t={t}
                right={<UserRound size={18} color={t.textSub} />} />
              <Field label="密码" value={password} onChangeText={(v) => setVal('password', v, setPassword)}
                placeholder="至少 6 位" secure t={t} error={errors.password}
                right={<LockKeyhole size={18} color={t.textSub} />} />
              {renderCodeField()}
            </>
          ) : null}

          {mode === 'forgot' ? (
            <>
              <Field label="注册邮箱" value={email} onChangeText={(v) => setVal('email', v, setEmail)}
                placeholder="you@example.com" t={t} keyboardType="email-address" error={errors.email}
                right={<Mail size={18} color={t.textSub} />} />
              {renderCodeField()}
              <Field label="新密码" value={password} onChangeText={(v) => setVal('password', v, setPassword)}
                placeholder="至少 6 位" secure t={t} error={errors.password}
                right={<LockKeyhole size={18} color={t.textSub} />} />
            </>
          ) : null}

          {devCode ? (
            <View style={[styles.devCode, { backgroundColor: `${t.accent}1A` }]}>
              <CircleCheck size={15} color={t.primary} />
              <Text style={{ color: t.primaryDark, fontSize: 12, flex: 1 }}>演示验证码：{devCode}</Text>
            </View>
          ) : null}

          <PrimaryButton
            title={mode === 'login' ? '登录' : mode === 'register' ? '注册并登录' : '重置密码'}
            onPress={handleSubmit} loading={busy} t={t} style={{ marginTop: 4 }}
          />

          {/* 服务器设置 */}
          <TouchableOpacity style={styles.serverToggle} onPress={() => setShowServer((v) => !v)}>
            <ServerIcon size={15} color={t.textSub} />
            <Text style={[styles.serverToggleText, { color: t.textSub }]}>服务器设置</Text>
            <Text style={{ color: t.textSub, fontSize: 11, marginLeft: 4 }} numberOfLines={1}>
              {server.replace(/^https?:\/\//, '').slice(0, 26)}
            </Text>
            {showServer ? <ChevronUp size={15} color={t.textSub} /> : <ChevronDown size={15} color={t.textSub} />}
          </TouchableOpacity>
          {showServer ? (
            <View style={[styles.serverBox, { borderTopColor: t.border }]}>
              <Field value={server} onChangeText={setServer} placeholder="https://example.com:2006" t={t} keyboardType="url" />
              <View style={styles.presets}>
                <TouchableOpacity style={[styles.preset, { borderColor: t.border }]} onPress={() => setServer(ONLINE_BASE)}>
                  <Text style={{ color: t.textSub, fontSize: 12 }}>线上体验环境</Text>
                </TouchableOpacity>
                <TouchableOpacity style={[styles.preset, { borderColor: t.border }]} onPress={() => setServer(LOCAL_BASE)}>
                  <Text style={{ color: t.textSub, fontSize: 12 }}>本机服务</Text>
                </TouchableOpacity>
                <TouchableOpacity style={[styles.preset, { backgroundColor: t.primary }]} onPress={() => applyServer()}>
                  {serverSaved ? <CircleCheck size={16} color="#fff" />
                    : <Text style={{ color: '#fff', fontSize: 12, fontWeight: '600' }}>应用</Text>}
                </TouchableOpacity>
              </View>
              <Text style={[styles.serverTip, { color: t.textSub }]}>
                默认连接公开体验环境；安卓模拟器本机服务填 10.0.2.2:3000，真机填电脑局域网地址。
              </Text>
            </View>
          ) : null}
        </View>

        <Text style={[styles.hint, { color: t.textSub }]}>首次使用请向管理员申请账号</Text>
      </ScrollView>
    </KeyboardAvoidingView>
  );

  function renderCodeField() {
    return (
      <View style={styles.codeRow}>
        <View style={{ flex: 1 }}>
          <Field label="邮箱验证码" value={code} onChangeText={(v) => setVal('code', v, setCode)}
            placeholder="6 位验证码" t={t} keyboardType="numeric" error={errors.code} maxLength={6} />
        </View>
        <TouchableOpacity
          onPress={handleSendCode}
          disabled={countdown > 0 || sending || busy}
          style={[styles.codeBtn, { backgroundColor: countdown > 0 || sending ? t.border : t.primary, marginBottom: spacing.md }]}
        >
          {sending ? <ActivityIndicator size="small" color="#fff" />
            : <Text style={styles.codeBtnText}>{countdown > 0 ? `${countdown}s` : '获取验证码'}</Text>}
        </TouchableOpacity>
      </View>
    );
  }
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  scroll: { flexGrow: 1, paddingBottom: 32 },
  brand: { paddingTop: 46, paddingBottom: 74, paddingHorizontal: 28, alignItems: 'center', overflow: 'hidden' },
  brandGlow: { position: 'absolute', width: 220, height: 220, borderRadius: 110, top: -90, right: -70, opacity: 0.18 },
  logo: { width: 64, height: 64, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  brandTitle: { color: '#fff', fontSize: 27, fontWeight: '700', marginTop: 14, letterSpacing: 1 },
  brandSub: { color: 'rgba(255,255,255,0.82)', fontSize: 13, marginTop: 6 },
  card: { marginHorizontal: 18, marginTop: -40, borderRadius: radii.xl, borderWidth: StyleSheet.hairlineWidth, padding: 18,
    shadowColor: '#0E7490', shadowOpacity: 0.10, shadowRadius: 18, shadowOffset: { width: 0, height: 8 }, elevation: 4 },
  tabs: { flexDirection: 'row', borderRadius: radii.md, padding: 4, marginBottom: 16 },
  tab: { flex: 1, paddingVertical: 10, alignItems: 'center', borderRadius: radii.sm },
  tabText: { fontSize: 13, fontWeight: '600' },
  errorBanner: { flexDirection: 'row', alignItems: 'center', gap: 8, borderRadius: radii.sm, padding: 10, marginBottom: 12 },
  codeRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  codeBtn: { borderRadius: radii.md, paddingHorizontal: 12, height: 44, minWidth: 100, alignItems: 'center', justifyContent: 'center', marginTop: 21 },
  codeBtnText: { color: '#fff', fontSize: 12, fontWeight: '600' },
  devCode: { flexDirection: 'row', alignItems: 'center', gap: 6, borderRadius: radii.sm, padding: 9, marginBottom: 10 },
  serverToggle: { flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 14, paddingTop: 14, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: 'rgba(0,0,0,0.05)' },
  serverToggleText: { fontSize: 12, fontWeight: '600', flex: 1 },
  serverBox: { marginTop: 10 },
  presets: { flexDirection: 'row', gap: 8, marginTop: 2, marginBottom: 8 },
  preset: { flex: 1, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderRadius: radii.sm, paddingVertical: 9, minHeight: 36 },
  serverTip: { fontSize: 11, lineHeight: 16 },
  hint: { textAlign: 'center', fontSize: 12, marginTop: 18 },
});
