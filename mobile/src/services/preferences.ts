/**
 * 本地偏好 —— 通知开关等设置项持久化（无需服务端）。
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

const KEY = 'jinglei.notify-prefs';

export interface NotifyPrefs {
  enabled: boolean;
  sound: boolean;
  vibrate: boolean;
  showPreview: boolean;
}

export const DEFAULT_PREFS: NotifyPrefs = { enabled: true, sound: true, vibrate: true, showPreview: false };

export const preferences = {
  async load(): Promise<NotifyPrefs> {
    try {
      const raw = await AsyncStorage.getItem(KEY);
      return raw ? { ...DEFAULT_PREFS, ...JSON.parse(raw) } : DEFAULT_PREFS;
    } catch {
      return DEFAULT_PREFS;
    }
  },
  async save(prefs: NotifyPrefs): Promise<void> {
    await AsyncStorage.setItem(KEY, JSON.stringify(prefs));
  },
};
