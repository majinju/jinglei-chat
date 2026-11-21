/**
 * 文件传输面板 —— ft-offer/accept/reject/chunk/done/cancel，8KB 分片，进度/取消/指定接收人。
 */
import React, { useState } from 'react';
import {
  View, Text, StyleSheet, TouchableOpacity, ScrollView, ActivityIndicator, Alert,
} from 'react-native';
import DocumentPicker, { types as documentTypes } from 'react-native-document-picker';
import Share from 'react-native-share';
import { FolderOpen, Send, Check, X, Share2, Users, AlertCircle } from 'lucide-react-native';
import { ThemeTokens } from '../ui';
import { FileTransferService, TransferTaskView } from '../../services/fileTransfer';

export interface TransferPeer { id: string; name: string }

export default function FileTransferPanel({ t, service, peers, selfId, onClose }: {
  t: ThemeTokens;
  service: FileTransferService;
  peers: TransferPeer[];
  selfId: string | null;
  onClose: () => void;
}) {
  const [recipient, setRecipient] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const tasks = service.getTasks();
  const incoming = tasks.filter((task) => task.direction === 'recv' && task.status === 'receiving' && task.progress === 0);
  const active = tasks.filter((task) => !(task.direction === 'recv' && task.status === 'receiving' && task.progress === 0));

  const pickFile = async () => {
    setPicking(true);
    try {
      const picked = await DocumentPicker.pickSingle({ type: documentTypes.allFiles, copyTo: 'cachesDirectory' });
      await service.prepareFile({
        uri: picked.fileCopyUri || picked.uri,
        name: picked.name || `file_${Date.now()}`,
        size: picked.size ?? 0,
        mime: picked.type,
      }, recipient);
    } catch (err: any) {
      if (!String(err?.code || '').includes('CANCEL')) Alert.alert('选择失败', err?.message || '无法读取文件');
    } finally {
      setPicking(false);
    }
  };

  const openFile = async (task: TransferTaskView) => {
    if (!task.path) return;
    try {
      await Share.open({ url: `file://${task.path}`, filename: task.name, failOnCancel: false });
    } catch (err: any) {
      if (String(err?.message || '').toLowerCase().indexOf('cancel') < 0) {
        Alert.alert('失败', err?.message || '无法打开文件');
      }
    }
  };

  const statusLabel = (task: TransferTaskView) => {
    switch (task.status) {
      case 'pending': return '待发送';
      case 'sending': return `发送中 ${Math.round(task.progress * 100)}%`;
      case 'receiving': return `接收中 ${Math.round(task.progress * 100)}%`;
      case 'done': return '已完成';
      case 'canceled': return '已取消';
      case 'rejected': return '对方拒绝';
      case 'error': return '失败';
      default: return task.status;
    }
  };

  return (
    <View style={[styles.panel, { backgroundColor: t.surface, borderTopColor: t.border }]}>
      <View style={styles.header}>
        <Text style={[styles.title, { color: t.text }]}>文件传输</Text>
        <TouchableOpacity onPress={onClose} style={styles.closeBtn} accessibilityLabel="关闭文件面板">
          <X size={18} color={t.textSub} strokeWidth={2} />
        </TouchableOpacity>
      </View>

      <View style={styles.recipientRow}>
        <Users size={15} color={t.textSub} />
        <Text style={[styles.sectionLabel, { color: t.textSub }]}>接收人</Text>
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.peers}>
        <TouchableOpacity
          style={[styles.peerChip, recipient === null && { backgroundColor: '#0891B2', borderColor: '#0891B2' }]}
          onPress={() => setRecipient(null)}
        >
          <Text style={[styles.peerText, recipient === null && styles.peerTextActive]}>所有人</Text>
        </TouchableOpacity>
        {peers.filter((p) => p.id !== selfId).map((peer) => (
          <TouchableOpacity
            key={peer.id}
            style={[styles.peerChip, recipient === peer.id && { backgroundColor: '#0891B2', borderColor: '#0891B2' }]}
            onPress={() => setRecipient(peer.id)}
          >
            <Text style={[styles.peerText, recipient === peer.id && styles.peerTextActive]} numberOfLines={1}>{peer.name || peer.id}</Text>
          </TouchableOpacity>
        ))}
      </ScrollView>

      <TouchableOpacity style={styles.pickBtn} onPress={pickFile} disabled={picking}>
        {picking
          ? <ActivityIndicator size="small" color="#fff" />
          : <><FolderOpen size={18} color="#fff" strokeWidth={2} /><Text style={styles.pickText}>选择文件并登记发送</Text></>}
      </TouchableOpacity>

      <ScrollView style={styles.list}>
        {incoming.length > 0 ? (
          <View style={styles.section}>
            <Text style={[styles.sectionTitle, { color: t.text }]}>待接收请求</Text>
            {incoming.map((task) => (
              <View key={task.id} style={[styles.taskCard, { borderColor: t.border }]}>
                <View style={styles.taskTop}>
                  <Text style={[styles.taskName, { color: t.text }]} numberOfLines={1}>{task.name}</Text>
                  <Text style={[styles.taskMeta, { color: t.textSub }]}>{formatSize(task.size)} · 来自 {task.from || '成员'}</Text>
                </View>
                <View style={styles.taskActions}>
                  <TouchableOpacity style={[styles.actionBtn, { backgroundColor: '#059669' }]} onPress={() => service.accept(task.id)}>
                    <Check size={15} color="#fff" strokeWidth={2.2} /><Text style={styles.actionText}>接收</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={[styles.actionBtn, { backgroundColor: t.surfaceAlt }]} onPress={() => service.reject(task.id)}>
                    <X size={15} color={t.textSub} strokeWidth={2.2} /><Text style={[styles.actionText, { color: t.textSub }]}>拒绝</Text>
                  </TouchableOpacity>
                </View>
              </View>
            ))}
          </View>
        ) : null}

        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: t.text }]}>传输列表</Text>
          {active.length === 0 ? (
            <View style={styles.empty}>
              <AlertCircle size={22} color={t.textSub} />
              <Text style={[styles.emptyText, { color: t.textSub }]}>暂无传输任务</Text>
            </View>
          ) : active.map((task) => (
            <View key={task.id} style={[styles.taskCard, { borderColor: t.border }]}>
              <View style={styles.taskTop}>
                <Text style={[styles.taskName, { color: t.text }]} numberOfLines={1}>{task.name}</Text>
                <Text style={[styles.taskMeta, { color: t.textSub }]}>{formatSize(task.size)} · {task.to ? `发给 ${task.to}` : '发给所有人'}</Text>
              </View>
              <View style={styles.progressTrack}>
                <View style={[styles.progressFill, { width: `${Math.round(task.progress * 100)}%`, backgroundColor: task.status === 'error' ? '#EF4444' : '#0891B2' }]} />
              </View>
              <View style={styles.taskBottom}>
                <Text style={[styles.status, { color: task.status === 'done' ? '#059669' : t.textSub }]}>{statusLabel(task)}</Text>
                <View style={styles.taskActions}>
                  {task.status === 'pending' ? (
                    <TouchableOpacity style={[styles.smallBtn, { backgroundColor: '#0891B2' }]} onPress={() => service.sendPending(task.id)}>
                      <Send size={14} color="#fff" strokeWidth={2} /><Text style={styles.actionText}>发送</Text>
                    </TouchableOpacity>
                  ) : null}
                  {task.status === 'sending' || task.status === 'receiving' ? (
                    <TouchableOpacity style={[styles.smallBtn, { backgroundColor: t.surfaceAlt }]} onPress={() => service.cancel(task.id)}>
                      <X size={14} color={t.textSub} strokeWidth={2} /><Text style={[styles.actionText, { color: t.textSub }]}>取消</Text>
                    </TouchableOpacity>
                  ) : null}
                  {task.status === 'done' && task.direction === 'recv' && task.path ? (
                    <TouchableOpacity style={[styles.smallBtn, { backgroundColor: '#ECFEFF' }]} onPress={() => openFile(task)}>
                      <Share2 size={14} color="#0891B2" strokeWidth={2} />
                      <Text style={[styles.actionText, { color: '#0891B2' }]}>打开</Text>
                    </TouchableOpacity>
                  ) : null}
                </View>
              </View>
            </View>
          ))}
        </View>
      </ScrollView>
    </View>
  );
}

function formatSize(size: number): string {
  if (!size) return '0 B';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

const styles = StyleSheet.create({
  panel: { height: 400, borderTopWidth: StyleSheet.hairlineWidth, margin: 10, marginTop: 0, borderRadius: 14, overflow: 'hidden' },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 14, paddingVertical: 9 },
  title: { fontSize: 15, fontWeight: '700' },
  closeBtn: { width: 34, height: 34, alignItems: 'center', justifyContent: 'center', borderRadius: 8 },
  recipientRow: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 14 },
  sectionLabel: { fontSize: 12 },
  peers: { maxHeight: 44, paddingHorizontal: 10, paddingVertical: 6 },
  peerChip: { paddingHorizontal: 12, height: 32, borderRadius: 16, borderWidth: 1, borderColor: '#CBD5E1', marginHorizontal: 3, justifyContent: 'center', maxWidth: 120 },
  peerText: { fontSize: 12, color: '#475569' },
  peerTextActive: { color: '#fff', fontWeight: '600' },
  pickBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, height: 42, marginHorizontal: 12, marginTop: 4, borderRadius: 10, backgroundColor: '#0891B2' },
  pickText: { color: '#fff', fontSize: 14, fontWeight: '600' },
  list: { flex: 1, paddingHorizontal: 12 },
  section: { marginTop: 10 },
  sectionTitle: { fontSize: 13, fontWeight: '700', marginBottom: 6 },
  taskCard: { borderWidth: 1, borderRadius: 10, padding: 10, marginBottom: 8 },
  taskTop: {},
  taskName: { fontSize: 14, fontWeight: '600' },
  taskMeta: { fontSize: 11, marginTop: 2 },
  progressTrack: { height: 5, borderRadius: 3, backgroundColor: '#E2E8F0', marginTop: 8, overflow: 'hidden' },
  progressFill: { height: '100%' },
  taskBottom: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 7 },
  status: { fontSize: 11 },
  taskActions: { flexDirection: 'row', gap: 6 },
  actionBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 10, height: 30, borderRadius: 8 },
  smallBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 8, height: 28, borderRadius: 7 },
  actionText: { color: '#fff', fontSize: 12, fontWeight: '600' },
  empty: { alignItems: 'center', padding: 18, gap: 6 },
  emptyText: { fontSize: 12 },
});
