/**
 * 会议聊天面板 —— 文字 / 图片(dataURL) / 文件(dataURL) / 表情，支持历史分页。
 * 协议：chat-send / chat-history（beforeSeq 分页），回包 chat-history-result。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  View, Text, StyleSheet, TouchableOpacity, FlatList, TextInput, Image, ActivityIndicator, Alert,
} from 'react-native';
import { launchImageLibrary } from 'react-native-image-picker';
import DocumentPicker, { types as documentTypes } from 'react-native-document-picker';
import RNFS from 'react-native-fs';
import Share from 'react-native-share';
import { Send, Smile, Image as ImageIcon, Paperclip, X } from 'lucide-react-native';
import { signaling } from '../../services/signaling';
import { useStore, store, EMPTY_MESSAGES, ChatMessage } from '../../store';
import { LocalUser } from '../../storage';
import { api } from '../../api/client';
import { bytesToBase64 } from '../../services/fileTransfer';
import { ThemeTokens } from '../ui';

const PAGE_SIZE = 20;
const EMOJIS = ['👍', '❤️', '😂', '🎉', '🙏', '😊', '👏', '💪', '🔥', '✅', '👀', '🤝'];

export default function MeetingChatPanel({ t, user, roomId, convKey, onClose }: {
  t: ThemeTokens; user: LocalUser; roomId: string; convKey: string; onClose: () => void;
}) {
  const messages = useStore((s) => s.messagesByConv[convKey] || EMPTY_MESSAGES);
  const [input, setInput] = useState('');
  const [showEmoji, setShowEmoji] = useState(false);
  const [sending, setSending] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [initialLoading, setInitialLoading] = useState(true);
  const listRef = useRef<FlatList>(null);

  useEffect(() => {
    const off = signaling.onMessage((msg) => {
      if (msg?.type !== 'chat-history-result') return;
      if (String(msg.roomId || '').toUpperCase() !== roomId) return;
      setHasMore(Boolean(msg.hasMore));
      setInitialLoading(false);
      setLoadingMore(false);
    });
    signaling.send({ type: 'chat-history', roomId, limit: PAGE_SIZE });
    const guard = setTimeout(() => setInitialLoading(false), 4000);
    return () => { off(); clearTimeout(guard); };
  }, [roomId]);

  const loadMore = useCallback(() => {
    const oldest = messages[0]?.seq;
    if (!oldest || loadingMore || !hasMore) return;
    setLoadingMore(true);
    signaling.send({ type: 'chat-history', roomId, limit: PAGE_SIZE, beforeSeq: oldest });
  }, [messages, loadingMore, hasMore, roomId]);

  const sendMessage = useCallback((kind: string, content: string, meta?: any) => {
    const clientMid = `r_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    signaling.send({ type: 'chat-send', roomId, kind, content, meta: meta || null, clientMid });
    store.addOptimistic(convKey, {
      convId: convKey, senderId: user.id, kind, content, meta, clientMid,
      seq: Date.now(), createdAt: new Date().toISOString(),
    });
    setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 60);
  }, [roomId, convKey, user.id]);

  const sendText = () => {
    const content = input.trim();
    if (!content) return;
    sendMessage('text', content);
    setInput('');
    setShowEmoji(false);
  };

  const pickImage = () => {
    setSending(true);
    launchImageLibrary({ mediaType: 'photo', includeBase64: true, quality: 0.8, maxWidth: 1280, maxHeight: 1280 }, (res) => {
      setSending(false);
      if (res.didCancel) return;
      const asset = res.assets?.[0];
      if (!asset?.base64) { Alert.alert('失败', '无法读取所选图片'); return; }
      const mime = asset.type || 'image/jpeg';
      sendMessage('image', `data:${mime};base64,${asset.base64}`, { name: asset.fileName || `image_${Date.now()}.jpg` });
    });
  };

  const pickFile = async () => {
    setSending(true);
    try {
      const picked = await DocumentPicker.pickSingle({ type: documentTypes.allFiles, copyTo: 'cachesDirectory' });
      const uri = picked.fileCopyUri || picked.uri;
      const size = picked.size ?? 0;
      if (size > 10 * 1024 * 1024) { Alert.alert('提示', '聊天内文件不能超过 10MB，请使用「文件」面板传输'); return; }
      const buffer = await api.readFileAsArrayBuffer(uri);
      if (buffer.byteLength > 10 * 1024 * 1024) { Alert.alert('提示', '聊天内文件不能超过 10MB'); return; }
      const mime = picked.type || 'application/octet-stream';
      sendMessage('file', `data:${mime};base64,${bytesToBase64(new Uint8Array(buffer))}`, {
        name: picked.name || 'file', size: buffer.byteLength,
      });
    } catch (err: any) {
      if (!String(err?.code || '').includes('CANCEL')) Alert.alert('失败', err?.message || '无法读取文件');
    } finally {
      setSending(false);
    }
  };

  const saveFile = async (message: ChatMessage) => {
    try {
      const base64 = String(message.content || '').split(',')[1] || '';
      const name = String(message.meta?.name || `file_${message.seq}`).replace(/[\\/:*?"<>|]/g, '_');
      const dir = `${RNFS.DocumentDirectoryPath}/meeting-files`;
      try { await RNFS.mkdir(dir); } catch { /* 已存在 */ }
      const path = `${dir}/${Date.now()}_${name}`;
      await RNFS.writeFile(path, base64, 'base64');
      await Share.open({ url: `file://${path}`, filename: name, failOnCancel: false });
    } catch (err: any) {
      if (String(err?.message || '').toLowerCase().indexOf('cancel') < 0) {
        Alert.alert('失败', err?.message || '无法打开文件');
      }
    }
  };

  const renderItem = ({ item }: { item: ChatMessage }) => {
    const mine = item.senderId === user.id;
    let body: React.ReactNode;
    if (item.kind === 'image' && String(item.content || '').startsWith('data:')) {
      body = <Image source={{ uri: item.content }} style={styles.image} resizeMode="cover" />;
    } else if (item.kind === 'file') {
      body = (
        <TouchableOpacity style={styles.fileCard} onPress={() => saveFile(item)}>
          <Paperclip size={16} color={mine ? '#fff' : '#0891B2'} />
          <Text style={[styles.fileName, { color: mine ? '#fff' : t.text }]} numberOfLines={1}>
            {item.meta?.name || '文件'}
          </Text>
          <Text style={[styles.fileSize, { color: mine ? '#CCFBF1' : t.textSub }]}>
            {item.meta?.size ? `${Math.ceil(item.meta.size / 1024)} KB` : ''}
          </Text>
        </TouchableOpacity>
      );
    } else if (item.kind === 'emoji') {
      body = <Text style={styles.emoji}>{item.content}</Text>;
    } else {
      body = <Text style={[styles.text, { color: mine ? '#fff' : t.text }]}>{item.content}</Text>;
    }
    return (
      <View style={[styles.row, { justifyContent: mine ? 'flex-end' : 'flex-start' }]}>
        <View style={[
          styles.bubble,
          { backgroundColor: mine ? '#0891B2' : t.surfaceAlt },
          item.pending && styles.pending,
        ]}>
          <Text style={[styles.sender, { color: mine ? '#CFFAFE' : t.textSub }]}>
            {mine ? '我' : (item as any).senderName || '成员'}
          </Text>
          {body}
        </View>
      </View>
    );
  };

  return (
    <View style={[styles.panel, { backgroundColor: t.surface, borderTopColor: t.border }]}>
      <View style={styles.header}>
        <Text style={[styles.title, { color: t.text }]}>会议聊天</Text>
        <TouchableOpacity onPress={onClose} style={styles.closeBtn} accessibilityLabel="关闭聊天">
          <X size={18} color={t.textSub} strokeWidth={2} />
        </TouchableOpacity>
      </View>
      {initialLoading ? <ActivityIndicator color={t.primary} style={styles.loading} /> : null}
      <FlatList
        ref={listRef}
        data={messages}
        keyExtractor={(m, i) => String(m.id || m.clientMid || m.seq || i)}
        renderItem={renderItem}
        style={styles.list}
        contentContainerStyle={styles.listContent}
        onContentSizeChange={() => listRef.current?.scrollToEnd({ animated: false })}
        ListHeaderComponent={hasMore ? (
          <TouchableOpacity style={styles.moreBtn} onPress={loadMore} disabled={loadingMore}>
            {loadingMore ? <ActivityIndicator size="small" color={t.primary} /> : <Text style={{ color: t.primary, fontSize: 13 }}>加载更早消息</Text>}
          </TouchableOpacity>
        ) : undefined}
        ListEmptyComponent={!initialLoading ? (
          <View style={styles.empty}><Text style={{ color: t.textSub, fontSize: 13 }}>还没有消息，开始聊天吧</Text></View>
        ) : undefined}
      />
      {showEmoji ? (
        <View style={styles.emojiRow}>
          {EMOJIS.map((e) => (
            <TouchableOpacity key={e} style={styles.emojiBtn} onPress={() => { sendMessage('emoji', e); setShowEmoji(false); }}>
              <Text style={styles.emojiBtnText}>{e}</Text>
            </TouchableOpacity>
          ))}
        </View>
      ) : null}
      <View style={styles.inputRow}>
        <TouchableOpacity style={styles.iconBtn} onPress={() => setShowEmoji((v) => !v)} accessibilityLabel="表情">
          <Smile size={21} color={t.primary} strokeWidth={2} />
        </TouchableOpacity>
        <TouchableOpacity style={styles.iconBtn} onPress={pickImage} disabled={sending} accessibilityLabel="图片">
          <ImageIcon size={21} color={t.primary} strokeWidth={2} />
        </TouchableOpacity>
        <TouchableOpacity style={styles.iconBtn} onPress={pickFile} disabled={sending} accessibilityLabel="文件">
          <Paperclip size={21} color={t.primary} strokeWidth={2} />
        </TouchableOpacity>
        <TextInput
          style={[styles.input, { backgroundColor: t.surfaceAlt, color: t.text }]}
          value={input}
          onChangeText={setInput}
          placeholder="发送到会议…"
          placeholderTextColor={t.textSub}
          onSubmitEditing={sendText}
        />
        <TouchableOpacity style={[styles.sendBtn, !input.trim() && styles.sendDisabled]} onPress={sendText} disabled={!input.trim() || sending} accessibilityLabel="发送">
          {sending ? <ActivityIndicator size="small" color="#fff" /> : <Send size={18} color="#fff" strokeWidth={2} />}
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { height: 400, borderTopWidth: StyleSheet.hairlineWidth, margin: 10, marginTop: 0, borderRadius: 14, overflow: 'hidden' },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 14, paddingVertical: 9 },
  title: { fontSize: 15, fontWeight: '700' },
  closeBtn: { width: 34, height: 34, alignItems: 'center', justifyContent: 'center', borderRadius: 8 },
  loading: { marginVertical: 12 },
  list: { flex: 1, paddingHorizontal: 10 },
  listContent: { paddingVertical: 8 },
  row: { marginVertical: 4, flexDirection: 'row' },
  bubble: { maxWidth: '82%', borderRadius: 12, paddingHorizontal: 11, paddingVertical: 7 },
  pending: { opacity: 0.7 },
  sender: { fontSize: 10, marginBottom: 2 },
  text: { fontSize: 14, lineHeight: 20 },
  emoji: { fontSize: 34, lineHeight: 42 },
  image: { width: 180, height: 140, borderRadius: 8 },
  fileCard: { flexDirection: 'row', alignItems: 'center', gap: 6, minWidth: 170 },
  fileName: { fontSize: 13, flexShrink: 1 },
  fileSize: { fontSize: 10 },
  moreBtn: { alignItems: 'center', paddingVertical: 10 },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 30 },
  emojiRow: { flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: 10, paddingBottom: 6 },
  emojiBtn: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  emojiBtnText: { fontSize: 21 },
  inputRow: { flexDirection: 'row', alignItems: 'center', gap: 4, padding: 8, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: '#E2E8F0' },
  iconBtn: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  input: { flex: 1, minHeight: 38, borderRadius: 19, paddingHorizontal: 12, fontSize: 14 },
  sendBtn: { width: 38, height: 38, borderRadius: 19, backgroundColor: '#0891B2', alignItems: 'center', justifyContent: 'center' },
  sendDisabled: { backgroundColor: '#CBD5E1' },
});
