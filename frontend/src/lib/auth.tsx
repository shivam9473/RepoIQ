import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { api } from "./api";

interface AuthUser {
  id: string;
  username: string;
  role?: string;
  avatar_url?: string | null;
  auth_provider?: string | null;
  email?: string | null;
}

interface AuthContextValue {
  token: string | null;
  user: AuthUser | null;
  setSession: (token: string, user?: AuthUser | null) => void;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);
const TOKEN_KEY = "codeatlas_token_v2";
const USER_KEY = "codeatlas_user_v2";
const DEMO_EXPIRES_KEY = "codeatlas_demo_expires_at";
const LEGACY_KEYS = [
  "codeatlas_token",
  "codeatlas_user",
  "codeatlas_demo_sandbox_v1",
];
const DEMO_TTL_MS = 60 * 60 * 1000;

function scrubLegacyAuth() {
  for (const key of LEGACY_KEYS) localStorage.removeItem(key);
}

function readStoredUser(): AuthUser | null {
  const raw = localStorage.getItem(USER_KEY);
  return raw ? (JSON.parse(raw) as AuthUser) : null;
}

function isDemoUser(user: AuthUser | null) {
  return user?.auth_provider === "demo" || Boolean(user?.username?.startsWith("guest-"));
}

function demoExpired(): boolean {
  const raw = localStorage.getItem(DEMO_EXPIRES_KEY);
  if (!raw) return false;
  const exp = Number(raw);
  return Number.isFinite(exp) && Date.now() >= exp;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  scrubLegacyAuth();

  const [token, setToken] = useState<string | null>(() => {
    const stored = localStorage.getItem(TOKEN_KEY);
    const user = readStoredUser();
    if (stored && isDemoUser(user) && demoExpired()) {
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(USER_KEY);
      localStorage.removeItem(DEMO_EXPIRES_KEY);
      return null;
    }
    return stored;
  });
  const [user, setUser] = useState<AuthUser | null>(() => {
    if (!localStorage.getItem(TOKEN_KEY)) return null;
    const u = readStoredUser();
    if (isDemoUser(u) && demoExpired()) return null;
    return u;
  });

  const logout = useCallback(() => {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
    localStorage.removeItem(DEMO_EXPIRES_KEY);
    setToken(null);
    setUser(null);
  }, []);

  const setSession = useCallback((nextToken: string, nextUser?: AuthUser | null) => {
    localStorage.setItem(TOKEN_KEY, nextToken);
    setToken(nextToken);
    if (nextUser) {
      localStorage.setItem(USER_KEY, JSON.stringify(nextUser));
      setUser(nextUser);
      if (isDemoUser(nextUser)) {
        localStorage.setItem(DEMO_EXPIRES_KEY, String(Date.now() + DEMO_TTL_MS));
      } else {
        localStorage.removeItem(DEMO_EXPIRES_KEY);
      }
    }
  }, []);

  // Keep role fresh (ADMIN_EMAIL promote / admin role changes).
  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    (async () => {
      try {
        const me = await api<{ success: boolean; data: AuthUser }>("/api/auth/me", {
          token,
        });
        if (cancelled || !me.data) return;
        localStorage.setItem(USER_KEY, JSON.stringify(me.data));
        setUser(me.data);
      } catch {
        // leave cached session; 401 handled by pages
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token]);

  // Auto-clear demo session after 60 minutes
  useEffect(() => {
    if (!token || !isDemoUser(user)) return;
    const tick = () => {
      if (demoExpired()) logout();
    };
    tick();
    const id = window.setInterval(tick, 15_000);
    return () => window.clearInterval(id);
  }, [token, user, logout]);

  const value = useMemo(
    () => ({ token, user, setSession, logout }),
    [token, user, setSession, logout]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
