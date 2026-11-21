/**
 * 认证服务 —— 登录、恢复会话、登出。
 * 对齐现有服务端：POST /api/auth/login {account,password} → {user} + Set-Cookie
 */
import { api } from '../api/client';
import { storage, LocalUser } from '../storage';

interface LoginResponse {
  user: LocalUser;
}

export const authService = {
  async login(account: string, password: string): Promise<LocalUser> {
    const data = await api.post<LoginResponse>('/api/auth/login', { account, password }, false);
    await storage.setUser(data.user);
    return data.user;
  },

  /** 用本地 Cookie 校验会话是否仍有效；无效则返回 null */
  async restore(): Promise<LocalUser | null> {
    const cookie = await storage.getCookie();
    if (!cookie) return null;
    try {
      const data = await api.get<{ authEnabled: boolean; user: LocalUser | null }>('/api/me');
      if (data.authEnabled && data.user) {
        await storage.setUser(data.user);
        return data.user;
      }
    } catch {
      // 会话失效，清理本地
    }
    await storage.clearSession();
    return null;
  },

  async logout(): Promise<void> {
    await api.post('/api/auth/logout').catch(() => undefined);
    await storage.clearSession();
  },
};
