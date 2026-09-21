import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, MonitorPlay } from "lucide-react";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";

interface PreviewStatus {
  id: string;
  repositoryId: string;
  status: string;
  previewUrl: string | null;
  errorMessage: string | null;
  expiresAt: string | null;
  remainingMs: number | null;
}

export function LivePreviewPage() {
  const { id = "" } = useParams();
  const { token } = useAuth();
  const qc = useQueryClient();
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const statusQuery = useQuery({
    queryKey: ["preview", id],
    queryFn: async () => {
      const res = await api<{ success: boolean; data: PreviewStatus | null }>(
        `/api/previews/${id}/status`,
        { token }
      );
      return res.data;
    },
    refetchInterval: (q) => {
      const s = q.state.data?.status;
      return s && ["pending", "approved", "building", "live"].includes(s) ? 3000 : false;
    },
  });

  const request = useMutation({
    mutationFn: async () => {
      const res = await api<{ success: boolean; data: PreviewStatus; emailSent?: boolean }>(
        `/api/previews/${id}/request`,
        { method: "POST", token }
      );
      return res;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["preview", id] });
    },
  });

  const preview = statusQuery.data;
  const remaining = useMemo(() => {
    if (!preview?.expiresAt || preview.status !== "live") return null;
    return Math.max(0, new Date(preview.expiresAt).getTime() - now);
  }, [preview, now]);

  function formatMs(ms: number) {
    const s = Math.ceil(ms / 1000);
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${String(r).padStart(2, "0")}`;
  }

  return (
    <div className="space-y-6">
      <div>
        <Link
          to={`/app/repos/${id}`}
          className="inline-flex items-center gap-1 text-sm text-[var(--muted)] hover:text-white"
        >
          <ArrowLeft size={14} /> Back
        </Link>
        <h1 className="text-3xl font-semibold mt-1" style={{ fontFamily: "var(--font-display)" }}>
          Live preview
        </h1>
        <p className="text-sm text-[var(--muted)] mt-1">
          Normal users can chat with the repo anytime. Live site needs admin approval and lasts 5
          minutes.
        </p>
      </div>

      <div className="glass rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-sm">
            <MonitorPlay size={16} className="text-[var(--accent)]" />
            Status:{" "}
            <span className="font-medium capitalize">{preview?.status || "none"}</span>
            {remaining != null && preview?.status === "live" && (
              <span className="text-[var(--warn)]">· ends in {formatMs(remaining)}</span>
            )}
          </div>
          <button
            onClick={() => request.mutate()}
            disabled={request.isPending}
            className="rounded-xl px-4 py-2 text-sm font-semibold text-[#041018] bg-[linear-gradient(135deg,#3dd6c6,#7be7dc)] disabled:opacity-50"
          >
            {request.isPending ? "Requesting..." : "Request live preview"}
          </button>
        </div>

        {request.isSuccess && (
          <p className="text-sm text-[var(--ok)]">
            Request sent. Admin will get an email to approve or deny.
            {request.data.emailSent === false
              ? " (Email not configured on server — ask admin to check SMTP.)"
              : ""}
          </p>
        )}
        {request.isError && (
          <p className="text-sm text-[var(--danger)]">
            {(request.error as Error).message || "Request failed"}
          </p>
        )}
        {preview?.errorMessage && (
          <p className="text-sm text-[var(--danger)]">{preview.errorMessage}</p>
        )}
        {preview?.status === "pending" && (
          <p className="text-sm text-[var(--muted)]">Waiting for admin approval…</p>
        )}
        {(preview?.status === "approved" || preview?.status === "building") && (
          <p className="text-sm text-[var(--muted)]">
            Approved. Installing packages and building preview…
          </p>
        )}
        {preview?.status === "denied" && (
          <p className="text-sm text-[var(--danger)]">Admin denied this request.</p>
        )}
        {preview?.status === "expired" && (
          <p className="text-sm text-[var(--muted)]">Preview expired. Request again if needed.</p>
        )}
      </div>

      {preview?.status === "live" && preview.previewUrl && (
        <div className="glass rounded-2xl overflow-hidden min-h-[70vh]">
          <div className="px-4 py-2 border-b border-[var(--border)] text-xs text-[var(--muted)] flex justify-between">
            <span>{preview.previewUrl}</span>
            <a
              href={preview.previewUrl}
              target="_blank"
              rel="noreferrer"
              className="text-[var(--accent)]"
            >
              Open in new tab
            </a>
          </div>
          <iframe
            title="Live preview"
            src={preview.previewUrl}
            className="w-full min-h-[70vh] bg-white"
          />
        </div>
      )}
    </div>
  );
}
