import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";

interface AuthUser {
  id: string;
  username: string;
  role?: string;
  avatar_url?: string | null;
  auth_provider?: string | null;
}

interface AuthContextValue {
  token: string | null;
  user: AuthUser | null;
  setSession: (token: string, user?: AuthUser | null) => void;
  logout: () => void;
  /** Stable per-browser demo sandbox (private repos for this device only). */
  getDemoSandboxId: () => string;
  resetDemoSandbox: () => string;
}

const AuthContext = createContext<AuthContextValue | null>(null);
// v2: clears old JWTs that pointed at the shared demo-dev account
const TOKEN_KEY = "codeatlas_token_v2";
const USER_KEY = "codeatlas_user_v2";
const DEMO_SANDBOX_KEY = "codeatlas_demo_sandbox_v1";
const LEGACY_KEYS = ["codeatlas_token", "codeatlas_user"];

function scrubLegacyAuth() {
  for (const key of LEGACY_KEYS) localStorage.removeItem(key);
}

function ensureDemoSandboxId(): string {
  let id = localStorage.getItem(DEMO_SANDBOX_KEY);
  if (!id || id.length < 8) {
    id =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID().replace(/-/g, "").slice(0, 16)
        : Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    id = id.slice(0, 16);
    localStorage.setItem(DEMO_SANDBOX_KEY, id);
  }
  return id;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  scrubLegacyAuth();

  const [token, setToken] = useState<string | null>(() => localStorage.getItem(TOKEN_KEY));
  const [user, setUser] = useState<AuthUser | null>(() => {
    const raw = localStorage.getItem(USER_KEY);
    return raw ? (JSON.parse(raw) as AuthUser) : null;
  });

  const setSession = useCallback((nextToken: string, nextUser?: AuthUser | null) => {
    localStorage.setItem(TOKEN_KEY, nextToken);
    setToken(nextToken);
    if (nextUser) {
      localStorage.setItem(USER_KEY, JSON.stringify(nextUser));
      setUser(nextUser);
    }
  }, []);

  const logout = useCallback(() => {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
    setToken(null);
    setUser(null);
  }, []);

  const getDemoSandboxId = useCallback(() => ensureDemoSandboxId(), []);

  const resetDemoSandbox = useCallback(() => {
    localStorage.removeItem(DEMO_SANDBOX_KEY);
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
    setToken(null);
    setUser(null);
    return ensureDemoSandboxId();
  }, []);

  const value = useMemo(
    () => ({ token, user, setSession, logout, getDemoSandboxId, resetDemoSandbox }),
    [token, user, setSession, logout, getDemoSandboxId, resetDemoSandbox]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
