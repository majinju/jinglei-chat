/**
 * 设置页 —— 个人资料 / 系统设置 / 录音录像 / 关于。
 * 对齐 Web public/settings.js：profile / system / records / about。
 */
import React, { useEffect, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, ScrollView, Alert, ActivityIndicator,
  DeviceEventEmitter, Modal, Switch, Linking,
} from 'react-native';
import {
  Bell, Camera, Check, ChevronLeft, ChevronRight, CircleCheck, Download, Film,
  Info, LogOut, Mic, Palette, Play, ShieldCheck, SlidersHorizontal,
  Trash2, UserRound, Video,
} from 'lucide-react-native';
import type { LucideIcon } from 'lucide-react-native';
import { authService } from '../../services/auth';
import { meetingService } from '../../services/meetings';
import { api, uploadBinary, readFileAsArrayBuffer } from '../../api/client';
import { config } from '../../config';
import { storage, LocalUser } from '../../storage';
import { THEMES } from '../../theme';
import {
  ThemeTokens, Avatar, PageHeader, Field, PrimaryButton, ConfirmDialog,
  THEME_CHANGED, SectionTitle, SearchBar, EmptyState, Card, ListSkeleton,
} from '../../components/ui';
import { pickAvatar } from '../../services/media';
import { downloadAndShare } from '../../services/download';
import { preferences, NotifyPrefs } from '../../services/preferences';
import { CallRecord } from '../../store';
import MediaViewer from '../../components/common/MediaViewer';
import { radii, spacing } from '../../theme';

type Pane = 'profile' | 'system' | 'records' | 'about';
const PANES: Array<{ key: Pane; label: string; icon: LucideIcon }> = [
  { key: 'profile', label: '资料', icon: UserRound },
  { key: 'system', label: '系统', icon: SlidersHorizontal },
  { key: 'records', label: '记录', icon: Film },
  { key: 'about', label: '关于', icon: Info },
];

export default function SettingsScreen({ t, user, onBack, onLogout }: {
  t: ThemeTokens; user: LocalUser; onBack: () => void; onLogout: () => void;
}) {
  const [pane, setPane] = useState<Pane>('profile');
  const [curUser, setCurUser] = useState<LocalUser>(user);
  const [name, setName] = useState(user.name || '');
  const [version, setVersion] = useState('');
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [nameBusy, setNameBusy] = useState(false);
  const [prefs, setPrefs] = useState<NotifyPrefs>({ enabled: true, sound: true, vibrate: true, showPreview: false });
  const [cookie, setCookie] = useState('');
  const [exporting, setExporting] = useState(false);
  const [openingSettings, setOpeningSettings] = useState(false);
  // 改资料弹窗
  const [editField, setEditField] = useState<'phone' | 'email' | null>(null);
  const [editValue, setEditValue] = useState('');
  const [editCode, setEditCode] = useState('');
  const [devCode, setDevCode] = useState('');
  const [editBusy, setEditBusy] = useState(false);
  const [countdown, setCountdown] = useState(0);
  const [confirmLogout, setConfirmLogout] = useState(false);
  // 记录
  const [records, setRecords] = useState<CallRecord[]>([]);
  const [recLoading, setRecLoading] = useState(false);
  const [recPage, setRecPage] = useState(1);
  const [recPages, setRecPages] = useState(1);
  const [recQuery, setRecQuery] = useState('');
  const [base, setBase] = useState('');
  const [playing, setPlaying] = useState<CallRecord | null>(null);
  const [downloadingId, setDownloadingId] = useState<number | null>(null);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  useEffect(() => {
    config.getApiBase().then(setBase);
    api.get<{ version: string }>('/api/config', false).then((c) => setVersion(c.version || '')).catch(() => undefined);
    preferences.load().then(setPrefs);
    storage.getCookie().then((c) => setCookie(c || ''));
  }, []);

  useEffect(() => {
    if (countdown <= 0) return;
    const id = setInterval(() => setCountdown((c) => Math.max(0, c - 1)), 1000);
    return () => clearInterval(id);
  }, [countdown > 0]);

  const refreshUser = async () => {
    const u = await storage.getUser();
    if (u) { setCurUser(u); setName(u.name || ''); }
  };

  const changeAvatar = async () => {
    if (avatarBusy) return;
    const picked = await pickAvatar();
    if (!picked) return;
    setAvatarBusy(true);
    try {
      const buf = await readFileAsArrayBuffer(picked.uri);
      await uploadBinary('/api/me/avatar', buf);
      await authService.restore();
      await refreshUser();
      Alert.alert('成功', '头像已更新');
    } catch (e: any) { Alert.alert('上传失败', e?.message || '请稍后重试'); }
    finally { setAvatarBusy(false); }
  };

  const saveName = async () => {
    if (!name.trim()) { Alert.alert('提示', '名字不能为空'); return; }
    setNameBusy(true);
    try { await authService.updateProfile({ name: name.trim() }); await refreshUser(); Alert.alert('成功', '昵称已保存'); }
    catch (e: any) { Alert.alert('保存失败', e?.message); }
    finally { setNameBusy(false); }
  };

  const openEdit = (field: 'phone' | 'email') => {
    setEditField(field);
    setEditValue(field === 'phone' ? (curUser.phone || '') : (curUser.email || ''));
    setEditCode(''); setDevCode(''); setCountdown(0);
  };

  const sendCode = async () => {
    setEditBusy(true);
    try {
      const r = await authService.sendProfileCode();
      if (r?.devCode) setDevCode(r.devCode);
      setCountdown(60);
      Alert.alert('已发送', `验证码已发到当前绑定邮箱${r?.devCode ? `\n演示码：${r.devCode}` : ''}`);
    } catch (e: any) { Alert.alert('发送失败', e?.message); }
    finally { setEditBusy(false); }
  };

  const saveEdit = async () => {
    setEditBusy(true);
    try {
      const patch = editField === 'phone'
        ? { phone: editValue.trim(), code: editCode.trim() }
        : { email: editValue.trim(), code: editCode.trim() };
      await authService.updateProfile(patch);
      await refreshUser();
      setEditField(null);
      Alert.alert('成功', '资料已更新');
    } catch (e: any) { Alert.alert('保存失败', e?.message); }
    finally { setEditBusy(false); }
  };

  const updatePref = async (key: keyof NotifyPrefs, value: boolean) => {
    const next = { ...prefs, [key]: value };
    setPrefs(next);
    try { await preferences.save(next); }
    catch { Alert.alert('保存失败', '通知偏好未能保存'); }
  };

  const openSystemSettings = async () => {
    if (openingSettings) return;
    setOpeningSettings(true);
    try {
      await Linking.openURL('app-settings:');
    } catch {
      Alert.alert('无法打开', '请到系统设置中手动开启本应用的通知权限');
    } finally { setOpeningSettings(false); }
  };

  const exportChat = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      await downloadAndShare('/api/chat/export', 'chat-export.json', 'application/json');
    } catch (e: any) { Alert.alert('导出失败', e?.message || '请稍后重试'); }
    finally { setExporting(false); }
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

  const downloadRecord = async (r: CallRecord) => {
    if (downloadingId != null) return;
    setDownloadingId(r.id);
    try {
      const fallback = `record_${r.id}_${new Date(r.startedAt).toISOString().slice(0, 19).replace(/[:T]/g, '-')}.webm`;
      await downloadAndShare(`/api/records/${r.id}/download`, fallback);
    } catch (e: any) { Alert.alert('下载失败', e?.message || '请稍后重试'); }
    finally { setDownloadingId(null); }
  };

  const doDelete = async () => {
    if (deletingId == null) return;
    setDeleteBusy(true);
    try { await meetingService.deleteRecord(deletingId); await loadRecords(recPage); }
    catch (e: any) { Alert.alert('删除失败', e?.message); }
    finally { setDeleteBusy(false); setDeletingId(null); }
  };

  const doLogout = async () => {
    await authService.logout();
    setConfirmLogout(false);
    onLogout();
  };

  return (
    <View style={[styles.root, { backgroundColor: t.bg }]}>
      <PageHeader t={t} title="设置" icon={SlidersHorizontal} onBack={onBack} />
      <View style={[styles.paneTabs, { backgroundColor: t.surface, borderBottomColor: t.border }]}>
        {PANES.map((p) => {
          const PaneIcon = p.icon;
          const active = pane === p.key;
          return (
            <TouchableOpacity key={p.key} style={styles.paneTab} onPress={() => setPane(p.key)}
              accessibilityRole="tab" accessibilityState={{ selected: active }}>
              <PaneIcon size={17} color={active ? t.primary : t.textSub} />
              <Text style={[styles.paneTabText, { color: active ? t.primary : t.textSub }]}>{p.label}</Text>
              {active ? <View style={[styles.paneUnderline, { backgroundColor: t.primary }]} /> : null}
            </TouchableOpacity>
          );
        })}
      </View>

      <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
        {pane === 'profile' ? (
          <>
            <TouchableOpacity style={[styles.avatarCard, { backgroundColor: t.surface, borderColor: t.border }]}
              onPress={changeAvatar} disabled={avatarBusy} activeOpacity={0.75}>
              <View style={styles.avatarWrap}>
                <Avatar name={curUser.name} uri={curUser.avatarUrl} size={76} t={t} />
                <View style={[styles.cameraBadge, { backgroundColor: t.primary, borderColor: t.surface }]}>
                  {avatarBusy ? <ActivityIndicator size="small" color="#fff" /> : <Camera size={14} color="#fff" />}
                </View>
              </View>
              <Text style={{ color: t.primary, marginTop: 10, fontSize: 13, fontWeight: '600' }}>点击更换头像</Text>
            </TouchableOpacity>
            <Card t={t}>
              <SectionTitle title="基本信息" t={t} />
              <Field label="昵称" value={name} onChangeText={setName} t={t}
                right={<UserRound size={18} color={t.textSub} />} />
              <PrimaryButton title="保存昵称" t={t} onPress={saveName} loading={nameBusy} />
              <SettingRow icon={UserRound} label="手机号" value={curUser.phone || '未设置'} t={t}
                onPress={() => openEdit('phone')} />
              <SettingRow icon={Bell} label="邮箱" value={curUser.email || '未设置'} t={t}
                onPress={() => openEdit('email')} />
            </Card>
          </>
        ) : null}

        {pane === 'system' ? (
          <>
            <Card t={t}>
              <SectionTitle title="外观主题" t={t} />
              <View style={styles.themeRow}>
                {THEMES.map((th) => (
                  <TouchableOpacity key={th.id} style={styles.themeItem}
                    onPress={() => DeviceEventEmitter.emit(THEME_CHANGED, th.id)}>
                    <View style={[styles.themeSwatch, { backgroundColor: th.primary, borderColor: t.text }]}>
                      {t.id === th.id ? <Check size={20} color="#fff" strokeWidth={3} /> : null}
                    </View>
                    <Text style={[styles.themeName, { color: t.id === th.id ? t.primary : t.textSub }]}>{th.name}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            </Card>

            <Card t={t}>
              <SectionTitle title="消息通知" t={t}
                right={<View style={[styles.notifyPill, { backgroundColor: prefs.enabled ? `${t.success}18` : t.surfaceAlt }]}>
                  <Bell size={12} color={prefs.enabled ? t.success : t.textSub} />
                  <Text style={{ color: prefs.enabled ? t.success : t.textSub, fontSize: 11 }}>
                    {prefs.enabled ? '已开启' : '已关闭'}
                  </Text>
                </View>} />
              <SwitchRow label="允许通知" value={prefs.enabled} t={t} onValueChange={(v) => updatePref('enabled', v)} />
              <SwitchRow label="提示音" value={prefs.sound} t={t} disabled={!prefs.enabled}
                onValueChange={(v) => updatePref('sound', v)} />
              <SwitchRow label="震动提醒" value={prefs.vibrate} t={t} disabled={!prefs.enabled}
                onValueChange={(v) => updatePref('vibrate', v)} />
              <SwitchRow label="显示消息预览" value={prefs.showPreview} t={t} disabled={!prefs.enabled}
                onValueChange={(v) => updatePref('showPreview', v)} />
              <SettingRow icon={SlidersHorizontal} label="系统通知设置" value="前往开启" t={t}
                onPress={openSystemSettings} />
              {openingSettings ? <ActivityIndicator size="small" color={t.primary} style={{ marginTop: 6 }} /> : null}
            </Card>

            <Card t={t}>
              <SectionTitle title="数据" t={t} />
              <SettingRow icon={Download} label="导出聊天记录" value={exporting ? '导出中…' : 'JSON'} t={t}
                onPress={exportChat} disabled={exporting} />
              {exporting ? <ActivityIndicator size="small" color={t.primary} style={{ marginTop: 6 }} /> : null}
            </Card>

            <TouchableOpacity style={[styles.logoutBtn, { backgroundColor: t.danger }]} onPress={() => setConfirmLogout(true)}>
              <LogOut size={18} color="#fff" />
              <Text style={styles.logoutText}>退出登录</Text>
            </TouchableOpacity>
          </>
        ) : null}

        {pane === 'records' ? (
          <>
            <View style={[styles.searchCard, { backgroundColor: t.surface, borderColor: t.border }]}>
              <SearchBar value={recQuery} onChangeText={setRecQuery} placeholder="搜索录音 / 会议号" t={t}
                onSubmitEditing={() => loadRecords(1)} />
              <TouchableOpacity style={[styles.searchBtn, { backgroundColor: t.primary }]}
                onPress={() => loadRecords(1)} disabled={recLoading}>
                {recLoading ? <ActivityIndicator size="small" color="#fff" /> : <Text style={styles.searchBtnText}>搜索</Text>}
              </TouchableOpacity>
            </View>
            {recLoading ? <ListSkeleton rows={4} t={t} avatar={false} />
              : records.length === 0 ? (
                <EmptyState text={recQuery ? '没有匹配的记录' : '暂无录音录像记录'} t={t} icon={Film} />
              ) : records.map((r) => (
                <RecordRow key={r.id} record={r} t={t}
                  onPlay={() => setPlaying(r)}
                  onDownload={() => downloadRecord(r)}
                  onDelete={() => setDeletingId(r.id)}
                  downloading={downloadingId === r.id} />
              ))}
            {!recLoading && recPages > 1 ? (
              <View style={styles.pagination}>
                <TouchableOpacity disabled={recPage <= 1} onPress={() => loadRecords(recPage - 1)}
                  style={[styles.pageBtn, { borderColor: t.border, opacity: recPage <= 1 ? 0.4 : 1 }]}>
                  <ChevronLeft size={16} color={t.primary} /><Text style={{ color: t.primary, fontSize: 13 }}>上一页</Text>
                </TouchableOpacity>
                <Text style={{ color: t.textSub, fontSize: 13 }}>{recPage} / {recPages}</Text>
                <TouchableOpacity disabled={recPage >= recPages} onPress={() => loadRecords(recPage + 1)}
                  style={[styles.pageBtn, { borderColor: t.border, opacity: recPage >= recPages ? 0.4 : 1 }]}>
                  <Text style={{ color: t.primary, fontSize: 13 }}>下一页</Text><ChevronRight size={16} color={t.primary} />
                </TouchableOpacity>
              </View>
            ) : null}
          </>
        ) : null}

        {pane === 'about' ? (
          <Card t={t} style={styles.aboutCard}>
            <View style={[styles.aboutLogo, { backgroundColor: t.primary }]}><ShieldCheck size={34} color="#fff" /></View>
            <Text style={[styles.aboutName, { color: t.text }]}>静雷聊天</Text>
            <Text style={[styles.aboutVersion, { color: t.textSub }]}>版本 {version || '0.2.0'}</Text>
            <Text style={[styles.aboutTagline, { color: t.textSub }]}>安全 · 实时 · 自由沟通</Text>
            <View style={[styles.aboutDivider, { backgroundColor: t.border }]} />
            <Text style={[styles.aboutNote, { color: t.textSub }]}>
              本应用为即时通讯客户端，支持私聊、语音/视频通话、会议与动态分享。
              主题、通知偏好等设置保存在本机。
            </Text>
          </Card>
        ) : null}
      </ScrollView>

      {/* 改资料弹窗 */}
      <Modal visible={editField != null} transparent animationType="fade" onRequestClose={() => setEditField(null)}>
        <View style={styles.overlay}>
          <TouchableOpacity style={StyleSheet.absoluteFill} activeOpacity={1} onPress={() => setEditField(null)} />
          <View style={[styles.dialog, { backgroundColor: t.surface }]}>
            <Text style={[styles.dialogTitle, { color: t.text }]}>修改{editField === 'phone' ? '手机号' : '邮箱'}</Text>
            <Field label="新值" value={editValue} onChangeText={setEditValue} t={t}
              keyboardType={editField === 'phone' ? 'phone-pad' : 'email-address'} />
            <View style={styles.codeRow}>
              <View style={{ flex: 1 }}>
                <Field label="邮箱验证码" value={editCode} onChangeText={setEditCode} t={t} keyboardType="numeric" maxLength={6} />
              </View>
              <TouchableOpacity style={[styles.codeBtn, { backgroundColor: countdown > 0 || editBusy ? t.border : t.primary }]}
                onPress={sendCode} disabled={countdown > 0 || editBusy}>
                {editBusy ? <ActivityIndicator size="small" color="#fff" />
                  : <Text style={styles.codeBtnText}>{countdown > 0 ? `${countdown}s` : '获取'}</Text>}
              </TouchableOpacity>
            </View>
            {devCode ? <View style={[styles.devCode, { backgroundColor: `${t.accent}1A` }]}>
              <CircleCheck size={14} color={t.primary} />
              <Text style={{ color: t.primaryDark, fontSize: 12, flex: 1 }}>演示码：{devCode}</Text>
            </View> : null}
            <View style={styles.dialogActions}>
              <TouchableOpacity onPress={() => setEditField(null)} disabled={editBusy}>
                <Text style={{ color: t.textSub, fontSize: 15 }}>取消</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={saveEdit} disabled={editBusy}>
                {editBusy ? <ActivityIndicator size="small" color={t.primary} />
                  : <Text style={{ color: t.primary, fontSize: 15, fontWeight: '600' }}>保存</Text>}
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      <ConfirmDialog visible={deletingId != null} title="删除记录" message="确定删除这条录音/录像吗？此操作不可恢复。"
        destructive loading={deleteBusy} onConfirm={doDelete} onCancel={() => setDeletingId(null)} t={t} />
      <ConfirmDialog visible={confirmLogout} title="退出登录" message="确定要退出当前账号吗？"
        destructive onConfirm={doLogout} onCancel={() => setConfirmLogout(false)} t={t} />

      {playing ? (
        <MediaViewer
          visible
          uri={`${base}/api/records/${playing.id}/media`}
          headers={{ Cookie: cookie }}
          isVideo={/video|录像/i.test(playing.kind)}
          title={playing.scope === 'meeting' ? `会议 ${playing.roomId}` : `与 ${playing.peerName || playing.peerId} 的通话`}
          onClose={() => setPlaying(null)}
          t={t}
        />
      ) : null}
    </View>
  );
}

/** 通用设置行 */
function SettingRow({ icon: Icon, label, value, t, onPress, disabled }: {
  icon: LucideIcon; label: string; value: string; t: ThemeTokens; onPress: () => void; disabled?: boolean;
}) {
  return (
    <TouchableOpacity style={[styles.settingRow, { borderTopColor: t.border }]} onPress={onPress}
      activeOpacity={0.7} disabled={disabled} accessibilityRole="button">
      <Icon size={18} color={t.primary} />
      <Text style={[styles.settingLabel, { color: t.text }]}>{label}</Text>
      <Text style={[styles.settingValue, { color: t.textSub }]} numberOfLines={1}>{value}</Text>
      <ChevronRight size={16} color={t.textSub} />
    </TouchableOpacity>
  );
}

function SwitchRow({ label, value, t, onValueChange, disabled }: {
  label: string; value: boolean; t: ThemeTokens; onValueChange: (v: boolean) => void; disabled?: boolean;
}) {
  return (
    <View style={[styles.settingRow, { borderTopColor: t.border, opacity: disabled ? 0.5 : 1 }]}>
      <Text style={[styles.settingLabel, { color: t.text }]}>{label}</Text>
      <Switch
        value={value}
        onValueChange={onValueChange}
        disabled={disabled}
        trackColor={{ false: t.border, true: t.primary }}
        thumbColor="#fff"
        ios_backgroundColor={t.border}
      />
    </View>
  );
}

/** 录音录像行 */
function RecordRow({ record, t, onPlay, onDownload, onDelete, downloading }: {
  record: CallRecord; t: ThemeTokens; onPlay: () => void; onDownload: () => void;
  onDelete: () => void; downloading: boolean;
}) {
  const isVideo = /video|录像/i.test(record.kind);
  const RecordIcon: LucideIcon = isVideo ? Video : Mic;
  const title = record.scope === 'meeting' ? `会议 ${record.roomId}` : `与 ${record.peerName || record.peerId}`;
  return (
    <Card t={t} style={styles.recordCard}>
      <View style={styles.recordHead}>
        <View style={[styles.recordIcon, { backgroundColor: `${t.primary}16` }]}>
          <RecordIcon size={19} color={t.primary} />
        </View>
        <View style={{ flex: 1, marginLeft: 10 }}>
          <Text style={[styles.recordTitle, { color: t.text }]}>{title}</Text>
          <Text style={[styles.recordMeta, { color: t.textSub }]}>
            {isVideo ? '录像' : '录音'} · {Math.round(record.durationSec)}秒 · {new Date(record.startedAt).toLocaleString('zh-CN')}
          </Text>
        </View>
      </View>
      <View style={styles.recordActions}>
        <TouchableOpacity disabled={!record.hasFile} onPress={onPlay}
          style={[styles.recordBtn, { backgroundColor: record.hasFile ? `${t.primary}16` : t.surfaceAlt }]}>
          <Play size={15} color={record.hasFile ? t.primary : t.textSub} />
          <Text style={{ color: record.hasFile ? t.primary : t.textSub, fontSize: 12 }}>播放</Text>
        </TouchableOpacity>
        <TouchableOpacity disabled={!record.hasFile || downloading} onPress={onDownload}
          style={[styles.recordBtn, { backgroundColor: record.hasFile ? `${t.primary}16` : t.surfaceAlt }]}>
          {downloading ? <ActivityIndicator size="small" color={t.primary} />
            : <Download size={15} color={record.hasFile ? t.primary : t.textSub} />}
          <Text style={{ color: record.hasFile ? t.primary : t.textSub, fontSize: 12 }}>下载</Text>
        </TouchableOpacity>
        <TouchableOpacity onPress={onDelete} style={[styles.recordBtn, { backgroundColor: `${t.danger}12` }]}>
          <Trash2 size={15} color={t.danger} />
          <Text style={{ color: t.danger, fontSize: 12 }}>删除</Text>
        </TouchableOpacity>
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  paneTabs: { flexDirection: 'row', borderBottomWidth: StyleSheet.hairlineWidth },
  paneTab: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingVertical: 11, gap: 3 },
  paneTabText: { fontSize: 12, fontWeight: '600' },
  paneUnderline: { position: 'absolute', bottom: 0, width: 26, height: 2, borderRadius: 1 },
  body: { padding: spacing.md, paddingBottom: 40 },
  avatarCard: { borderRadius: radii.lg, borderWidth: StyleSheet.hairlineWidth, paddingVertical: 24, alignItems: 'center', marginBottom: spacing.md },
  avatarWrap: { position: 'relative' },
  cameraBadge: { position: 'absolute', right: -2, bottom: -2, width: 26, height: 26, borderRadius: 13, borderWidth: 2, alignItems: 'center', justifyContent: 'center' },
  notifyPill: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 8, paddingVertical: 3, borderRadius: radii.pill },
  themeRow: { flexDirection: 'row', justifyContent: 'space-around', width: '100%', paddingTop: 4 },
  themeItem: { alignItems: 'center', gap: 6, padding: 6 },
  themeSwatch: { width: 52, height: 52, borderRadius: 16, borderWidth: 2, alignItems: 'center', justifyContent: 'center' },
  themeName: { fontSize: 12, fontWeight: '600' },
  settingRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 13, borderTopWidth: StyleSheet.hairlineWidth, minHeight: 46 },
  settingLabel: { fontSize: 14, flex: 1 },
  settingValue: { fontSize: 13, maxWidth: 130 },
  logoutBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, borderRadius: radii.md, paddingVertical: 14, marginTop: 4 },
  logoutText: { color: '#fff', fontSize: 15, fontWeight: '600' },
  searchCard: { borderRadius: radii.lg, borderWidth: StyleSheet.hairlineWidth, padding: spacing.md, marginBottom: spacing.md },
  searchBtn: { borderRadius: radii.md, paddingHorizontal: 16, alignItems: 'center', justifyContent: 'center', minHeight: 44, marginTop: 4 },
  searchBtnText: { color: '#fff', fontSize: 14, fontWeight: '600' },
  recordCard: { marginBottom: 10 },
  recordHead: { flexDirection: 'row', alignItems: 'center' },
  recordIcon: { width: 38, height: 38, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  recordTitle: { fontSize: 14, fontWeight: '600' },
  recordMeta: { fontSize: 11, marginTop: 3 },
  recordActions: { flexDirection: 'row', gap: 8, marginTop: 12 },
  recordBtn: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5, borderRadius: radii.sm, paddingVertical: 9, minHeight: 38 },
  pagination: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 8 },
  pageBtn: { flexDirection: 'row', alignItems: 'center', gap: 2, borderWidth: 1, borderRadius: radii.sm, paddingHorizontal: 10, paddingVertical: 8 },
  aboutCard: { alignItems: 'center', paddingVertical: 30 },
  aboutLogo: { width: 66, height: 66, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  aboutName: { fontSize: 20, fontWeight: '700', marginTop: 14 },
  aboutVersion: { fontSize: 13, marginTop: 6 },
  aboutTagline: { fontSize: 12, marginTop: 4 },
  aboutDivider: { height: 1, width: '100%', marginVertical: 18 },
  aboutNote: { fontSize: 12, lineHeight: 19, textAlign: 'center' },
  overlay: { flex: 1, backgroundColor: 'rgba(2,18,26,0.52)', alignItems: 'center', justifyContent: 'center', padding: 24 },
  dialog: { width: '100%', borderRadius: radii.lg, padding: 20, maxWidth: 380 },
  dialogTitle: { fontSize: 17, fontWeight: '700', marginBottom: 14 },
  codeRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  codeBtn: { borderRadius: radii.md, minWidth: 82, height: 44, alignItems: 'center', justifyContent: 'center', marginTop: 21 },
  codeBtnText: { color: '#fff', fontSize: 13, fontWeight: '600' },
  devCode: { flexDirection: 'row', alignItems: 'center', gap: 6, borderRadius: radii.sm, padding: 9, marginBottom: 8 },
  dialogActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 20, marginTop: 10 },
});
