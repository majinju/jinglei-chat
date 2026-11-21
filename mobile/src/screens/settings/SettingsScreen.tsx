/**
 * 设置页 —— 个人资料（头像/姓名/手机/邮箱+验证码）、主题、通知、录音录像记录、关于、退出登录。
 * 对齐 Web 端 settings.js 的 profile/system/records/about 四个分区。
 */
import React, { useEffect, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, ScrollView, Alert, ActivityIndicator, DeviceEventEmitter, Modal,
} from 'react-native';
import { authService } from '../../services/auth';
import { meetingService } from '../../services/meetings';
import { api, uploadBinary, readFileAsArrayBuffer } from '../../api/client';
import { config } from '../../config';
import { storage, LocalUser } from '../../storage';
import { THEMES } from '../../theme';
import { ThemeTokens, Avatar, PageHeader, Field, PrimaryButton, ConfirmDialog, THEME_CHANGED } from '../../components/ui';
import { pickAvatar } from '../../services/media';
import { CallRecord } from '../../store';

type Pane = 'profile' | 'system' | 'records' | 'about';
const PANES: Array<{ key: Pane; label: string }> = [
  { key: 'profile', label: '个人资料' }, { key: 'system', label: '系统设置' },
  { key: 'records', label: '录音录像' }, { key: 'about', label: '关于' },
];

export default function SettingsScreen({ t, user, onBack, onLogout }: {
  t: ThemeTokens; user: LocalUser; onBack: () => void; onLogout: () => void;
}) {
  const [pane, setPane] = useState<Pane>('profile');
  const [curUser, setCurUser] = useState<LocalUser>(user);
  const [name, setName] = useState(user.name || '');
  const [version, setVersion] = useState('');
  // 修改资料弹窗
  const [editField, setEditField] = useState<'phone' | 'email' | null>(null);
  const [editValue, setEditValue] = useState('');
  const [editCode, setEditCode] = useState('');
  const [devCode, setDevCode] = useState('');
  const [editBusy, setEditBusy] = useState(false);
  const [confirmLogout, setConfirmLogout] = useState(false);
  // 记录
  const [records, setRecords] = useState<CallRecord[]>([]);
  const [recLoading, setRecLoading] = useState(false);
  const [recPage, setRecPage] = useState(1);
  const [recPages, setRecPages] = useState(1);
  const [recQuery, setRecQuery] = useState('');
  const [base, setBase] = useState('');

  useEffect(() => { config.getApiBase().then(setBase); }, []);
  useEffect(() => { api.get<{ version: string }>('/api/config', false).then((c) => setVersion(c.version || '')).catch(() => {}); }, []);

  const refreshUser = async () => {
    const u = await storage.getUser();
    if (u) { setCurUser(u); setName(u.name || ''); }
  };

  const changeAvatar = async () => {
    const media = await pickAvatar();
    if (!media) return;
    try {
      const buf = await readFileAsArrayBuffer(media.uri);
      await uploadBinary('/api/me/avatar', buf);
      await authService.restore();
      await refreshUser();
      Alert.alert('成功', '头像已更新');
    } catch (e: any) { Alert.alert('上传失败', e?.message); }
  };

  const saveName = async () => {
    if (!name.trim()) { Alert.alert('提示', '名字不能为空'); return; }
    try { await authService.updateProfile({ name: name.trim() }); await refreshUser(); Alert.alert('成功', '昵称已保存'); }
    catch (e: any) { Alert.alert('保存失败', e?.message); }
  };

  const openEdit = (field: 'phone' | 'email') => {
    setEditField(field);
    setEditValue(field === 'phone' ? (curUser.phone || '') : (curUser.email || ''));
    setEditCode(''); setDevCode('');
  };

  const sendCode = async () => {
    setEditBusy(true);
    try {
      const r = await authService.sendProfileCode();
      if (r?.devCode) setDevCode(r.devCode);
      Alert.alert('已发送', `验证码已发到当前绑定邮箱${r?.devCode ? `\n演示码：${r.devCode}` : ''}`);
    } catch (e: any) { Alert.alert('发送失败', e?.message); }
    finally { setEditBusy(false); }
  };

  const saveEdit = async () => {
    setEditBusy(true);
    try {
      const patch = editField === 'phone' ? { phone: editValue.trim(), code: editCode.trim() } : { email: editValue.trim(), code: editCode.trim() };
      await authService.updateProfile(patch);
      await refreshUser();
      setEditField(null);
      Alert.alert('成功', '资料已更新');
    } catch (e: any) { Alert.alert('保存失败', e?.message); }
    finally { setEditBusy(false); }
  };

  const loadRecords = async (p = 1) => {
    setRecLoading(true);
    try {
      const r = await meetingService.records({ q: recQuery, page: p, pageSize: 10 });
      setRecords(r.records || []); setRecPage(r.page); setRecPages(r.pages || 1);
    } catch (e: any) { Alert.alert('加载失败', e?.message); }
    finally { setRecLoading(false); }
  };
  useEffect(() => { if (pane === 'records') loadRecords(1); }, [pane]);

  const deleteRecord = (id: number) => {
    Alert.alert('删除录音', '确定删除这条记录吗？', [
      { text: '取消', style: 'cancel' },
      { text: '删除', style: 'destructive', onPress: async () => {
        try { await meetingService.deleteRecord(id); await loadRecords(recPage); }
        catch (e: any) { Alert.alert('删除失败', e?.message); }
      } },
    ]);
  };

  const doLogout = async () => {
    await authService.logout();
    setConfirmLogout(false);
    onLogout();
  };

  return (
    <View style={[styles.root, { backgroundColor: t.bg }]}>
      <PageHeader t={t} title="设置" onBack={onBack} />
      <View style={[styles.paneTabs, { backgroundColor: t.surface, borderBottomColor: t.border }]}>
        {PANES.map((p) => (
          <TouchableOpacity key={p.key} style={[styles.paneTab, pane === p.key && { borderBottomColor: t.primary }]} onPress={() => setPane(p.key)}>
            <Text style={[styles.paneTabText, { color: pane === p.key ? t.primary : t.textSub }]}>{p.label}</Text>
          </TouchableOpacity>
        ))}
      </View>

      <ScrollView contentContainerStyle={styles.body}>
        {pane === 'profile' && (
          <View>
            <TouchableOpacity style={[styles.avatarCard, { backgroundColor: t.surface }]} onPress={changeAvatar}>
              <Avatar name={curUser.name} uri={curUser.avatarUrl} size={64} t={t} />
              <Text style={{ color: t.primary, marginTop: 8, fontSize: 13 }}>点击更换头像</Text>
            </TouchableOpacity>
            <View style={[styles.card, { backgroundColor: t.surface }]}>
              <Field label="昵称" value={name} onChangeText={setName} t={t} />
              <PrimaryButton title="保存昵称" t={t} onPress={saveName} />
              <TouchableOpacity style={styles.row} onPress={() => openEdit('phone')}>
                <Text style={[styles.rowLabel, { color: t.textSub }]}>手机号</Text>
                <Text style={{ color: t.text }}>{curUser.phone || '未设置'}</Text>
                <Text style={{ color: t.primary }}>修改</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.row} onPress={() => openEdit('email')}>
                <Text style={[styles.rowLabel, { color: t.textSub }]}>邮箱</Text>
                <Text style={{ color: t.text }}>{curUser.email || '未设置'}</Text>
                <Text style={{ color: t.primary }}>修改</Text>
              </TouchableOpacity>
            </View>
          </View>
        )}

        {pane === 'system' && (
          <View>
            <View style={[styles.card, { backgroundColor: t.surface }]}>
              <Text style={[styles.sectionTitle, { color: t.text }]}>主题</Text>
              <View style={styles.themeRow}>
                {THEMES.map((th) => (
                  <TouchableOpacity key={th.id} style={styles.themeItem} onPress={() => DeviceEventEmitter.emit(THEME_CHANGED, th.id)}>
                    <View style={[styles.themeSwatch, { backgroundColor: th.primary, borderWidth: t.id === th.id ? 3 : 0, borderColor: t.text }]} />
                    <Text style={{ color: t.textSub, fontSize: 11, marginTop: 4 }}>{th.name}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            </View>
            <View style={[styles.card, { backgroundColor: t.surface }]}>
              <TouchableOpacity style={styles.row} onPress={() => Alert.alert('消息通知', '移动端通知权限由系统设置管理')}>
                <Text style={[styles.rowLabel, { color: t.text }]}>消息通知</Text>
                <Text style={{ color: t.textSub }}>系统管理 ›</Text>
              </TouchableOpacity>
            </View>
            <TouchableOpacity style={[styles.logoutBtn, { backgroundColor: '#ef4444' }]} onPress={() => setConfirmLogout(true)}>
              <Text style={{ color: '#fff', fontSize: 15, fontWeight: '600' }}>退出登录</Text>
            </TouchableOpacity>
          </View>
        )}

        {pane === 'records' && (
          <View>
            <View style={[styles.card, { backgroundColor: t.surface, flexDirection: 'row', alignItems: 'center' }]}>
              <Field value={recQuery} onChangeText={setRecQuery} placeholder="搜索录音/会议号" t={t} />
              <TouchableOpacity onPress={() => loadRecords(1)} style={{ marginLeft: 8 }}><Text style={{ color: t.primary }}>搜索</Text></TouchableOpacity>
            </View>
            {recLoading ? <ActivityIndicator color={t.primary} /> : null}
            {!recLoading && records.length === 0 ? <Text style={{ color: t.textSub, textAlign: 'center', padding: 30 }}>暂无录音录像</Text> : null}
            {records.map((r) => (
              <View key={r.id} style={[styles.recordRow, { backgroundColor: t.surface, borderColor: t.border }]}>
                <Text style={{ color: t.text, fontWeight: '600' }}>{r.scope === 'meeting' ? `会议 ${r.roomId}` : `与 ${r.peerName || r.peerId}`}</Text>
                <Text style={{ color: t.textSub, fontSize: 12, marginTop: 2 }}>{r.kind} · {Math.round(r.durationSec)}秒 · {new Date(r.startedAt).toLocaleString('zh-CN')}</Text>
                {r.hasFile && (
                  <View style={{ flexDirection: 'row', gap: 16, marginTop: 8 }}>
                    <TouchableOpacity><Text style={{ color: t.primary, fontSize: 13 }}>播放</Text></TouchableOpacity>
                    <TouchableOpacity><Text style={{ color: t.primary, fontSize: 13 }}>下载</Text></TouchableOpacity>
                    <TouchableOpacity onPress={() => deleteRecord(r.id)}><Text style={{ color: '#ef4444', fontSize: 13 }}>删除</Text></TouchableOpacity>
                  </View>
                )}
              </View>
            ))}
            {recPages > 1 && (
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', padding: 12 }}>
                <TouchableOpacity disabled={recPage <= 1} onPress={() => loadRecords(recPage - 1)}><Text style={{ color: recPage <= 1 ? t.textSub : t.primary }}>上一页</Text></TouchableOpacity>
                <Text style={{ color: t.textSub }}>{recPage}/{recPages}</Text>
                <TouchableOpacity disabled={recPage >= recPages} onPress={() => loadRecords(recPage + 1)}><Text style={{ color: recPage >= recPages ? t.textSub : t.primary }}>下一页</Text></TouchableOpacity>
              </View>
            )}
          </View>
        )}

        {pane === 'about' && (
          <View style={[styles.avatarCard, { backgroundColor: t.surface }]}>
            <Text style={{ color: t.text, fontSize: 20, fontWeight: '700' }}>静雷聊天</Text>
            <Text style={{ color: t.textSub, marginTop: 8 }}>版本 {version || '0.2.0'}</Text>
            <Text style={{ color: t.textSub, marginTop: 4, fontSize: 12 }}>安全 · 实时 · 自由沟通</Text>
          </View>
        )}
      </ScrollView>

      {/* 改资料弹窗 */}
      <Modal visible={editField != null} transparent animationType="fade" onRequestClose={() => setEditField(null)}>
        <View style={styles.overlay}>
          <View style={[styles.dialog, { backgroundColor: t.surface }]}>
            <Text style={[styles.dialogTitle, { color: t.text }]}>修改{editField === 'phone' ? '手机号' : '邮箱'}</Text>
            <Field label="新值" value={editValue} onChangeText={setEditValue} t={t} keyboardType={editField === 'phone' ? 'phone-pad' : 'email-address'} />
            <View style={{ flexDirection: 'row', alignItems: 'flex-end', gap: 8 }}>
              <View style={{ flex: 1 }}><Field label="邮箱验证码" value={editCode} onChangeText={setEditCode} t={t} keyboardType="numeric" /></View>
              <TouchableOpacity style={[styles.codeBtn, { backgroundColor: t.primary }]} onPress={sendCode} disabled={editBusy}><Text style={{ color: '#fff', fontSize: 13 }}>获取</Text></TouchableOpacity>
            </View>
            {devCode ? <Text style={{ color: '#b45309', fontSize: 12, marginBottom: 8 }}>演示码：{devCode}</Text> : null}
            <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: 10, marginTop: 8 }}>
              <TouchableOpacity onPress={() => setEditField(null)}><Text style={{ color: t.textSub }}>取消</Text></TouchableOpacity>
              <TouchableOpacity onPress={saveEdit} disabled={editBusy}><Text style={{ color: t.primary, fontWeight: '600' }}>保存</Text></TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
      <ConfirmDialog visible={confirmLogout} title="退出登录" message="确定要退出当前账号吗？" onConfirm={doLogout} onCancel={() => setConfirmLogout(false)} t={t} />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  paneTabs: { flexDirection: 'row', borderBottomWidth: StyleSheet.hairlineWidth },
  paneTab: { flex: 1, paddingVertical: 11, alignItems: 'center', borderBottomWidth: 2, borderBottomColor: 'transparent' },
  paneTabText: { fontSize: 12 },
  body: { padding: 14 },
  card: { borderRadius: 12, padding: 16, marginBottom: 14 },
  avatarCard: { borderRadius: 12, padding: 20, marginBottom: 14, alignItems: 'center' },
  sectionTitle: { fontSize: 15, fontWeight: '600', alignSelf: 'flex-start', marginBottom: 12 },
  row: { flexDirection: 'row', alignItems: 'center', paddingVertical: 12, width: '100%', borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: '#eee' },
  rowLabel: { flex: 1, fontSize: 14 },
  themeRow: { flexDirection: 'row', justifyContent: 'space-around', width: '100%' },
  themeItem: { alignItems: 'center' },
  themeSwatch: { width: 40, height: 40, borderRadius: 20 },
  logoutBtn: { borderRadius: 10, paddingVertical: 14, alignItems: 'center', marginTop: 6 },
  recordRow: { borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, padding: 12, marginBottom: 10 },
  overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', alignItems: 'center', justifyContent: 'center', padding: 24 },
  dialog: { width: '100%', borderRadius: 14, padding: 20 },
  dialogTitle: { fontSize: 17, fontWeight: '700', marginBottom: 12 },
  codeBtn: { borderRadius: 9, paddingHorizontal: 14, paddingVertical: 12, marginBottom: 12 },
});
