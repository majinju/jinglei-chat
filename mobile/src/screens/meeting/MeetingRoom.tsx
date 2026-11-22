/**
 * 会议舞台 —— 真实音视频（Mesh / SFU）、视频舞台、聊天、白板、文件传输、会议录音。
 * 所有媒体与协作能力通过 services/meetingMedia、whiteboard、fileTransfer 接入，
 * 卸载时统一关闭连接/轨道/定时器并清理临时录音文件。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  View, Text, StyleSheet, TouchableOpacity, ActivityIndicator, ScrollView, Alert,
} from 'react-native';
import RNFS from 'react-native-fs';
import AudioRecorderPlayer from 'react-native-audio-recorder-player';
import { ChevronDown, ChevronUp, Mic, MicOff, Video, VideoOff } from 'lucide-react-native';
import type { MediaStream } from 'react-native-webrtc';

import { signaling } from '../../services/signaling';
import { LocalUser } from '../../storage';
import { ThemeTokens, Avatar, PageHeader } from '../../components/ui';
import { api } from '../../api/client';
import { meetingService } from '../../services/meetings';
import {
  MeetingMedia, MeetingMediaEvent, MeetingMode, RemoteStream,
} from '../../services/meetingMedia';
import { WhiteboardService } from '../../services/whiteboard';
import { FileTransferService, FileTransferEvent } from '../../services/fileTransfer';
import MeetingVideoGrid, { MeetingLayout } from '../../components/meeting/MeetingVideoGrid';
import MeetingControls from '../../components/meeting/MeetingControls';
import MeetingChatPanel from '../../components/meeting/MeetingChatPanel';
import WhiteboardCanvas from '../../components/meeting/WhiteboardCanvas';
import FileTransferPanel, { TransferPeer } from '../../components/meeting/FileTransferPanel';

// 3.x 录音库为实例 API（4.x 改为静态，且与当前 Nitro 版本 C++ 不兼容）。
const audioRecorder = new AudioRecorderPlayer();

interface ToastState { kind: 'info' | 'success' | 'warn' | 'error'; message: string }

export default function MeetingRoom({ t, user, roomId, displayName, mode, videoEnabled, onLeave }: {
  t: ThemeTokens;
  user: LocalUser;
  roomId: string;
  displayName: string;
  mode: MeetingMode;
  videoEnabled?: boolean;
  onLeave: () => void;
}) {
  const [activeMode, setActiveMode] = useState<MeetingMode>(mode);
  const [peers, setPeers] = useState<TransferPeer[]>([]);
  const [selfId, setSelfId] = useState<string | null>(null);
  const [remotes, setRemotes] = useState<RemoteStream[]>([]);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [micOn, setMicOn] = useState(true);
  const [camOn, setCamOn] = useState(videoEnabled ?? true);
  const [sharing, setSharing] = useState(false);
  const [recording, setRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [layout, setLayout] = useState<MeetingLayout>('grid');
  const [fullscreen, setFullscreen] = useState(false);
  const [toolbarCollapsed, setToolbarCollapsed] = useState(false);
  const [showMembers, setShowMembers] = useState(false);
  const [showChat, setShowChat] = useState(false);
  const [showWhiteboard, setShowWhiteboard] = useState(false);
  const [showFiles, setShowFiles] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [joining, setJoining] = useState(true);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [, setWbTick] = useState(0);
  const [, setFtTick] = useState(0);

  const engineRef = useRef<MeetingMedia | null>(null);
  const wbRef = useRef<WhiteboardService | null>(null);
  const ftRef = useRef<FileTransferService | null>(null);
  const intentionalLeaveRef = useRef(false);
  const recorderRef = useRef<{
    path: string | null; startedAt: number; timer: ReturnType<typeof setInterval> | null; active: boolean;
  }>({ path: null, startedAt: 0, timer: null, active: false });

  const convKey = `room:${roomId}`;

  const showToast = useCallback((kind: ToastState['kind'], message: string) => {
    setToast({ kind, message });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 3200);
    return () => clearTimeout(timer);
  }, [toast]);

  const syncMediaState = useCallback(() => {
    const engine = engineRef.current;
    if (!engine) return;
    setLocalStream(engine.getLocalStream());
    setRemotes(engine.remoteStreams());
    setCamOn(engine.isCameraOn);
    setSharing(engine.isScreenSharing);
  }, []);

  const handleEngineEvent = useCallback((event: MeetingMediaEvent) => {
    if (event.kind === 'info') showToast('info', event.message || '会议提示');
    else if (event.kind === 'success') showToast('success', event.message || '操作成功');
    else if (event.kind === 'warn') showToast('warn', event.message || '请注意');
    else if (event.kind === 'error') showToast('error', event.message || '操作失败');
    else if (event.kind === 'screen-share-stopped') {
      setSharing(false);
      void engineRef.current?.stopScreenShare();
    } else if (event.kind === 'mode-changed' && event.mode) {
      setActiveMode(event.mode);
      showToast('info', `会议已切换为 ${event.mode === 'sfu' ? 'SFU' : 'Mesh'} 模式，正在重连媒体`);
    } else if (event.kind === 'peer-failed') {
      showToast('warn', '有成员连接不稳定，可尝试重新加入');
    }
  }, [showToast]);

  const handleFtEvent = useCallback((event: FileTransferEvent) => {
    if (event.kind === 'incoming-offer') {
      showToast('info', `${event.from || '成员'} 向你发送文件：${event.name}`);
    } else if (event.kind === 'recv-done') {
      showToast('success', `文件已接收：${event.name}`);
    } else if (event.kind === 'send-done') {
      showToast('success', `文件已发送：${event.name}`);
    } else if (event.kind === 'error') {
      showToast('error', event.message || '文件传输失败');
    }
  }, [showToast]);

  /** 初始化媒体/白板/文件传输服务，并订阅原始 WS 消息（覆盖 offer/answer/ice 与 wb-/ft- 协议） */
  useEffect(() => {
    intentionalLeaveRef.current = false;
    setPeers([]);
    setSelfId(null);
    setRemotes([]);
    setJoining(true);

    const sendSignal = (message: any) => signaling.send(message);
    const whiteboard = new WhiteboardService(sendSignal, () => setWbTick((v) => v + 1));
    const fileTransfer = new FileTransferService(
      sendSignal,
      () => setFtTick((v) => v + 1),
      handleFtEvent,
    );
    wbRef.current = whiteboard;
    ftRef.current = fileTransfer;

    const off = signaling.onMessage((msg: any) => {
      engineRef.current?.handleMessage(msg);

      if (msg?.type === 'room-joined') {
        const id = String(msg.selfId || '');
        setSelfId(id || null);
        fileTransfer.setSelfId(id || null);
        setPeers((msg.peers || []).map((p: any) => ({ id: String(p.id), name: String(p.name || p.id) })));
        // 必须在 room-join 被服务端确认后再拉历史，否则服务端因"不在房间中"拒绝
        signaling.send({ type: 'chat-history', roomId, limit: 20 });
        whiteboard.sync();
        setJoining(false);
        return;
      }
      if (msg?.type === 'room-peer-joined') {
        const id = String(msg.id || '');
        setPeers((prev) => [...prev.filter((p) => p.id !== id), { id, name: String(msg.name || id) }]);
        return;
      }
      if (msg?.type === 'room-peer-left') {
        const id = String(msg.id || '');
        setPeers((prev) => prev.filter((p) => p.id !== id));
        return;
      }
      if (msg?.type === 'room-left') {
        // 主动离会/模式切换都会由服务端回一条 room-left；不在此处自动导航，
        // 避免旧连接的回包误关新连接。离会统一由工具栏按钮驱动。
        return;
      }
      if (msg?.type === 'room-mode-changed') {
        const next = msg.mode === 'sfu' ? 'sfu' : 'mesh';
        setActiveMode((prev) => (prev === next ? prev : next));
        return;
      }
      if (msg?.type === 'room-signal' && msg.data) {
        const from = String(msg.from || '');
        const kind = String(msg.data.kind || '');
        if (kind.startsWith('wb-')) whiteboard.onMessage(from, msg.data);
        if (kind.startsWith('ft-')) fileTransfer.onMessage(from, msg.data);
      }
    });

    const engine = new MeetingMedia({
      mode: activeMode,
      roomId,
      name: displayName,
      video: videoEnabled ?? (activeMode === 'mesh'),
      iceServers: signaling.getIceServers?.(),
      send: sendSignal,
      onEvent: handleEngineEvent,
      onChange: syncMediaState,
    });
    engineRef.current = engine;
    void engine.join().then((ok) => {
      if (!ok) {
        setJoining(false);
        showToast('error', '加入会议媒体失败，请检查权限与网络');
      }
      syncMediaState();
    });

    // engine.join() 内部先采集媒体再发 room-join；此处不重复发送，避免服务端广播两次 peer-joined
    return () => {
      off();
      intentionalLeaveRef.current = true;
      engine.leave();
      engineRef.current = null;
      whiteboard.dispose();
      fileTransfer.dispose();
      wbRef.current = null;
      ftRef.current = null;
      signaling.send({ type: 'meeting-end', roomId });

      const recorder = recorderRef.current;
      if (recorder.timer) clearInterval(recorder.timer);
      if (recorder.active) {
        void audioRecorder.stopRecorder().catch(() => undefined);
        if (recorder.path) void RNFS.unlink(recorder.path).catch(() => undefined);
      }
      recorderRef.current = { path: null, startedAt: 0, timer: null, active: false };
    };
  }, [roomId, activeMode, displayName, videoEnabled, handleEngineEvent, handleFtEvent, showToast, syncMediaState]);

  // ---------------- 媒体控制 ----------------

  const toggleMic = () => {
    const next = engineRef.current?.toggleMic();
    if (next === null || next === undefined) return;
    setMicOn(next);
    signaling.send({ type: next ? 'mic-resumed' : 'mic-paused' });
  };

  const toggleCamera = async () => {
    if (!engineRef.current) return;
    setBusyAction('camera');
    try {
      const next = await engineRef.current.toggleCamera();
      if (next !== null) setCamOn(next);
    } finally {
      setBusyAction(null);
    }
  };

  const toggleScreenShare = async () => {
    const engine = engineRef.current;
    if (!engine) return;
    setBusyAction('screen');
    try {
      if (engine.isScreenSharing) await engine.stopScreenShare();
      else await engine.startScreenShare();
      setSharing(engine.isScreenSharing);
    } finally {
      setBusyAction(null);
    }
  };

  // ---------------- 会议录音 ----------------

  const stopRecording = useCallback(async () => {
    const recorder = recorderRef.current;
    if (!recorder.active) return;
    setBusyAction('record');
    try {
      const result = await audioRecorder.stopRecorder();
      if (recorder.timer) clearInterval(recorder.timer);
      const finalPath = String(result || recorder.path || '');
      const uri = finalPath.startsWith('file://') ? finalPath : `file://${finalPath}`;
      const buffer = await api.readFileAsArrayBuffer(uri);
      const durationSec = Math.max(1, Math.round((Date.now() - recorder.startedAt) / 1000));
      await api.uploadBinary('/api/records/upload', buffer, {
        scope: 'meeting',
        kind: 'meeting-voice',
        roomId,
        startedAt: recorder.startedAt,
        durationSec,
        mime: 'audio/mp4',
      });
      // 刷新记录列表（写入后立即可见）
      try { await meetingService.records({ scope: 'meeting', page: 1, pageSize: 1 }); } catch { /* 不影响录音结果 */ }
      showToast('success', '会议录音已上传，记录已刷新');
    } catch (err: any) {
      showToast('error', `录音处理失败：${err?.message || err}`);
    } finally {
      if (recorder.path) { try { await RNFS.unlink(recorder.path); } catch { /* 文件可能已不存在 */ } }
      recorderRef.current = { path: null, startedAt: 0, timer: null, active: false };
      setRecording(false);
      setRecordSeconds(0);
      setBusyAction(null);
    }
  }, [roomId, showToast]);

  const toggleRecording = async () => {
    if (recorderRef.current.active) {
      await stopRecording();
      return;
    }
    setBusyAction('record');
    try {
      const path = `${RNFS.DocumentDirectoryPath}/meeting_${roomId}_${Date.now()}.m4a`;
      await audioRecorder.startRecorder(path);
      const startedAt = Date.now();
      const timer = setInterval(() => {
        setRecordSeconds(Math.floor((Date.now() - startedAt) / 1000));
      }, 1000);
      recorderRef.current = { path, startedAt, timer, active: true };
      setRecording(true);
      showToast('info', '会议录音已开始（仅录制本机麦克风）');
    } catch (err: any) {
      showToast('error', `无法开始录音：${err?.message || err}`);
    } finally {
      setBusyAction(null);
    }
  };

  const doLeave = () => {
    intentionalLeaveRef.current = true;
    onLeave();
  };

  const formatDuration = (sec: number) => `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;

  // ---------------- 渲染 ----------------

  const panelOpen = showChat || showWhiteboard || showFiles;
  const headerRight = (
    <View style={styles.headerRight}>
      <View style={[styles.modeBadge, { backgroundColor: activeMode === 'sfu' ? 'rgba(5,150,105,0.12)' : 'rgba(8,145,178,0.12)' }]}>
        <Text style={[styles.modeText, { color: activeMode === 'sfu' ? '#059669' : '#0891B2' }]}>
          {activeMode === 'sfu' ? 'SFU' : 'MESH'}
        </Text>
      </View>
      {recording ? (
        <View style={styles.recordBadge}>
          <View style={styles.recordDot} />
          <Text style={styles.recordText}>录音 {formatDuration(recordSeconds)}</Text>
        </View>
      ) : null}
      <TouchableOpacity style={styles.headerBtn} onPress={() => setToolbarCollapsed((v) => !v)} accessibilityLabel="工具栏">
        {toolbarCollapsed
          ? <ChevronDown size={18} color="#0891B2" strokeWidth={2.2} />
          : <ChevronUp size={18} color="#0891B2" strokeWidth={2.2} />}
      </TouchableOpacity>
    </View>
  );

  return (
    <View style={[styles.root, { backgroundColor: '#0F172A' }]}>
      {!fullscreen ? (
        <PageHeader
          t={t}
          title={`会议 ${roomId}`}
          right={headerRight}
          onBack={doLeave}
        />
      ) : null}

      {joining ? (
        <View style={styles.joining}>
          <ActivityIndicator size="large" color="#22D3EE" />
          <Text style={styles.joiningText}>正在加入会议…</Text>
        </View>
      ) : null}

      <View style={styles.stageWrap}>
        <MeetingVideoGrid
          t={t}
          localStream={localStream}
          localName={displayName || user.name || '我'}
          localMicOn={micOn}
          localCamOn={camOn}
          remotes={remotes}
          layout={layout}
          fullscreen={fullscreen}
          onToggleLayout={() => setLayout((v) => (v === 'grid' ? 'speaker' : 'grid'))}
          onToggleFullscreen={() => setFullscreen((v) => !v)}
        />
        {!toolbarCollapsed && !fullscreen && showMembers ? (
          <View style={[styles.memberPanel, { backgroundColor: t.surface, borderColor: t.border }]}>
            <Text style={[styles.memberTitle, { color: t.text }]}>成员（{peers.length + 1}）</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false}>
              <View style={styles.memberItem}>
                <Avatar name={displayName || user.name || '我'} size={36} t={t} />
                <Text style={[styles.memberName, { color: t.textSub }]} numberOfLines={1}>我</Text>
                <View style={styles.memberIcons}>
                  {!micOn ? <MicOff size={12} color="#EF4444" /> : <Mic size={12} color="#059669" />}
                  {!camOn ? <VideoOff size={12} color="#EF4444" /> : <Video size={12} color="#059669" />}
                </View>
              </View>
              {peers.map((peer) => (
                <View key={peer.id} style={styles.memberItem}>
                  <Avatar name={peer.name || peer.id} size={36} t={t} />
                  <Text style={[styles.memberName, { color: t.textSub }]} numberOfLines={1}>{peer.name || peer.id}</Text>
                </View>
              ))}
            </ScrollView>
          </View>
        ) : null}
      </View>

      {!toolbarCollapsed && !fullscreen && panelOpen ? (
        <View style={styles.panels}>
          {showChat ? (
            <MeetingChatPanel t={t} user={user} roomId={roomId} convKey={convKey} onClose={() => setShowChat(false)} />
          ) : null}
          {showWhiteboard && wbRef.current ? (
            <WhiteboardCanvas t={t} service={wbRef.current} onClose={() => setShowWhiteboard(false)} />
          ) : null}
          {showFiles && ftRef.current ? (
            <FileTransferPanel
              t={t}
              service={ftRef.current}
              peers={peers}
              selfId={selfId}
              onClose={() => setShowFiles(false)}
            />
          ) : null}
        </View>
      ) : null}

      {!toolbarCollapsed && !fullscreen ? (
        <MeetingControls
          t={t}
          micOn={micOn}
          camOn={camOn}
          sharing={sharing}
          recording={recording}
          layout={layout}
          membersOpen={showMembers}
          chatOpen={showChat}
          whiteboardOpen={showWhiteboard}
          filesOpen={showFiles}
          fullscreen={fullscreen}
          busyAction={busyAction}
          onMic={toggleMic}
          onCamera={toggleCamera}
          onChat={() => { setShowChat((v) => !v); setShowWhiteboard(false); setShowFiles(false); }}
          onWhiteboard={() => { setShowWhiteboard((v) => !v); setShowChat(false); setShowFiles(false); }}
          onFiles={() => { setShowFiles((v) => !v); setShowChat(false); setShowWhiteboard(false); }}
          onScreenShare={toggleScreenShare}
          onRecord={toggleRecording}
          onLayout={() => setLayout((v) => (v === 'grid' ? 'speaker' : 'grid'))}
          onMembers={() => setShowMembers((v) => !v)}
          onFullscreen={() => setFullscreen((v) => !v)}
          onHangup={() => {
            Alert.alert('离开会议', '确定要离开当前会议吗？', [
              { text: '取消', style: 'cancel' },
              { text: '离开', style: 'destructive', onPress: doLeave },
            ]);
          }}
        />
      ) : null}

      {toast ? (
        <View style={[
          styles.toast,
          toast.kind === 'error' && styles.toastError,
          toast.kind === 'warn' && styles.toastWarn,
          toast.kind === 'success' && styles.toastSuccess,
        ]}>
          <Text style={styles.toastText}>{toast.message}</Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#0F172A' },
  headerRight: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  modeBadge: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 8 },
  modeText: { fontSize: 10, fontWeight: '800', letterSpacing: 0.6 },
  recordBadge: { flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: 'rgba(239,68,68,0.15)', paddingHorizontal: 8, paddingVertical: 4, borderRadius: 8 },
  recordDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: '#EF4444' },
  recordText: { color: '#FCA5A5', fontSize: 10, fontWeight: '700' },
  headerBtn: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center', borderRadius: 8, backgroundColor: 'rgba(8,145,178,0.1)' },
  joining: { position: 'absolute', left: 0, right: 0, top: '40%', alignItems: 'center', zIndex: 10 },
  joiningText: { color: '#CBD5E1', fontSize: 13, marginTop: 12 },
  stageWrap: { flex: 1, minHeight: 200 },
  memberPanel: { marginHorizontal: 12, marginBottom: 6, borderRadius: 12, borderWidth: 1, padding: 10 },
  memberTitle: { fontSize: 13, fontWeight: '700', marginBottom: 8 },
  memberItem: { alignItems: 'center', marginRight: 12, width: 52 },
  memberName: { fontSize: 10, marginTop: 4 },
  memberIcons: { flexDirection: 'row', gap: 4, marginTop: 2 },
  panels: {},
  toast: { position: 'absolute', left: 18, right: 18, top: 62, paddingHorizontal: 14, paddingVertical: 11, borderRadius: 10, backgroundColor: '#1E3A5F', zIndex: 20, shadowColor: '#000', shadowOpacity: 0.2, shadowRadius: 6, elevation: 4 },
  toastError: { backgroundColor: '#7F1D1D' },
  toastWarn: { backgroundColor: '#78350F' },
  toastSuccess: { backgroundColor: '#065F46' },
  toastText: { color: '#F8FAFC', fontSize: 13, lineHeight: 18 },
});
