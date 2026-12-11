import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import * as api from "./api";
import type { AuthUser } from "./api";

interface AuthState {
  user: AuthUser | null;
  loading: boolean;    // 首次启动时验证 token
  loggedIn: boolean;
  isDemo: boolean;     // 是否为演示账号（评委免注册体验用）
}

interface AuthActions {
  login: (email: string, password: string) => Promise<void>;
  sendCode: (email: string, turnstileToken?: string) => Promise<{ ok: boolean; dev_code?: string | null }>;
  register: (email: string, password: string, code: string, nickname?: string) => Promise<void>;
  logout: () => void;
  refresh: () => Promise<void>;
}

const AuthContext = createContext<(AuthState & AuthActions) | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({ user: null, loading: true, loggedIn: false, isDemo: false });

  const DEMO_EMAIL = "demo@callmydiary.online";

  // 首次启动：如果有 token，验证一下
  useEffect(() => {
    const t = api.getToken();
    if (!t) { setState({ user: null, loading: false, loggedIn: false, isDemo: false }); return; }
    api.me()
      .then(r => setState({ user: r.user, loading: false, loggedIn: true, isDemo: r.user.email === DEMO_EMAIL }))
      .catch(() => { api.setToken(null); setState({ user: null, loading: false, loggedIn: false, isDemo: false }); });
  }, []);

  const login = async (email: string, password: string) => {
    const r = await api.login(email, password);
    api.setToken(r.token);
    setState({ user: r.user, loading: false, loggedIn: true, isDemo: r.user.email === DEMO_EMAIL });
  };
  const sendCode = async (email: string, turnstileToken?: string) => {
    return await api.sendVerificationCode(email, turnstileToken);
  };
  const register = async (email: string, password: string, code: string, nickname?: string) => {
    const r = await api.register(email, password, code, nickname);
    api.setToken(r.token);
    setState({ user: r.user, loading: false, loggedIn: true, isDemo: r.user.email === DEMO_EMAIL });
  };
  const logout = () => {
    api.logout();
    // 🧠 清 localStorage — 防止切换账号后上一个用户的日记残留到首页
    try {
      localStorage.removeItem("mydiary-web:diaries:v1");
      localStorage.removeItem("mydiary-web:pending-sync:v1");
    } catch {}
    setState({ user: null, loading: false, loggedIn: false, isDemo: false });
  };
  const refresh = async () => {
    if (!api.getToken()) return;
    try {
      const r = await api.me();
      setState(s => ({ ...s, user: r.user, loggedIn: true, isDemo: r.user.email === DEMO_EMAIL }));
    } catch { logout(); }
  };

  return <AuthContext.Provider value={{ ...state, login, sendCode, register, logout, refresh }}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be inside AuthProvider");
  return ctx;
}
