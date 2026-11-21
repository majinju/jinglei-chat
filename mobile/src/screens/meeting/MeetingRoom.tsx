/**
 * 会议舞台 —— 入会/离会信令、成员列表、会议群聊（chat-send/chat-history）、会议控制入口。
 * 音视频媒体层（WebRTC/mediasoup）按计划留待真机阶段；此处先保证会议信令与聊天闭环可测。
 */
import React, { useEffect, useRef, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, FlatList, TextInput, Alert,
} from 'react-native';
import { signaling } from '../../services/signaling';
import { useStore, store, EMPTY_MESSAGES, ChatMessage } from '../../store';
import { LocalUser } from '../../storage';
import { ThemeTokens, Avatar, PageHeader } from '../../components/ui';

export default function MeetingRoom({ t, user, roomId, displayName, onLeave }: {
  t: ThemeTokens; user: LocalUser; roomId: string; displayName: string; onLeave: () => void;
}) {
  const event = useStore((s) => s.event);
  const convKey = `room:${roomId}`;
  const messages = useStore((s) => s.messagesByConv[convKey] || EMPTY_MESSAGES);
  const [peers, setPeers] = useState<any[]>([]);
  const [showChat, setShowChat] = useState(false);
  const [input, setInput] = useState('');
  const [micOn, setMicOn] = useState(true);
  const [camOn, setCamOn] = useState(true);
  const listRef = useRef<FlatList>(null);

  useEffect(() => {
    signaling.send({ type: 'room-join', roomId, mode: 'mesh', video: camOn, name: displayName });
    signaling.send({ type: 'chat-history', roomId, limit: 20 });
    return () => {
      signaling.send({ type: 'room-leave' });
      signaling.send({ type: 'meeting-end', roomId });
    };
  }, [roomId]);

  // 处理会议下行事件（store 已用 event 抛出 meeting:* ）
  useEffect(() => {
    if (!event) return;
    if (event.type === 'meeting:room-joined') {
      setPeers(event.payload.peers || []);
    } else if (event.type === 'meeting:room-peer-joined') {
      setPeers((p) => [...p.filter((x) => x.id !== event.payload.id), event.payload]);
    } else if (event.type === 'meeting:room-peer-left') {
      setPeers((p) => p.filter((x) => x.id !== event.payload.id));
    } else if (event.type === 'meeting:room-left') {
      onLeave();
    }
  }, [event?.nonce]);

  const send = () => {
    const content = input.trim();
    if (!content) return;
    const clientMid = `r_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    signaling.send({ type: 'chat-send', roomId, kind: 'text', content, meta: null, clientMid });
    store.addOptimistic(convKey, {
      convId: convKey, senderId: user.id, kind: 'text', content, clientMid, seq: Date.now(), createdAt: new Date().toISOString(),
    });
    setInput('');
    setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 50);
  };

  return (
    <View style={[styles.root, { backgroundColor: t.bg }]}>
      <PageHeader
        t={t}
        title={`会议 ${roomId}`}
        right={<TouchableOpacity onPress={() => { signaling.send({ type: 'hangup', to: '', reason: 'hangup', callId: '' }); onLeave(); }}><Text style={{ color: '#ef4444', fontSize: 13 }}>离开</Text></TouchableOpacity>}
      />

      {/* 阶段1：媒体占位区（真机阶段接入 WebRTC 视频轨道） */}
      <View style={[styles.stage, { backgroundColor: t.surface }]}>
        <Text style={{ color: t.text, fontSize: 15, fontWeight: '600' }}>会议 {roomId}</Text>
        <Text style={{ color: t.textSub, fontSize: 12, marginTop: 6 }}>成员 {peers.length + 1} 人 · 音视频画面将在真机阶段接入</Text>
      </View>

      {/* 成员条 */}
      <FlatList
        horizontal
        data={peers}
        keyExtractor={(p) => String(p.id)}
        style={styles.members}
        renderItem={({ item }) => (
          <View style={styles.member}>
            <Avatar name={item.name || '成员'} size={40} t={t} />
            <Text style={[styles.memberName, { color: t.textSub }]} numberOfLines={1}>{item.name || '成员'}</Text>
          </View>
        )}
      />

      {/* 会议聊天 */}
      {showChat ? (
        <View style={[styles.chatPanel, { backgroundColor: t.surface, borderTopColor: t.border }]}>
          <FlatList
            ref={listRef}
            data={messages}
            keyExtractor={(m, i) => String(m.id || m.clientMid || m.seq || i)}
            renderItem={({ item }) => (
              <View style={[styles.msgRow, { justifyContent: item.senderId === user.id ? 'flex-end' : 'flex-start' }]}>
                <Text style={[styles.msg, { backgroundColor: item.senderId === user.id ? t.primary : t.surfaceAlt, color: item.senderId === user.id ? '#fff' : t.text }]}>{item.content}</Text>
              </View>
            )}
            onContentSizeChange={() => listRef.current?.scrollToEnd({ animated: false })}
            style={styles.msgList}
          />
          <View style={styles.chatInputRow}>
            <TextInput style={[styles.chatInput, { backgroundColor: t.surfaceAlt, color: t.text }]} value={input} onChangeText={setInput} placeholder="发送到会议…" placeholderTextColor={t.textSub} />
            <TouchableOpacity onPress={send} style={{ paddingHorizontal: 12 }}><Text style={{ color: t.primary, fontWeight: '600' }}>发送</Text></TouchableOpacity>
          </View>
        </View>
      ) : null}

      {/* 工具栏 */}
      <View style={[styles.tools, { backgroundColor: t.surface, borderTopColor: t.border }]}>
        <TouchableOpacity style={styles.tool} onPress={() => { setMicOn((v) => !v); signaling.send({ type: micOn ? 'mic-paused' : 'mic-resumed' }); }}>
          <Text style={styles.toolIcon}>{micOn ? '🎤' : '🔇'}</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.tool} onPress={() => setCamOn((v) => !v)}>
          <Text style={styles.toolIcon}>{camOn ? '📷' : '📵'}</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.tool} onPress={() => setShowChat((v) => !v)}>
          <Text style={styles.toolIcon}>💬</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.tool} onPress={() => Alert.alert('录制', '会议录制将在真机阶段接入（需媒体轨道）')}>
          <Text style={styles.toolIcon}>⏺</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  stage: { margin: 14, borderRadius: 14, height: 180, alignItems: 'center', justifyContent: 'center' },
  members: { paddingHorizontal: 12, maxHeight: 74 },
  member: { alignItems: 'center', marginHorizontal: 8, width: 50 },
  memberName: { fontSize: 10, marginTop: 4 },
  chatPanel: { flex: 1, marginTop: 8, borderTopWidth: StyleSheet.hairlineWidth },
  msgList: { flex: 1, padding: 8 },
  msgRow: { marginVertical: 3 },
  msg: { paddingHorizontal: 11, paddingVertical: 7, borderRadius: 12, fontSize: 14, maxWidth: '80%' },
  chatInputRow: { flexDirection: 'row', alignItems: 'center', padding: 8, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: '#eee' },
  chatInput: { flex: 1, borderRadius: 18, paddingHorizontal: 12, paddingVertical: 9, fontSize: 14 },
  tools: { flexDirection: 'row', justifyContent: 'space-around', paddingVertical: 12, borderTopWidth: StyleSheet.hairlineWidth },
  tool: { padding: 8 },
  toolIcon: { fontSize: 24 },
});
