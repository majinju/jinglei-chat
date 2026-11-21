/**
 * 本地存储封装 —— 会话 token、Cookie、clientKey 的持久化。
 * 业务代码不直接接触 AsyncStorage，便于后续替换为加密存储（Keychain/Keystore）。
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

const KEYS = {
  sessionToken: 'jinglei.sessionToken',
  cookie: 'jinglei.cookie',
  clientKey: 'jinglei.clientKey',
  user: 'jinglei.user',
  apiBase: 'jinglei.apiBase',
} as const;

export interface LocalUser {
  id: number;
  name: string;
  phone?: string;
  email?: string;
  avatarUrl?: string;
}

export const storage = {
  async getSessionToken(): Promise<string | null> {
    return AsyncStorage.getItem(KEYS.sessionToken);
  },
  async setSessionToken(token: string): Promise<void> {
    await AsyncStorage.setItem(KEYS.sessionToken, token);
  },
  async getCookie(): Promise<string | null> {
    return AsyncStorage.getItem(KEYS.cookie);
  },
  async setCookie(cookie: string): Promise<void> {
    await AsyncStorage.setItem(KEYS.cookie, cookie);
  },
  async getUser(): Promise<LocalUser | null> {
    const raw = await AsyncStorage.getItem(KEYS.user);
    return raw ? JSON.parse(raw) : null;
  },
  async setUser(user: LocalUser | null): Promise<void> {
    if (user) await AsyncStorage.setItem(KEYS.user, JSON.stringify(user));
    else await AsyncStorage.removeItem(KEYS.user);
  },
  /** 服务器地址（运行时配置，避免把私有地址写进开源代码） */
  async getApiBase(): Promise<string | null> {
    return AsyncStorage.getItem(KEYS.apiBase);
  },
  async setApiBase(base: string): Promise<void> {
    await AsyncStorage.setItem(KEYS.apiBase, base);
  },
  /** 终端标识：同一安装保持稳定，重连时服务端复用同一编号 */
  async getClientKey(): Promise<string> {
    let key = await AsyncStorage.getItem(KEYS.clientKey);
    if (!key) {
      key = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
      await AsyncStorage.setItem(KEYS.clientKey, key);
    }
    return key;
  },
  async clearSession(): Promise<void> {
    await Promise.all([
      AsyncStorage.removeItem(KEYS.sessionToken),
      AsyncStorage.removeItem(KEYS.cookie),
      AsyncStorage.removeItem(KEYS.user),
    ]);
  },
};
