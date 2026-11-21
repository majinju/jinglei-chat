/**
 * 客户端配置 —— 服务器地址支持运行时配置，默认仅指向本机开发地址。
 *
 * main 开源分支约定：本文件默认值不含任何生产/私有部署信息。
 * 真实服务器地址由用户在登录页输入（或 CI 注入 global），存本地 AsyncStorage。
 * 这样更换地址无需重新打包，也避免把私有地址写进开源代码。
 */
import { Platform } from 'react-native';
import { storage } from './storage';

/** Android 模拟器访问宿主机用 10.0.2.2；真机需在登录页填局域网/公网地址 */
const DEFAULT_HOST =
  Platform.OS === 'android' ? 'http://10.0.2.2:3000' : 'http://localhost:3000';

function normalizeBase(input?: string | null): string {
  let s = (input || '').trim();
  if (!s) return DEFAULT_HOST;
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  return s.replace(/\/+$/, '');
}

export const config = {
  timeout: 15000,
  heartbeatInterval: 25000,

  /** 异步获取当前 API 根地址：本地配置 > 全局注入 > 默认值 */
  async getApiBase(): Promise<string> {
    const saved = await storage.getApiBase();
    return normalizeBase(saved || (globalThis as any).__API_BASE__ || DEFAULT_HOST);
  },

  /** 异步获取 ws 地址（由 http/https 推导 ws/wss） */
  async getWsBase(): Promise<string> {
    const base = await this.getApiBase();
    return base.replace(/^http/, 'ws');
  },

  /** 用户在登录页设置服务器地址 */
  async setApiBase(base: string): Promise<void> {
    await storage.setApiBase(normalizeBase(base));
  },
};
