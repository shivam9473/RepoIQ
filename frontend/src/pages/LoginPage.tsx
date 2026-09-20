import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";

export function LoginPage() {
  const { setSession, token } = useAuth();
  const navigate = useNavigate();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (token) navigate("/app", { replace: true });
  }, [token, navigate]);

  async function demoLogin() {
    setLoading(true);
    setError(null);
    try {
      const res = await api<{
        success: boolean;
        data: {
          token: string;
          user: { id: string; username: string; role: string; auth_provider?: string };
        };
      }>("/api/auth/demo", {
        method: "POST",
        body: JSON.stringify({}),
      });
      setSession(res.data.token, {
        ...res.data.user,
        auth_provider: res.data.user.auth_provider || "demo",
      });
      navigate("/app");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Demo login failed");
    } finally {
      setLoading(false);
    }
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
          Try CodeAtlas
        </h1>
        <p className="mt-2 text-sm text-[var(--muted)]">
          Private demo sandbox — expires automatically after 60 minutes.
        </p>

        {error && <p className="mt-4 text-sm text-[var(--danger)]">{error}</p>}

        <button
          type="button"
          onClick={demoLogin}
          disabled={loading}
          className="mt-6 w-full rounded-xl py-3 text-sm font-semibold text-[#041018] bg-[linear-gradient(135deg,#3dd6c6,#7be7dc)] disabled:opacity-60"
        >
          {loading ? "Starting..." : "Continue as demo"}
        </button>
      </div>
    </div>
  );
}
