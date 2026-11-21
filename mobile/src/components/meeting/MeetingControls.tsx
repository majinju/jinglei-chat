/**
 * 会议工具栏 —— 44px 触控目标，图标统一用 lucide-react-native SVG（不用 emoji）。
 */
import React from 'react';
import {
  View, Text, StyleSheet, TouchableOpacity, ScrollView, ActivityIndicator,
} from 'react-native';
import {
  Mic, MicOff, Video, VideoOff, MessageSquare, Pencil, FolderOpen, ScreenShare,
  Circle, LayoutGrid, Presentation, Users, Maximize2, Minimize2, PhoneOff,
} from 'lucide-react-native';
import type { ThemeTokens } from '../ui';
import type { MeetingLayout } from './MeetingVideoGrid';

interface ControlButtonProps {
  label: string;
  icon: React.ReactNode;
  active?: boolean;
  disabled?: boolean;
  loading?: boolean;
  danger?: boolean;
  onPress: () => void;
}

function ControlButton({ label, icon, active, disabled, loading, danger, onPress }: ControlButtonProps) {
  return (
    <TouchableOpacity
      onPress={onPress}
      disabled={disabled || loading}
      accessibilityLabel={label}
      style={[
        styles.btn,
        active && styles.btnActive,
        danger && styles.btnDanger,
        (disabled || loading) && styles.btnDisabled,
      ]}
    >
      <View style={styles.iconWrap}>
        {loading ? <ActivityIndicator size="small" color={danger ? '#fff' : '#22D3EE'} /> : icon}
      </View>
      <Text style={[styles.label, danger && styles.labelDanger]}>{label}</Text>
    </TouchableOpacity>
  );
}

export default function MeetingControls({
  t, micOn, camOn, sharing, recording, layout, membersOpen, chatOpen, whiteboardOpen, filesOpen, fullscreen,
  busyAction, onMic, onCamera, onChat, onWhiteboard, onFiles, onScreenShare, onRecord,
  onLayout, onMembers, onFullscreen, onHangup,
}: {
  t: ThemeTokens;
  micOn: boolean;
  camOn: boolean;
  sharing: boolean;
  recording: boolean;
  layout: MeetingLayout;
  membersOpen: boolean;
  chatOpen: boolean;
  whiteboardOpen: boolean;
  filesOpen: boolean;
  fullscreen: boolean;
  busyAction: string | null;
  onMic: () => void;
  onCamera: () => void;
  onChat: () => void;
  onWhiteboard: () => void;
  onFiles: () => void;
  onScreenShare: () => void;
  onRecord: () => void;
  onLayout: () => void;
  onMembers: () => void;
  onFullscreen: () => void;
  onHangup: () => void;
}) {
  const iconColor = (active: boolean) => active ? '#22D3EE' : '#94A3B8';
  return (
    <View style={[styles.root, { backgroundColor: t.surface, borderTopColor: t.border }]}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.row}>
        <ControlButton label={micOn ? '静音' : '开麦'} active={!micOn}
          icon={micOn ? <Mic size={21} color={iconColor(false)} strokeWidth={2} /> : <MicOff size={21} color="#FCA5A5" strokeWidth={2} />}
          onPress={onMic} disabled={busyAction === 'media'} />
        <ControlButton label={camOn ? '关摄像头' : '开摄像头'} active={!camOn}
          icon={camOn ? <Video size={21} color={iconColor(false)} strokeWidth={2} /> : <VideoOff size={21} color="#FCA5A5" strokeWidth={2} />}
          onPress={onCamera} disabled={busyAction === 'media'} loading={busyAction === 'camera'} />
        <ControlButton label="聊天" active={chatOpen}
          icon={<MessageSquare size={21} color={iconColor(chatOpen)} strokeWidth={2} />} onPress={onChat} />
        <ControlButton label="白板" active={whiteboardOpen}
          icon={<Pencil size={21} color={iconColor(whiteboardOpen)} strokeWidth={2} />} onPress={onWhiteboard} />
        <ControlButton label="文件" active={filesOpen}
          icon={<FolderOpen size={21} color={iconColor(filesOpen)} strokeWidth={2} />} onPress={onFiles} />
        <ControlButton label={sharing ? '停共享' : '共享屏幕'} active={sharing}
          icon={<ScreenShare size={21} color={iconColor(sharing)} strokeWidth={2} />}
          onPress={onScreenShare} loading={busyAction === 'screen'} />
        <ControlButton label={recording ? '停止录音' : '录音'} active={recording}
          icon={<Circle size={21} color={recording ? '#FCA5A5' : iconColor(false)} strokeWidth={recording ? 0 : 2} fill={recording ? '#EF4444' : 'none'} />}
          onPress={onRecord} disabled={busyAction === 'record'} />
        <ControlButton label={layout === 'grid' ? '演讲者' : '网格'}
          icon={layout === 'grid'
            ? <Presentation size={21} color={iconColor(false)} strokeWidth={2} />
            : <LayoutGrid size={21} color={iconColor(false)} strokeWidth={2} />}
          onPress={onLayout} />
        <ControlButton label="成员" active={membersOpen}
          icon={<Users size={21} color={iconColor(membersOpen)} strokeWidth={2} />} onPress={onMembers} />
        <ControlButton label={fullscreen ? '退出全屏' : '全屏'}
          icon={fullscreen
            ? <Minimize2 size={21} color={iconColor(false)} strokeWidth={2} />
            : <Maximize2 size={21} color={iconColor(false)} strokeWidth={2} />}
          onPress={onFullscreen} />
        <ControlButton label="离开" danger icon={<PhoneOff size={21} color="#fff" strokeWidth={2} />} onPress={onHangup} />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { borderTopWidth: StyleSheet.hairlineWidth },
  row: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 6, paddingVertical: 6, gap: 2 },
  btn: { width: 58, minHeight: 56, borderRadius: 10, alignItems: 'center', justifyContent: 'center', paddingVertical: 4 },
  btnActive: { backgroundColor: 'rgba(34,211,238,0.12)' },
  btnDanger: { backgroundColor: '#DC2626' },
  btnDisabled: { opacity: 0.45 },
  iconWrap: { width: 24, height: 24, alignItems: 'center', justifyContent: 'center' },
  label: { fontSize: 10, color: '#94A3B8', marginTop: 3 },
  labelDanger: { color: '#fff' },
});
