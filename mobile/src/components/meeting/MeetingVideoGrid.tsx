/**
 * 会议视频舞台 —— 网格/演讲者布局、远端 RTCView、本地小窗、无视频头像占位。
 */
import React from 'react';
import {
  View, Text, StyleSheet, TouchableOpacity, useWindowDimensions,
} from 'react-native';
import { RTCView } from 'react-native-webrtc';
import {
  MicOff, VideoOff, Maximize2, Minimize2, LayoutGrid, Presentation, ScreenShare,
} from 'lucide-react-native';
import { ThemeTokens, Avatar } from '../ui';
import type { MediaStream } from 'react-native-webrtc';
import type { RemoteStream } from '../../services/meetingMedia';

export type MeetingLayout = 'grid' | 'speaker';

interface TileProps {
  stream: MediaStream | null;
  name: string;
  isLocal?: boolean;
  micOn?: boolean;
  camOn?: boolean;
  connected?: boolean;
  source?: 'camera' | 'screen';
  large?: boolean;
  t: ThemeTokens;
}

function streamUrl(stream: MediaStream | null): string | undefined {
  if (!stream) return undefined;
  try { return stream.toURL(); } catch { return undefined; }
}

function Tile({ stream, name, isLocal, micOn = true, camOn = true, connected = true, source, large, t }: TileProps) {
  const videoUrl = streamUrl(stream);
  const hasVideo = !!videoUrl && camOn && (stream?.getVideoTracks().length ?? 0) > 0;
  return (
    <View style={[styles.tile, large && styles.tileLarge, { borderColor: connected ? '#1F2A3A' : '#7F1D1D' }]}>
      {hasVideo ? (
        <RTCView
          streamURL={videoUrl}
          objectFit="cover"
          mirror={isLocal && source !== 'screen'}
          style={styles.video}
          zOrder={1}
        />
      ) : (
        <View style={[styles.placeholder, { backgroundColor: '#111C2E' }]}>
          <Avatar name={name || '成员'} size={large ? 72 : 46} t={t} />
          <Text style={styles.placeholderName} numberOfLines={1}>{name || '成员'}</Text>
          {!camOn && isLocal ? <Text style={styles.placeholderTip}>摄像头已关闭</Text> : null}
        </View>
      )}
      <View style={styles.tileBar}>
        <Text style={styles.tileName} numberOfLines={1}>
          {isLocal ? '我' : name || '成员'}{source === 'screen' ? ' · 共享' : ''}
        </Text>
        {!micOn ? <MicOff size={14} color="#FCA5A5" strokeWidth={2.2} /> : null}
        {source === 'screen' ? <ScreenShare size={14} color="#22D3EE" strokeWidth={2.2} /> : null}
        {!connected ? <Text style={styles.offline}>离线</Text> : null}
      </View>
    </View>
  );
}

export default function MeetingVideoGrid({
  t, localStream, localName, localMicOn, localCamOn, remotes,
  layout, fullscreen, onToggleFullscreen, onToggleLayout,
}: {
  t: ThemeTokens;
  localStream: MediaStream | null;
  localName: string;
  localMicOn: boolean;
  localCamOn: boolean;
  remotes: RemoteStream[];
  layout: MeetingLayout;
  fullscreen: boolean;
  onToggleFullscreen: () => void;
  onToggleLayout: () => void;
}) {
  const { width } = useWindowDimensions();
  const total = remotes.length + 1;
  const columns = total <= 1 ? 1 : total <= 4 ? 2 : 3;
  const tileWidth = columns === 1 ? '100%' : columns === 2 ? '50%' : `${100 / 3}%`;
  const tileHeight = fullscreen ? Math.round(width / columns) : columns === 1 ? 230 : 148;

  return (
    <View style={[styles.stage, fullscreen && styles.stageFullscreen]}>
      <View style={styles.stageHeader}>
        <Text style={styles.stageTitle}>会议舞台 · {total} 人</Text>
        <View style={styles.stageActions}>
          <TouchableOpacity style={styles.iconBtn} onPress={onToggleLayout} accessibilityLabel="切换布局">
            {layout === 'grid'
              ? <LayoutGrid size={18} color="#22D3EE" strokeWidth={2} />
              : <Presentation size={18} color="#22D3EE" strokeWidth={2} />}
          </TouchableOpacity>
          <TouchableOpacity style={styles.iconBtn} onPress={onToggleFullscreen} accessibilityLabel="切换全屏">
            {fullscreen
              ? <Minimize2 size={18} color="#22D3EE" strokeWidth={2} />
              : <Maximize2 size={18} color="#22D3EE" strokeWidth={2} />}
          </TouchableOpacity>
        </View>
      </View>

      {remotes.length === 0 ? (
        <View style={styles.empty}>
          <Text style={styles.emptyTitle}>等待其他人加入</Text>
          <Text style={styles.emptySub}>分享会议号邀请成员，画面将自动出现在这里</Text>
        </View>
      ) : null}

      {layout === 'grid' ? (
        <View style={styles.grid}>
          {remotes.map((remote) => (
            <View key={remote.id} style={{ width: tileWidth as any, height: tileHeight, padding: 3 }}>
              <Tile
                stream={remote.stream}
                name={remote.name}
                micOn={remote.hasAudio}
                camOn={remote.hasVideo}
                connected={remote.connected}
                source={remote.source}
                t={t}
              />
            </View>
          ))}
          <View style={{ width: tileWidth as any, height: tileHeight, padding: 3 }}>
            <Tile
              stream={localStream}
              name={localName || '我'}
              isLocal
              micOn={localMicOn}
              camOn={localCamOn}
              t={t}
            />
          </View>
        </View>
      ) : (
        <View style={styles.speaker}>
          {(() => {
            const main = remotes.find((r) => r.hasVideo && r.source === 'camera') || remotes[0];
            if (!main) {
              return (
                <View style={styles.speakerMain}>
                  <Tile stream={localStream} name={localName || '我'} isLocal micOn={localMicOn} camOn={localCamOn} t={t} large />
                </View>
              );
            }
            return (
              <View style={styles.speakerMain}>
                <Tile
                  stream={main.stream} name={main.name} micOn={main.hasAudio} camOn={main.hasVideo}
                  connected={main.connected} source={main.source} t={t} large
                />
                <View style={styles.localPiP}>
                  <Tile stream={localStream} name="我" isLocal micOn={localMicOn} camOn={localCamOn} t={t} />
                </View>
              </View>
            );
          })()}
          <View style={styles.strip}>
            {remotes.map((remote) => (
              <View key={remote.id} style={styles.stripItem}>
                <Tile
                  stream={remote.stream} name={remote.name} micOn={remote.hasAudio} camOn={remote.hasVideo}
                  connected={remote.connected} source={remote.source} t={t}
                />
              </View>
            ))}
          </View>
        </View>
      )}

      {!localCamOn ? (
        <View style={styles.camHint}><VideoOff size={13} color="#94A3B8" /><Text style={styles.camHintText}>摄像头已关闭</Text></View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  stage: { flex: 1, minHeight: 220, backgroundColor: '#0B1220', borderRadius: 16, margin: 12, padding: 8, overflow: 'hidden' },
  stageFullscreen: { margin: 0, borderRadius: 0, padding: 4 },
  stageHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 6, paddingBottom: 6 },
  stageTitle: { color: '#E2E8F0', fontSize: 13, fontWeight: '600' },
  stageActions: { flexDirection: 'row' },
  iconBtn: { width: 34, height: 34, alignItems: 'center', justifyContent: 'center', borderRadius: 8, backgroundColor: '#162238' },
  grid: { flexDirection: 'row', flexWrap: 'wrap', alignContent: 'flex-start' },
  tile: { flex: 1, borderRadius: 12, overflow: 'hidden', borderWidth: 1, backgroundColor: '#111C2E' },
  tileLarge: { borderRadius: 14 },
  video: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, width: '100%', height: '100%' },
  placeholder: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  placeholderName: { color: '#CBD5E1', fontSize: 13, marginTop: 6 },
  placeholderTip: { color: '#64748B', fontSize: 11, marginTop: 2 },
  tileBar: { position: 'absolute', left: 0, right: 0, bottom: 0, flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 8, paddingVertical: 5, backgroundColor: 'rgba(2,6,23,0.62)' },
  tileName: { color: '#F8FAFC', fontSize: 12, fontWeight: '600', flexShrink: 1 },
  offline: { color: '#FCA5A5', fontSize: 10 },
  speaker: { flex: 1, flexDirection: 'column' },
  speakerMain: { flex: 1, marginBottom: 6 },
  localPiP: { position: 'absolute', right: 8, top: 8, width: 108, height: 140, borderRadius: 10, overflow: 'hidden', borderWidth: 1, borderColor: '#22D3EE' },
  strip: { height: 74, flexDirection: 'row', gap: 6 },
  stripItem: { width: 104, height: 74, borderRadius: 10, overflow: 'hidden', borderWidth: 1, borderColor: '#1F2A3A' },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  emptyTitle: { color: '#E2E8F0', fontSize: 16, fontWeight: '600' },
  emptySub: { color: '#64748B', fontSize: 12, marginTop: 6, textAlign: 'center', paddingHorizontal: 30 },
  camHint: { position: 'absolute', left: 14, bottom: 12, flexDirection: 'row', alignItems: 'center', gap: 4 },
  camHintText: { color: '#94A3B8', fontSize: 11 },
});
