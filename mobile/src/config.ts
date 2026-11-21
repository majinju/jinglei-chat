/**
 * 客户端配置 —— 服务器地址支持运行时配置，默认指向公开部署环境。
 *
 * 默认值 https://trimdata.cn:2006 是公开体验地址，无私有信息。
 * 用户在登录页「服务器设置」里可改成本机/自建地址，存本地 AsyncStorage；
 * 也可由 CI 注入 global.__API_BASE__ 覆盖。更换地址无需重新打包。
 */
import { storage } from './storage';

/** 默认线上体验环境；本地开发在登录页「服务器设置」改成 10.0.2.2:3000 即可 */
const DEFAULT_HOST = 'https://trimdata.cn:2006';

function normalizeBase(input?: string | null): string {
  let s = (input || '').trim();
  if (!s) return DEFAULT_HOST;
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  return s.replace(/\/+$/, '');
}

export const config = {
  timeout: 15000,
  /** 大文件上传（头像5MB / 动态图8MB / 录制100MB）单独超时 */
  uploadTimeout: 180000,
  /** 对齐 Web 端心跳 20s（服务端休眠阈值 90s） */
  heartbeatInterval: 20000,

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
