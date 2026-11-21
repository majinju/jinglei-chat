/**
 * 聊天标签 —— 会话列表 / 搜索 / 未读 / 长按标记已读 / 骨架与空态。
 */
import React, { useEffect, useMemo, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, FlatList, DeviceEventEmitter,
} from 'react-native';
import {
  CheckCheck, FileText, Image as ImageIcon, MessageCircle, Phone,
} from 'lucide-react-native';
import type { LucideIcon } from 'lucide-react-native';
import { OPEN_CHAT_EVENT } from '../contacts/ContactProfile';
import { signaling } from '../../services/signaling';
import { store, useStore, Conversation } from '../../store';
import { LocalUser } from '../../storage';
import { ThemeTokens, Avatar, Badge, EmptyState, ListSkeleton, SearchBar, ActionSheet } from '../../components/ui';
import { radii, spacing } from '../../theme';
import ChatRoom from './ChatRoom';

function fmtTime(ts?: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  if (now.getTime() - d.getTime() < 7 * 86400000) return ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()];
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function previewOf(c: Conversation): { text: string; icon?: LucideIcon } {
  const last = c.last;
  if (!last) return { text: '暂无消息' };
  const map: Record<string, { text: string; icon: LucideIcon }> = {
    image: { text: '[图片]', icon: ImageIcon },
    file: { text: '[文件]', icon: FileText },
    emoji: { text: '[表情]' },
    call: { text: '[通话]', icon: Phone },
  } as any;
  return map[last.kind] || { text: last.content || '' };
}

export default function ChatTab({ t, user }: { t: ThemeTokens; user: LocalUser }) {
  const conversations = useStore((s) => s.conversations);
  const connected = useStore((s) => s.connected);
  const [filter, setFilter] = useState('');
  const [openConv, setOpenConv] = useState<Conversation | null>(null);
  const [menuFor, setMenuFor] = useState<Conversation | null>(null);

  useEffect(() => {
    store.refreshCore();
    const sub = DeviceEventEmitter.addListener(OPEN_CHAT_EVENT, (conv: Conversation) => {
      markRead(conv);
      setOpenConv(conv);
    });
    return () => sub.remove();
  }, []);

  const markRead = (c: Conversation) => {
    store.markConvRead(c.id);
    const peerId = c.peer?.id;
    if (peerId) signaling.send({ type: 'dm-read', peerId, upToSeq: c.last?.seq || 0 });
  };

  const list = useMemo(() => {
    const kw = filter.trim().toLowerCase();
    if (!kw) return conversations;
    return conversations.filter((c) => {
      const n = (c.peer?.name || c.roomId || '').toLowerCase();
      const p = (previewOf(c).text || '').toLowerCase();
      return n.includes(kw) || p.includes(kw);
    });
  }, [conversations, filter]);

  const loading = !connected && conversations.length === 0;

  if (openConv) {
    return <ChatRoom t={t} user={user} conv={openConv} onBack={() => setOpenConv(null)} />;
  }

  return (
    <View style={[styles.root, { backgroundColor: t.bg }]}>
      <View style={[styles.header, { backgroundColor: t.surface, borderBottomColor: t.border }]}>
        <View>
          <Text style={[styles.title, { color: t.text }]}>聊天</Text>
          <Text style={[styles.subtitle, { color: t.textSub }]}>{conversations.length} 个会话</Text>
        </View>
        <View style={[styles.totalBadge, { backgroundColor: `${t.primary}16` }]}>
          <MessageCircle size={15} color={t.primary} />
          {conversations.reduce((n, c) => n + c.unread, 0) > 0 ? (
            <Badge count={conversations.reduce((n, c) => n + c.unread, 0)} t={t} max={99} />
          ) : null}
        </View>
      </View>
      <View style={[styles.searchWrap, { backgroundColor: t.surface }]}>
        <SearchBar value={filter} onChangeText={setFilter} placeholder="搜索会话或消息" t={t} />
      </View>

      {loading ? <ListSkeleton rows={6} t={t} /> : list.length === 0 ? (
        <EmptyState
          text={filter ? '没有匹配的会话' : '暂无会话，去通讯录和朋友聊聊吧'}
          t={t}
          icon={MessageCircle}
        />
      ) : (
        <FlatList
          data={list}
          keyExtractor={(c) => c.id}
          renderItem={({ item }) => {
            const preview = previewOf(item);
            const PreviewIcon = preview.icon;
            return (
              <TouchableOpacity
                activeOpacity={0.75}
                onPress={() => { markRead(item); setOpenConv(item); }}
                onLongPress={() => setMenuFor(item)}
                style={[styles.row, { backgroundColor: item.unread > 0 ? `${t.primary}08` : t.surface, borderBottomColor: t.border }]}
              >
                <Avatar
                  name={item.peer?.name || item.roomId}
                  uri={item.peer?.avatarUrl}
                  online={item.type === 'dm' ? !!item.peer?.online : undefined}
                  t={t}
                />
                <View style={styles.mid}>
                  <View style={styles.rowTop}>
                    <Text style={[styles.name, { color: t.text }]} numberOfLines={1}>
                      {item.peer?.name || (item.type === 'room' ? `会议 ${item.roomId}` : '未知会话')}
                    </Text>
                    <Text style={[styles.time, { color: t.textSub }]}>
                      {fmtTime(item.last ? Number(item.last.createdAt) || item.updatedAt : item.updatedAt)}
                    </Text>
                  </View>
                  <View style={styles.rowBottom}>
                    {PreviewIcon ? <PreviewIcon size={14} color={t.textSub} /> : null}
                    <Text style={[styles.preview, { color: t.textSub }]} numberOfLines={1}>{preview.text}</Text>
                    <Badge count={item.unread} t={t} />
                  </View>
                </View>
              </TouchableOpacity>
            );
          }}
          contentContainerStyle={{ paddingBottom: 16 }}
        />
      )}

      <ActionSheet
        visible={menuFor != null}
        title={menuFor?.peer?.name || '会话操作'}
        t={t}
        onCancel={() => setMenuFor(null)}
        options={[
          {
            label: '标记已读', icon: CheckCheck,
            onPress: () => { if (menuFor) markRead(menuFor); },
          },
        ]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: { minHeight: 62, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 18, paddingTop: 6, borderBottomWidth: StyleSheet.hairlineWidth },
  title: { fontSize: 20, fontWeight: '700' },
  subtitle: { fontSize: 11, marginTop: 2 },
  totalBadge: { flexDirection: 'row', alignItems: 'center', gap: 2, paddingHorizontal: 10, paddingVertical: 7, borderRadius: radii.pill },
  searchWrap: { paddingHorizontal: spacing.md, paddingVertical: 10 },
  row: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: spacing.md, paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth },
  mid: { flex: 1, marginLeft: 12 },
  rowTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  name: { fontSize: 15, fontWeight: '600', flex: 1 },
  time: { fontSize: 11, marginLeft: 8 },
  rowBottom: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 6, gap: 5 },
  preview: { fontSize: 13, flex: 1 },
});
