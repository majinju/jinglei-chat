/**
 * 媒体选择封装 —— 基于 react-native-image-picker 选图/拍照，聊天图片转 dataURL，
 * 朋友圈/头像用 file:// uri 走二进制上传。
 */
import { launchImageLibrary, launchCamera, ImagePickerResponse, Asset } from 'react-native-image-picker';

export interface PickedMedia {
  uri: string;
  name: string;
  type: string;
  /** base64（不含 data: 前缀），聊天消息走 WS dataURL 用 */
  base64?: string;
  size?: number;
}

function assetToMedia(asset: Asset): PickedMedia | null {
  const uri = asset.uri || '';
  if (!uri) return null;
  return {
    uri,
    name: asset.fileName || `image_${Date.now()}.${(asset.type || 'image/jpeg').split('/')[1] || 'jpg'}`,
    type: asset.type || 'image/jpeg',
    base64: asset.base64,
    size: asset.fileSize,
  };
}

/** 从相册选一张图片，带 base64（用于聊天 WS dataURL） */
export function pickChatImage(): Promise<PickedMedia | null> {
  return new Promise((resolve) => {
    launchImageLibrary(
      { mediaType: 'photo', quality: 0.7, includeBase64: true, maxWidth: 1280, maxHeight: 1280 },
      (res: ImagePickerResponse) => resolve(res.assets?.[0] ? assetToMedia(res.assets[0]) : null),
    );
  });
}

/** 从相册选多张图片（朋友圈），返回 file uri，不取 base64（节省内存） */
export function pickGalleryImages(max = 9): Promise<PickedMedia[]> {
  return new Promise((resolve) => {
    launchImageLibrary(
      { mediaType: 'photo', quality: 0.8, selectionLimit: max, maxWidth: 1280, maxHeight: 1280 },
      (res: ImagePickerResponse) => resolve((res.assets || []).map(assetToMedia).filter(Boolean) as PickedMedia[]),
    );
  });
}

/** 拍照 / 选图（头像） */
export function pickAvatar(): Promise<PickedMedia | null> {
  return new Promise((resolve) => {
    launchImageLibrary(
      { mediaType: 'photo', quality: 0.8, maxWidth: 512, maxHeight: 512 },
      (res: ImagePickerResponse) => resolve(res.assets?.[0] ? assetToMedia(res.assets[0]) : null),
    );
  });
}

/** 把 PickedMedia 转成聊天用的 dataURL（服务端 chat.js 接受 data: URL） */
export function toDataURL(media: PickedMedia): string | null {
  if (!media.base64) return null;
  return `data:${media.type};base64,${media.base64}`;
}
