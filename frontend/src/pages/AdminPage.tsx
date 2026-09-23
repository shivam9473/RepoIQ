import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  CheckCircle2,
  Eye,
  MessageSquare,
  RefreshCw,
  Server,
  Shield,
  Users,
  XCircle,
} from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";

type Tab = "overview" | "previews" | "repos" | "ai" | "users";

interface Overview {
  users: { total: number; admins: number };
  repositories: {
    total: number;
    pending: number;
    indexing: number;
    ready: number;
    failed: number;
  };
  previews: {
    total: number;
    pending: number;
    live: number;
    failed: number;
    denied: number;
  };
  ai: { conversations: number; messages: number };
  settings?: { previewAutoApprove: boolean };
}

interface HealthMap {
  api: { ok: boolean; detail: string };
  postgres: { ok: boolean; detail: string };
  redis: { ok: boolean; detail: string };
  worker: { ok: boolean; detail: string };
  preview: { ok: boolean; detail: string };
}

interface AdminUser {
  id: string;
  username: string;
  displayName: string | null;
  email: string | null;
  role: string;
  authProvider: string;
  repoCount: number;
  chatCount: number;
  createdAt: string;
}

interface AdminRepo {
  id: string;
  fullName: string;
  status: string;
  progress: number;
  statusMessage: string | null;
  errorMessage: string | null;
  ownerUsername: string;
  ownerEmail: string | null;
  userId: string;
}

interface AdminPreview {
  id: string;
  repoFullName: string;
  username: string;
  email: string | null;
  status: string;
  previewUrl: string | null;
  errorMessage: string | null;
  createdAt: string;
}

interface AdminConversation {
  id: string;
  title: string;
  username: string;
  repoFullName: string;
  messageCount: number;
  updatedAt: string;
}

const TABS: Array<{ id: Tab; label: string; icon: typeof Shield }> = [
  { id: "overview", label: "Overview", icon: Activity },
  { id: "previews", label: "Live previews", icon: Eye },
  { id: "repos", label: "Indexing", icon: Server },
  { id: "ai", label: "AI chats", icon: MessageSquare },
  { id: "users", label: "Users", icon: Users },
];

function StatusPill({ status }: { status: string }) {
  const tone =
    status === "ready" || status === "live" || status === "approved"
      ? "text-emerald-300 bg-emerald-500/10"
      : status === "failed" || status === "denied"
        ? "text-rose-300 bg-rose-500/10"
        : status === "pending" || status === "indexing" || status === "building"
          ? "text-amber-200 bg-amber-500/10"
          : "text-[var(--muted)] bg-white/5";
  return (
    <span className={clsx("rounded-md px-2 py-0.5 text-xs capitalize", tone)}>
      {status}
    </span>
  );
}

export function AdminPage() {
  const { token, user } = useAuth();
  const qc = useQueryClient();
  const [tab, setTab] = useState<Tab>("overview");
  const [selectedChat, setSelectedChat] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const overviewQuery = useQuery({
    queryKey: ["admin", "overview"],
    queryFn: async () => {
      const res = await api<{ success: boolean; data: Overview }>("/api/admin/overview", {
        token,
      });
      return res.data;
    },
    enabled: Boolean(token),
    refetchInterval: 10_000,
  });

  const healthQuery = useQuery({
    queryKey: ["admin", "health"],
    queryFn: async () => {
      const res = await api<{ success: boolean; data: HealthMap }>("/api/admin/health", {
        token,
      });
      return res.data;
    },
    enabled: Boolean(token),
    refetchInterval: 15_000,
  });

  const previewsQuery = useQuery({
    queryKey: ["admin", "previews"],
    queryFn: async () => {
      const res = await api<{ success: boolean; data: AdminPreview[] }>(
        "/api/admin/previews",
        { token }
      );
      return res.data;
    },
    enabled: Boolean(token) && tab === "previews",
    refetchInterval: tab === "previews" ? 5_000 : false,
  });

  const reposQuery = useQuery({
    queryKey: ["admin", "repos"],
    queryFn: async () => {
      const res = await api<{ success: boolean; data: AdminRepo[] }>("/api/admin/repos", {
        token,
      });
      return res.data;
    },
    enabled: Boolean(token) && tab === "repos",
    refetchInterval: tab === "repos" ? 5_000 : false,
  });

  const usersQuery = useQuery({
    queryKey: ["admin", "users"],
    queryFn: async () => {
      const res = await api<{ success: boolean; data: AdminUser[] }>("/api/admin/users", {
        token,
      });
      return res.data;
    },
    enabled: Boolean(token) && tab === "users",
  });

  const chatsQuery = useQuery({
    queryKey: ["admin", "ai"],
    queryFn: async () => {
      const res = await api<{ success: boolean; data: AdminConversation[] }>(
        "/api/admin/ai/conversations",
        { token }
      );
      return res.data;
    },
    enabled: Boolean(token) && tab === "ai",
  });

  const messagesQuery = useQuery({
    queryKey: ["admin", "ai", selectedChat],
    queryFn: async () => {
      const res = await api<{
        success: boolean;
        data: {
          conversation: { title: string; username: string; repo_full_name: string };
          messages: Array<{ id: string; role: string; content: string; createdAt: string }>;
        };
      }>(`/api/admin/ai/conversations/${selectedChat}/messages`, { token });
      return res.data;
    },
    enabled: Boolean(token) && Boolean(selectedChat),
  });

  const invalidateAll = () => {
    void qc.invalidateQueries({ queryKey: ["admin"] });
  };

  const mutate = useMutation({
    mutationFn: async (input: {
      path: string;
      method?: string;
      body?: Record<string, unknown>;
    }) => {
      setActionError(null);
      return api(input.path, {
        method: input.method || "POST",
        token,
        body: input.body ? JSON.stringify(input.body) : undefined,
      });
    },
    onSuccess: () => invalidateAll(),
    onError: (err: Error) => setActionError(err.message),
  });

  const pendingPreviews = useMemo(
    () => (previewsQuery.data || []).filter((p) => p.status === "pending"),
    [previewsQuery.data]
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <div className="inline-flex items-center gap-2 text-xs uppercase tracking-wider text-[var(--accent)] mb-2">
            <Shield size={14} /> Admin console
          </div>
          <h1 className="text-3xl font-semibold" style={{ fontFamily: "var(--font-display)" }}>
            System control
          </h1>
          <p className="text-[var(--muted)] mt-1">
            Full access for {user?.username}: users, indexing worker, AI chats, live previews.
          </p>
        </div>
        <button
          onClick={invalidateAll}
          className="inline-flex items-center gap-2 rounded-xl border border-[var(--border)] px-3 py-2 text-sm hover:bg-white/5"
        >
          <RefreshCw size={14} /> Refresh
        </button>
      </div>

      {actionError && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">
          {actionError}
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        {TABS.map((item) => (
          <button
            key={item.id}
            onClick={() => setTab(item.id)}
            className={clsx(
              "inline-flex items-center gap-2 rounded-xl px-3 py-2 text-sm border transition",
              tab === item.id
                ? "border-[rgba(61,214,198,0.45)] bg-[rgba(61,214,198,0.12)] text-[var(--accent)]"
                : "border-[var(--border)] text-[var(--muted)] hover:bg-white/5 hover:text-white"
            )}
          >
            <item.icon size={14} />
            {item.label}
          </button>
        ))}
      </div>

      {tab === "overview" && (
        <div className="space-y-4">
          <div className="glass rounded-2xl p-5">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <h2 className="font-medium">Preview mode</h2>
                <p className="text-sm text-[var(--muted)] mt-1 max-w-xl">
                  Automatic: new live-preview requests approve and build immediately.
                  Manual: email + dashboard Approve/Deny (email links still work either way).
                </p>
              </div>
              <button
                disabled={mutate.isPending}
                onClick={() =>
                  mutate.mutate({
                    path: "/api/admin/settings",
                    method: "PATCH",
                    body: {
                      previewAutoApprove: !overviewQuery.data?.settings?.previewAutoApprove,
                    },
                  })
                }
                className={clsx(
                  "rounded-xl px-4 py-2 text-sm font-semibold",
                  overviewQuery.data?.settings?.previewAutoApprove
                    ? "bg-emerald-300 text-[#041018]"
                    : "border border-[var(--border)] text-white"
                )}
              >
                {overviewQuery.data?.settings?.previewAutoApprove
                  ? "Automatic ON"
                  : "Manual (email + buttons)"}
              </button>
            </div>
          </div>

          <div className="grid sm:grid-cols-2 xl:grid-cols-4 gap-4">
            {[
              { label: "Users", value: overviewQuery.data?.users.total },
              { label: "Repos ready", value: overviewQuery.data?.repositories.ready },
              { label: "Preview pending", value: overviewQuery.data?.previews.pending },
              { label: "AI conversations", value: overviewQuery.data?.ai.conversations },
            ].map((card) => (
              <div key={card.label} className="glass rounded-2xl p-5">
                <div className="text-sm text-[var(--muted)]">{card.label}</div>
                <div className="mt-2 text-3xl font-semibold tabular-nums">
                  {card.value ?? "—"}
                </div>
              </div>
            ))}
          </div>

          <div className="glass rounded-2xl p-5">
            <h2 className="font-medium mb-4">Service health</h2>
            <div className="grid sm:grid-cols-2 lg:grid-cols-5 gap-3">
              {Object.entries(healthQuery.data || {}).map(([name, info]) => (
                <div
                  key={name}
                  className="rounded-xl border border-[var(--border)] bg-black/20 p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm capitalize">{name}</span>
                    {info.ok ? (
                      <CheckCircle2 size={14} className="text-emerald-300" />
                    ) : (
                      <XCircle size={14} className="text-rose-300" />
                    )}
                  </div>
                  <p className="mt-2 text-xs text-[var(--muted)] break-all">{info.detail}</p>
                </div>
              ))}
            </div>
          </div>

          <div className="grid md:grid-cols-2 gap-4">
            <div className="glass rounded-2xl p-5">
              <h2 className="font-medium mb-3">Indexing pipeline</h2>
              <ul className="space-y-2 text-sm text-[var(--muted)]">
                <li>Pending: {overviewQuery.data?.repositories.pending ?? 0}</li>
                <li>Indexing: {overviewQuery.data?.repositories.indexing ?? 0}</li>
                <li>Failed: {overviewQuery.data?.repositories.failed ?? 0}</li>
              </ul>
              <p className="text-xs text-[var(--muted)] mt-3">
                Automatic: worker queue indexes on import. Manual: Requeue / Mark pass-fail in
                Indexing tab.
              </p>
            </div>
            <div className="glass rounded-2xl p-5">
              <h2 className="font-medium mb-3">Live previews</h2>
              <ul className="space-y-2 text-sm text-[var(--muted)]">
                <li>Pending approval: {overviewQuery.data?.previews.pending ?? 0}</li>
                <li>Live: {overviewQuery.data?.previews.live ?? 0}</li>
                <li>Failed: {overviewQuery.data?.previews.failed ?? 0}</li>
              </ul>
            </div>
          </div>
        </div>
      )}

      {tab === "previews" && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            {pendingPreviews.length > 0 ? (
              <p className="text-sm text-amber-200">
                {pendingPreviews.length} waiting for approval
              </p>
            ) : (
              <p className="text-sm text-[var(--muted)]">No pending approvals</p>
            )}
            {pendingPreviews.length > 0 && (
              <button
                disabled={mutate.isPending}
                onClick={() =>
                  mutate.mutate({ path: "/api/admin/previews/approve-all-pending" })
                }
                className="rounded-lg px-3 py-1.5 text-sm font-medium text-[#041018] bg-emerald-300"
              >
                Approve all pending
              </button>
            )}
          </div>
          {(previewsQuery.data || []).map((preview) => (
            <div key={preview.id} className="glass rounded-2xl p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="font-medium">{preview.repoFullName}</div>
                  <div className="text-sm text-[var(--muted)] mt-1">
                    {preview.username}
                    {preview.email ? ` · ${preview.email}` : ""}
                  </div>
                  {preview.errorMessage && (
                    <p className="text-sm text-[var(--danger)] mt-2">{preview.errorMessage}</p>
                  )}
                  {preview.previewUrl && (
                    <a
                      href={preview.previewUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="text-sm text-[var(--accent)] mt-2 inline-block"
                    >
                      Open preview
                    </a>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <StatusPill status={preview.status} />
                  {preview.status === "pending" && (
                    <>
                      <button
                        disabled={mutate.isPending}
                        onClick={() =>
                          mutate.mutate({ path: `/api/admin/previews/${preview.id}/approve` })
                        }
                        className="rounded-lg px-3 py-1.5 text-sm font-medium text-[#041018] bg-emerald-300"
                      >
                        Approve
                      </button>
                      <button
                        disabled={mutate.isPending}
                        onClick={() =>
                          mutate.mutate({ path: `/api/admin/previews/${preview.id}/deny` })
                        }
                        className="rounded-lg px-3 py-1.5 text-sm border border-rose-400/40 text-rose-200"
                      >
                        Deny
                      </button>
                    </>
                  )}
                  {["approved", "building", "live"].includes(preview.status) && (
                    <button
                      disabled={mutate.isPending}
                      onClick={() =>
                        mutate.mutate({ path: `/api/admin/previews/${preview.id}/expire` })
                      }
                      className="rounded-lg px-3 py-1.5 text-sm border border-[var(--border)]"
                    >
                      Force expire
                    </button>
                  )}
                </div>
              </div>
            </div>
          ))}
          {!previewsQuery.isLoading && (previewsQuery.data || []).length === 0 && (
            <p className="text-sm text-[var(--muted)]">No preview requests yet.</p>
          )}
        </div>
      )}

      {tab === "repos" && (
        <div className="space-y-3">
          {(reposQuery.data || []).map((repo) => (
            <div key={repo.id} className="glass rounded-2xl p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="font-medium">{repo.fullName}</div>
                  <div className="text-sm text-[var(--muted)] mt-1">
                    Owner: {repo.ownerUsername}
                    {repo.ownerEmail ? ` · ${repo.ownerEmail}` : ""}
                    {typeof repo.progress === "number" ? ` · ${repo.progress}%` : ""}
                  </div>
                  {repo.statusMessage && (
                    <p className="text-sm text-[var(--muted)] mt-1">{repo.statusMessage}</p>
                  )}
                  {repo.errorMessage && (
                    <p className="text-sm text-[var(--danger)] mt-1">{repo.errorMessage}</p>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <StatusPill status={repo.status} />
                  <button
                    disabled={mutate.isPending}
                    onClick={() =>
                      mutate.mutate({ path: `/api/admin/repos/${repo.id}/reindex` })
                    }
                    className="rounded-lg px-3 py-1.5 text-sm border border-[var(--border)]"
                  >
                    Requeue worker
                  </button>
                  <button
                    disabled={mutate.isPending}
                    onClick={() =>
                      mutate.mutate({
                        path: `/api/admin/repos/${repo.id}/status`,
                        body: { status: "ready" },
                      })
                    }
                    className="rounded-lg px-3 py-1.5 text-sm font-medium text-[#041018] bg-emerald-300"
                  >
                    Mark pass
                  </button>
                  <button
                    disabled={mutate.isPending}
                    onClick={() =>
                      mutate.mutate({
                        path: `/api/admin/repos/${repo.id}/status`,
                        body: {
                          status: "failed",
                          errorMessage: "Marked failed by admin",
                        },
                      })
                    }
                    className="rounded-lg px-3 py-1.5 text-sm border border-rose-400/40 text-rose-200"
                  >
                    Mark fail
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {tab === "ai" && (
        <div className="grid lg:grid-cols-2 gap-4">
          <div className="space-y-3">
            {(chatsQuery.data || []).map((chat) => (
              <div
                key={chat.id}
                className={clsx(
                  "glass rounded-2xl p-4 border transition",
                  selectedChat === chat.id
                    ? "border-[rgba(61,214,198,0.45)]"
                    : "border-transparent hover:border-white/10"
                )}
              >
                <button
                  type="button"
                  onClick={() => setSelectedChat(chat.id)}
                  className="w-full text-left"
                >
                  <div className="font-medium truncate">{chat.title || "Untitled chat"}</div>
                  <div className="text-sm text-[var(--muted)] mt-1">
                    {chat.username} · {chat.repoFullName} · {chat.messageCount} msgs
                  </div>
                </button>
                <div className="mt-3">
                  <button
                    type="button"
                    onClick={() => {
                      if (!confirm("Delete this conversation?")) return;
                      mutate.mutate({
                        path: `/api/admin/ai/conversations/${chat.id}`,
                        method: "DELETE",
                      });
                      if (selectedChat === chat.id) setSelectedChat(null);
                    }}
                    className="text-xs text-rose-300 hover:underline"
                  >
                    Delete
                  </button>
                </div>
              </div>
            ))}
            {!chatsQuery.isLoading && (chatsQuery.data || []).length === 0 && (
              <p className="text-sm text-[var(--muted)]">No AI conversations yet.</p>
            )}
          </div>
          <div className="glass rounded-2xl p-5 min-h-[320px]">
            {!selectedChat && (
              <p className="text-sm text-[var(--muted)]">Select a conversation to inspect.</p>
            )}
            {selectedChat && messagesQuery.data && (
              <div className="space-y-4">
                <div>
                  <div className="font-medium">{messagesQuery.data.conversation.title}</div>
                  <div className="text-sm text-[var(--muted)]">
                    {messagesQuery.data.conversation.username} ·{" "}
                    {messagesQuery.data.conversation.repo_full_name}
                  </div>
                </div>
                <div className="space-y-3 max-h-[60vh] overflow-auto pr-1">
                  {messagesQuery.data.messages.map((m) => (
                    <div
                      key={m.id}
                      className="rounded-xl border border-[var(--border)] bg-black/20 p-3"
                    >
                      <div className="text-xs uppercase tracking-wide text-[var(--muted)] mb-1">
                        {m.role}
                      </div>
                      <pre className="whitespace-pre-wrap text-sm font-sans">{m.content}</pre>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {tab === "users" && (
        <div className="space-y-3">
          {(usersQuery.data || []).map((u) => (
            <div key={u.id} className="glass rounded-2xl p-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="font-medium">
                    {u.displayName || u.username}{" "}
                    <span className="text-[var(--muted)] font-normal">@{u.username}</span>
                  </div>
                  <div className="text-sm text-[var(--muted)] mt-1">
                    {u.email || "no email"} · {u.authProvider} · {u.repoCount} repos ·{" "}
                    {u.chatCount} chats
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <StatusPill status={u.role} />
                  {u.role !== "admin" ? (
                    <button
                      disabled={mutate.isPending}
                      onClick={() =>
                        mutate.mutate({
                          path: `/api/admin/users/${u.id}/role`,
                          method: "PATCH",
                          body: { role: "admin" },
                        })
                      }
                      className="rounded-lg px-3 py-1.5 text-sm font-medium text-[#041018] bg-emerald-300"
                    >
                      Make admin
                    </button>
                  ) : (
                    <button
                      disabled={mutate.isPending || u.id === user?.id}
                      onClick={() =>
                        mutate.mutate({
                          path: `/api/admin/users/${u.id}/role`,
                          method: "PATCH",
                          body: { role: "user" },
                        })
                      }
                      className="rounded-lg px-3 py-1.5 text-sm border border-[var(--border)] disabled:opacity-40"
                    >
                      Demote
                    </button>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
