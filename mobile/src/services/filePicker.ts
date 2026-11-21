/**
 * 文件选择辅助 —— 聊天内“发送文件”（dm-send kind:file）。
 * 协议对齐 Web public/chat.js：content 为 dataURL，meta = { name, size }，单文件 ≤ 10MB。
 */
import { pick, types, isCancel } from 'react-native-document-picker';
import { readFileAsArrayBuffer } from '../api/client';

export const CHAT_FILE_MAX_BYTES = 10 * 1024 * 1024;

export interface PickedFile {
  uri: string;
  name: string;
  size?: number;
  type?: string;
}

/** 文件过大时抛出的可识别错误 */
export class FileTooLargeError extends Error {
  constructor(public size: number) {
    super('聊天内文件不能超过 10MB');
  }
}

/** 选择文件；用户取消返回 null，超限抛 FileTooLargeError */
export async function pickChatFile(): Promise<PickedFile | null> {
  try {
    const docs = await pick({ type: [types.allFiles] });
    const doc = docs[0];
    if (!doc) return null;
    const file: PickedFile = {
      uri: doc.uri,
      name: doc.name || `file_${Date.now()}`,
      size: doc.size ?? undefined,
      type: doc.type || 'application/octet-stream',
    };
    if (file.size && file.size > CHAT_FILE_MAX_BYTES) throw new FileTooLargeError(file.size);
    return file;
  } catch (e) {
    if (isCancel(e)) return null;
    throw e;
  }
}

/** ArrayBuffer → base64（Hermes 无 btoa，手动分块编码避免栈溢出） */
export function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)));
  }
  let out = '';
  for (let i = 0; i < binary.length; i += 3) {
    const c1 = binary.charCodeAt(i);
    const has2 = i + 1 < binary.length;
    const has3 = i + 2 < binary.length;
    const c2 = has2 ? binary.charCodeAt(i + 1) : 0;
    const c3 = has3 ? binary.charCodeAt(i + 2) : 0;
    out += alphabet[c1 >> 2]
      + alphabet[((c1 & 3) << 4) | (c2 >> 4)]
      + (has2 ? alphabet[((c2 & 15) << 2) | (c3 >> 6)] : '=')
      + (has3 ? alphabet[c3 & 63] : '=');
  }
  return out;
}

/** 读取本地文件为 dataURL（聊天消息 content） */
export async function fileToDataURL(file: PickedFile): Promise<string> {
  const buf = await readFileAsArrayBuffer(file.uri);
  if (buf.byteLength > CHAT_FILE_MAX_BYTES) throw new FileTooLargeError(buf.byteLength);
  return `data:${file.type || 'application/octet-stream'};base64,${arrayBufferToBase64(buf)}`;
}

/** 人类可读文件大小 */
export function formatBytes(size?: number): string {
  if (!size || size <= 0) return '';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}
