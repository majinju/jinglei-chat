/**
 * 通话浮层 —— 1:1 语音/视频通话完整实现（WebRTC 媒体 + 信令闭环 + 视觉）。
 * 协议对齐 Web 端 VoiceClient：calling/incoming/accepted/offer/answer/ice、
 * rejected/busy/hangup、reset-call、call-end。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert, Animated, Modal, StyleSheet, Text, TouchableOpacity, View,
} from 'react-native';
import { MediaStream, RTCView } from 'react-native-webrtc';
import {
  Mic, MicOff, Video, VideoOff, Volume2, Phone, PhoneOff, Signal,
} from 'lucide-react-native';
import { signaling } from '../../services/signaling';
import { CallMedia, isSpeakerAvailable } from '../../services/callMedia';
import type { CallMediaCallbacks } from '../../services/callMedia';
import { useStore } from '../../store';
import { LocalUser } from '../../storage';
import { Avatar, ThemeTokens } from '../../components/ui';

const BRAND = {
  primary: '#0891B2',
  accent: '#22D3EE',
  success: '#059669',
  danger: '#EF4444',
  scrim: 'rgba(4, 20, 28, 0.94)',
};

const HANGUP_TEXT: Record<string, string> = {
  hangup: '对方已挂断',
  rejected: '对方拒绝了通话',
  busy: '对方正在通话中',
  decline: '已拒接通话',
  'answered-elsewhere': '对方已在其他设备接听',
  'peer-left': '对方已离线',
  'signal-lost': '对方信令中断，通话已结束',
  stale: '对方通话已结束',
  failed: '通话失败',
  'mic-unavailable': '对方设备无法使用麦克风',
};

const CONNECT_TIMEOUT_MS = 25_000;

type Phase = 'idle' | 'incoming' | 'calling' | 'connecting' | 'connected';

interface CallInfo {
  /** 信令终端编号（仅用于路由 SDP/ICE/hangup，不展示给用户） */
  peerId: string;
  /** 账号 userId（call-end 落库必须使用） */
  peerUserId: number;
  name: string;
  avatarUrl?: string;
  video: boolean;
  callId: string;
  role: 'caller' | 'callee';
}

function formatTimer(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

/** 通话中的声波动画：纯 SVG 无关，使用原生驱动避免掉帧 */
function Waveform({ active, color }: { active: boolean; color: string }) {
  const values = useRef<Animated.Value[]>(Array.from({ length: 7 }, () => new Animated.Value(0.3)));

  useEffect(() => {
    if (!active) return;
    const loops = values.current.map((v, i) => {
      v.setValue(0.3);
      return Animated.loop(
        Animated.sequence([
          Animated.timing(v, {
            toValue: 0.45 + ((i * 3) % 5) * 0.12,
            duration: 420 + i * 80,
            useNativeDriver: true,
          }),
          Animated.timing(v, { toValue: 0.3, duration: 380 + i * 60, useNativeDriver: true }),
        ]),
      );
    });
    loops.forEach((loop) => loop.start());
    return () => loops.forEach((loop) => loop.stop());
  }, [active]);

  return (
    <View style={styles.wave}>
      {values.current.map((v, i) => (
        <Animated.View key={i} style={[styles.waveBar, { backgroundColor: color, transform: [{ scaleY: v }] }]} />
      ))}
    </View>
  );
}

/** 呼叫中头像外圈的扩散脉冲 */
function PulseRing({ color }: { color: string }) {
  const value = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(value, { toValue: 1, duration: 1400, useNativeDriver: true }),
        Animated.timing(value, { toValue: 0, duration: 200, useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [value]);

  const scale = value.interpolate({ inputRange: [0, 1], outputRange: [1, 1.4] });
  const opacity = value.interpolate({ inputRange: [0, 1], outputRange: [0.6, 0] });
  return (
    <Animated.View
      style={[styles.pulseRing, { borderColor: color, transform: [{ scale }], opacity }]}
      pointerEvents="none"
    />
  );
}

/** 圆形操作按钮：44px 以上触控目标，统一图标与配色 */
function CallButton({
  label, active, color, onPress, children,
}: {
  label: string;
  active?: boolean;
  color: string;
  onPress: () => void;
  children: React.ReactNode;
}) {
  const circleStyle = { backgroundColor: active ? color : 'rgba(255,255,255,0.14)' };
  return (
    <TouchableOpacity style={styles.controlItem} onPress={onPress} activeOpacity={0.8}>
      <View style={[styles.controlCircle, circleStyle]}>
        {children}
      </View>
      <Text style={styles.controlLabel}>{label}</Text>
    </TouchableOpacity>
  );
}

export default function CallOverlay({ t, user: _user }: { t: ThemeTokens; user: LocalUser }) {
  const event = useStore((s) => s.event);
  const friends = useStore((s) => s.friends);
  const profileCache = useStore((s) => s.profileCache);

  const [phase, setPhase] = useState<Phase>('idle');
  const [info, setInfo] = useState<CallInfo | null>(null);
  const [muted, setMuted] = useState(false);
  const [cameraOn, setCameraOn] = useState(true);
  const [speakerOn, setSpeakerOn] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [localHasVideo, setLocalHasVideo] = useState(false);
  const [remoteHasVideo, setRemoteHasVideo] = useState(false);
  const [statusHint, setStatusHint] = useState('');

  const infoRef = useRef<CallInfo | null>(null);
  const phaseRef = useRef<Phase>('idle');
  const engineRef = useRef<CallMedia | null>(null);
  const startedAtRef = useRef(0);
  const answeredAtRef = useRef(0);
  const lastNonceRef = useRef(0);
  const pendingOfferRef = useRef<any>(null);
  const processingOfferRef = useRef(false);
  const connectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const speakerAvailable = useMemo(() => isSpeakerAvailable(), []);

  const updatePhase = useCallback((p: Phase) => {
    phaseRef.current = p;
    setPhase(p);
  }, []);

  const updateInfo = useCallback((next: CallInfo | null) => {
    infoRef.current = next;
    setInfo(next);
  }, []);

  const clearConnectTimer = useCallback(() => {
    if (connectTimerRef.current) clearTimeout(connectTimerRef.current);
    connectTimerRef.current = null;
  }, []);

  const resetUi = useCallback(() => {
    clearConnectTimer();
    setMuted(false);
    setCameraOn(true);
    setSpeakerOn(false);
    setElapsed(0);
    setLocalStream(null);
    setRemoteStream(null);
    setLocalHasVideo(false);
    setRemoteHasVideo(false);
    setStatusHint('');
    pendingOfferRef.current = null;
    processingOfferRef.current = false;
    answeredAtRef.current = 0;
    startedAtRef.current = 0;
  }, [clearConnectTimer]);

  /** 统一收尾：关闭媒体、可选上报 call-end + hangup、复位全部状态 */
  const endCall = useCallback((reason: string, local: boolean) => {
    const cur = infoRef.current;
    clearConnectTimer();
    if (engineRef.current) {
      engineRef.current.close();
      engineRef.current = null;
    }
    if (local && cur && cur.peerUserId) {
      const answered = !!answeredAtRef.current;
      const startedAt = answeredAtRef.current || startedAtRef.current || Date.now();
      const durationSec = answered
        ? Math.max(0, Math.round((Date.now() - startedAt) / 1000))
        : 0;
      signaling.send({
        type: 'call-end',
        scope: 'dm',
        peerId: cur.peerUserId,
        kind: cur.video ? 'video' : 'voice',
        startedAt,
        durationSec,
        answered,
      });
      if (cur.peerId) {
        signaling.send({ type: 'hangup', to: cur.peerId, reason, callId: cur.callId });
      }
    }
    signaling.setInCall(false);
    resetUi();
    updateInfo(null);
    updatePhase('idle');
  }, [clearConnectTimer, resetUi, updateInfo, updatePhase]);

  const makeCallbacks = useCallback((): CallMediaCallbacks => ({
    onIceCandidate: (candidate) => {
      const cur = infoRef.current;
      if (cur?.peerId) signaling.send({ type: 'ice', to: cur.peerId, candidate });
    },
    onRemoteStream: (stream, hasVideo) => {
      setRemoteStream(stream);
      setRemoteHasVideo(hasVideo);
    },
    onLocalStream: (stream, hasVideo) => {
      setLocalStream(stream);
      setLocalHasVideo(hasVideo);
    },
    onConnected: () => {
      clearConnectTimer();
      answeredAtRef.current = Date.now();
      setStatusHint('');
      updatePhase('connected');
    },
    onDisconnected: () => {
      setStatusHint('连接不稳定，正在尝试恢复…');
    },
    onFailed: (message) => {
      Alert.alert('通话失败', message);
      endCall('failed', true);
    },
    onCameraFallback: (message) => {
      setLocalHasVideo(false);
      setStatusHint(message);
      // 与 Web 端一致：告诉对端本端没有画面，避免对方一直盯着黑屏
      signaling.send({ type: 'video-off' });
      Alert.alert('摄像头不可用', message);
    },
  }), [clearConnectTimer, endCall, updatePhase]);

  const getEngine = useCallback(() => {
    if (!engineRef.current) {
      engineRef.current = new CallMedia(signaling.getIceServers(), makeCallbacks());
    }
    return engineRef.current;
  }, [makeCallbacks]);

  const startConnectTimer = useCallback(() => {
    clearConnectTimer();
    connectTimerRef.current = setTimeout(() => {
      if (phaseRef.current === 'connecting') {
        Alert.alert('连接超时', '未能建立通话连接，请重试');
        endCall('failed', true);
      }
    }, CONNECT_TIMEOUT_MS);
  }, [clearConnectTimer, endCall]);

  const applyOffer = useCallback(async (sdp: string) => {
    if (processingOfferRef.current || !sdp) return;
    processingOfferRef.current = true;
    try {
      const cur = infoRef.current;
      if (!cur) return;
      const desc = await getEngine().acceptOffer(sdp, cur.video);
      signaling.send({ type: 'answer', to: cur.peerId, sdp: desc });
      startConnectTimer();
    } catch (err: any) {
      Alert.alert('接听失败', err?.message || '无法建立通话连接');
      endCall('failed', true);
    } finally {
      processingOfferRef.current = false;
    }
  }, [endCall, getEngine, startConnectTimer]);

  const startOutgoing = useCallback(async () => {
    const cur = infoRef.current;
    if (!cur) return;
    try {
      const desc = await getEngine().createOffer(cur.video);
      signaling.send({ type: 'offer', to: cur.peerId, sdp: desc });
      startConnectTimer();
    } catch (err: any) {
      Alert.alert('呼叫失败', err?.message || '无法发起通话');
      endCall('failed', true);
    }
  }, [endCall, getEngine, startConnectTimer]);

  /**
   * 高频媒体信令直接订阅 WebSocket，避开 store 单槽 event 在连续 ICE 时互相覆盖。
   * store.onServerMessage 仍会 emit 同名 call:*，但这里不再消费，避免重复处理。
   */
  const handleRealtime = useCallback((msg: any) => {
    const phase = phaseRef.current;
    if (phase === 'idle') return;
    const p = msg || {};
    if (msg.type === 'offer') {
      if (phase === 'incoming') pendingOfferRef.current = p.sdp || null;
      else applyOffer(p.sdp);
    } else if (msg.type === 'answer') {
      if (!p.sdp) return;
      getEngine().setAnswer(p.sdp).catch(() => {
        Alert.alert('通话失败', '无法完成媒体协商');
        endCall('failed', true);
      });
    } else if (msg.type === 'ice') {
      if (p.candidate) getEngine().addRemoteCandidate(p.candidate);
    }
  }, [applyOffer, endCall, getEngine]);

  useEffect(() => signaling.onMessage(handleRealtime), [handleRealtime]);

  /** 好友名解析：优先好友列表，其次资料缓存；绝不回退为终端编号 */
  const resolveName = useCallback((userId: number, fallback?: string): string => {
    if (userId) {
      const fromFriends = friends.find((f) => f.id === userId);
      if (fromFriends?.name) return fromFriends.name;
      const cached = profileCache[userId];
      if (cached?.name) return cached.name;
    }
    if (fallback && !/^\d{5,}$/.test(fallback)) return fallback;
    return '对方';
  }, [friends, profileCache]);

  const resolveAvatar = useCallback((userId: number): string | undefined => {
    if (!userId) return undefined;
    return friends.find((f) => f.id === userId)?.avatarUrl || profileCache[userId]?.avatarUrl;
  }, [friends, profileCache]);

  // ---- 信令事件闭环 ----
  useEffect(() => {
    if (!event || event.nonce === lastNonceRef.current) return;
    lastNonceRef.current = event.nonce;
    const p = event.payload || {};

    switch (event.type) {
      case 'call:incoming': {
        const peerUserId = Number(p.fromUserId) || 0;
        const peerId = String(p.from || '');
        updateInfo({
          peerId,
          peerUserId,
          name: resolveName(peerUserId, p.name),
          avatarUrl: resolveAvatar(peerUserId),
          video: !!p.video,
          callId: p.callId || '',
          role: 'callee',
        });
        startedAtRef.current = Date.now();
        pendingOfferRef.current = null;
        updatePhase('incoming');
        signaling.setInCall(true);
        break;
      }
      case 'call:calling': {
        const peerUserId = Number(p.toUserId) || 0;
        updateInfo({
          peerId: String(p.to || ''),
          peerUserId,
          name: resolveName(peerUserId, p.name),
          avatarUrl: resolveAvatar(peerUserId),
          video: signaling.consumeOutgoingVideo(),
          callId: p.callId || '',
          role: 'caller',
        });
        startedAtRef.current = Date.now();
        updatePhase('calling');
        signaling.setInCall(true);
        break;
      }
      case 'call:accepted': {
        const cur = infoRef.current;
        if (!cur || phaseRef.current !== 'calling') break;
        updateInfo({
          ...cur,
          peerId: p.from ? String(p.from) : cur.peerId,
          peerUserId: p.fromUserId ? Number(p.fromUserId) : cur.peerUserId,
          callId: p.callId || cur.callId,
        });
        updatePhase('connecting');
        startOutgoing();
        break;
      }
      case 'call:ended': {
        if (phaseRef.current === 'idle') break;
        const reason = p.reason || p.type || 'hangup';
        if (reason === 'rejected' || reason === 'busy' || reason === 'mic-unavailable') {
          Alert.alert('通话结束', HANGUP_TEXT[reason] || '通话已结束');
        }
        endCall(reason, false);
        break;
      }
      default:
        break;
    }
  }, [
    event, resolveName, resolveAvatar, updateInfo, updatePhase,
    startOutgoing, applyOffer, getEngine, endCall,
  ]);

  // 好友列表异步到达时，把尚未解析出姓名的通话标题补齐
  useEffect(() => {
    const cur = infoRef.current;
    if (!cur || cur.name !== '对方') return;
    const nextName = resolveName(cur.peerUserId);
    if (nextName !== '对方') {
      updateInfo({ ...cur, name: nextName, avatarUrl: resolveAvatar(cur.peerUserId) || cur.avatarUrl });
    }
  }, [resolveName, resolveAvatar, updateInfo]);

  // ---- 计时 ----
  useEffect(() => {
    if (phase !== 'connected') return;
    const tick = () => {
      setElapsed(Math.max(0, Math.floor((Date.now() - (answeredAtRef.current || Date.now())) / 1000)));
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [phase]);

  // ---- 卸载时兜底清理 ----
  useEffect(() => () => {
    if (engineRef.current) {
      engineRef.current.close();
      engineRef.current = null;
    }
    clearConnectTimer();
  }, [clearConnectTimer]);

  const doAccept = () => {
    const cur = infoRef.current;
    if (!cur || phaseRef.current !== 'incoming') return;
    signaling.send({ type: 'accept', to: cur.peerId, callId: cur.callId });
    signaling.setInCall(true);
    updatePhase('connecting');
    const sdp = pendingOfferRef.current;
    if (sdp) {
      pendingOfferRef.current = null;
      applyOffer(sdp);
    }
  };

  const doReject = () => {
    const cur = infoRef.current;
    if (!cur || phaseRef.current !== 'incoming') return;
    signaling.send({ type: 'reject', to: cur.peerId, reason: 'decline', callId: cur.callId });
    endCall('decline', true);
  };

  const doHangup = () => {
    if (phaseRef.current === 'idle') return;
    endCall('hangup', true);
  };

  const toggleMute = () => {
    const next = !muted;
    engineRef.current?.setMuted(next);
    setMuted(next);
  };

  const toggleCamera = () => {
    const next = !cameraOn;
    engineRef.current?.setCameraEnabled(next);
    setCameraOn(next);
  };

  const toggleSpeaker = () => {
    const next = !speakerOn;
    if (engineRef.current?.setSpeaker(next) !== false) setSpeakerOn(next);
  };

  if (phase === 'idle' || !info) return null;

  const isVideoStage = phase === 'connected' && remoteHasVideo && !!remoteStream;
  const title = info.name;
  const subtitle = info.video ? '视频通话' : '语音通话';
  const statusText =
    phase === 'incoming' ? `邀请你进行${subtitle}…`
      : phase === 'calling' ? '正在呼叫…'
        : phase === 'connecting' ? '正在建立连接…'
          : `通话中 · ${subtitle}`;

  return (
    <Modal
      visible
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={() => undefined}
    >
      <View style={[styles.root, { backgroundColor: BRAND.scrim }]}>
        {isVideoStage ? (
          <>
            <RTCView
              streamURL={remoteStream?.toURL()}
              style={styles.remoteVideo}
              objectFit="cover"
              zOrder={0}
            />
            <View style={styles.videoTopBar}>
              <View style={[styles.signalChip, { backgroundColor: BRAND.success }]}>
                <Signal size={14} color="#fff" strokeWidth={2.4} />
              </View>
              <Text style={styles.videoName} numberOfLines={1}>{title}</Text>
              <Text style={styles.videoTimer}>{formatTimer(elapsed)}</Text>
            </View>
            {localHasVideo && localStream ? (
              <View style={styles.pip}>
                <RTCView
                  streamURL={localStream.toURL()}
                  style={styles.pipVideo}
                  objectFit="cover"
                  mirror
                  zOrder={1}
                />
                {muted ? <View style={styles.pipMuted}><MicOff size={13} color="#fff" /></View> : null}
              </View>
            ) : null}
            {statusHint ? <Text style={styles.videoHint}>{statusHint}</Text> : null}
          </>
        ) : (
          <View style={[styles.card, { backgroundColor: t.surface }]}>
            <View style={styles.avatarWrap}>
              {(phase === 'calling' || phase === 'connecting') && <PulseRing color={BRAND.accent} />}
              <View style={[styles.avatarHalo, { backgroundColor: BRAND.primary }]}>
                <Avatar name={title} uri={info.avatarUrl} size={104} t={t} />
              </View>
            </View>
            <Text style={[styles.name, { color: t.text }]} numberOfLines={1}>{title}</Text>
            <Text style={[styles.subtitle, { color: t.textSub }]}>
              {phase === 'connected' ? `通话中 · ${subtitle}` : statusText}
            </Text>
            {phase === 'connected' ? (
              <Text style={[styles.timer, { color: BRAND.primary }]}>{formatTimer(elapsed)}</Text>
            ) : null}
            {(phase === 'connected' || phase === 'connecting') && (
              <Waveform active={phase === 'connected'} color={BRAND.accent} />
            )}
            {statusHint ? <Text style={[styles.hint, { color: t.textSub }]}>{statusHint}</Text> : null}
          </View>
        )}

        {phase === 'incoming' ? (
          <View style={styles.incomingActions}>
            <TouchableOpacity style={styles.incomingItem} onPress={doReject} activeOpacity={0.8}>
              <View style={[styles.roundBtn, { backgroundColor: BRAND.danger }]}>
                <PhoneOff size={30} color="#fff" strokeWidth={2.2} />
              </View>
              <Text style={styles.incomingLabel}>拒接</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.incomingItem} onPress={doAccept} activeOpacity={0.8}>
              <View style={[styles.roundBtn, { backgroundColor: BRAND.success }]}>
                <Phone size={30} color="#fff" strokeWidth={2.2} />
              </View>
              <Text style={styles.incomingLabel}>接听</Text>
            </TouchableOpacity>
          </View>
        ) : null}

        {phase === 'calling' ? (
          <TouchableOpacity style={[styles.cancelBtn, { backgroundColor: BRAND.danger }]} onPress={doHangup} activeOpacity={0.8}>
            <PhoneOff size={20} color="#fff" strokeWidth={2.2} />
            <Text style={styles.cancelText}>取消呼叫</Text>
          </TouchableOpacity>
        ) : null}

        {(phase === 'connected' || phase === 'connecting') ? (
          <View style={styles.controls}>
            <CallButton label={muted ? '取消静音' : '静音'} active={muted} color={BRAND.primary} onPress={toggleMute}>
              {muted ? <MicOff size={26} color="#fff" strokeWidth={2} /> : <Mic size={26} color="#fff" strokeWidth={2} />}
            </CallButton>
            {info.video && localHasVideo ? (
              <CallButton label={cameraOn ? '关闭摄像头' : '开启摄像头'} active={!cameraOn} color={BRAND.primary} onPress={toggleCamera}>
                {cameraOn ? <Video size={26} color="#fff" strokeWidth={2} /> : <VideoOff size={26} color="#fff" strokeWidth={2} />}
              </CallButton>
            ) : null}
            {speakerAvailable ? (
              <CallButton label={speakerOn ? '关闭免提' : '免提'} active={speakerOn} color={BRAND.primary} onPress={toggleSpeaker}>
                <Volume2 size={26} color="#fff" strokeWidth={2} />
              </CallButton>
            ) : null}
            <CallButton label="挂断" active color={BRAND.danger} onPress={doHangup}>
              <PhoneOff size={26} color="#fff" strokeWidth={2} />
            </CallButton>
          </View>
        ) : null}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
    paddingVertical: 40,
  },
  card: {
    width: '100%',
    maxWidth: 380,
    borderRadius: 20,
    paddingVertical: 36,
    paddingHorizontal: 24,
    alignItems: 'center',
    shadowColor: '#000',
    shadowOpacity: 0.25,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 10 },
    elevation: 12,
  },
  avatarWrap: {
    width: 132,
    height: 132,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 18,
  },
  avatarHalo: {
    width: 120,
    height: 120,
    borderRadius: 60,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#0891B2',
    shadowOpacity: 0.35,
    shadowRadius: 18,
    elevation: 8,
  },
  pulseRing: {
    position: 'absolute',
    width: 126,
    height: 126,
    borderRadius: 63,
    borderWidth: 2,
  },
  name: { fontSize: 23, fontWeight: '700', marginTop: 4 },
  subtitle: { fontSize: 14, marginTop: 8 },
  timer: { fontSize: 16, fontWeight: '700', marginTop: 14, letterSpacing: 1 },
  wave: { flexDirection: 'row', height: 46, alignItems: 'center', marginTop: 16, gap: 5 },
  waveBar: { width: 4, height: 42, borderRadius: 2 },
  hint: { fontSize: 12, marginTop: 12, textAlign: 'center' },

  incomingActions: { flexDirection: 'row', gap: 72, marginTop: 36 },
  incomingItem: { alignItems: 'center' },
  roundBtn: {
    width: 68,
    height: 68,
    borderRadius: 34,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOpacity: 0.25,
    shadowRadius: 12,
    elevation: 6,
  },
  incomingLabel: { color: '#fff', fontSize: 13, marginTop: 10, fontWeight: '600' },

  cancelBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    marginTop: 34,
    borderRadius: 24,
    paddingVertical: 14,
    paddingHorizontal: 28,
    minHeight: 48,
  },
  cancelText: { color: '#fff', fontSize: 15, fontWeight: '600' },

  controls: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'center',
    gap: 18,
    marginTop: 36,
    width: '100%',
  },
  controlItem: { alignItems: 'center', minWidth: 56 },
  controlCircle: {
    width: 56,
    height: 56,
    borderRadius: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  controlLabel: { color: '#fff', fontSize: 11, marginTop: 8, fontWeight: '500' },

  remoteVideo: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
  videoTopBar: {
    position: 'absolute',
    top: 44,
    left: 18,
    right: 18,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 16,
    backgroundColor: 'rgba(0,0,0,0.38)',
  },
  signalChip: { width: 26, height: 26, borderRadius: 13, alignItems: 'center', justifyContent: 'center' },
  videoName: { flex: 1, color: '#fff', fontSize: 15, fontWeight: '600' },
  videoTimer: { color: '#fff', fontSize: 15, fontWeight: '700', fontVariant: ['tabular-nums'] },
  pip: {
    position: 'absolute',
    top: 96,
    right: 18,
    width: 108,
    height: 148,
    borderRadius: 16,
    overflow: 'hidden',
    borderWidth: 2,
    borderColor: 'rgba(255,255,255,0.75)',
    backgroundColor: '#000',
  },
  pipVideo: { width: '100%', height: '100%' },
  pipMuted: {
    position: 'absolute',
    bottom: 6,
    right: 6,
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: BRAND.danger,
    alignItems: 'center',
    justifyContent: 'center',
  },
  videoHint: {
    position: 'absolute',
    bottom: 132,
    alignSelf: 'center',
    color: '#fff',
    fontSize: 12,
    backgroundColor: 'rgba(0,0,0,0.45)',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 12,
  },
});
