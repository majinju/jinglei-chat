/**
 * 通用媒体播放器 —— 录音 / 录像全屏播放（react-native-video）。
 * 鉴权请求通过 source.headers 携带会话 Cookie。
 */
import React, { useState } from 'react';
import { View, Text, StyleSheet, Modal, ActivityIndicator } from 'react-native';
import Video from 'react-native-video';
import { AlertCircle, Mic, X } from 'lucide-react-native';
import { ThemeTokens } from '../../theme';
import { IconButton } from '../ui';

export default function MediaViewer({ visible, uri, headers, isVideo, title, onClose, t }: {
  visible: boolean; uri: string; headers?: Record<string, string>; isVideo?: boolean;
  title?: string; onClose: () => void; t: ThemeTokens;
}) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  if (!visible) return null;

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.root}>
        <Video
          source={{ uri, headers }}
          style={StyleSheet.absoluteFill}
          resizeMode="contain"
          controls
          paused={false}
          onLoadStart={() => { setLoading(true); setError(false); }}
          onLoad={() => setLoading(false)}
          onError={() => { setLoading(false); setError(true); }}
        />
        <View style={styles.topBar} pointerEvents="box-none">
          <IconButton icon={X} onPress={onClose} t={t} color="#fff" background="rgba(2,12,18,0.5)" label="关闭播放器" />
          <Text style={styles.title} numberOfLines={1}>{title || '播放'}</Text>
          <View style={{ width: 44 }} />
        </View>
        {!isVideo && !loading && !error ? (
          <View style={styles.audioBadge} pointerEvents="none">
            <Mic size={44} color="#fff" />
            <Text style={styles.audioText}>录音播放中</Text>
          </View>
        ) : null}
        {loading || error ? (
          <View style={styles.center} pointerEvents="none">
            {error ? (
              <>
                <AlertCircle size={42} color="#FCA5A5" />
                <Text style={styles.errorText}>媒体加载失败</Text>
              </>
            ) : <ActivityIndicator size="large" color="#fff" />}
          </View>
        ) : null}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#04141B' },
  topBar: { position: 'absolute', top: 40, left: 8, right: 8, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title: { flex: 1, textAlign: 'center', color: '#fff', fontSize: 14, fontWeight: '600', marginHorizontal: 8 },
  center: { position: 'absolute', alignSelf: 'center', top: '45%', alignItems: 'center', gap: 10 },
  errorText: { color: '#FCA5A5', fontSize: 13 },
  audioBadge: { position: 'absolute', alignSelf: 'center', top: '38%', alignItems: 'center', gap: 10 },
  audioText: { color: 'rgba(255,255,255,0.8)', fontSize: 13 },
});
