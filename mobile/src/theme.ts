/**
 * 统一主题 —— 对齐 Web 端三套主题（商务蓝 / 石墨黑 / 浅色），移动端本地持久化。
 * 视觉方向：calm cyan / teal 专业沟通工具。
 * 主题 id 保持 blue / graphite / light 不变；其余色板围绕
 * primary #0891B2 / accent #22D3EE / success #059669 / danger #EF4444 展开。
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { DeviceEventEmitter } from 'react-native';

export interface ThemeTokens {
  id: string;
  name: string;
  primary: string;
  primaryDark: string;
  /** 强调色（浅青） */
  accent: string;
  /** 成功 / 在线 */
  success: string;
  /** 危险 / 未读 */
  danger: string;
  bg: string;
  surface: string;
  surfaceAlt: string;
  text: string;
  textSub: string;
  border: string;
  bubbleMine: string;
  bubbleOther: string;
  /** 卡片投影颜色 */
  shadow: string;
}

export const THEMES: ThemeTokens[] = [
  {
    id: 'blue', name: '商务蓝',
    primary: '#0891B2', primaryDark: '#0E7490', accent: '#22D3EE',
    success: '#059669', danger: '#EF4444',
    bg: '#ECFEFF', surface: '#FFFFFF', surfaceAlt: '#F4FAFC',
    text: '#164E63', textSub: '#5B7482', border: '#D8ECF1',
    bubbleMine: '#0891B2', bubbleOther: '#FFFFFF',
    shadow: 'rgba(8,145,178,0.10)',
  },
  {
    id: 'graphite', name: '石墨黑',
    primary: '#22D3EE', primaryDark: '#0891B2', accent: '#67E8F9',
    success: '#10B981', danger: '#F87171',
    bg: '#0F1E26', surface: '#1B2C36', surfaceAlt: '#233843',
    text: '#E6F6FA', textSub: '#9CB7C2', border: '#304853',
    bubbleMine: '#0E7490', bubbleOther: '#243B46',
    shadow: 'rgba(0,0,0,0.35)',
  },
  {
    id: 'light', name: '浅色',
    primary: '#0891B2', primaryDark: '#0E7490', accent: '#22D3EE',
    success: '#059669', danger: '#EF4444',
    bg: '#F7FCFD', surface: '#FFFFFF', surfaceAlt: '#F1F8FA',
    text: '#123A4A', textSub: '#64748B', border: '#E2EEF2',
    bubbleMine: '#0891B2', bubbleOther: '#FFFFFF',
    shadow: 'rgba(15,74,92,0.08)',
  },
];

/** 统一间距 / 圆角，供各页面复用 */
export const spacing = { xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24 } as const;
export const radii = { sm: 10, md: 14, lg: 18, xl: 20, pill: 999 } as const;

const KEY = 'jinglei.theme';
export const THEME_CHANGED_EVENT = 'jinglei.theme-changed';

let current: ThemeTokens = THEMES[0];
const listeners = new Set<() => void>();

function apply(next: ThemeTokens) {
  current = next;
  listeners.forEach((l) => l());
}

export const theme = {
  get current(): ThemeTokens { return current; },
  getSnapshot(): ThemeTokens { return current; },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  async load(): Promise<ThemeTokens> {
    const id = await AsyncStorage.getItem(KEY);
    apply(THEMES.find((t) => t.id === id) || THEMES[0]);
    DeviceEventEmitter.emit(THEME_CHANGED_EVENT, current.id);
    return current;
  },
  async set(id: string): Promise<ThemeTokens> {
    apply(THEMES.find((t) => t.id === id) || THEMES[0]);
    await AsyncStorage.setItem(KEY, current.id);
    return current;
  },
};
