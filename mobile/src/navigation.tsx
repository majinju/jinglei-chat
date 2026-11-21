/**
 * 轻量导航 —— 自研堆栈导航，避免引入 react-navigation 的原生依赖（降低构建风险）。
 * 维护一个屏幕栈 [{name, params}]，push/pop/replace/reset。
 */
import React, { createContext, useContext, useState, useCallback } from 'react';

export interface Route {
  name: string;
  params?: any;
}

interface NavContextValue {
  stack: Route[];
  current: Route;
  push: (name: string, params?: any) => void;
  pop: () => void;
  replace: (name: string, params?: any) => void;
  reset: (name: string, params?: any) => void;
}

const NavContext = createContext<NavContextValue | null>(null);

export function NavigationProvider({ root, children }: { root: string; children: (route: Route) => React.ReactNode }) {
  const [stack, setStack] = useState<Route[]>([{ name: root }]);

  const push = useCallback((name: string, params?: any) => {
    setStack((s) => [...s, { name, params }]);
  }, []);
  const pop = useCallback(() => {
    setStack((s) => (s.length > 1 ? s.slice(0, -1) : s));
  }, []);
  const replace = useCallback((name: string, params?: any) => {
    setStack((s) => [...s.slice(0, -1), { name, params }]);
  }, []);
  const reset = useCallback((name: string, params?: any) => {
    setStack([{ name, params }]);
  }, []);

  const value: NavContextValue = { stack, current: stack[stack.length - 1], push, pop, replace, reset };
  return (
    <NavContext.Provider value={value}>
      {children(value.current)}
    </NavContext.Provider>
  );
}

export function useNav(): NavContextValue {
  const ctx = useContext(NavContext);
  if (!ctx) throw new Error('useNav 必须在 NavigationProvider 内使用');
  return ctx;
}
