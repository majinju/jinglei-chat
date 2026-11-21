/**
 * 聊天标签 —— 会话列表 + 单聊详情 + 会议群聊入口。
 * 数据来自 WS：dm-list-result / dm-message / chat-message / chat-history-result。
 */
import React, { useEffect, useMemo, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, FlatList, TextInput, ActivityIndicator, DeviceEventEmitter,
} from 'react-native';
import { OPEN_CHAT_EVENT } from '../contacts/ContactProfile';
import { signaling } from '../../services/signaling';
import { store, useStore, Conversation, ChatMessage } from '../../store';
import { LocalUser } from '../../storage';
import { ThemeTokens, Avatar, Badge, EmptyState } from '../../components/ui';
import ChatRoom from './ChatRoom';

function fmtTime(ts?: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function preview(c: Conversation): string {
  const last = c.last;
  if (!last) return '暂无消息';
  const map: Record<string, string> = { image: '[图片]', file: '[文件]', emoji: '[表情]', call: '[通话]' };
  return map[last.kind] || last.content || '';
}

export default function ChatTab({ t, user }: { t: ThemeTokens; user: LocalUser }) {
  const conversations = useStore((s) => s.conversations);
  const [filter, setFilter] = useState('');
  const [openConv, setOpenConv] = useState<Conversation | null>(null);

  useEffect(() => {
    store.refreshCore();
    // 从联系人资料页发起聊天：打开对应会话详情
    const sub = DeviceEventEmitter.addListener(OPEN_CHAT_EVENT, (conv: Conversation) => {
      store.markConvRead(conv.id);
      setOpenConv(conv);
    });
    return () => sub.remove();
  }, []);

  const list = useMemo(() => {
    const kw = filter.trim().toLowerCase();
    if (!kw) return conversations;
    return conversations.filter((c) => {
      const n = (c.peer?.name || c.roomId || '').toLowerCase();
      const p = (preview(c) || '').toLowerCase();
      return n.includes(kw) || p.includes(kw);
    });
  }, [conversations, filter]);

  if (openConv) {
    return <ChatRoom t={t} user={user} conv={openConv} onBack={() => setOpenConv(null)} />;
  }

  return (
    <View style={[styles.root, { backgroundColor: t.bg }]}>
      <View style={[styles.header, { backgroundColor: t.surface, borderBottomColor: t.border }]}>
        <Text style={[styles.title, { color: t.text }]}>聊天</Text>
      </View>
      <View style={[styles.searchWrap, { backgroundColor: t.surface }]}>
        <TextInput
          style={[styles.search, { backgroundColor: t.surfaceAlt, color: t.text, borderColor: t.border }]}
          placeholder="搜索会话"
          placeholderTextColor={t.textSub}
          value={filter}
          onChangeText={setFilter}
        />
      </View>
      {list.length === 0 ? (
        <EmptyState text="暂无会话，去通讯录和朋友聊聊吧" t={t} />
      ) : (
        <FlatList
          data={list}
          keyExtractor={(c) => c.id}
          renderItem={({ item }) => (
            <TouchableOpacity
              style={[styles.row, { backgroundColor: t.surface, borderBottomColor: t.border }]}
              onPress={() => {
                store.markConvRead(item.id);
                setOpenConv(item);
              }}
            >
              <Avatar name={item.peer?.name || item.roomId} uri={item.peer?.avatarUrl} t={t} />
              <View style={styles.mid}>
                <View style={styles.rowTop}>
                  <Text style={[styles.name, { color: t.text }]} numberOfLines={1}>{item.peer?.name || (item.type === 'room' ? `会议 ${item.roomId}` : '未知')}</Text>
                  <Text style={[styles.time, { color: t.textSub }]}>{fmtTime(item.last ? Number(item.last.createdAt) || item.updatedAt : item.updatedAt)}</Text>
                </View>
                <View style={styles.rowBottom}>
                  <Text style={[styles.preview, { color: t.textSub }]} numberOfLines={1}>{preview(item)}</Text>
                  <Badge count={item.unread} t={t} />
                </View>
              </View>
            </TouchableOpacity>
          )}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: { height: 50, justifyContent: 'center', paddingHorizontal: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  title: { fontSize: 18, fontWeight: '700' },
  searchWrap: { paddingHorizontal: 12, paddingVertical: 8 },
  search: { borderWidth: 1, borderRadius: 9, paddingHorizontal: 12, paddingVertical: 9, fontSize: 14 },
  row: { flexDirection: 'row', alignItems: 'center', padding: 12, borderBottomWidth: StyleSheet.hairlineWidth },
  mid: { flex: 1, marginLeft: 12 },
  rowTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  name: { fontSize: 15, fontWeight: '600', flex: 1 },
  time: { fontSize: 11, marginLeft: 8 },
  rowBottom: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 5 },
  preview: { fontSize: 13, flex: 1 },
});
