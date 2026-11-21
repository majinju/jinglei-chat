/**
 * 联系人资料页 —— 资料展示 / 备注保存 / 发消息 / 语音 / 视频。
 * OPEN_CHAT_EVENT 由 ChatTab 监听，START_CALL_EVENT 由 MainScreen 监听。
 */
import React, { useEffect, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, DeviceEventEmitter, ActivityIndicator, Alert, ScrollView,
} from 'react-native';
import {
  Mail, MessageCircle, Phone, Smartphone, UserRound, Video,
} from 'lucide-react-native';
import { signaling } from '../../services/signaling';
import { useStore, PeerUser } from '../../store';
import { LocalUser } from '../../storage';
import { ThemeTokens, Avatar, PageHeader, Field, PrimaryButton, Card, SectionTitle } from '../../components/ui';
import { radii } from '../../theme';

export const OPEN_CHAT_EVENT = 'jinglei.open-chat';
export const START_CALL_EVENT = 'jinglei.start-call';

export default function ContactProfile({ t, user, peer, onBack }: {
  t: ThemeTokens; user: LocalUser; peer: PeerUser; onBack: () => void;
}) {
  const event = useStore((s) => s.event);
  const [remark, setRemark] = useState('');
  const [note, setNote] = useState('');
  const [detail, setDetail] = useState<PeerUser>(peer);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => { signaling.send({ type: 'friend-profile', peerId: peer.id }); }, [peer.id]);
  useEffect(() => {
    if (event?.type === 'friend-profile-result' && event.payload?.peerId === peer.id) {
      const p = event.payload.profile || {};
      setDetail((d) => ({ ...d, ...p }));
      setRemark(p.remark || '');
      setNote(p.note || '');
      setLoaded(true);
    }
    if (event?.type === 'friend-remark-result') {
      setSaving(false);
      Alert.alert(event.payload?.ok ? '已保存' : '保存失败',
        event.payload?.ok ? '备注已更新' : (event.payload?.error || '请稍后重试'));
    }
  }, [event?.nonce]);

  const saveRemark = () => {
    setSaving(true);
    signaling.send({ type: 'friend-remark', peerId: peer.id, remark: remark.trim(), note: note.trim() });
    setTimeout(() => setSaving(false), 3000);
  };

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
      <PageHeader t={t} title="联系人资料" icon={UserRound} onBack={onBack} />
      <ScrollView contentContainerStyle={styles.body}>
        <Card t={t} style={styles.profileCard}>
          <Avatar name={detail.name} uri={detail.avatarUrl} size={76} online={(detail as any).online} t={t} />
          <Text style={[styles.name, { color: t.text }]}>{remark || detail.name}</Text>
          <Text style={[styles.uid, { color: t.textSub }]}>UID {detail.id}</Text>
          <View style={styles.infoList}>
            <InfoRow icon={Smartphone} label="手机" value={detail.phone || '未公开'} t={t} />
            <InfoRow icon={Mail} label="邮箱" value={detail.email || '未公开'} t={t} />
          </View>
          {!loaded ? <ActivityIndicator size="small" color={t.primary} style={{ marginTop: 10 }} /> : null}
        </Card>

        <SectionTitle title="备注" t={t} />
        <Card t={t}>
          <Field label="备注名" value={remark} onChangeText={setRemark} placeholder="给对方设置备注" t={t} />
          <Field label="备注说明" value={note} onChangeText={setNote} placeholder="备注信息（选填）" t={t} multiline />
          <PrimaryButton title="保存备注" t={t} onPress={saveRemark} loading={saving} icon={UserRound} />
        </Card>

        <SectionTitle title="快捷操作" t={t} />
        <View style={styles.actions}>
          <TouchableOpacity style={[styles.action, { backgroundColor: t.primary }]} onPress={openChat}>
            <MessageCircle size={19} color="#fff" />
            <Text style={styles.actionText}>发消息</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.action, { backgroundColor: t.surface, borderColor: t.border }]}
            onPress={() => DeviceEventEmitter.emit(START_CALL_EVENT, { userId: peer.id, video: false })}>
            <Phone size={19} color={t.primary} />
            <Text style={[styles.actionText, { color: t.text }]}>语音</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.action, { backgroundColor: t.surface, borderColor: t.border }]}
            onPress={() => DeviceEventEmitter.emit(START_CALL_EVENT, { userId: peer.id, video: true })}>
            <Video size={19} color={t.primary} />
            <Text style={[styles.actionText, { color: t.text }]}>视频</Text>
          </TouchableOpacity>
        </View>
      </ScrollView>
    </View>
  );
}

function InfoRow({ icon: Icon, label, value, t }: {
  icon: React.ComponentType<{ size?: number; color?: string }>; label: string; value: string; t: ThemeTokens;
}) {
  return (
    <View style={styles.infoRow}>
      <Icon size={16} color={t.textSub} />
      <Text style={[styles.infoLabel, { color: t.textSub }]}>{label}</Text>
      <Text style={[styles.infoValue, { color: t.text }]} numberOfLines={1}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  body: { padding: 14, paddingBottom: 32 },
  profileCard: { alignItems: 'center', paddingVertical: 24 },
  name: { fontSize: 19, fontWeight: '700', marginTop: 12 },
  uid: { fontSize: 12, marginTop: 3 },
  infoList: { width: '100%', marginTop: 16, paddingTop: 12, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: 'rgba(0,0,0,0.06)', gap: 10 },
  infoRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  infoLabel: { fontSize: 13, width: 38 },
  infoValue: { flex: 1, fontSize: 13, textAlign: 'right' },
  actions: { flexDirection: 'row', gap: 10 },
  action: { flex: 1, minHeight: 76, borderRadius: radii.lg, borderWidth: StyleSheet.hairlineWidth, alignItems: 'center', justifyContent: 'center', gap: 8 },
  actionText: { color: '#fff', fontSize: 13, fontWeight: '600' },
});
