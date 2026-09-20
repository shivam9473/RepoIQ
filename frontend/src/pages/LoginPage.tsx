import { FormEvent, useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { Github } from "lucide-react";
import { api, authUrl } from "../lib/api";
import { useAuth } from "../lib/auth";

type Mode = "signin" | "signup";

interface Providers {
  demo: boolean;
  email: boolean;
  github: boolean;
  google: boolean;
}

const ERROR_MESSAGES: Record<string, string> = {
  missing_code: "OAuth was cancelled or incomplete.",
  token_exchange_failed: "Could not complete OAuth. Try again.",
  oauth_failed: "OAuth sign-in failed. Try again or use email.",
  invalid_state: "OAuth session expired. Please try again.",
  account_exists_email: "This email already has a password account. Sign in with email.",
  oauth: "OAuth sign-in failed.",
};

export function LoginPage() {
  const { setSession, token, getDemoSandboxId, resetDemoSandbox } = useAuth();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [mode, setMode] = useState<Mode>("signin");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [providers, setProviders] = useState<Providers>({
    demo: true,
    email: true,
    github: false,
    google: false,
  });

  useEffect(() => {
    if (token) navigate("/app", { replace: true });
  }, [token, navigate]);

  useEffect(() => {
    const qErr = params.get("error");
    if (qErr) setError(ERROR_MESSAGES[qErr] || qErr);
  }, [params]);

  useEffect(() => {
    api<{ success: boolean; data: Providers }>("/api/auth/providers")
      .then((res) => setProviders(res.data))
      .catch(() => {
        /* keep defaults */
      });
  }, []);

  async function onEmailSubmit(e: FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      if (mode === "signup") {
        if (password !== confirm) {
          throw new Error("Passwords do not match");
        }
        const res = await api<{
          success: boolean;
          data: { token: string; user: { id: string; username: string; role: string } };
        }>("/api/auth/signup", {
          method: "POST",
          body: JSON.stringify({ name, email, password }),
        });
        setSession(res.data.token, res.data.user);
      } else {
        const res = await api<{
          success: boolean;
          data: { token: string; user: { id: string; username: string; role: string } };
        }>("/api/auth/login", {
          method: "POST",
          body: JSON.stringify({ email, password }),
        });
        setSession(res.data.token, res.data.user);
      }
      navigate("/app");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Authentication failed");
    } finally {
      setLoading(false);
    }
  }

  async function demoLogin() {
    setLoading(true);
    setError(null);
    try {
      const sandboxId = getDemoSandboxId();
      const res = await api<{
        success: boolean;
        data: { token: string; user: { id: string; username: string; role: string } };
      }>("/api/auth/demo", {
        method: "POST",
        body: JSON.stringify({ sandboxId }),
      });
      setSession(res.data.token, res.data.user);
      navigate("/app");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Demo login failed");
    } finally {
      setLoading(false);
    }
  }

  function onResetSandbox() {
    resetDemoSandbox();
    setError(null);
  }

  return (
    <div className="min-h-screen grid place-items-center px-4 py-10">
      <div className="glass w-full max-w-md rounded-2xl p-8">
        <Link to="/" className="text-sm text-[var(--muted)] hover:text-white">
          ← Back
        </Link>
        <h1
          className="mt-4 text-3xl font-semibold"
          style={{ fontFamily: "var(--font-display)" }}
        >
          {mode === "signin" ? "Sign in" : "Create account"}
        </h1>
        <p className="mt-2 text-sm text-[var(--muted)]">
          GitHub, Google, email — or try demo without an account.
        </p>

        <div className="mt-6 grid gap-2">
          <a
            href={providers.github ? authUrl("/api/auth/github") : undefined}
            onClick={(e) => {
              if (!providers.github) {
                e.preventDefault();
                setError("GitHub OAuth keys are not configured on the API yet.");
              }
            }}
            className={`flex items-center justify-center gap-2 w-full rounded-xl border border-[var(--border)] bg-white/5 py-3 text-sm font-medium hover:bg-white/10 ${
              !providers.github ? "opacity-60 cursor-not-allowed" : ""
            }`}
          >
            <Github size={16} /> Continue with GitHub
          </a>

          <a
            href={providers.google ? authUrl("/api/auth/google") : undefined}
            onClick={(e) => {
              if (!providers.google) {
                e.preventDefault();
                setError("Google OAuth keys are not configured on the API yet.");
              }
            }}
            className={`flex items-center justify-center gap-2 w-full rounded-xl border border-[var(--border)] bg-white/5 py-3 text-sm font-medium hover:bg-white/10 ${
              !providers.google ? "opacity-60 cursor-not-allowed" : ""
            }`}
          >
            <GoogleIcon /> Continue with Google
          </a>
        </div>

        <div className="my-6 flex items-center gap-3 text-xs text-[var(--muted)]">
          <div className="h-px flex-1 bg-[var(--border)]" />
          or email
          <div className="h-px flex-1 bg-[var(--border)]" />
        </div>

        <div className="mb-4 flex rounded-xl border border-[var(--border)] p-1 text-sm">
          <button
            type="button"
            onClick={() => setMode("signin")}
            className={`flex-1 rounded-lg py-2 ${
              mode === "signin" ? "bg-white/10 text-white" : "text-[var(--muted)]"
            }`}
          >
            Sign in
          </button>
          <button
            type="button"
            onClick={() => setMode("signup")}
            className={`flex-1 rounded-lg py-2 ${
              mode === "signup" ? "bg-white/10 text-white" : "text-[var(--muted)]"
            }`}
          >
            Sign up
          </button>
        </div>

        <form onSubmit={onEmailSubmit} className="space-y-3">
          {mode === "signup" && (
            <div>
              <label className="block text-sm text-[var(--muted)] mb-1.5">Name</label>
              <input
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="w-full rounded-xl border border-[var(--border)] bg-black/30 px-3 py-2.5 outline-none focus:border-[var(--accent)]"
                placeholder="Your name"
              />
            </div>
          )}
          <div>
            <label className="block text-sm text-[var(--muted)] mb-1.5">Email</label>
            <input
              required
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="w-full rounded-xl border border-[var(--border)] bg-black/30 px-3 py-2.5 outline-none focus:border-[var(--accent)]"
              placeholder="you@example.com"
              autoComplete="email"
            />
          </div>
          <div>
            <label className="block text-sm text-[var(--muted)] mb-1.5">Password</label>
            <input
              required
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full rounded-xl border border-[var(--border)] bg-black/30 px-3 py-2.5 outline-none focus:border-[var(--accent)]"
              placeholder={mode === "signup" ? "Min 8 chars, letter + number" : "Your password"}
              autoComplete={mode === "signup" ? "new-password" : "current-password"}
            />
          </div>
          {mode === "signup" && (
            <div>
              <label className="block text-sm text-[var(--muted)] mb-1.5">Confirm password</label>
              <input
                required
                type="password"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                className="w-full rounded-xl border border-[var(--border)] bg-black/30 px-3 py-2.5 outline-none focus:border-[var(--accent)]"
                autoComplete="new-password"
              />
            </div>
          )}

          {error && <p className="text-sm text-[var(--danger)]">{error}</p>}

          <button
            type="submit"
            disabled={loading}
            className="w-full rounded-xl py-3 text-sm font-semibold text-[#041018] bg-[linear-gradient(135deg,#3dd6c6,#7be7dc)] disabled:opacity-60"
          >
            {loading
              ? "Please wait..."
              : mode === "signup"
                ? "Create account"
                : "Sign in with email"}
          </button>
        </form>

        <div className="my-6 flex items-center gap-3 text-xs text-[var(--muted)]">
          <div className="h-px flex-1 bg-[var(--border)]" />
          try without account
          <div className="h-px flex-1 bg-[var(--border)]" />
        </div>

        <p className="text-xs text-[var(--muted)] mb-3">
          Demo opens a <span className="text-[var(--text)]">private sandbox on this browser only</span>.
          Your friend on another laptop gets their own empty list — they never see your indexed repos.
        </p>
        <button
          type="button"
          onClick={demoLogin}
          disabled={loading}
          className="w-full rounded-xl border border-[var(--border)] py-3 text-sm font-medium hover:bg-white/5 disabled:opacity-60"
        >
          Continue as demo
        </button>
        <button
          type="button"
          onClick={onResetSandbox}
          disabled={loading}
          className="mt-2 w-full text-xs text-[var(--muted)] hover:text-[var(--text)] underline-offset-2 hover:underline"
        >
          Reset my demo sandbox
        </button>
      </div>
    </div>
  );
}

function GoogleIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 48 48" aria-hidden>
      <path
        fill="#FFC107"
        d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.3 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34.2 6.1 29.4 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.5-.4-3.5z"
      />
      <path
        fill="#FF3D00"
        d="M6.3 14.7l6.6 4.8C14.7 16.1 19 13 24 13c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34.2 6.1 29.4 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"
      />
      <path
        fill="#4CAF50"
        d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.3 26.7 36 24 36c-5.3 0-9.7-3.3-11.3-8l-6.5 5C9.6 39.6 16.2 44 24 44z"
      />
      <path
        fill="#1976D2"
        d="M43.6 20.5H42V20H24v8h11.3c-1.1 3.1-3.5 5.5-6.1 7.1l.1.1 6.2 5.2C37.3 39.1 44 34 44 24c0-1.3-.1-2.5-.4-3.5z"
      />
    </svg>
  );
}
