/**
 * 单聊详情 —— 消息气泡 / 时间状态 / 多图灯箱 / 表情分组 / 图片与文件发送 / 通话入口。
 * 会话 key：conv.id；服务端 dm-history / dm-send / dm-read。
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, FlatList, TextInput, ActivityIndicator,
  Image, Alert,
} from 'react-native';
import {
  Check, Clock, FileText, Image as ImageIcon, Paperclip, Phone, Send, Smile, Video,
} from 'lucide-react-native';
import { signaling } from '../../services/signaling';
import { store, useStore, EMPTY_MESSAGES, Conversation, ChatMessage } from '../../store';
import { LocalUser } from '../../storage';
import { ThemeTokens, Avatar, PageHeader, ImageLightbox, IconButton } from '../../components/ui';
import { pickChatImage, toDataURL } from '../../services/media';
import { pickChatFile, fileToDataURL, formatBytes, FileTooLargeError } from '../../services/filePicker';
import EmojiPicker from '../../components/common/EmojiPicker';
import { radii } from '../../theme';

function fmtTime(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}

function mid() { return `m_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`; }

/** 带占位与失败兜底的聊天图片 */
function ChatImage({ uri, t }: { uri: string; t: ThemeTokens }) {
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  return (
    <View style={styles.chatImgWrap}>
      {failed ? (
        <View style={[styles.chatImgFallback, { backgroundColor: t.surfaceAlt }]}>
          <ImageIcon size={26} color={t.textSub} />
          <Text style={{ color: t.textSub, fontSize: 11, marginTop: 4 }}>图片加载失败</Text>
        </View>
      ) : (
        <>
          <Image source={{ uri }} style={styles.chatImg} resizeMode="cover"
            onLoadEnd={() => setLoading(false)} onError={() => { setLoading(false); setFailed(true); }} />
          {loading ? <View style={StyleSheet.absoluteFill} pointerEvents="none"><ActivityIndicator color="#fff" size="small" style={styles.imgLoading} /></View> : null}
        </>
      )}
    </View>
  );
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
  const [loadingMore, setLoadingMore] = useState(false);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [sendingImage, setSendingImage] = useState(false);
  const [sendingFile, setSendingFile] = useState(false);
  const listRef = useRef<FlatList>(null);
  const loadingRef = useRef(false);

  useEffect(() => {
    signaling.send({ type: 'dm-history', peerId, limit: 20 });
    if (peerId) signaling.send({ type: 'dm-read', peerId, upToSeq: conv.last?.seq || 0 });
  }, [peerId]);

  useEffect(() => { if (messages.length < 20) setHasMore(false); }, [messages.length]);

  const imageMessages = useMemo(
    () => messages.filter((m) => m.kind === 'image' && !!m.content),
    [messages],
  );
  const lightboxImages = useMemo(() => imageMessages.map((m) => m.content), [imageMessages]);

  const loadMore = () => {
    if (!hasMore || loadingRef.current) return;
    const oldest = messages[0]?.seq;
    if (!oldest) return;
    loadingRef.current = true;
    setLoadingMore(true);
    signaling.send({ type: 'dm-history', peerId, limit: 20, beforeSeq: oldest });
    setTimeout(() => { loadingRef.current = false; setLoadingMore(false); }, 900);
  };

  const appendOptimistic = (kind: string, content: string, meta?: any) => {
    const clientMid = mid();
    signaling.send({ type: 'dm-send', toUserId: peerId, kind, content, meta: meta || null, clientMid });
    store.addOptimistic(convKey, {
      convId: convKey, senderId: user.id, kind, content, meta,
      clientMid, seq: Date.now(), createdAt: new Date().toISOString(),
    });
    setShowEmoji(false);
    setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 60);
  };

  const sendText = () => {
    const text = input.trim();
    if (!text || !peerId) return;
    appendOptimistic('text', text);
    setInput('');
  };

  const sendImage = async () => {
    if (sendingImage) return;
    setSendingImage(true);
    try {
      const picked = await pickChatImage();
      if (!picked) return;
      const dataUrl = toDataURL(picked);
      if (!dataUrl) { Alert.alert('无法读取图片', '请重新选择一张图片'); return; }
      if (dataUrl.length > 900 * 1024) {
        Alert.alert('图片过大', '图片压缩后仍超过单条约 1MB 的限制，请选择更小的图片');
        return;
      }
      appendOptimistic('image', dataUrl, { name: picked.name, size: picked.size });
    } catch (e: any) {
      Alert.alert('发送失败', e?.message || '请稍后重试');
    } finally { setSendingImage(false); }
  };

  const sendFile = async () => {
    if (sendingFile) return;
    setSendingFile(true);
    try {
      const file = await pickChatFile();
      if (!file) return;
      const dataUrl = await fileToDataURL(file);
      appendOptimistic('file', dataUrl, { name: file.name, size: file.size });
    } catch (e: any) {
      if (e instanceof FileTooLargeError) Alert.alert('文件过大', e.message);
      else Alert.alert('发送失败', e?.message || '请稍后重试');
    } finally { setSendingFile(false); }
  };

  const renderBubble = ({ item }: { item: ChatMessage }) => {
    const mine = item.senderId === user.id;
    if (item.kind === 'call') {
      const video = /视频|video/i.test(item.content || '');
      const CallIcon = video ? Video : Phone;
      return (
        <View style={styles.sysRow}>
          <View style={[styles.sysPill, { backgroundColor: t.surfaceAlt }]}>
            <CallIcon size={13} color={t.textSub} />
            <Text style={[styles.sysText, { color: t.textSub }]}>{item.content || '通话记录'}</Text>
          </View>
        </View>
      );
    }
    const isImage = item.kind === 'image' && !!item.content;
    const isFile = item.kind === 'file';
    return (
      <View style={[styles.bubbleRow, { justifyContent: mine ? 'flex-end' : 'flex-start' }]}>
        {!mine ? <Avatar name={conv.peer?.name} uri={conv.peer?.avatarUrl} size={34} t={t} /> : null}
        <View style={[styles.bubbleCol, mine ? { alignItems: 'flex-end' } : { alignItems: 'flex-start' }]}>
          <View style={[
            styles.bubble,
            mine
              ? { backgroundColor: t.bubbleMine, borderBottomRightRadius: 5 }
              : { backgroundColor: t.bubbleOther, borderColor: t.border, borderBottomLeftRadius: 5 },
            isImage && styles.imageBubble,
          ]}>
            {isImage ? (
              <TouchableOpacity activeOpacity={0.85} onPress={() => setLightboxIndex(Math.max(0, imageMessages.findIndex((m) => m.id === item.id || m.clientMid === item.clientMid)))}>
                <ChatImage uri={item.content} t={t} />
              </TouchableOpacity>
            ) : isFile ? (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                <View style={[styles.fileIcon, { backgroundColor: mine ? 'rgba(255,255,255,0.2)' : `${t.primary}16` }]}>
                  <FileText size={22} color={mine ? '#fff' : t.primary} />
                </View>
                <View style={{ maxWidth: 180 }}>
                  <Text style={[styles.fileName, { color: mine ? '#fff' : t.text }]} numberOfLines={2}>
                    {item.meta?.name || '文件'}
                  </Text>
                  <Text style={[styles.fileSize, { color: mine ? 'rgba(255,255,255,0.75)' : t.textSub }]}>
                    {formatBytes(item.meta?.size) || '文件'}
                  </Text>
                </View>
              </View>
            ) : (
              <Text style={[styles.msgText, { color: mine ? '#fff' : t.text }]}>{item.content}</Text>
            )}
          </View>
          <View style={styles.msgMeta}>
            {item.pending ? <Clock size={11} color={t.textSub} /> : mine ? <Check size={12} color={t.primary} /> : null}
            <Text style={[styles.msgTime, { color: t.textSub }]}>
              {item.pending ? '发送中…' : fmtTime(item.createdAt)}
            </Text>
          </View>
        </View>
        {mine ? <Avatar name={user.name} size={34} t={t} /> : null}
      </View>
    );
  };

  return (
    <View style={[styles.root, { backgroundColor: t.bg }]}>
      <PageHeader
        t={t}
        onBack={onBack}
        title={conv.peer?.name || `会议 ${conv.roomId}`}
        subtitle={peerId ? (conv.peer?.online ? '在线' : '离线') : '群聊'}
        right={peerId ? (
          <View style={styles.headerActions}>
            <IconButton icon={Phone} onPress={() => signaling.send({ type: 'call-friend', userId: peerId, video: false })}
              t={t} size={20} label="语音通话" />
            <IconButton icon={Video} onPress={() => signaling.send({ type: 'call-friend', userId: peerId, video: true })}
              t={t} size={20} label="视频通话" />
          </View>
        ) : undefined}
      />

      <FlatList
        ref={listRef}
        data={messages}
        keyExtractor={(m, i) => String(m.id || m.clientMid || m.seq || i)}
        renderItem={renderBubble}
        contentContainerStyle={{ paddingVertical: 12 }}
        onEndReached={loadMore}
        onEndReachedThreshold={0.4}
        ListHeaderComponent={hasMore ? (
          <View style={styles.loadingMore}>{loadingMore ? <ActivityIndicator size="small" color={t.primary} /> : <Text style={{ color: t.textSub, fontSize: 11 }}>加载更早消息</Text>}</View>
        ) : undefined}
        ListEmptyComponent={<View style={styles.emptyChat}><Text style={{ color: t.textSub, fontSize: 13 }}>还没有消息，打个招呼吧</Text></View>}
        onContentSizeChange={() => listRef.current?.scrollToEnd({ animated: false })}
      />

      {showEmoji ? (
        <EmojiPicker t={t} onClose={() => setShowEmoji(false)}
          onPick={(emoji) => setInput((v) => v + emoji)} />
      ) : null}

      <View style={[styles.inputBar, { backgroundColor: t.surface, borderTopColor: t.border }]}>
        <View style={styles.tools}>
          <IconButton icon={Smile} onPress={() => setShowEmoji((v) => !v)} t={t}
            color={showEmoji ? t.primary : t.textSub} size={21} label="表情" />
          <IconButton icon={ImageIcon} onPress={sendImage} t={t} size={21} label="发送图片"
            disabled={sendingImage || !peerId} />
          <IconButton icon={Paperclip} onPress={sendFile} t={t} size={21} label="发送文件"
            disabled={sendingFile || !peerId} />
          {sendingImage || sendingFile ? <ActivityIndicator size="small" color={t.primary} /> : null}
        </View>
        <View style={styles.inputRow}>
          <TextInput
            style={[styles.input, { backgroundColor: t.surfaceAlt, color: t.text, borderColor: t.border }]}
            value={input}
            onChangeText={setInput}
            placeholder="输入消息…"
            placeholderTextColor={t.textSub}
            multiline
            maxLength={2000}
          />
          <TouchableOpacity
            onPress={sendText}
            disabled={!input.trim() || !peerId}
            accessibilityLabel="发送"
            style={[styles.send, { backgroundColor: input.trim() && peerId ? t.primary : t.border }]}
          >
            <Send size={18} color="#fff" />
          </TouchableOpacity>
        </View>
        <Text style={[styles.tip, { color: t.textSub }]}>图片自动压缩至 1280px · 单条约 1MB · 文件 ≤ 10MB</Text>
      </View>

      <ImageLightbox
        images={lightboxImages.length ? lightboxImages : undefined}
        uri={lightboxImages.length ? undefined : null}
        index={lightboxIndex ?? 0}
        onClose={() => setLightboxIndex(null)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  headerActions: { flexDirection: 'row', gap: 2 },
  bubbleRow: { flexDirection: 'row', alignItems: 'flex-start', paddingHorizontal: 12, marginVertical: 5 },
  bubbleCol: { maxWidth: '76%', marginHorizontal: 7 },
  bubble: { paddingHorizontal: 13, paddingVertical: 10, borderRadius: 16, borderWidth: StyleSheet.hairlineWidth },
  imageBubble: { padding: 4 },
  msgText: { fontSize: 15, lineHeight: 21 },
  msgMeta: { flexDirection: 'row', alignItems: 'center', gap: 3, marginTop: 4 },
  msgTime: { fontSize: 10 },
  sysRow: { alignItems: 'center', padding: 8 },
  sysPill: { flexDirection: 'row', alignItems: 'center', gap: 5, borderRadius: radii.pill, paddingHorizontal: 12, paddingVertical: 5 },
  sysText: { fontSize: 11 },
  chatImgWrap: { width: 168, height: 168, borderRadius: 13, overflow: 'hidden' },
  chatImg: { width: '100%', height: '100%' },
  chatImgFallback: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  imgLoading: { flex: 1, justifyContent: 'center' },
  fileIcon: { width: 40, height: 40, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  fileName: { fontSize: 13, fontWeight: '600', lineHeight: 18 },
  fileSize: { fontSize: 11, marginTop: 2 },
  loadingMore: { alignItems: 'center', paddingVertical: 10 },
  emptyChat: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingTop: 80 },
  inputBar: { borderTopWidth: StyleSheet.hairlineWidth, paddingHorizontal: 10, paddingTop: 6, paddingBottom: 6 },
  tools: { flexDirection: 'row', alignItems: 'center', gap: 2, height: 40 },
  inputRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 8 },
  input: { flex: 1, borderWidth: 1, borderRadius: radii.lg, paddingHorizontal: 13, paddingVertical: 9, fontSize: 14, maxHeight: 92, minHeight: 42 },
  send: { width: 42, height: 42, borderRadius: 21, alignItems: 'center', justifyContent: 'center', marginBottom: 1 },
  tip: { fontSize: 10, textAlign: 'center', marginTop: 4 },
});
