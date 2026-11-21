/**
 * 统一主题 —— 对齐 Web 端三套主题（商务蓝 / 石墨黑 / 浅色），移动端本地持久化。
 * main 开源分支，无私有信息。
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

export interface ThemeTokens {
  id: string;
  name: string;
  primary: string;
  primaryDark: string;
  bg: string;
  surface: string;
  surfaceAlt: string;
  text: string;
  textSub: string;
  border: string;
  bubbleMine: string;
  bubbleOther: string;
}

export const THEMES: ThemeTokens[] = [
  {
    id: 'blue', name: '商务蓝', primary: '#2563eb', primaryDark: '#1d4ed8',
    bg: '#f2f4f8', surface: '#ffffff', surfaceAlt: '#f7f8fa',
    text: '#1a1a1a', textSub: '#8a8f98', border: '#e5e7eb',
    bubbleMine: '#2563eb', bubbleOther: '#ffffff',
  },
  {
    id: 'graphite', name: '石墨黑', primary: '#3f4854', primaryDark: '#2b323b',
    bg: '#1e2228', surface: '#2a2f37', surfaceAlt: '#333944',
    text: '#e8eaed', textSub: '#9aa0aa', border: '#3a414b',
    bubbleMine: '#4a5563', bubbleOther: '#343b45',
  },
  {
    id: 'light', name: '浅色', primary: '#0ea5e9', primaryDark: '#0284c7',
    bg: '#fafafa', surface: '#ffffff', surfaceAlt: '#f4f4f5',
    text: '#18181b', textSub: '#a1a1aa', border: '#e4e4e7',
    bubbleMine: '#0ea5e9', bubbleOther: '#ffffff',
  },
];

const KEY = 'jinglei.theme';

let current: ThemeTokens = THEMES[0];

export const theme = {
  get current(): ThemeTokens { return current; },
  async load(): Promise<ThemeTokens> {
    const id = await AsyncStorage.getItem(KEY);
    current = THEMES.find((t) => t.id === id) || THEMES[0];
    return current;
  },
  async set(id: string): Promise<ThemeTokens> {
    current = THEMES.find((t) => t.id === id) || THEMES[0];
    await AsyncStorage.setItem(KEY, current.id);
    return current;
  },
};
