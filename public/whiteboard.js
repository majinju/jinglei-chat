'use strict';

/**
 * 多人白板：Canvas 手绘 + 通过信令层 room-signal 同步笔迹。
 *
 * 协议（data.kind 前缀 wb-）：
 *   wb-stroke  { from, color, width, points:[[x,y],...], finalized }
 *   wb-undo    { from }         — 请求全员撤销该人的最后一笔
 *   wb-clear   { from }         — 请求全员清空
 *   wb-sync    { from, strokes } — 新加入者向房间内某人请求完整画布
 *   wb-state   { to, strokes }  — 完整画布应答
 *
 * 坐标使用 0~1 归一化值，不同屏幕尺寸下画面一致。
 */
class Whiteboard {
  constructor(options = {}) {
    this.send = options.send ?? (() => {});
    this.onChange = options.onChange ?? (() => {});
    this.canvas = null;
    this.ctx = null;
    this.strokes = []; // { color, width, points, author }
    this.redoStack = []; // P4：撤销的笔，供重做
    this.current = null;
    this.color = '#e11d48';
    this.width = 3;
    this.enabled = false;
    this._boundResize = () => this._resize();
  }

  open(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.enabled = true;
    this._resize();
    window.addEventListener('resize', this._boundResize);
    canvas.addEventListener('pointerdown', (e) => this._pointerDown(e));
    canvas.addEventListener('pointermove', (e) => this._pointerMove(e));
    canvas.addEventListener('pointerup', (e) => this._pointerUp(e));
    canvas.addEventListener('pointercancel', (e) => this._pointerUp(e));
    canvas.addEventListener('pointerleave', (e) => this._pointerUp(e));
  }

  close() {
    if (!this.canvas) return;
    window.removeEventListener('resize', this._boundResize);
    this.canvas = null;
    this.ctx = null;
    this.enabled = false;
  }

  _pos(e) {
    const rect = this.canvas.getBoundingClientRect();
    return [
      Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)),
      Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height)),
    ];
  }

  _pointerDown(e) {
    if (!this.enabled) return;
    this.canvas.setPointerCapture(e.pointerId);
    this.current = { color: this.color, width: this.width, points: [this._pos(e)], author: 'me' };
    this.strokes.push(this.current);
    this.redoStack.length = 0; // 新笔画后重做栈失效
    this._redraw();
  }

  _pointerMove(e) {
    if (!this.current || !this.enabled) return;
    const point = this._pos(e);
    const last = this.current.points[this.current.points.length - 1];
    // 节流：距离太近的点忽略，减少信令流量
    if (Math.hypot(point[0] - last[0], point[1] - last[1]) < 0.003) return;
    this.current.points.push(point);
    this._redraw();
    // 实时广播增量（最后一点），对端即时看到笔迹
    this.send({ type: 'room-signal', data: {
      kind: 'wb-stroke', color: this.current.color, width: this.current.width,
      points: [point], finalized: false,
    } });
  }

  _pointerUp(e) {
    if (!this.current) return;
    try { this.canvas.releasePointerCapture(e.pointerId); } catch { /* 忽略 */ }
    // 结束时广播完整笔画，确保增量丢失时对端仍能还原
    this.send({ type: 'room-signal', data: {
      kind: 'wb-stroke', color: this.current.color, width: this.current.width,
      points: this.current.points, finalized: true,
    } });
    this.current = null;
  }

  /** 处理收到的白板信令；返回 true 表示已消费 */
  onMessage(from, data) {
    switch (data.kind) {
      case 'wb-stroke': {
        if (data.finalized) {
          // 完整笔画：若最后一笔是同一人且点数更多，替换之；否则追加
          const last = this.strokes[this.strokes.length - 1];
          if (last?.author === from && data.points.length > last.points.length) {
            this.strokes[this.strokes.length - 1] = {
              color: data.color, width: data.width, points: data.points, author: from,
            };
          } else {
            this.strokes.push({ color: data.color, width: data.width, points: data.points, author: from });
          }
        } else {
          // 增量：追加到该人当前笔画
          let last = this.strokes[this.strokes.length - 1];
          if (!last || last.author !== from) {
            last = { color: data.color, width: data.width, points: [], author: from };
            this.strokes.push(last);
          }
          last.points.push(...(data.points ?? []));
        }
        this._redraw();
        return true;
      }
      case 'wb-clear':
        this.strokes = [];
        this._redraw();
        return true;
      case 'wb-undo': {
        for (let i = this.strokes.length - 1; i >= 0; i -= 1) {
          if (this.strokes[i].author === from) {
            this.strokes.splice(i, 1);
            break;
          }
        }
        this._redraw();
        return true;
      }
      case 'wb-sync':
        this.send({ type: 'room-signal', to: from, data: {
          kind: 'wb-state', strokes: this.strokes.map((s) => ({
            color: s.color, width: s.width, points: s.points, author: s.author,
          })),
        } });
        return true;
      case 'wb-state':
        this.strokes = (data.strokes ?? []).map((s) => ({ ...s }));
        this._redraw();
        return true;
      default:
        return false;
    }
  }

  clear() {
    this.strokes = [];
    this.redoStack.length = 0;
    this._redraw();
    this.send({ type: 'room-signal', data: { kind: 'wb-clear' } });
  }

  undo() {
    for (let i = this.strokes.length - 1; i >= 0; i -= 1) {
      if (this.strokes[i].author === 'me') {
        const [removed] = this.strokes.splice(i, 1);
        this.redoStack.push(removed);
        break;
      }
    }
    this._redraw();
    this.send({ type: 'room-signal', data: { kind: 'wb-undo' } });
  }

  /** P4：重做最近撤销的一笔（本地恢复 + 广播，全员可见） */
  redo() {
    const stroke = this.redoStack.pop();
    if (!stroke) return;
    this.strokes.push({ ...stroke, author: 'me' });
    this._redraw();
    this.send({ type: 'room-signal', data: {
      kind: 'wb-stroke', color: stroke.color, width: stroke.width,
      points: stroke.points, finalized: true,
    } });
  }

  /** 加入会议后请求同步已有画布 */
  sync() {
    this.send({ type: 'room-signal', data: { kind: 'wb-sync' } });
  }

  _resize() {
    if (!this.canvas) return;
    const rect = this.canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = rect.width * dpr;
    this.canvas.height = rect.height * dpr;
    this._redraw();
  }

  _redraw() {
    if (!this.ctx || !this.canvas) return;
    const ctx = this.ctx;
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width / dpr, this.canvas.height / dpr);
    const rect = this.canvas.getBoundingClientRect();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const stroke of this.strokes) {
      if (!stroke.points?.length) continue;
      ctx.strokeStyle = stroke.color;
      ctx.lineWidth = stroke.width;
      ctx.beginPath();
      ctx.moveTo(stroke.points[0][0] * rect.width, stroke.points[0][1] * rect.height);
      for (let i = 1; i < stroke.points.length; i += 1) {
        ctx.lineTo(stroke.points[i][0] * rect.width, stroke.points[i][1] * rect.height);
      }
      if (stroke.points.length === 1) {
        ctx.lineTo(stroke.points[0][0] * rect.width + 0.1, stroke.points[0][1] * rect.height);
      }
      ctx.stroke();
    }
    this.onChange();
  }
}

window.Whiteboard = Whiteboard;
if (typeof module !== 'undefined' && module.exports) module.exports = { Whiteboard };
