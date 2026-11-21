/**
 * 主页（骨架验证版）—— 展示登录用户信息 + 信令连接状态 + 实时消息日志。
 * 这个页面用于验证「登录 → ws 握手 → 收发信令」闭环是否打通。
 * 后续阶段会替换为完整的聊天/会议/通讯录 UI。
 */
import React, { useEffect, useState } from 'react';
import {
  View, Text, StyleSheet, ScrollView, TouchableOpacity, Alert,
} from 'react-native';
import { signaling, ConnectionStatus } from '../services/signaling';
import { authService } from '../services/auth';
import { LocalUser, storage } from '../storage';
import { config } from '../config';

interface Props {
  user: LocalUser;
  onLogout: () => void;
}

const STATUS_LABEL: Record<ConnectionStatus, string> = {
  disconnected: '未连接',
  connecting: '连接中…',
  connected: '已连接',
  error: '连接错误',
};

export default function HomeScreen({ user, onLogout }: Props) {
  const [status, setStatus] = useState<ConnectionStatus>(signaling.status);
  const [logs, setLogs] = useState<string[]>([]);
  const [apiBase, setApiBase] = useState<string>('');

  useEffect(() => {
    config.getApiBase().then(setApiBase);
    const offStatus = signaling.onStatus(setStatus);
    const offMsg = signaling.onMessage((msg) => {
      const line = `[${new Date().toLocaleTimeString()}] ${msg.type || msg.kind || 'message'} ${JSON.stringify(msg).slice(0, 120)}`;
      setLogs((prev) => [line, ...prev].slice(0, 30));
    });
    // 自动连接；服务端从握手 Cookie 中解析 userId
    signaling.connect().catch((e) => Alert.alert('连接失败', e?.message));
    return () => {
      offStatus();
      offMsg();
    };
  }, []);

  const statusColor = status === 'connected' ? '#16a34a' : status === 'error' ? '#dc2626' : '#f59e0b';

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <View>
          <Text style={styles.greeting}>你好，{user.name || user.phone || '用户'}</Text>
          <Text style={styles.server}>服务器：{apiBase}</Text>
        </View>
        <TouchableOpacity onPress={async () => { await authService.logout(); signaling.disconnect(); onLogout(); }}>
          <Text style={styles.logout}>退出</Text>
        </TouchableOpacity>
      </View>

      <View style={styles.statusCard}>
        <Text style={styles.statusLabel}>信令连接状态</Text>
        <View style={styles.statusRow}>
          <View style={[styles.dot, { backgroundColor: statusColor }]} />
          <Text style={[styles.statusValue, { color: statusColor }]}>{STATUS_LABEL[status]}</Text>
        </View>
        <Text style={styles.tip}>此页用于验证骨架闭环；聊天/会议 UI 将在后续阶段替换</Text>
      </View>

      <Text style={styles.logTitle}>信令消息（最近 30 条）</Text>
      <ScrollView style={styles.logBox}>
        {logs.length === 0 ? (
          <Text style={styles.empty}>暂无消息，等待服务端推送…</Text>
        ) : logs.map((line, i) => (
          <Text key={i} style={styles.logLine}>{line}</Text>
        ))}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f5f6f8', padding: 20 },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 20, marginTop: 10 },
  greeting: { fontSize: 20, fontWeight: '700', color: '#1a1a1a' },
  server: { fontSize: 11, color: '#999', marginTop: 4 },
  logout: { color: '#2563eb', fontSize: 14 },
  statusCard: { backgroundColor: '#fff', borderRadius: 12, padding: 18, marginBottom: 20 },
  statusLabel: { fontSize: 12, color: '#888' },
  statusRow: { flexDirection: 'row', alignItems: 'center', marginTop: 8 },
  dot: { width: 10, height: 10, borderRadius: 5, marginRight: 8 },
  statusValue: { fontSize: 16, fontWeight: '600' },
  tip: { fontSize: 11, color: '#bbb', marginTop: 12 },
  logTitle: { fontSize: 13, color: '#666', marginBottom: 8 },
  logBox: { flex: 1, backgroundColor: '#1e1e1e', borderRadius: 10, padding: 12 },
  empty: { color: '#888', fontSize: 12 },
  logLine: { color: '#a5d6a7', fontSize: 11, fontFamily: 'monospace', marginBottom: 4 },
});
