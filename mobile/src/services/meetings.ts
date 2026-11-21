/**
 * 会议 REST 服务 —— 对齐 /api/meetings/*。
 */
import { api } from '../api/client';
import { MeetingItem, CallRecord } from '../store';

export interface MeetingPage { meetings: MeetingItem[]; total: number; page: number; pageSize: number; pages: number }
export interface RecordPage { records: CallRecord[]; total: number; page: number; pageSize: number; pages: number }

export const meetingService = {
  list(page = 1, pageSize = 10): Promise<MeetingPage> {
    return api.get<MeetingPage>(`/api/meetings?page=${page}&pageSize=${pageSize}`);
  },
  check(room: string): Promise<{ exists: boolean; active: boolean; hasPassword: boolean; topic: string; status: string }> {
    return api.get(`/api/meetings/check?room=${encodeURIComponent(room)}`);
  },
  newRoom(): Promise<{ roomId: string }> {
    return api.get('/api/meetings/new-room');
  },
  create(input: { roomId?: string; topic?: string; password?: string; scheduledStart?: number; scheduledEnd?: number }): Promise<{ meeting: MeetingItem }> {
    return api.post('/api/meetings', input);
  },
  records(params: { q?: string; scope?: string; page?: number; pageSize?: number }): Promise<RecordPage> {
    const qs = Object.entries(params).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&');
    return api.get<RecordPage>(`/api/records${qs ? `?${qs}` : ''}`);
  },
  deleteRecord(id: number): Promise<{ ok: boolean }> {
    return api.delete(`/api/records?id=${id}`);
  },
};
