/**
 * 会议标签 —— 发起/加入/预定/我的；支持 Mesh / SFU 模式选择，
 * 预定时间使用 Android 原生日期时间选择器（@react-native-community/datetimepicker）。
 */
import React, { useEffect, useState, useCallback } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, ActivityIndicator, Alert, ScrollView,
} from 'react-native';
import DateTimePicker, { DateTimePickerEvent } from '@react-native-community/datetimepicker';
import { Network, Server, CalendarDays } from 'lucide-react-native';
import { signaling } from '../../services/signaling';
import { meetingService, MeetingPage } from '../../services/meetings';
import { MeetingItem } from '../../store';
import { LocalUser } from '../../storage';
import { ThemeTokens, PrimaryButton, Field, EmptyState } from '../../components/ui';
import type { MeetingMode } from '../../services/meetingMedia';
import MeetingRoom from './MeetingRoom';

type SubTab = 'start' | 'join' | 'sched' | 'mine';
const SUBTABS: Array<{ key: SubTab; label: string }> = [
  { key: 'start', label: '发起会议' }, { key: 'join', label: '加入会议' },
  { key: 'sched', label: '预定会议' }, { key: 'mine', label: '我的会议' },
];

function statusLabel(s: string): string {
  return s === 'live' ? '进行中' : s === 'scheduled' ? '预定中' : '已结束';
}
function statusColor(s: string): string {
  return s === 'live' ? '#059669' : s === 'scheduled' ? '#0891B2' : '#9ca3af';
}
function formatTime(ts?: number | null): string {
  if (!ts) return '请选择时间';
  return new Date(ts).toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

export default function MeetingTab({ t, user }: { t: ThemeTokens; user: LocalUser }) {
  const [sub, setSub] = useState<SubTab>('start');
  const [inRoom, setInRoom] = useState<{ roomId: string; name: string; mode: MeetingMode; video: boolean } | null>(null);
  const [mode, setMode] = useState<MeetingMode>('mesh');

  // 发起
  const [topic, setTopic] = useState('');
  const [password, setPassword] = useState('');
  const [camOn, setCamOn] = useState(true);
  // 加入
  const [roomInput, setRoomInput] = useState('');
  const [joinName, setJoinName] = useState(user.name || '');
  const [joinPwd, setJoinPwd] = useState('');
  const [joinCamOn, setJoinCamOn] = useState(true);
  // 预定
  const [sTopic, setSTopic] = useState('');
  const [sStart, setSStart] = useState<number | null>(null);
  const [sEnd, setSEnd] = useState<number | null>(null);
  const [sPwd, setSPwd] = useState('');
  const [datePicker, setDatePicker] = useState<{ field: 'start' | 'end'; value: Date } | null>(null);
  // 我的会议
  const [page, setPage] = useState(1);
  const [meetingPage, setMeetingPage] = useState<MeetingPage | null>(null);
  const [loading, setLoading] = useState(false);

  const loadMine = useCallback(async (p = 1) => {
    setLoading(true);
    try { setMeetingPage(await meetingService.list(p, 10)); setPage(p); }
    catch (e: any) { Alert.alert('加载失败', e?.message || '请稍后重试'); }
    finally { setLoading(false); }
  }, []);

  useEffect(() => { if (sub === 'mine') loadMine(1); }, [sub, loadMine]);

  const startMeeting = async () => {
    setLoading(true);
    try {
      const { meeting } = await meetingService.create({ topic: topic.trim() || undefined, password: password.trim() || undefined });
      signaling.send({ type: 'meeting-start', roomId: meeting.roomId });
      setInRoom({ roomId: meeting.roomId, name: joinName || user.name || '', mode, video: camOn });
    } catch (e: any) { Alert.alert('发起失败', e?.message || '请稍后重试'); }
    finally { setLoading(false); }
  };

  const joinMeeting = async () => {
    const room = roomInput.trim().toUpperCase();
    if (!room) { Alert.alert('提示', '请输入会议号'); return; }
    setLoading(true);
    try {
      // meeting-check：带密码校验；失败（房间不存在）则降级放行（服务端会自动建）
      try {
        const res = await signaling.request<any>({ type: 'meeting-check', roomId: room, password: joinPwd }, 'meeting-check-result', 6000);
        if (res && res.ok === false) {
          Alert.alert('无法加入', res.reason || '会议密码错误或会议已结束');
          return;
        }
      } catch { /* 无回包时降级放行 */ }
      signaling.send({ type: 'meeting-start', roomId: room });
      setInRoom({ roomId: room, name: joinName || user.name || '', mode, video: joinCamOn });
    } finally { setLoading(false); }
  };

  const schedule = async () => {
    if (!sTopic.trim()) { Alert.alert('提示', '请输入会议主题'); return; }
    if (sStart && sEnd && sEnd <= sStart) { Alert.alert('提示', '结束时间需晚于开始时间'); return; }
    setLoading(true);
    try {
      await meetingService.create({
        topic: sTopic.trim(),
        password: sPwd.trim() || undefined,
        scheduledStart: sStart ?? undefined,
        scheduledEnd: sEnd ?? undefined,
      });
      Alert.alert('成功', '会议已预定');
      setSTopic(''); setSStart(null); setSEnd(null); setSPwd('');
      setSub('mine'); loadMine(1);
    } catch (e: any) { Alert.alert('预定失败', e?.message || '请稍后重试'); }
    finally { setLoading(false); }
  };

  const onDateChange = (event: DateTimePickerEvent, selected?: Date) => {
    if (event.type === 'dismissed' || !selected) { setDatePicker(null); return; }
    if (event.type !== 'set') return;
    if (datePicker?.field === 'start') setSStart(selected.getTime());
    else setSEnd(selected.getTime());
    setDatePicker(null);
  };

  const modeSelector = (
    <View style={styles.modeBlock}>
      <Text style={[styles.fieldLabel, { color: t.textSub }]}>会议模式</Text>
      <View style={styles.modeRow}>
        <TouchableOpacity
          style={[styles.modeChip, mode === 'mesh' && { backgroundColor: '#0891B2', borderColor: '#0891B2' }]}
          onPress={() => setMode('mesh')}
        >
          <Network size={16} color={mode === 'mesh' ? '#fff' : '#0891B2'} strokeWidth={2} />
          <Text style={[styles.modeText, mode === 'mesh' && styles.modeTextActive]}>Mesh</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.modeChip, mode === 'sfu' && { backgroundColor: '#059669', borderColor: '#059669' }]}
          onPress={() => setMode('sfu')}
        >
          <Server size={16} color={mode === 'sfu' ? '#fff' : '#059669'} strokeWidth={2} />
          <Text style={[styles.modeText, mode === 'sfu' && styles.modeTextActive]}>SFU</Text>
        </TouchableOpacity>
      </View>
      <Text style={[styles.modeHint, { color: t.textSub }]}>
        {mode === 'mesh'
          ? '成员之间端到端直连，适合 2-4 人的小型会议'
          : '由媒体服务器转发，适合多人会议（需服务端启用 mediasoup）'}
      </Text>
    </View>
  );

  if (inRoom) {
    return (
      <MeetingRoom
        t={t}
        user={user}
        roomId={inRoom.roomId}
        displayName={inRoom.name}
        mode={inRoom.mode}
        videoEnabled={inRoom.video}
        onLeave={() => setInRoom(null)}
      />
    );
  }

  return (
    <View style={[styles.root, { backgroundColor: t.bg }]}>
      <View style={[styles.header, { backgroundColor: t.surface, borderBottomColor: t.border }]}>
        <Text style={[styles.title, { color: t.text }]}>会议</Text>
      </View>
      <View style={[styles.subtabs, { backgroundColor: t.surface, borderBottomColor: t.border }]}>
        {SUBTABS.map((s) => (
          <TouchableOpacity key={s.key} style={[styles.subtab, sub === s.key && { borderBottomColor: '#0891B2' }]} onPress={() => setSub(s.key)}>
            <Text style={[styles.subtabText, { color: sub === s.key ? '#0891B2' : t.textSub }]}>{s.label}</Text>
          </TouchableOpacity>
        ))}
      </View>

      <ScrollView contentContainerStyle={styles.body}>
        {sub === 'start' && (
          <View style={[styles.card, { backgroundColor: t.surface }]}>
            <Field label="会议主题" value={topic} onChangeText={setTopic} placeholder="例如：项目周会" t={t} />
            <Field label="会议密码（选填）" value={password} onChangeText={setPassword} placeholder="留空则无密码" secure t={t} />
            {modeSelector}
            <TouchableOpacity style={styles.switchRow} onPress={() => setCamOn((v) => !v)}>
              <Text style={{ color: t.text }}>入会开启摄像头</Text>
              <Text style={{ color: '#0891B2', fontWeight: '600' }}>{camOn ? '开' : '关'}</Text>
            </TouchableOpacity>
            <PrimaryButton title={loading ? '处理中…' : '发起会议'} onPress={startMeeting} loading={loading} t={t} />
          </View>
        )}

        {sub === 'join' && (
          <View style={[styles.card, { backgroundColor: t.surface }]}>
            <Field label="会议号" value={roomInput} onChangeText={(v) => setRoomInput(v.toUpperCase())} placeholder="输入会议号" t={t} />
            <Field label="会议密码（选填）" value={joinPwd} onChangeText={setJoinPwd} placeholder="如有密码请填写" secure t={t} />
            <Field label="我的昵称" value={joinName} onChangeText={setJoinName} placeholder="会议中显示的名字" t={t} />
            {modeSelector}
            <TouchableOpacity style={styles.switchRow} onPress={() => setJoinCamOn((v) => !v)}>
              <Text style={{ color: t.text }}>入会开启摄像头</Text>
              <Text style={{ color: '#0891B2', fontWeight: '600' }}>{joinCamOn ? '开' : '关'}</Text>
            </TouchableOpacity>
            <PrimaryButton title={loading ? '处理中…' : '加入会议'} onPress={joinMeeting} loading={loading} t={t} />
          </View>
        )}

        {sub === 'sched' && (
          <View style={[styles.card, { backgroundColor: t.surface }]}>
            <Field label="会议主题" value={sTopic} onChangeText={setSTopic} placeholder="会议主题" t={t} />
            <TouchableOpacity style={styles.dateRow} onPress={() => setDatePicker({ field: 'start', value: sStart ? new Date(sStart) : new Date() })}>
              <CalendarDays size={18} color="#0891B2" strokeWidth={2} />
              <Text style={[styles.dateText, { color: sStart ? t.text : t.textSub }]}>开始：{formatTime(sStart)}</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.dateRow} onPress={() => setDatePicker({ field: 'end', value: sEnd ? new Date(sEnd) : new Date(Date.now() + 3600000) })}>
              <CalendarDays size={18} color="#0891B2" strokeWidth={2} />
              <Text style={[styles.dateText, { color: sEnd ? t.text : t.textSub }]}>结束：{formatTime(sEnd)}</Text>
            </TouchableOpacity>
            <Field label="会议密码（选填）" value={sPwd} onChangeText={setSPwd} placeholder="留空则无密码" secure t={t} />
            <PrimaryButton title={loading ? '处理中…' : '预定'} onPress={schedule} loading={loading} t={t} />
          </View>
        )}

        {sub === 'mine' && (
          <View>
            {loading && !meetingPage ? <ActivityIndicator color="#0891B2" /> : null}
            {meetingPage && meetingPage.meetings.length === 0 ? <EmptyState text="暂无会议" t={t} /> : null}
            {meetingPage?.meetings.map((m: MeetingItem) => (
              <TouchableOpacity key={m.id} style={[styles.meetingRow, { backgroundColor: t.surface, borderColor: t.border }]} onPress={() => {
                if (m.status === 'ended') { Alert.alert('提示', '会议已结束'); return; }
                setRoomInput(m.roomId); setSub('join');
              }}>
                <View style={{ flex: 1 }}>
                  <Text style={{ color: t.text, fontWeight: '600' }}>{m.topic || '未命名会议'}</Text>
                  <Text style={{ color: t.textSub, fontSize: 12, marginTop: 3 }}>会议号 {m.roomId} · {m.hostName || '我'}</Text>
                  {(m.recordings?.length || 0) > 0 ? (
                    <Text style={{ color: '#0891B2', fontSize: 12, marginTop: 3 }}>{m.recordings?.length} 个录音/录像</Text>
                  ) : null}
                </View>
                <Text style={{ color: statusColor(m.status), fontSize: 13, fontWeight: '600' }}>{statusLabel(m.status)}</Text>
              </TouchableOpacity>
            ))}
            {meetingPage && meetingPage.pages > 1 && (
              <View style={styles.pager}>
                <TouchableOpacity disabled={page <= 1} onPress={() => loadMine(page - 1)} style={styles.pagerBtn}>
                  <Text style={{ color: page <= 1 ? t.textSub : '#0891B2' }}>上一页</Text>
                </TouchableOpacity>
                <Text style={{ color: t.textSub }}>{page}/{meetingPage.pages}</Text>
                <TouchableOpacity disabled={page >= meetingPage.pages} onPress={() => loadMine(page + 1)} style={styles.pagerBtn}>
                  <Text style={{ color: page >= meetingPage.pages ? t.textSub : '#0891B2' }}>下一页</Text>
                </TouchableOpacity>
              </View>
            )}
          </View>
        )}
      </ScrollView>

      {datePicker ? (
        <DateTimePicker
          value={datePicker.value}
          mode="datetime"
          display="default"
          onChange={onDateChange}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: { height: 50, justifyContent: 'center', paddingHorizontal: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  title: { fontSize: 18, fontWeight: '700' },
  subtabs: { flexDirection: 'row', borderBottomWidth: StyleSheet.hairlineWidth },
  subtab: { flex: 1, paddingVertical: 12, alignItems: 'center', borderBottomWidth: 2, borderBottomColor: 'transparent' },
  subtabText: { fontSize: 13 },
  body: { padding: 14 },
  card: { borderRadius: 12, padding: 16 },
  modeBlock: { marginBottom: 14 },
  fieldLabel: { fontSize: 12, marginBottom: 6 },
  modeRow: { flexDirection: 'row', gap: 10 },
  modeChip: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 14, height: 38, borderRadius: 10, borderWidth: 1, borderColor: '#CBD5E1' },
  modeText: { fontSize: 14, fontWeight: '600', color: '#475569' },
  modeTextActive: { color: '#fff' },
  modeHint: { fontSize: 11, marginTop: 7, lineHeight: 16 },
  switchRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 12 },
  dateRow: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 46, borderRadius: 9, backgroundColor: '#F1F5F9', paddingHorizontal: 12, marginBottom: 12 },
  dateText: { fontSize: 14 },
  meetingRow: { flexDirection: 'row', alignItems: 'center', padding: 14, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, marginBottom: 10 },
  pager: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 12 },
  pagerBtn: { paddingHorizontal: 12, paddingVertical: 6 },
});
