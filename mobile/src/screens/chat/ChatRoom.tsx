/**
 * 单聊详情页 —— 消息气泡列表 + 游标分页 + 发送（文字/图片/表情）+ 已读回执 + 通话入口。
 * 会话 key：dm:<peerId>；服务端 dm-send/dm-history/dm-read。
 */
import React, { useEffect, useRef, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, FlatList, TextInput, ActivityIndicator, Alert, Image,
} from 'react-native';
import { signaling } from '../../services/signaling';
import { store, useStore, EMPTY_MESSAGES, Conversation, ChatMessage } from '../../store';
import { LocalUser } from '../../storage';
import { ThemeTokens, Avatar, PageHeader, ImageLightbox } from '../../components/ui';
import { pickChatImage, toDataURL } from '../../services/media';

const EMOJIS = ['😀','😂','🥰','😍','😎','🤔','😭','😡','👍','👎','👏','🙏','💪','🎉','❤️','🔥','✨','🌹','☕','🚀','✅','💯','🤝','👌','😊','😉','🥳','😴','🤗','💰'];

function fmtTime(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}

export default function ChatRoom({ t, user, conv, onBack }: {
  t: ThemeTokens; user: LocalUser; conv: Conversation; onBack: () => void;
}) {
  const peerId = conv.peer?.id || 0;
  const convKey = conv.id;
  const messages = useStore((s) => s.messagesByConv[convKey] || EMPTY_MESSAGES);
  const [input, setInput] = useState('');
  const [showEmoji, setShowEmoji] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const [lightbox, setLightbox] = useState<string | null>(null);
  const listRef = useRef<FlatList>(null);

  useEffect(() => {
    // 拉历史 + 标记已读
    signaling.send({ type: 'dm-history', peerId, limit: 20 });
    if (peerId) signaling.send({ type: 'dm-read', peerId, upToSeq: conv.last?.seq || 0 });
    return () => {};
  }, [peerId]);

  // 监听 history 的 hasMore（store 未存，这里简化：消息满 20 条认为可能还有）
  useEffect(() => { if (messages.length < 20) setHasMore(false); }, [messages.length]);

  const loadMore = () => {
    const oldest = messages[0]?.seq;
    if (!oldest) return;
    signaling.send({ type: 'dm-history', peerId, limit: 20, beforeSeq: oldest });
  };

  const sendText = () => {
    const text = input.trim();
    if (!text || !peerId) return;
    const clientMid = `m_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    signaling.send({ type: 'dm-send', toUserId: peerId, kind: 'text', content: text, meta: null, clientMid });
    store.addOptimistic(convKey, {
      convId: convKey, senderId: user.id, kind: 'text', content: text, clientMid, seq: Date.now(), createdAt: new Date().toISOString(),
    });
    setInput('');
    setShowEmoji(false);
    setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 60);
  };

  const sendImage = async () => {
    const media = await pickChatImage();
    if (!media) return;
    const dataUrl = toDataURL(media);
    if (!dataUrl) { Alert.alert('提示', '无法读取图片数据'); return; }
    if (dataUrl.length > 900 * 1024) { Alert.alert('图片过大', '请选更小的图片（单条消息上限约 1MB）'); return; }
    const clientMid = `m_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    signaling.send({ type: 'dm-send', toUserId: peerId, kind: 'image', content: dataUrl, meta: { name: media.name }, clientMid });
    store.addOptimistic(convKey, {
      convId: convKey, senderId: user.id, kind: 'image', content: dataUrl, clientMid, seq: Date.now(), createdAt: new Date().toISOString(),
    });
    setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 60);
  };

  const renderBubble = ({ item }: { item: ChatMessage }) => {
    const mine = item.senderId === user.id;
    const isCall = item.kind === 'call';
    if (isCall) {
      return <View style={styles.sysRow}><Text style={styles.sysText}>{item.content || '[通话记录]'}</Text></View>;
    }
    return (
      <View style={[styles.bubbleRow, { justifyContent: mine ? 'flex-end' : 'flex-start' }]}>
        {!mine && <Avatar name={conv.peer?.name} uri={conv.peer?.avatarUrl} size={34} t={t} />}
        <View style={{ maxWidth: '76%', marginHorizontal: 6 }}>
          <View style={[styles.bubble, { backgroundColor: mine ? t.primary : t.surface, borderColor: t.border }]}>
            {item.kind === 'image' ? (
              <TouchableOpacity onPress={() => setLightbox(item.content)}>
                <Image source={{ uri: item.content }} style={styles.chatImg} resizeMode="cover" />
              </TouchableOpacity>
            ) : item.kind === 'file' ? (
              <Text style={[styles.fileText, { color: mine ? '#fff' : t.text }]}>📎 {item.meta?.name || item.content}</Text>
            ) : (
              <Text style={[styles.msgText, { color: mine ? '#fff' : t.text }]}>{item.content}</Text>
            )}
          </View>
          <Text style={[styles.msgTime, { color: t.textSub, textAlign: mine ? 'right' : 'left' }]}>
            {item.pending ? '发送中…' : fmtTime(item.createdAt)}
          </Text>
        </View>
        {mine && <Avatar name={user.name} size={34} t={t} />}
      </View>
    );
  };

  return (
    <View style={[styles.root, { backgroundColor: t.bg }]}>
      <PageHeader
        t={t}
        onBack={onBack}
        title={conv.peer?.name || `会议 ${conv.roomId}`}
        right={
          <View style={styles.headerActions}>
            <TouchableOpacity onPress={() => signaling.send({ type: 'call-friend', userId: peerId, video: false })}>
              <Text style={styles.actionIcon}>📞</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={() => signaling.send({ type: 'call-friend', userId: peerId, video: true })}>
              <Text style={styles.actionIcon}>📹</Text>
            </TouchableOpacity>
          </View>
        }
      />
      <FlatList
        ref={listRef}
        data={messages}
        keyExtractor={(m, i) => String(m.id || m.clientMid || m.seq || i)}
        renderItem={renderBubble}
        contentContainerStyle={{ paddingVertical: 10 }}
        onEndReached={loadMore}
        onEndReachedThreshold={0.4}
        ListHeaderComponent={hasMore ? <ActivityIndicator style={{ padding: 8 }} color={t.textSub} /> : undefined}
        onContentSizeChange={() => listRef.current?.scrollToEnd({ animated: false })}
      />

      {showEmoji && (
        <View style={[styles.emojiPanel, { backgroundColor: t.surface, borderTopColor: t.border }]}>
          {EMOJIS.map((e) => (
            <TouchableOpacity key={e} onPress={() => setInput((v) => v + e)} style={styles.emojiItem}><Text style={{ fontSize: 24 }}>{e}</Text></TouchableOpacity>
          ))}
        </View>
      )}

      <View style={[styles.inputBar, { backgroundColor: t.surface, borderTopColor: t.border }]}>
        <TouchableOpacity onPress={() => setShowEmoji((v) => !v)} style={styles.tool}><Text style={{ fontSize: 22 }}>😊</Text></TouchableOpacity>
        <TouchableOpacity onPress={sendImage} style={styles.tool}><Text style={{ fontSize: 22 }}>🖼</Text></TouchableOpacity>
        <TextInput
          style={[styles.input, { backgroundColor: t.surfaceAlt, color: t.text, borderColor: t.border }]}
          value={input}
          onChangeText={setInput}
          placeholder="输入消息…"
          placeholderTextColor={t.textSub}
          multiline
          maxLength={2000}
        />
        <TouchableOpacity onPress={sendText} style={[styles.send, { backgroundColor: t.primary }]}>
          <Text style={{ color: '#fff', fontSize: 13, fontWeight: '600' }}>发送</Text>
        </TouchableOpacity>
      </View>
      <ImageLightbox uri={lightbox} onClose={() => setLightbox(null)} />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  headerActions: { flexDirection: 'row', gap: 10 },
  actionIcon: { fontSize: 20 },
  bubbleRow: { flexDirection: 'row', alignItems: 'flex-start', paddingHorizontal: 10, marginVertical: 5 },
  bubble: { paddingHorizontal: 12, paddingVertical: 9, borderRadius: 14, borderWidth: StyleSheet.hairlineWidth },
  msgText: { fontSize: 15, lineHeight: 21 },
  fileText: { fontSize: 14 },
  chatImg: { width: 160, height: 160, borderRadius: 8 },
  msgTime: { fontSize: 10, marginTop: 3 },
  sysRow: { alignItems: 'center', padding: 6 },
  sysText: { color: '#999', fontSize: 12, backgroundColor: 'rgba(0,0,0,0.05)', paddingHorizontal: 10, paddingVertical: 4, borderRadius: 10 },
  emojiPanel: { flexDirection: 'row', flexWrap: 'wrap', padding: 8, borderTopWidth: StyleSheet.hairlineWidth, maxHeight: 160 },
  emojiItem: { width: '10%', padding: 4, alignItems: 'center' },
  inputBar: { flexDirection: 'row', alignItems: 'flex-end', padding: 8, borderTopWidth: StyleSheet.hairlineWidth },
  tool: { paddingHorizontal: 4, paddingVertical: 8 },
  input: { flex: 1, borderWidth: 1, borderRadius: 18, paddingHorizontal: 12, paddingVertical: 8, fontSize: 14, maxHeight: 90 },
  send: { borderRadius: 18, paddingHorizontal: 14, paddingVertical: 10, marginLeft: 6 },
});
