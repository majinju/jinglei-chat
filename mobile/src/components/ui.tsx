/**
 * 通用 UI 组件库 —— 头像、按钮、输入框、空态、徽标、确认弹窗、图片灯箱等。
 * 所有导出保持向后兼容；图标统一使用 lucide-react-native。
 */
import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, TouchableWithoutFeedback, StyleSheet,
  ActivityIndicator, Modal, Image, Animated, DeviceEventEmitter,
  StyleProp, ViewStyle,
} from 'react-native';
import {
  AlertCircle, Check, ChevronLeft, ChevronRight, Eye, EyeOff, Inbox, Search, X,
} from 'lucide-react-native';
import type { LucideIcon } from 'lucide-react-native';
import { theme, ThemeTokens, THEME_CHANGED_EVENT, radii, spacing } from '../theme';
import { config } from '../config';
export type { ThemeTokens } from '../theme';

/** 主题切换请求事件名（保持旧导出） */
export const THEME_CHANGED = THEME_CHANGED_EVENT;

/** 主题 hook：主题切换后自动重渲染 */
export function useTheme(): ThemeTokens {
  const t = useSyncExternalStore(theme.subscribe, theme.getSnapshot, theme.getSnapshot);
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener(THEME_CHANGED, (id: string) => {
      void theme.set(id);
    });
    return () => sub.remove();
  }, []);
  return t;
}

/** 头像：相对路径自动拼服务器地址；加载失败回退首字；可显示在线点 */
export function Avatar({ name, uri, size = 42, t, online, style }: {
  name?: string; uri?: string; size?: number; t: ThemeTokens; online?: boolean; style?: StyleProp<ViewStyle>;
}) {
  const [base, setBase] = useState('');
  const [failed, setFailed] = useState(false);
  useEffect(() => { config.getApiBase().then(setBase); }, []);
  useEffect(() => { setFailed(false); }, [uri]);
  const initial = (name || '?').trim().slice(0, 1).toUpperCase();
  let resolved = uri || '';
  if (resolved && /^\/api\//.test(resolved)) resolved = `${base}${resolved}`;
  const box: ViewStyle = { width: size, height: size, borderRadius: size / 2, overflow: 'visible' };
  return (
    <View style={[box, style]}>
      {resolved && !failed ? (
        <Image
          source={{ uri: resolved }}
          style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: t.surfaceAlt }}
          onError={() => setFailed(true)}
        />
      ) : (
        <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: t.primary, alignItems: 'center', justifyContent: 'center' }}>
          <Text style={{ color: '#fff', fontSize: size * 0.42, fontWeight: '600' }}>{initial}</Text>
        </View>
      )}
      {online !== undefined && (
        <View style={{
          position: 'absolute', right: -1, bottom: -1, width: Math.max(10, size * 0.26),
          height: Math.max(10, size * 0.26), borderRadius: 99,
          backgroundColor: online ? t.success : t.textSub, borderWidth: 2, borderColor: t.surface,
        }} />
      )}
    </View>
  );
}

/** 主按钮：支持主色 / 描边 / 危险 / 幽灵样式，内置 loading 与防重复提交 */
export function PrimaryButton({ title, onPress, disabled, loading, t, style, variant = 'primary', icon: Icon }: {
  title: string; onPress: () => void; disabled?: boolean; loading?: boolean; t: ThemeTokens;
  style?: StyleProp<ViewStyle>; variant?: 'primary' | 'outline' | 'danger' | 'ghost'; icon?: LucideIcon;
}) {
  const inactive = disabled || loading;
  const bg = variant === 'primary' ? t.primary : variant === 'danger' ? t.danger : variant === 'outline' ? 'transparent' : t.surfaceAlt;
  const fg = variant === 'primary' || variant === 'danger' ? '#fff' : variant === 'outline' ? t.primary : t.text;
  return (
    <TouchableOpacity
      accessibilityRole="button"
      accessibilityState={{ disabled: inactive, busy: !!loading }}
      activeOpacity={0.75}
      onPress={onPress}
      disabled={inactive}
      style={[
        uiStyles.btn,
        {
          backgroundColor: inactive && variant !== 'outline' ? t.border : bg,
          borderColor: variant === 'outline' ? t.primary : 'transparent',
          minHeight: 46,
        },
        inactive && { opacity: 0.6 },
        style,
      ]}
    >
      {loading ? (
        <ActivityIndicator color={fg} size="small" />
      ) : (
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
          {Icon ? <Icon size={18} color={fg} strokeWidth={2.2} /> : null}
          <Text style={[uiStyles.btnText, { color: fg }]}>{title}</Text>
        </View>
      )}
    </TouchableOpacity>
  );
}

/** 图标按钮：44px 触控目标 */
export function IconButton({ icon: Icon, onPress, t, color, size = 22, background, disabled, label }: {
  icon: LucideIcon; onPress: () => void; t: ThemeTokens; color?: string; size?: number;
  background?: string; disabled?: boolean; label?: string;
}) {
  return (
    <TouchableOpacity
      accessibilityRole="button"
      accessibilityLabel={label}
      activeOpacity={0.7}
      disabled={disabled}
      onPress={onPress}
      style={[uiStyles.iconBtn, { backgroundColor: background || 'transparent', opacity: disabled ? 0.4 : 1 }]}
    >
      <Icon size={size} color={color || t.primary} strokeWidth={2} />
    </TouchableOpacity>
  );
}

/** 输入框：支持错误提示、密码显隐、右侧扩展 */
export function Field({ label, value, onChangeText, placeholder, secure, keyboardType, t, multiline,
  error, right, editable = true, maxLength, onSubmitEditing, returnKeyType, autoFocus,
}: {
  label?: string; value: string; onChangeText: (v: string) => void; placeholder?: string;
  secure?: boolean; keyboardType?: 'default' | 'email-address' | 'phone-pad' | 'numeric' | 'url';
  t: ThemeTokens; multiline?: boolean; error?: string; right?: React.ReactNode;
  editable?: boolean; maxLength?: number; onSubmitEditing?: () => void;
  returnKeyType?: 'done' | 'go' | 'next' | 'search' | 'send'; autoFocus?: boolean;
}) {
  const [focused, setFocused] = useState(false);
  const [revealed, setRevealed] = useState(false);
  return (
    <View style={{ marginBottom: spacing.md }}>
      {label ? <Text style={[uiStyles.label, { color: t.textSub }]}>{label}</Text> : null}
      <View style={[
        uiStyles.inputWrap,
        {
          backgroundColor: t.surfaceAlt,
          borderColor: error ? t.danger : focused ? t.primary : t.border,
          borderWidth: focused || error ? 1.5 : 1,
        },
        multiline && { minHeight: 86, alignItems: 'flex-start' },
      ]}>
        <TextInput
          style={[uiStyles.input, { color: t.text }, multiline && { minHeight: 80, textAlignVertical: 'top' }]}
          value={value}
          onChangeText={onChangeText}
          placeholder={placeholder}
          placeholderTextColor={t.textSub}
          secureTextEntry={secure && !revealed}
          keyboardType={keyboardType}
          autoCapitalize="none"
          autoCorrect={false}
          multiline={multiline}
          editable={editable}
          maxLength={maxLength}
          autoFocus={autoFocus}
          returnKeyType={returnKeyType}
          onSubmitEditing={onSubmitEditing}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
        />
        {secure ? (
          <TouchableOpacity onPress={() => setRevealed((v) => !v)} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
            {revealed ? <EyeOff size={18} color={t.textSub} /> : <Eye size={18} color={t.textSub} />}
          </TouchableOpacity>
        ) : null}
        {right}
      </View>
      {error ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 5 }}>
          <AlertCircle size={13} color={t.danger} />
          <Text style={{ color: t.danger, fontSize: 12 }}>{error}</Text>
        </View>
      ) : null}
    </View>
  );
}

/** 搜索栏 */
export function SearchBar({ value, onChangeText, placeholder, t, onSubmitEditing }: {
  value: string; onChangeText: (v: string) => void; placeholder?: string; t: ThemeTokens;
  onSubmitEditing?: () => void;
}) {
  return (
    <View style={[uiStyles.search, { backgroundColor: t.surfaceAlt, borderColor: t.border }]}>
      <Search size={18} color={t.textSub} />
      <TextInput
        style={[uiStyles.searchInput, { color: t.text }]}
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder || '搜索'}
        placeholderTextColor={t.textSub}
        returnKeyType="search"
        onSubmitEditing={onSubmitEditing}
      />
      {value ? (
        <TouchableOpacity onPress={() => onChangeText('')} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
          <X size={16} color={t.textSub} />
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

/** 分区标题 */
export function SectionTitle({ title, t, right }: { title: string; t: ThemeTokens; right?: React.ReactNode }) {
  return (
    <View style={uiStyles.sectionTitleRow}>
      <Text style={[uiStyles.sectionTitle, { color: t.textSub }]}>{title}</Text>
      {right}
    </View>
  );
}

/** 空态 */
export function EmptyState({ text, t, icon: Icon = Inbox, action }: {
  text: string; t: ThemeTokens; icon?: LucideIcon; action?: { label: string; onPress: () => void };
}) {
  return (
    <View style={uiStyles.empty}>
      <View style={[uiStyles.emptyIcon, { backgroundColor: t.surfaceAlt }]}>
        <Icon size={30} color={t.textSub} strokeWidth={1.6} />
      </View>
      <Text style={{ color: t.textSub, fontSize: 14, textAlign: 'center', marginTop: 12, paddingHorizontal: 24 }}>{text}</Text>
      {action ? (
        <TouchableOpacity onPress={action.onPress} style={[uiStyles.emptyAction, { borderColor: t.primary }]}>
          <Text style={{ color: t.primary, fontSize: 13, fontWeight: '600' }}>{action.label}</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

/** 未读徽标 */
export function Badge({ count, t, max = 99 }: { count: number; t: ThemeTokens; max?: number }) {
  if (!count) return null;
  return (
    <View style={[uiStyles.badge, { backgroundColor: t.danger }]}>
      <Text style={uiStyles.badgeText}>{count > max ? `${max}+` : count}</Text>
    </View>
  );
}

/** 确认弹窗 */
export function ConfirmDialog({ visible, title, message, onConfirm, onCancel, t, loading, destructive, confirmText }: {
  visible: boolean; title: string; message?: string; onConfirm: () => void; onCancel: () => void;
  t: ThemeTokens; loading?: boolean; destructive?: boolean; confirmText?: string;
}) {
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onCancel}>
      <TouchableWithoutFeedback onPress={onCancel}>
        <View style={uiStyles.overlay}>
          <TouchableWithoutFeedback>
            <View style={[uiStyles.dialog, { backgroundColor: t.surface }]}>
              <View style={[uiStyles.dialogIcon, { backgroundColor: destructive ? `${t.danger}18` : `${t.primary}18` }]}>
                <AlertCircle size={24} color={destructive ? t.danger : t.primary} />
              </View>
              <Text style={[uiStyles.dialogTitle, { color: t.text }]}>{title}</Text>
              {message ? <Text style={[uiStyles.dialogMsg, { color: t.textSub }]}>{message}</Text> : null}
              <View style={uiStyles.dialogActions}>
                <TouchableOpacity onPress={onCancel} disabled={loading} style={uiStyles.dialogBtn}>
                  <Text style={{ color: t.textSub, fontSize: 15 }}>取消</Text>
                </TouchableOpacity>
                <TouchableOpacity onPress={onConfirm} disabled={loading} style={uiStyles.dialogBtn}>
                  {loading ? <ActivityIndicator color={destructive ? t.danger : t.primary} size="small" />
                    : <Text style={{ color: destructive ? t.danger : t.primary, fontSize: 15, fontWeight: '600' }}>{confirmText || '确定'}</Text>}
                </TouchableOpacity>
              </View>
            </View>
          </TouchableWithoutFeedback>
        </View>
      </TouchableWithoutFeedback>
    </Modal>
  );
}

/**
 * 图片灯箱 —— 兼容单图 `uri`，并支持 `images` + `index` 多图左右切换。
 */
export function ImageLightbox({ uri, images, index = 0, onClose, onIndexChange }: {
  uri?: string | null; images?: string[]; index?: number; onClose: () => void; onIndexChange?: (i: number) => void;
}) {
  const list = useMemo(() => (images && images.length > 0 ? images : uri ? [uri] : []), [images, uri]);
  const listKey = useMemo(() => list.join('\u0001'), [list]);
  const [current, setCurrent] = useState(index);
  const [failed, setFailed] = useState(false);
  useEffect(() => { setCurrent(Math.min(Math.max(index, 0), Math.max(list.length - 1, 0))); setFailed(false); }, [index, listKey]);
  if (list.length === 0) return null;
  const go = (delta: number) => {
    setFailed(false);
    setCurrent((c) => {
      const next = (c + delta + list.length) % list.length;
      onIndexChange?.(next);
      return next;
    });
  };
  const source = list[Math.min(current, list.length - 1)];
  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <View style={uiStyles.lightbox}>
        <TouchableWithoutFeedback onPress={onClose}>
          <View style={StyleSheet.absoluteFill} />
        </TouchableWithoutFeedback>
        <View style={uiStyles.lightboxBar}>
          <IconButton icon={X} onPress={onClose} t={theme.current} color="#fff" label="关闭" />
          {list.length > 1 ? <Text style={uiStyles.lightboxCount}>{current + 1} / {list.length}</Text> : <View style={{ width: 44 }} />}
          <View style={{ width: 44 }} />
        </View>
        {failed ? (
          <View style={uiStyles.lightboxFallback}>
            <AlertCircle size={40} color="#94a3b8" />
            <Text style={{ color: '#94a3b8', fontSize: 13, marginTop: 10 }}>图片加载失败</Text>
          </View>
        ) : (
          <Image source={{ uri: source }} style={uiStyles.lightboxImg} resizeMode="contain" onError={() => setFailed(true)} />
        )}
        {list.length > 1 ? (
          <View style={uiStyles.lightboxNav}>
            <TouchableOpacity onPress={() => go(-1)} style={uiStyles.lightboxArrow} accessibilityLabel="上一张">
              <ChevronLeft size={30} color="#fff" />
            </TouchableOpacity>
            <TouchableOpacity onPress={() => go(1)} style={uiStyles.lightboxArrow} accessibilityLabel="下一张">
              <ChevronRight size={30} color="#fff" />
            </TouchableOpacity>
          </View>
        ) : null}
      </View>
    </Modal>
  );
}

/** 轻量操作菜单（长按会话等场景） */
export function ActionSheet({ visible, title, options, onCancel, t }: {
  visible: boolean; title?: string;
  options: Array<{ label: string; icon?: LucideIcon; onPress: () => void; destructive?: boolean }>;
  onCancel: () => void; t: ThemeTokens;
}) {
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onCancel}>
      <TouchableWithoutFeedback onPress={onCancel}>
        <View style={[uiStyles.overlay, { justifyContent: 'flex-end', padding: 0 }]}>
          <TouchableWithoutFeedback>
            <View style={[uiStyles.sheet, { backgroundColor: t.surface }]}>
              {title ? <Text style={[uiStyles.sheetTitle, { color: t.textSub }]}>{title}</Text> : null}
              {options.map((opt) => {
                const OptionIcon = opt.icon;
                return (
                  <TouchableOpacity
                    key={opt.label}
                    style={uiStyles.sheetRow}
                    onPress={() => { opt.onPress(); onCancel(); }}
                  >
                    {OptionIcon ? <OptionIcon size={20} color={opt.destructive ? t.danger : t.primary} /> : <View style={{ width: 20 }} />}
                    <Text style={[uiStyles.sheetLabel, { color: opt.destructive ? t.danger : t.text }]}>{opt.label}</Text>
                  </TouchableOpacity>
                );
              })}
              <TouchableOpacity onPress={onCancel} style={[uiStyles.sheetCancel, { borderTopColor: t.border }]}>
                <Text style={{ color: t.textSub, fontSize: 15 }}>取消</Text>
              </TouchableOpacity>
            </View>
          </TouchableWithoutFeedback>
        </View>
      </TouchableWithoutFeedback>
    </Modal>
  );
}

/** 骨架块 */
export function Skeleton({ width = '100%', height = 14, radius = 6, t, style }: {
  width?: number | `${number}%`; height?: number; radius?: number; t: ThemeTokens; style?: StyleProp<ViewStyle>;
}) {
  const anim = useRef(new Animated.Value(0.45)).current;
  useEffect(() => {
    const loop = Animated.loop(Animated.sequence([
      Animated.timing(anim, { toValue: 1, duration: 650, useNativeDriver: true }),
      Animated.timing(anim, { toValue: 0.45, duration: 650, useNativeDriver: true }),
    ]));
    loop.start();
    return () => loop.stop();
  }, [anim]);
  return <Animated.View style={[{ width, height, borderRadius: radius, backgroundColor: t.surfaceAlt, opacity: anim }, style]} />;
}

/** 列表骨架（会话 / 好友 / 动态通用） */
export function ListSkeleton({ rows = 5, t, avatar = true }: { rows?: number; t: ThemeTokens; avatar?: boolean }) {
  return (
    <View style={{ padding: spacing.md, gap: spacing.lg }}>
      {Array.from({ length: rows }).map((_, i) => (
        <View key={i} style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.md }}>
          {avatar ? <Skeleton width={44} height={44} radius={22} t={t} /> : null}
          <View style={{ flex: 1, gap: 8 }}>
            <Skeleton width="60%" height={14} t={t} />
            <Skeleton width="90%" height={12} t={t} />
          </View>
        </View>
      ))}
    </View>
  );
}

/** 页面标题栏 */
export function PageHeader({ title, right, onBack, t, subtitle, icon: Icon }: {
  title: string; right?: React.ReactNode; onBack?: () => void; t: ThemeTokens;
  subtitle?: string; icon?: LucideIcon;
}) {
  return (
    <View style={[uiStyles.header, { backgroundColor: t.surface, borderBottomColor: t.border }]}>
      {onBack ? (
        <TouchableOpacity onPress={onBack} accessibilityLabel="返回" style={uiStyles.backBtn}>
          <ChevronLeft size={26} color={t.primary} strokeWidth={2.2} />
        </TouchableOpacity>
      ) : <View style={uiStyles.backBtn} />}
      <View style={uiStyles.headerCenter}>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6 }}>
          {Icon ? <Icon size={18} color={t.primary} /> : null}
          <Text style={[uiStyles.headerTitle, { color: t.text }]} numberOfLines={1}>{title}</Text>
        </View>
        {subtitle ? <Text style={[uiStyles.headerSubtitle, { color: t.textSub }]} numberOfLines={1}>{subtitle}</Text> : null}
      </View>
      <View style={uiStyles.headerRight}>{right}</View>
    </View>
  );
}

/** 卡片容器 */
export function Card({ children, t, style, onPress }: {
  children: React.ReactNode; t: ThemeTokens; style?: StyleProp<ViewStyle>; onPress?: () => void;
}) {
  const inner = (
    <View style={[uiStyles.card, { backgroundColor: t.surface, borderColor: t.border }, style]}>{children}</View>
  );
  return onPress ? (
    <TouchableOpacity activeOpacity={0.75} onPress={onPress}>{inner}</TouchableOpacity>
  ) : inner;
}

const uiStyles = StyleSheet.create({
  btn: { borderRadius: radii.md, paddingVertical: 12, paddingHorizontal: 18, alignItems: 'center', justifyContent: 'center', borderWidth: 1 },
  btnText: { fontSize: 15, fontWeight: '600' },
  iconBtn: { width: 44, height: 44, borderRadius: radii.md, alignItems: 'center', justifyContent: 'center' },
  label: { fontSize: 12, fontWeight: '600', marginBottom: 6 },
  inputWrap: { borderWidth: 1, borderRadius: radii.md, paddingHorizontal: 12, minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 8 },
  input: { flex: 1, fontSize: 15, paddingVertical: 10, minHeight: 42 },
  search: { flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1, borderRadius: radii.pill, paddingHorizontal: 14, height: 42 },
  searchInput: { flex: 1, fontSize: 14, paddingVertical: 0 },
  sectionTitleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8, marginTop: 2 },
  sectionTitle: { fontSize: 12, fontWeight: '700', letterSpacing: 0.6 },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 40, minHeight: 220 },
  emptyIcon: { width: 64, height: 64, borderRadius: 32, alignItems: 'center', justifyContent: 'center' },
  emptyAction: { marginTop: 14, borderWidth: 1, borderRadius: radii.pill, paddingHorizontal: 16, paddingVertical: 8 },
  badge: { minWidth: 18, height: 18, borderRadius: 9, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 4 },
  badgeText: { color: '#fff', fontSize: 11, fontWeight: '700' },
  overlay: { flex: 1, backgroundColor: 'rgba(2,18,26,0.52)', alignItems: 'center', justifyContent: 'center', padding: 24 },
  dialog: { width: '100%', borderRadius: radii.lg, padding: 22, maxWidth: 360 },
  dialogIcon: { width: 46, height: 46, borderRadius: 23, alignItems: 'center', justifyContent: 'center', marginBottom: 12 },
  dialogTitle: { fontSize: 18, fontWeight: '700', marginBottom: 8 },
  dialogMsg: { fontSize: 14, lineHeight: 20 },
  dialogActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 12, marginTop: 20 },
  dialogBtn: { paddingVertical: 10, paddingHorizontal: 16, minWidth: 64, alignItems: 'center', borderRadius: radii.sm },
  lightbox: { flex: 1, backgroundColor: 'rgba(2,12,18,0.96)', justifyContent: 'center', alignItems: 'center' },
  lightboxBar: { position: 'absolute', top: 40, left: 8, right: 8, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', zIndex: 2 },
  lightboxCount: { color: '#e2f4f8', fontSize: 14, fontWeight: '600' },
  lightboxImg: { width: '100%', height: '78%' },
  lightboxFallback: { height: '60%', alignItems: 'center', justifyContent: 'center' },
  lightboxNav: { position: 'absolute', left: 0, right: 0, bottom: 64, flexDirection: 'row', justifyContent: 'space-between', paddingHorizontal: 12 },
  lightboxArrow: { width: 48, height: 48, borderRadius: 24, backgroundColor: 'rgba(255,255,255,0.16)', alignItems: 'center', justifyContent: 'center' },
  sheet: { width: '100%', borderTopLeftRadius: 20, borderTopRightRadius: 20, paddingTop: 10, paddingBottom: 24 },
  sheetTitle: { textAlign: 'center', fontSize: 12, paddingVertical: 8 },
  sheetRow: { flexDirection: 'row', alignItems: 'center', gap: 14, paddingHorizontal: 22, paddingVertical: 14 },
  sheetLabel: { fontSize: 15 },
  sheetCancel: { alignItems: 'center', paddingVertical: 14, marginTop: 6, borderTopWidth: StyleSheet.hairlineWidth },
  header: { height: 56, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 6, borderBottomWidth: StyleSheet.hairlineWidth },
  backBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  headerCenter: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { fontSize: 16, fontWeight: '700' },
  headerSubtitle: { fontSize: 11, marginTop: 1 },
  headerRight: { minWidth: 44, alignItems: 'flex-end', paddingRight: 4, flexDirection: 'row', gap: 2 },
  card: { borderRadius: radii.lg, borderWidth: StyleSheet.hairlineWidth, padding: 16, marginBottom: spacing.md },
});
