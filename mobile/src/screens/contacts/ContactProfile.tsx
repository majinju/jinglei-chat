/**
 * 联系人资料页 —— 备注/资料（friend-profile/remark）+ 发起聊天/语音/视频。
 * 发起聊天通过设备事件通知 MainScreen 跳到聊天页（跨 Tab 协调）。
 */
import React, { useEffect, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, DeviceEventEmitter, Alert } from 'react-native';
import { signaling } from '../../services/signaling';
import { useStore, PeerUser } from '../../store';
import { store } from '../../store';
import { LocalUser } from '../../storage';
import { ThemeTokens, Avatar, PageHeader, Field, PrimaryButton } from '../../components/ui';

export const OPEN_CHAT_EVENT = 'jinglei.open-chat';
export const START_CALL_EVENT = 'jinglei.start-call';

export default function ContactProfile({ t, user, peer, onBack }: {
  t: ThemeTokens; user: LocalUser; peer: PeerUser; onBack: () => void;
}) {
  const event = useStore((s) => s.event);
  const [remark, setRemark] = useState('');
  const [note, setNote] = useState('');
  const [detail, setDetail] = useState<PeerUser>(peer);

  useEffect(() => { signaling.send({ type: 'friend-profile', peerId: peer.id }); }, [peer.id]);
  useEffect(() => {
    if (event?.type === 'friend-profile-result' && event.payload?.peerId === peer.id) {
      const p = event.payload.profile || {};
      setDetail((d) => ({ ...d, ...p }));
      setRemark(p.remark || '');
      setNote(p.note || '');
    }
    if (event?.type === 'friend-remark-result') {
      Alert.alert(event.payload?.ok ? '成功' : '失败', event.payload?.ok ? '备注已保存' : (event.payload?.error || '请稍后重试'));
    }
  }, [event?.nonce]);

  const openChat = () => {
    DeviceEventEmitter.emit(OPEN_CHAT_EVENT, {
      id: `dm:${Math.min(user.id, peer.id)}:${Math.max(user.id, peer.id)}`,
      type: 'dm',
      peer: { ...detail, name: remark || detail.name },
      unread: 0,
    });
    onBack();
  };

  return (
    <View style={[styles.root, { backgroundColor: t.bg }]}>
      <PageHeader t={t} title="联系人资料" onBack={onBack} />
      <View style={styles.body}>
        <View style={[styles.card, { backgroundColor: t.surface }]}>
          <Avatar name={detail.name} uri={detail.avatarUrl} size={64} t={t} />
          <Text style={[styles.name, { color: t.text }]}>{remark || detail.name}</Text>
          <Text style={[styles.sub, { color: t.textSub }]}>手机号：{detail.phone || '未公开'}</Text>
          <Text style={[styles.sub, { color: t.textSub }]}>邮箱：{detail.email || '未公开'}</Text>
          <Text style={[styles.sub, { color: t.textSub }]}>UID：{detail.id}</Text>
        </View>

        <View style={[styles.card, { backgroundColor: t.surface }]}>
          <Field label="备注名" value={remark} onChangeText={setRemark} placeholder="给对方设置备注" t={t} />
          <Field label="备注说明" value={note} onChangeText={setNote} placeholder="备注信息（选填）" t={t} />
          <PrimaryButton title="保存备注" t={t} onPress={() => signaling.send({ type: 'friend-remark', peerId: peer.id, remark, note })} />
        </View>

        <View style={styles.actions}>
          <TouchableOpacity style={[styles.action, { backgroundColor: t.primary }]} onPress={openChat}>
            <Text style={styles.actionText}>💬 发消息</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.action, { backgroundColor: t.surface, borderColor: t.border }]} onPress={() => DeviceEventEmitter.emit(START_CALL_EVENT, { userId: peer.id, video: false })}>
            <Text style={[styles.actionText, { color: t.text }]}>📞 语音</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.action, { backgroundColor: t.surface, borderColor: t.border }]} onPress={() => DeviceEventEmitter.emit(START_CALL_EVENT, { userId: peer.id, video: true })}>
            <Text style={[styles.actionText, { color: t.text }]}>📹 视频</Text>
          </TouchableOpacity>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  body: { padding: 14 },
  card: { borderRadius: 12, padding: 18, marginBottom: 14, alignItems: 'center' },
  name: { fontSize: 18, fontWeight: '700', marginTop: 10 },
  sub: { fontSize: 13, marginTop: 4 },
  actions: { gap: 10 },
  action: { borderRadius: 10, paddingVertical: 14, alignItems: 'center', borderWidth: StyleSheet.hairlineWidth },
  actionText: { color: '#fff', fontSize: 15, fontWeight: '600' },
});
