/**
 * 认证服务 —— 登录、注册、验证码、找回密码、资料修改、恢复会话、登出。
 * 对齐服务端 /api/auth/* 与 /api/me/*。
 */
import { api } from '../api/client';
import { storage, LocalUser } from '../storage';

interface UserResponse { user: LocalUser }
interface OkResponse { ok: boolean; devCode?: string }

export const authService = {
  async login(account: string, password: string): Promise<LocalUser> {
    const data = await api.post<UserResponse>('/api/auth/login', { account, password }, false);
    await storage.setUser(data.user);
    return data.user;
  },

  async sendCode(email: string): Promise<OkResponse> {
    return api.post<OkResponse>('/api/auth/send-code', { email }, false);
  },

  async register(input: { phone: string; email: string; name?: string; password: string; code: string }): Promise<LocalUser> {
    const data = await api.post<UserResponse>('/api/auth/register', input, false);
    await storage.setUser(data.user);
    return data.user;
  },

  async forgot(email: string): Promise<OkResponse> {
    return api.post<OkResponse>('/api/auth/forgot', { email }, false);
  },

  async reset(email: string, code: string, password: string): Promise<OkResponse> {
    return api.post<OkResponse>('/api/auth/reset', { email, code, password }, false);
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

  /** 修改个人资料（姓名 / 手机+code / 邮箱+code） */
  async updateProfile(patch: { name?: string; phone?: string; email?: string; code?: string }): Promise<LocalUser> {
    const data = await api.patch<UserResponse>('/api/me', patch);
    await storage.setUser(data.user);
    return data.user;
  },

  /** 给当前绑定邮箱发送验证码（改资料用） */
  async sendProfileCode(): Promise<OkResponse> {
    return api.post<OkResponse>('/api/me/send-code');
  },

  async logout(): Promise<void> {
    await api.post('/api/auth/logout').catch(() => undefined);
    await storage.clearSession();
  },
};
