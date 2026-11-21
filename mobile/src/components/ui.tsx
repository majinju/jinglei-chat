/**
 * 通用 UI 组件 —— 头像、按钮、空态、加载、分隔、Badge、确认弹窗、图片灯箱。
 * 统一从 theme 取色，主题切换后自动重渲染（依赖传入的 theme 或全局事件）。
 */
import React, { useEffect, useState } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, StyleSheet, ActivityIndicator,
  Modal, Image, ScrollView, StyleProp, ViewStyle,
} from 'react-native';
import { theme, ThemeTokens } from '../theme';
import { config } from '../config';
export type { ThemeTokens } from '../theme';

/** 主题 hook：监听 AsyncStorage 之外的主题切换事件 */
import { DeviceEventEmitter } from 'react-native';
export const THEME_CHANGED = 'jinglei.theme-changed';
export function useTheme(): ThemeTokens {
  const [t, setT] = useState<ThemeTokens>(theme.current);
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener(THEME_CHANGED, (id: string) => {
      theme.set(id).then(setT);
    });
    return () => sub.remove();
  }, []);
  return t;
}

/** 头像：相对路径 /api/avatar/xxx 自动拼服务器地址；无头像显示首字 */
export function Avatar({ name, uri, size = 42, t }: { name?: string; uri?: string; size?: number; t: ThemeTokens }) {
  const [base, setBase] = useState('');
  useEffect(() => { config.getApiBase().then(setBase); }, []);
  const initial = (name || '?').trim().slice(0, 1).toUpperCase();
  let resolved = uri || '';
  if (resolved && /^\/api\//.test(resolved)) resolved = `${base}${resolved}`;
  return resolved ? (
    <Image source={{ uri: resolved }} style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: t.surfaceAlt }} />
  ) : (
    <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: t.primary, alignItems: 'center', justifyContent: 'center' }}>
      <Text style={{ color: '#fff', fontSize: size * 0.42, fontWeight: '600' }}>{initial}</Text>
    </View>
  );
}

export function PrimaryButton({ title, onPress, disabled, loading, t, style }: {
  title: string; onPress: () => void; disabled?: boolean; loading?: boolean; t: ThemeTokens; style?: StyleProp<ViewStyle>;
}) {
  return (
    <TouchableOpacity
      onPress={onPress}
      disabled={disabled || loading}
      style={[styles.btn, { backgroundColor: disabled ? t.border : t.primary }, style]}
    >
      {loading ? <ActivityIndicator color="#fff" /> : <Text style={styles.btnText}>{title}</Text>}
    </TouchableOpacity>
  );
}

export function Field({ label, value, onChangeText, placeholder, secure, keyboardType, t, multiline }: {
  label?: string; value: string; onChangeText: (v: string) => void; placeholder?: string;
  secure?: boolean; keyboardType?: 'default' | 'email-address' | 'phone-pad' | 'numeric' | 'url';
  t: ThemeTokens; multiline?: boolean;
}) {
  return (
    <View style={{ marginBottom: 12 }}>
      {label ? <Text style={[styles.label, { color: t.textSub }]}>{label}</Text> : null}
      <TextInput
        style={[styles.input, { backgroundColor: t.surfaceAlt, color: t.text, borderColor: t.border }, multiline && { minHeight: 80, textAlignVertical: 'top' }]}
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={t.textSub}
        secureTextEntry={secure}
        keyboardType={keyboardType}
        autoCapitalize="none"
        autoCorrect={false}
        multiline={multiline}
      />
    </View>
  );
}

export function EmptyState({ text, t }: { text: string; t: ThemeTokens }) {
  return (
    <View style={styles.empty}>
      <Text style={{ color: t.textSub, fontSize: 14 }}>{text}</Text>
    </View>
  );
}

export function Badge({ count, t }: { count: number; t: ThemeTokens }) {
  if (!count) return null;
  return (
    <View style={[styles.badge, { backgroundColor: '#ef4444' }]}>
      <Text style={styles.badgeText}>{count > 99 ? '99+' : count}</Text>
    </View>
  );
}

export function ConfirmDialog({ visible, title, message, onConfirm, onCancel, t }: {
  visible: boolean; title: string; message?: string; onConfirm: () => void; onCancel: () => void; t: ThemeTokens;
}) {
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onCancel}>
      <View style={styles.overlay}>
        <View style={[styles.dialog, { backgroundColor: t.surface }]}>
          <Text style={[styles.dialogTitle, { color: t.text }]}>{title}</Text>
          {message ? <Text style={[styles.dialogMsg, { color: t.textSub }]}>{message}</Text> : null}
          <View style={styles.dialogActions}>
            <TouchableOpacity onPress={onCancel} style={styles.dialogBtn}><Text style={{ color: t.textSub, fontSize: 15 }}>取消</Text></TouchableOpacity>
            <TouchableOpacity onPress={onConfirm} style={styles.dialogBtn}><Text style={{ color: t.primary, fontSize: 15, fontWeight: '600' }}>确定</Text></TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}

export function ImageLightbox({ uri, onClose }: { uri: string | null; onClose: () => void }) {
  if (!uri) return null;
  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <TouchableOpacity style={styles.lightbox} onPress={onClose} activeOpacity={1}>
        <Image source={{ uri }} style={styles.lightboxImg} resizeMode="contain" />
        <Text style={styles.lightboxTip}>点击关闭</Text>
      </TouchableOpacity>
    </Modal>
  );
}

export function PageHeader({ title, right, onBack, t }: {
  title: string; right?: React.ReactNode; onBack?: () => void; t: ThemeTokens;
}) {
  return (
    <View style={[styles.header, { backgroundColor: t.surface, borderBottomColor: t.border }]}>
      {onBack ? (
        <TouchableOpacity onPress={onBack} style={styles.backBtn}><Text style={{ color: t.primary, fontSize: 22 }}>‹</Text></TouchableOpacity>
      ) : <View style={styles.backBtn} />}
      <Text style={[styles.headerTitle, { color: t.text }]}>{title}</Text>
      <View style={styles.headerRight}>{right}</View>
    </View>
  );
}

const styles = StyleSheet.create({
  btn: { borderRadius: 10, paddingVertical: 13, alignItems: 'center' },
  btnText: { color: '#fff', fontSize: 16, fontWeight: '600' },
  label: { fontSize: 12, marginBottom: 5 },
  input: { borderWidth: 1, borderRadius: 9, paddingHorizontal: 12, paddingVertical: 11, fontSize: 15 },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 40 },
  badge: { minWidth: 18, height: 18, borderRadius: 9, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 4, marginLeft: 4 },
  badgeText: { color: '#fff', fontSize: 11, fontWeight: '700' },
  overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', alignItems: 'center', justifyContent: 'center', padding: 30 },
  dialog: { width: '100%', borderRadius: 14, padding: 22 },
  dialogTitle: { fontSize: 17, fontWeight: '700', marginBottom: 8 },
  dialogMsg: { fontSize: 14, lineHeight: 20 },
  dialogActions: { flexDirection: 'row', justifyContent: 'flex-end', marginTop: 18 },
  dialogBtn: { paddingVertical: 8, paddingHorizontal: 16 },
  lightbox: { flex: 1, backgroundColor: 'rgba(0,0,0,0.92)', justifyContent: 'center', alignItems: 'center' },
  lightboxImg: { width: '100%', height: '80%' },
  lightboxTip: { color: '#aaa', fontSize: 13, marginTop: 16 },
  header: { height: 52, flexDirection: 'row', alignItems: 'center', borderBottomWidth: StyleSheet.hairlineWidth, paddingHorizontal: 6 },
  backBtn: { width: 40, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { flex: 1, textAlign: 'center', fontSize: 17, fontWeight: '600' },
  headerRight: { minWidth: 40, alignItems: 'flex-end', paddingRight: 6 },
});
