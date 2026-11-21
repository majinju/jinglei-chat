/**
 * 主框架 —— 底部 4 标签（聊天/通讯录/会议/聊聊）+ 个人中心入口。
 * 各标签维护自己的子页面栈（局部 state），通过 tabKey + refreshKey 控制。
 * 全局浮层：来电弹窗、通话中界面。
 */
import React, { useEffect, useState, useCallback } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, DeviceEventEmitter } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { signaling } from '../services/signaling';
import { store, useStore } from '../store';
import { LocalUser } from '../storage';
import { theme } from '../theme';
import { ThemeTokens, useTheme } from '../components/ui';
import ChatTab from './chat/ChatTab';
import ContactsTab from './contacts/ContactsTab';
import MeetingTab from './meeting/MeetingTab';
import MomentsTab from './moments/MomentsTab';
import SettingsScreen from './settings/SettingsScreen';
import CallOverlay from './call/CallOverlay';

type Tab = 'chat' | 'contacts' | 'meet' | 'moments';

const TABS: Array<{ key: Tab; label: string; icon: string }> = [
  { key: 'chat', label: '聊天', icon: '💬' },
  { key: 'contacts', label: '通讯录', icon: '👥' },
  { key: 'meet', label: '会议', icon: '📹' },
  { key: 'moments', label: '聊聊', icon: '🌤' },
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
    // 主框架挂载后连接信令 + 拉取核心数据
    signaling.connect().catch(() => undefined);
    store.refreshCore();
    // 联系人资料页 → 发起聊天：切到聊天标签（ChatTab 自己监听打开会话）
    const openChatSub = DeviceEventEmitter.addListener('jinglei.open-chat', () => setTab('chat'));
    // 联系人资料页 → 发起通话：转给通话浮层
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

      {/* 底部标签栏 */}
      {!showSettings && (
        <View style={[styles.tabbar, { backgroundColor: t.surface, borderTopColor: t.border, paddingBottom: insets.bottom }]}>
          {TABS.map((item) => {
            const active = tab === item.key;
            const badge = unreadFor(item.key);
            return (
              <TouchableOpacity key={item.key} style={styles.tab} onPress={() => switchTab(item.key)}>
                <View>
                  <Text style={[styles.icon, { opacity: active ? 1 : 0.5 }]}>{item.icon}</Text>
                  {badge > 0 && (
                    <View style={styles.badge}><Text style={styles.badgeText}>{badge > 9 ? '9+' : badge}</Text></View>
                  )}
                </View>
                <Text style={[styles.tabLabel, { color: active ? t.primary : t.textSub, fontWeight: active ? '700' : '400' }]}>{item.label}</Text>
              </TouchableOpacity>
            );
          })}
          <TouchableOpacity style={styles.tab} onPress={() => setShowSettings(true)}>
            <Text style={[styles.icon, { opacity: showSettings ? 1 : 0.5 }]}>⚙️</Text>
            <Text style={[styles.tabLabel, { color: t.textSub }]}>设置</Text>
          </TouchableOpacity>
        </View>
      )}

      {/* 连接状态角标 */}
      <View style={[styles.conn, { backgroundColor: connected ? '#16a34a' : '#dc2626' }]} />

      {/* 全局通话浮层 */}
      <CallOverlay t={t} user={user} />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: { flex: 1 },
  tabbar: { flexDirection: 'row', height: 62, borderTopWidth: StyleSheet.hairlineWidth, paddingBottom: 4 },
  tab: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  icon: { fontSize: 22 },
  tabLabel: { fontSize: 11, marginTop: 3 },
  badge: { position: 'absolute', top: -4, right: -10, backgroundColor: '#ef4444', borderRadius: 8, minWidth: 16, height: 16, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 3 },
  badgeText: { color: '#fff', fontSize: 10, fontWeight: '700' },
  conn: { position: 'absolute', top: 4, right: 8, width: 7, height: 7, borderRadius: 4, zIndex: 50 },
});
