/**
 * 通话浮层 —— 来电弹窗 / 呼叫中 / 通话中 UI。
 * 本阶段接通话信令闭环（incoming/calling/accepted/ended）；音视频媒体层在真机阶段接入。
 */
import React, { useEffect, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, Modal, ActivityIndicator } from 'react-native';
import { signaling } from '../../services/signaling';
import { useStore } from '../../store';
import { LocalUser } from '../../storage';
import { ThemeTokens } from '../../components/ui';

type CallState =
  | { phase: 'idle' }
  | { phase: 'incoming'; from: any; video: boolean; callId: string }
  | { phase: 'calling'; to: any; video: boolean; callId: string }
  | { phase: 'in-call'; peer: any; video: boolean; callId: string };

export default function CallOverlay({ t, user }: { t: ThemeTokens; user: LocalUser }) {
  const event = useStore((s) => s.event);
  const [call, setCall] = useState<CallState>({ phase: 'idle' });

  useEffect(() => {
    if (!event) return;
    const p = event.payload || {};
    switch (event.type) {
      case 'call:incoming':
        setCall({ phase: 'incoming', from: { id: p.fromUserId, name: p.from }, video: !!p.video, callId: p.callId });
        break;
      case 'call:calling':
        setCall({ phase: 'calling', to: { id: p.toUserId, name: p.to }, video: false, callId: p.callId });
        break;
      case 'call:accepted':
        setCall((c) => (c.phase === 'calling' ? { phase: 'in-call', peer: c.to, video: c.video, callId: p.callId || c.callId } : c));
        break;
      case 'call:ended':
        setCall({ phase: 'idle' });
        signaling.setInCall(false);
        break;
      default:
        break;
    }
  }, [event?.nonce]);

  const accept = () => {
    if (call.phase !== 'incoming') return;
    signaling.send({ type: 'accept', to: call.from.id, callId: call.callId });
    signaling.setInCall(true);
    setCall({ phase: 'in-call', peer: call.from, video: call.video, callId: call.callId });
  };

  const reject = () => {
    if (call.phase !== 'incoming') return;
    signaling.send({ type: 'reject', to: call.from.id, reason: 'decline', callId: call.callId });
    setCall({ phase: 'idle' });
  };

  const hangup = () => {
    if (call.phase === 'idle') return;
    const target = call.phase === 'incoming' ? call.from : call.phase === 'calling' ? call.to : call.peer;
    signaling.send({ type: 'hangup', to: target?.id, reason: 'hangup', callId: call.callId });
    setCall({ phase: 'idle' });
    signaling.setInCall(false);
  };

  if (call.phase === 'idle') return null;

  return (
    <Modal visible transparent animationType="fade">
      <View style={styles.overlay}>
        <View style={[styles.card, { backgroundColor: t.surface }]}>
          {call.phase === 'incoming' ? (
            <>
              <Text style={[styles.title, { color: t.text }]}>{call.from.name || `用户 ${call.from.id}`}</Text>
              <Text style={[styles.sub, { color: t.textSub }]}>邀请你进行{call.video ? '视频' : '语音'}通话…</Text>
              <View style={styles.actions}>
                <TouchableOpacity style={[styles.btn, { backgroundColor: '#ef4444' }]} onPress={reject}>
                  <Text style={styles.btnText}>拒接</Text>
                </TouchableOpacity>
                <TouchableOpacity style={[styles.btn, { backgroundColor: '#22c55e' }]} onPress={accept}>
                  <Text style={styles.btnText}>接听</Text>
                </TouchableOpacity>
              </View>
            </>
          ) : call.phase === 'calling' ? (
            <>
              <Text style={[styles.title, { color: t.text }]}>正在呼叫 {call.to.name || call.to.id}</Text>
              <ActivityIndicator color={t.primary} style={{ marginVertical: 16 }} />
              <Text style={[styles.sub, { color: t.textSub }]}>等待对方接听…</Text>
              <TouchableOpacity style={[styles.btn, { backgroundColor: '#ef4444', marginTop: 20 }]} onPress={hangup}>
                <Text style={styles.btnText}>取消</Text>
              </TouchableOpacity>
            </>
          ) : (
            <>
              <Text style={[styles.title, { color: t.text }]}>通话中</Text>
              <Text style={[styles.sub, { color: t.textSub }]}>{call.peer.name || call.peer.id} · {call.video ? '视频' : '语音'}</Text>
              <Text style={{ color: t.textSub, fontSize: 12, marginTop: 10, textAlign: 'center' }}>音视频画面将在真机阶段接入</Text>
              <TouchableOpacity style={[styles.btn, { backgroundColor: '#ef4444', marginTop: 24 }]} onPress={hangup}>
                <Text style={styles.btnText}>挂断</Text>
              </TouchableOpacity>
            </>
          )}
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', alignItems: 'center', justifyContent: 'center', padding: 30 },
  card: { width: '100%', borderRadius: 18, padding: 28, alignItems: 'center' },
  title: { fontSize: 22, fontWeight: '700' },
  sub: { fontSize: 14, marginTop: 8 },
  actions: { flexDirection: 'row', gap: 30, marginTop: 30 },
  btn: { borderRadius: 30, paddingVertical: 14, paddingHorizontal: 34 },
  btnText: { color: '#fff', fontSize: 16, fontWeight: '600' },
});
