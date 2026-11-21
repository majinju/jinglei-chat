/**
 * 白板画布 —— react-native-svg + PanResponder，笔迹归一化坐标，支持同步/撤销/重做/清空。
 */
import React, { useRef, useState } from 'react';
import {
  View, Text, StyleSheet, TouchableOpacity, PanResponder,
} from 'react-native';
import Svg, { Polyline, Circle } from 'react-native-svg';
import { Undo2, Redo2, Trash2, RefreshCw, X } from 'lucide-react-native';
import { ThemeTokens } from '../ui';
import { WhiteboardService, WB_COLORS, WB_WIDTHS } from '../../services/whiteboard';

export default function WhiteboardCanvas({ t, service, onClose }: {
  t: ThemeTokens; service: WhiteboardService; onClose: () => void;
}) {
  const size = useRef({ w: 1, h: 1 });
  const [color, setColor] = useState(service.color);
  const [width, setWidth] = useState(service.width);

  const normalize = (pageX: number, pageY: number): [number, number] => [
    Math.min(1, Math.max(0, pageX / Math.max(size.current.w, 1))),
    Math.min(1, Math.max(0, pageY / Math.max(size.current.h, 1))),
  ];

  const pan = useRef(PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderGrant: (e) => {
      const [x, y] = normalize(e.nativeEvent.pageX, e.nativeEvent.pageY);
      service.begin(x, y);
    },
    onPanResponderMove: (e) => {
      const [x, y] = normalize(e.nativeEvent.pageX, e.nativeEvent.pageY);
      service.move(x, y);
    },
    onPanResponderRelease: () => service.end(),
    onPanResponderTerminate: () => service.end(),
  })).current;

  const strokes = service.getStrokes();
  const hasStrokes = strokes.length > 0;

  return (
    <View style={[styles.panel, { backgroundColor: t.surface, borderTopColor: t.border }]}>
      <View style={styles.header}>
        <Text style={[styles.title, { color: t.text }]}>协作白板</Text>
        <View style={styles.headerActions}>
          <TouchableOpacity style={styles.iconBtn} onPress={() => service.sync()} accessibilityLabel="同步画布">
            <RefreshCw size={18} color={t.primary} strokeWidth={2} />
          </TouchableOpacity>
          <TouchableOpacity style={[styles.iconBtn, !service.canUndo && styles.disabled]} disabled={!service.canUndo} onPress={() => service.undo()} accessibilityLabel="撤销">
            <Undo2 size={18} color={service.canUndo ? t.primary : t.textSub} strokeWidth={2} />
          </TouchableOpacity>
          <TouchableOpacity style={[styles.iconBtn, !service.canRedo && styles.disabled]} disabled={!service.canRedo} onPress={() => service.redo()} accessibilityLabel="重做">
            <Redo2 size={18} color={service.canRedo ? t.primary : t.textSub} strokeWidth={2} />
          </TouchableOpacity>
          <TouchableOpacity style={[styles.iconBtn, !hasStrokes && styles.disabled]} disabled={!hasStrokes} onPress={() => service.clear()} accessibilityLabel="清空">
            <Trash2 size={18} color={hasStrokes ? '#EF4444' : t.textSub} strokeWidth={2} />
          </TouchableOpacity>
          <TouchableOpacity style={styles.iconBtn} onPress={onClose} accessibilityLabel="关闭白板">
            <X size={18} color={t.textSub} strokeWidth={2} />
          </TouchableOpacity>
        </View>
      </View>

      <View
        style={styles.canvas}
        onLayout={(e) => { size.current = { w: e.nativeEvent.layout.width, h: e.nativeEvent.layout.height }; }}
        {...pan.panHandlers}
      >
        <Svg width="100%" height="100%" pointerEvents="none">
          {strokes.map((stroke, i) => {
            const points = stroke.points.map((p) => `${p[0] * size.current.w},${p[1] * size.current.h}`).join(' ');
            return stroke.points.length === 1 ? (
              <Circle
                key={`${i}-${stroke.author}`}
                cx={stroke.points[0][0] * size.current.w}
                cy={stroke.points[0][1] * size.current.h}
                r={Math.max(1.5, stroke.width / 2)}
                fill={stroke.color}
              />
            ) : (
              <Polyline
                key={`${i}-${stroke.author}`}
                points={points}
                fill="none"
                stroke={stroke.color}
                strokeWidth={stroke.width}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            );
          })}
        </Svg>
        {!hasStrokes ? (
          <View style={styles.canvasEmpty} pointerEvents="none">
            <Text style={[styles.canvasEmptyText, { color: t.textSub }]}>在此区域手写或绘图，笔迹将实时同步给所有成员</Text>
          </View>
        ) : null}
      </View>

      <View style={styles.toolbar}>
        <View style={styles.colors}>
          {WB_COLORS.map((c) => (
            <TouchableOpacity
              key={c}
              onPress={() => { service.setColor(c); setColor(c); }}
              style={[styles.swatch, { backgroundColor: c, borderColor: color === c ? t.primary : 'transparent' }]}
              accessibilityLabel={`颜色 ${c}`}
            />
          ))}
        </View>
        <View style={styles.widths}>
          {WB_WIDTHS.map((w) => (
            <TouchableOpacity
              key={w}
              onPress={() => { service.setWidth(w); setWidth(w); }}
              style={[styles.widthBtn, width === w && { backgroundColor: t.primary, borderColor: t.primary }]}
              accessibilityLabel={`笔宽 ${w}`}
            >
              <View style={{ width: w + 2, height: w + 2, borderRadius: (w + 2) / 2, backgroundColor: width === w ? '#fff' : t.textSub }} />
            </TouchableOpacity>
          ))}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { height: 360, borderTopWidth: StyleSheet.hairlineWidth, margin: 10, marginTop: 0, borderRadius: 14, overflow: 'hidden' },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 12, paddingVertical: 8 },
  title: { fontSize: 15, fontWeight: '700' },
  headerActions: { flexDirection: 'row', alignItems: 'center' },
  iconBtn: { width: 34, height: 34, alignItems: 'center', justifyContent: 'center', borderRadius: 8 },
  disabled: { opacity: 0.35 },
  canvas: { flex: 1, backgroundColor: '#FBFDFF', marginHorizontal: 10, borderRadius: 10, overflow: 'hidden' },
  canvasEmpty: { position: 'absolute', left: 0, right: 0, top: '45%', alignItems: 'center', paddingHorizontal: 24 },
  canvasEmptyText: { fontSize: 13, textAlign: 'center' },
  toolbar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 12, paddingVertical: 8 },
  colors: { flexDirection: 'row', gap: 9 },
  swatch: { width: 24, height: 24, borderRadius: 12, borderWidth: 2 },
  widths: { flexDirection: 'row', gap: 6 },
  widthBtn: { width: 34, height: 34, borderRadius: 8, borderWidth: 1, borderColor: '#E2E8F0', alignItems: 'center', justifyContent: 'center' },
});
