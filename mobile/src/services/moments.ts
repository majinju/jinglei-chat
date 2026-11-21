/**
 * 朋友圈（聊聊）REST 服务 —— 对齐 /api/moments/*。
 */
import { api, uploadBinary, readFileAsArrayBuffer } from '../api/client';
import { MomentPost } from '../store';

export const momentsService = {
  list(page = 1, pageSize = 30): Promise<{ posts: MomentPost[]; me: any }> {
    return api.get(`/api/moments?page=${page}&pageSize=${pageSize}`);
  },
  publish(content: string, images: string[]): Promise<{ post: { id: number } }> {
    return api.post('/api/moments', { content, images });
  },
  /** 二进制上传图片换取 /api/moments/img/xxx URL */
  async uploadImage(uri: string): Promise<{ url: string }> {
    const buf = await readFileAsArrayBuffer(uri);
    return uploadBinary<{ url: string }>('/api/moments/upload', buf);
  },
  like(id: number): Promise<{ liked: boolean; count: number }> {
    return api.post(`/api/moments/${id}/like`);
  },
  comment(id: number, content: string): Promise<{ comment: any }> {
    return api.post(`/api/moments/${id}/comment`, { content });
  },
  deletePost(id: number): Promise<{ ok: boolean }> {
    return api.delete(`/api/moments/${id}`);
  },
  deleteComment(postId: number, cid: number): Promise<{ ok: boolean }> {
    return api.delete(`/api/moments/${postId}/comment/${cid}`);
  },
};
