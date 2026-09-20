import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";

export function AuthCallbackPage() {
  const [params] = useSearchParams();
  const { setSession } = useAuth();
  const navigate = useNavigate();
  const [message, setMessage] = useState("Completing sign-in...");

  useEffect(() => {
    const token = params.get("token");
    if (!token) {
      navigate("/login?error=oauth", { replace: true });
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        setSession(token);
        const me = await api<{
          success: boolean;
          data: { id: string; username: string; role: string; avatar_url?: string | null };
        }>("/api/auth/me", { token });
        if (cancelled) return;
        setSession(token, me.data);
        navigate("/app", { replace: true });
      } catch {
        if (cancelled) return;
        setMessage("Signed in, loading app...");
        setSession(token);
        navigate("/app", { replace: true });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [params, setSession, navigate]);

  return (
    <div className="min-h-screen grid place-items-center text-[var(--muted)]">
      {message}
    </div>
  );
}
