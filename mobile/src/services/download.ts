/**
 * 下载辅助 —— 服务端鉴权接口的二进制下载 → 本地文件 → 系统分享/打开。
 * 对齐 Web：GET /api/records/:id/download 与 GET /api/chat/export。
 */
import RNFS from 'react-native-fs';
import Share from 'react-native-share';
import { config } from '../config';
import { storage } from '../storage';
import { arrayBufferToBase64 } from './filePicker';

export interface DownloadedFile {
  path: string;
  fileName: string;
  mime: string;
}

function safeFileName(name: string): string {
  return name.replace(/[^\w.\-\u4e00-\u9fa5]+/g, '_').slice(0, 120) || 'file';
}

/** 下载鉴权二进制接口，写入缓存目录并返回文件信息 */
export async function downloadBinary(apiPath: string, fallbackName: string, mime = 'application/octet-stream'): Promise<DownloadedFile> {
  const base = await config.getApiBase();
  const cookie = await storage.getCookie();
  const headers: Record<string, string> = { Accept: '*/*' };
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(`${base}${apiPath}`, { headers });
  if (!res.ok) throw new Error(res.status === 401 ? '会话已失效，请重新登录' : `下载失败（HTTP ${res.status}）`);
  const buf = await res.arrayBuffer();
  if (!buf.byteLength) throw new Error('文件内容为空');

  const disposition = res.headers.get('content-disposition') || '';
  const match = disposition.match(/filename="?([^";]+)"?/i);
  const fileName = safeFileName(match?.[1] || fallbackName);
  const path = `${RNFS.CachesDirectoryPath}/jinglei_${Date.now()}_${fileName}`;
  await RNFS.writeFile(path, arrayBufferToBase64(buf), 'base64');
  return { path, fileName, mime };
}

/** 调起系统分享 / 用其他应用打开已下载文件 */
export async function shareDownloadedFile(file: DownloadedFile): Promise<void> {
  await Share.open({
    url: `file://${file.path}`,
    type: file.mime,
    filename: file.fileName,
    title: `分享 ${file.fileName}`,
    failOnCancel: false,
  });
}

/** 下载并直接分享：录音/录像、聊天导出共用 */
export async function downloadAndShare(apiPath: string, fallbackName: string, mime?: string): Promise<void> {
  const file = await downloadBinary(apiPath, fallbackName, mime);
  await shareDownloadedFile(file);
}
