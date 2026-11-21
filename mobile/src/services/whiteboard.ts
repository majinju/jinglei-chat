/**
 * 会议白板服务 —— 归一化笔迹（0~1）经 room-signal 同步。
 * 协议：wb-stroke / wb-undo / wb-clear / wb-sync / wb-state（与 Web 端 whiteboard.js 对齐）。
 */
export type Point = [number, number];

export interface Stroke {
  color: string;
  width: number;
  points: Point[];
  author: string;
}

export const WB_COLORS = ['#22D3EE', '#0891B2', '#EF4444', '#059669', '#F59E0B', '#FFFFFF'];
export const WB_WIDTHS = [2, 4, 7, 12];

export class WhiteboardService {
  color = WB_COLORS[0];
  width = WB_WIDTHS[1];

  private strokes: Stroke[] = [];
  private redoStack: Stroke[] = [];
  private current: Stroke | null = null;
  private lastBroadcastPoint: Point | null = null;

  constructor(
    private readonly send: (message: any) => boolean,
    private readonly onChange: () => void,
  ) {}

  getStrokes(): readonly Stroke[] { return this.strokes; }
  get canUndo(): boolean { return this.strokes.some((s) => s.author === 'me'); }
  get canRedo(): boolean { return this.redoStack.length > 0; }

  setColor(color: string): void { this.color = color; }
  setWidth(width: number): void { this.width = width; }

  /** 落笔：本地立即建一笔，重做栈失效 */
  begin(x: number, y: number): void {
    const point: Point = [clamp01(x), clamp01(y)];
    this.current = { color: this.color, width: this.width, points: [point], author: 'me' };
    this.strokes.push(this.current);
    this.redoStack = [];
    this.lastBroadcastPoint = point;
    this.onChange();
  }

  /** 移动：距离过近的点忽略以减少信令流量；实时广播增量点 */
  move(x: number, y: number): void {
    if (!this.current) return;
    const point: Point = [clamp01(x), clamp01(y)];
    const last = this.current.points[this.current.points.length - 1];
    if (Math.hypot(point[0] - last[0], point[1] - last[1]) < 0.003) return;
    this.current.points.push(point);
    this.lastBroadcastPoint = point;
    this.send({ type: 'room-signal', data: {
      kind: 'wb-stroke', color: this.current.color, width: this.current.width,
      points: [point], finalized: false,
    } });
    this.onChange();
  }

  /** 抬笔：广播完整笔画，避免增量丢失导致对端画不全 */
  end(): void {
    if (!this.current) return;
    this.send({ type: 'room-signal', data: {
      kind: 'wb-stroke', color: this.current.color, width: this.current.width,
      points: this.current.points, finalized: true,
    } });
    this.current = null;
    this.lastBroadcastPoint = null;
    this.onChange();
  }

  /** 处理收到的白板信令，返回 true 表示已消费 */
  onMessage(from: string, data: any): boolean {
    switch (data?.kind) {
      case 'wb-stroke': {
        if (data.finalized) {
          const last = this.strokes[this.strokes.length - 1];
          const points = normalizePoints(data.points);
          if (!points.length) return true;
          if (last?.author === from && points.length > last.points.length) {
            this.strokes[this.strokes.length - 1] = {
              color: String(data.color || '#22D3EE'), width: Number(data.width) || 3, points, author: from,
            };
          } else {
            this.strokes.push({
              color: String(data.color || '#22D3EE'), width: Number(data.width) || 3, points, author: from,
            });
          }
        } else {
          let last = this.strokes[this.strokes.length - 1];
          if (!last || last.author !== from) {
            last = { color: String(data.color || '#22D3EE'), width: Number(data.width) || 3, points: [], author: from };
            this.strokes.push(last);
          }
          for (const p of normalizePoints(data.points)) last.points.push(p);
        }
        this.onChange();
        return true;
      }
      case 'wb-clear':
        this.strokes = [];
        this.redoStack = [];
        this.current = null;
        this.onChange();
        return true;
      case 'wb-undo': {
        for (let i = this.strokes.length - 1; i >= 0; i -= 1) {
          if (this.strokes[i].author === from) {
            this.strokes.splice(i, 1);
            break;
          }
        }
        this.onChange();
        return true;
      }
      case 'wb-sync':
        this.send({ type: 'room-signal', to: from, data: {
          kind: 'wb-state',
          strokes: this.strokes.map((s) => ({ color: s.color, width: s.width, points: s.points, author: s.author })),
        } });
        return true;
      case 'wb-state':
        this.strokes = (data.strokes ?? []).map((s: any) => ({
          color: String(s.color || '#22D3EE'), width: Number(s.width) || 3,
          points: normalizePoints(s.points), author: String(s.author || 'unknown'),
        }));
        this.redoStack = [];
        this.current = null;
        this.onChange();
        return true;
      default:
        return false;
    }
  }

  /** 撤销自己的最后一笔并广播 */
  undo(): void {
    for (let i = this.strokes.length - 1; i >= 0; i -= 1) {
      if (this.strokes[i].author === 'me') {
        const [removed] = this.strokes.splice(i, 1);
        if (removed) this.redoStack.push(removed);
        break;
      }
    }
    this.current = null;
    this.send({ type: 'room-signal', data: { kind: 'wb-undo' } });
    this.onChange();
  }

  /** 重做：恢复本地并广播完整笔画，全员可见 */
  redo(): void {
    const stroke = this.redoStack.pop();
    if (!stroke) return;
    this.strokes.push({ ...stroke, author: 'me' });
    this.send({ type: 'room-signal', data: {
      kind: 'wb-stroke', color: stroke.color, width: stroke.width,
      points: stroke.points, finalized: true,
    } });
    this.onChange();
  }

  clear(): void {
    this.strokes = [];
    this.redoStack = [];
    this.current = null;
    this.send({ type: 'room-signal', data: { kind: 'wb-clear' } });
    this.onChange();
  }

  /** 新加入者请求完整画布 */
  sync(): void {
    this.send({ type: 'room-signal', data: { kind: 'wb-sync' } });
  }

  dispose(): void {
    this.strokes = [];
    this.redoStack = [];
    this.current = null;
    this.onChange();
  }
}

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, Number.isFinite(v) ? v : 0));
}

function normalizePoints(points: any): Point[] {
  if (!Array.isArray(points)) return [];
  return points
    .filter((p) => Array.isArray(p) && p.length >= 2)
    .map((p) => [clamp01(Number(p[0])), clamp01(Number(p[1]))] as Point);
}

export default WhiteboardService;
