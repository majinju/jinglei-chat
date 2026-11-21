/**
 * 主框架 —— 底部 4 标签 + 顶部连接状态条 + 个人中心（独立设置页）。
 * 全局浮层：来电弹窗 / 通话中界面。
 */
import React, { useEffect, useState, useCallback } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, DeviceEventEmitter } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  ChevronRight, MessageCircle, Newspaper, Users, Video, Wifi, WifiOff,
} from 'lucide-react-native';
import type { LucideIcon } from 'lucide-react-native';
import { signaling } from '../services/signaling';
import { store, useStore } from '../store';
import { LocalUser } from '../storage';
import { useTheme } from '../components/ui';
import { Avatar, Badge } from '../components/ui';
import { radii, spacing } from '../theme';
import ChatTab from './chat/ChatTab';
import ContactsTab from './contacts/ContactsTab';
import MeetingTab from './meeting/MeetingTab';
import MomentsTab from './moments/MomentsTab';
import SettingsScreen from './settings/SettingsScreen';
import CallOverlay from './call/CallOverlay';

type Tab = 'chat' | 'contacts' | 'meet' | 'moments';

const TABS: Array<{ key: Tab; label: string; icon: LucideIcon }> = [
  { key: 'chat', label: '聊天', icon: MessageCircle },
  { key: 'contacts', label: '通讯录', icon: Users },
  { key: 'meet', label: '会议', icon: Video },
  { key: 'moments', label: '聊聊', icon: Newspaper },
];

export default function MainScreen({ user, onLogout }: { user: LocalUser; onLogout: () => void }) {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const [tab, setTab] = useState<Tab>('chat');
  const [showSettings, setShowSettings] = useState(false);
  const connected = useStore((s) => s.connected);
  const conversations = useStore((s) => s.conversations);
  const pending = useStore((s) => s.pending);
  const unreadChat = conversations.reduce((n, c) => n + c.unread, 0);

  useEffect(() => {
    signaling.connect().catch(() => undefined);
    store.refreshCore();
    const openChatSub = DeviceEventEmitter.addListener('jinglei.open-chat', () => setTab('chat'));
    const callSub = DeviceEventEmitter.addListener('jinglei.start-call', (p: any) => {
      signaling.send({ type: 'call-friend', userId: p.userId, video: !!p.video });
    });
    return () => { openChatSub.remove(); callSub.remove(); };
  }, []);

  const switchTab = useCallback((next: Tab) => {
    setShowSettings(false);
    setTab(next);
  }, []);

  const unreadFor = (key: Tab) => (key === 'chat' ? unreadChat : key === 'contacts' ? pending.length : 0);

  return (
    <View style={[styles.root, { backgroundColor: t.bg }]}>
      {/* 顶部状态条：连接状态 + 个人中心入口 */}
      <View style={[styles.statusStrip, { backgroundColor: t.surface, borderBottomColor: t.border }]}>
        <View style={[styles.connPill, { backgroundColor: connected ? `${t.success}16` : `${t.danger}16` }]}>
          {connected ? <Wifi size={13} color={t.success} /> : <WifiOff size={13} color={t.danger} />}
          <Text style={{ color: connected ? t.success : t.danger, fontSize: 11, fontWeight: '600' }}>
            {connected ? '实时连接' : '连接中'}
          </Text>
        </View>
        <View style={{ flex: 1 }} />
        <TouchableOpacity style={styles.profileEntry} onPress={() => setShowSettings(true)} activeOpacity={0.7}>
          <Avatar name={user.name} uri={user.avatarUrl} size={26} t={t} />
          <Text style={[styles.profileName, { color: t.text }]} numberOfLines={1}>{user.name}</Text>
          <ChevronRight size={15} color={t.textSub} />
        </TouchableOpacity>
      </View>

      <View style={styles.content}>
        {showSettings ? (
          <SettingsScreen t={t} user={user} onBack={() => setShowSettings(false)} onLogout={onLogout} />
        ) : tab === 'chat' ? (
          <ChatTab t={t} user={user} />
        ) : tab === 'contacts' ? (
          <ContactsTab t={t} user={user} />
        ) : tab === 'meet' ? (
          <MeetingTab t={t} user={user} />
        ) : (
          <MomentsTab t={t} user={user} />
        )}
      </View>

      {!showSettings ? (
        <View style={[styles.tabbar, { backgroundColor: t.surface, borderTopColor: t.border, paddingBottom: insets.bottom }]}>
          {TABS.map((item) => {
            const active = tab === item.key;
            const badge = unreadFor(item.key);
            const ItemIcon = item.icon;
            return (
              <TouchableOpacity
                key={item.key}
                style={styles.tab}
                onPress={() => switchTab(item.key)}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                activeOpacity={0.7}
              >
                <View style={[styles.iconWrap, active && { backgroundColor: `${t.primary}18` }]}>
                  <ItemIcon size={21} color={active ? t.primary : t.textSub} strokeWidth={active ? 2.3 : 1.9} />
                  {badge > 0 ? <View style={styles.badgeWrap}><Badge count={badge} t={t} max={9} /></View> : null}
                </View>
                <Text style={[styles.tabLabel, { color: active ? t.primary : t.textSub, fontWeight: active ? '700' : '500' }]}>
                  {item.label}
                </Text>
                <View style={[styles.indicator, active && { backgroundColor: t.primary }]} />
              </TouchableOpacity>
            );
          })}
        </View>
      ) : null}

      <CallOverlay t={t} user={user} />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  statusStrip: { height: 38, flexDirection: 'row', alignItems: 'center', paddingHorizontal: spacing.md, borderBottomWidth: StyleSheet.hairlineWidth },
  connPill: { flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 9, paddingVertical: 4, borderRadius: radii.pill },
  profileEntry: { flexDirection: 'row', alignItems: 'center', gap: 7, paddingVertical: 4, paddingLeft: 8 },
  profileName: { fontSize: 13, fontWeight: '600', maxWidth: 100 },
  content: { flex: 1 },
  tabbar: { flexDirection: 'row', borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 4 },
  tab: { flex: 1, alignItems: 'center', justifyContent: 'flex-end', paddingVertical: 4, minHeight: 58 },
  iconWrap: { width: 46, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
  badgeWrap: { position: 'absolute', top: -5, right: -8 },
  tabLabel: { fontSize: 11, marginTop: 2 },
  indicator: { width: 18, height: 3, borderRadius: 2, marginTop: 3, backgroundColor: 'transparent' },
});
