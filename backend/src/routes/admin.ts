import { Router } from "express";
import { z } from "zod";
import { query } from "../db/pool.js";
import { requireAuth } from "../middleware/auth.js";
import { requireAdmin } from "../middleware/admin.js";
import { enqueueIndexing } from "../queues/indexing.js";
import { mapRepo } from "../utils/mappers.js";
import {
  approvePreviewById,
  denyPreviewById,
} from "./previews.js";
import {
  SETTING_KEYS,
  isPreviewAutoApprove,
  setSetting,
} from "../utils/settings.js";

export const adminRouter = Router();
adminRouter.use(requireAuth, requireAdmin);

function readableError(message: string | null) {
  if (!message) return null;
  if (
    message.includes("<!DOCTYPE") ||
    message.includes("<html") ||
    /502|Bad Gateway|currently unavailable/i.test(message)
  ) {
    return "Preview service was asleep (502). Request again in about a minute.";
  }
  return message.length > 400 ? `${message.slice(0, 400)}…` : message;
}

async function pingUrl(url: string | undefined, timeoutMs = 4000) {
  if (!url) return { ok: false as const, detail: "not configured" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    return {
      ok: res.ok,
      detail: `HTTP ${res.status}`,
    };
  } catch (error) {
    return {
      ok: false as const,
      detail: error instanceof Error ? error.message : "unreachable",
    };
  } finally {
    clearTimeout(timer);
  }
}

adminRouter.get("/overview", async (_req, res) => {
  const [users, repos, previews, chats, messages, autoApprove] = await Promise.all([
    query<{ total: string; admins: string }>(
      `SELECT
         COUNT(*)::text AS total,
         COUNT(*) FILTER (WHERE role = 'admin')::text AS admins
       FROM users`
    ),
    query<{
      total: string;
      pending: string;
      indexing: string;
      ready: string;
      failed: string;
    }>(
      `SELECT
         COUNT(*)::text AS total,
         COUNT(*) FILTER (WHERE status = 'pending')::text AS pending,
         COUNT(*) FILTER (WHERE status = 'indexing')::text AS indexing,
         COUNT(*) FILTER (WHERE status = 'ready')::text AS ready,
         COUNT(*) FILTER (WHERE status = 'failed')::text AS failed
       FROM repositories`
    ),
    query<{
      total: string;
      pending: string;
      live: string;
      failed: string;
      denied: string;
    }>(
      `SELECT
         COUNT(*)::text AS total,
         COUNT(*) FILTER (WHERE status = 'pending')::text AS pending,
         COUNT(*) FILTER (WHERE status = 'live')::text AS live,
         COUNT(*) FILTER (WHERE status = 'failed')::text AS failed,
         COUNT(*) FILTER (WHERE status = 'denied')::text AS denied
       FROM live_previews`
    ),
    query<{ total: string }>(`SELECT COUNT(*)::text AS total FROM conversations`),
    query<{ total: string }>(`SELECT COUNT(*)::text AS total FROM messages`),
    isPreviewAutoApprove(),
  ]);

  res.json({
    success: true,
    data: {
      users: {
        total: Number(users.rows[0]?.total || 0),
        admins: Number(users.rows[0]?.admins || 0),
      },
      repositories: {
        total: Number(repos.rows[0]?.total || 0),
        pending: Number(repos.rows[0]?.pending || 0),
        indexing: Number(repos.rows[0]?.indexing || 0),
        ready: Number(repos.rows[0]?.ready || 0),
        failed: Number(repos.rows[0]?.failed || 0),
      },
      previews: {
        total: Number(previews.rows[0]?.total || 0),
        pending: Number(previews.rows[0]?.pending || 0),
        live: Number(previews.rows[0]?.live || 0),
        failed: Number(previews.rows[0]?.failed || 0),
        denied: Number(previews.rows[0]?.denied || 0),
      },
      ai: {
        conversations: Number(chats.rows[0]?.total || 0),
        messages: Number(messages.rows[0]?.total || 0),
      },
      settings: {
        previewAutoApprove: autoApprove,
      },
    },
  });
});

adminRouter.get("/health", async (_req, res) => {
  let postgres: { ok: boolean; detail: string } = { ok: true, detail: "ok" };
  try {
    await query(`SELECT 1`);
  } catch (error) {
    postgres = {
      ok: false,
      detail: error instanceof Error ? error.message : "error",
    };
  }

  let redis: { ok: boolean; detail: string } = {
    ok: false,
    detail: "REDIS_URL not set",
  };
  if (process.env.REDIS_URL) {
    try {
      const { Redis } = await import("ioredis");
      const client = new Redis(process.env.REDIS_URL, {
        maxRetriesPerRequest: 1,
        connectTimeout: 2500,
        enableOfflineQueue: false,
        lazyConnect: true,
        retryStrategy: () => null,
      });
      await client.connect();
      const pong = await client.ping();
      await client.quit();
      redis = { ok: pong === "PONG", detail: pong };
    } catch (error) {
      redis = {
        ok: false,
        detail: error instanceof Error ? error.message : "unreachable",
      };
    }
  }

  const workerWake = (process.env.WORKER_WAKE_URL || "").replace(/\/$/, "");
  const previewBase = (process.env.PREVIEW_SERVICE_URL || "").replace(/\/$/, "");

  const [worker, preview] = await Promise.all([
    pingUrl(workerWake ? `${workerWake}/health` : undefined),
    pingUrl(previewBase ? `${previewBase}/health` : undefined),
  ]);

  res.json({
    success: true,
    data: {
      api: { ok: true, detail: "ok" },
      postgres,
      redis,
      worker,
      preview,
    },
  });
});

adminRouter.get("/users", async (_req, res) => {
  const result = await query(
    `SELECT u.id, u.username, u.display_name, u.email, u.role, u.auth_provider,
            u.avatar_url, u.created_at, u.updated_at,
            (SELECT COUNT(*) FROM repositories r WHERE r.user_id = u.id) AS repo_count,
            (SELECT COUNT(*) FROM conversations c WHERE c.user_id = u.id) AS chat_count
     FROM users u
     ORDER BY u.created_at DESC
     LIMIT 500`
  );
  res.json({
    success: true,
    data: result.rows.map((row) => ({
      id: row.id,
      username: row.username,
      displayName: row.display_name,
      email: row.email,
      role: row.role,
      authProvider: row.auth_provider,
      avatarUrl: row.avatar_url,
      repoCount: Number(row.repo_count || 0),
      chatCount: Number(row.chat_count || 0),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })),
  });
});

adminRouter.patch("/users/:id/role", async (req, res) => {
  const body = z
    .object({ role: z.enum(["user", "admin"]) })
    .parse(req.body);

  if (req.params.id === req.user!.id && body.role !== "admin") {
    return res.status(400).json({
      success: false,
      error: "You cannot demote yourself",
    });
  }

  const result = await query(
    `UPDATE users SET role = $2, updated_at = NOW()
     WHERE id = $1
     RETURNING id, username, email, role`,
    [req.params.id, body.role]
  );
  if (!result.rows[0]) {
    return res.status(404).json({ success: false, error: "User not found" });
  }
  res.json({ success: true, data: result.rows[0] });
});

adminRouter.get("/repos", async (req, res) => {
  const status = typeof req.query.status === "string" ? req.query.status : null;
  const result = await query(
    `SELECT r.*, u.username AS owner_username, u.email AS owner_email
     FROM repositories r
     JOIN users u ON u.id = r.user_id
     WHERE ($1::text IS NULL OR r.status = $1)
     ORDER BY r.updated_at DESC
     LIMIT 300`,
    [status]
  );
  res.json({
    success: true,
    data: result.rows.map((row) => ({
      ...mapRepo(row as never),
      ownerUsername: row.owner_username,
      ownerEmail: row.owner_email,
    })),
  });
});

adminRouter.post("/repos/:id/reindex", async (req, res) => {
  const result = await query(
    `UPDATE repositories
     SET status = 'pending', progress = 0, status_message = 'Admin re-queued',
         error_message = NULL, updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [req.params.id]
  );
  if (!result.rows[0]) {
    return res.status(404).json({ success: false, error: "Repository not found" });
  }
  const row = result.rows[0] as { id: string; user_id: string };
  const queued = await enqueueIndexing(row.id, row.user_id);
  res.json({
    success: true,
    data: mapRepo(result.rows[0] as never),
    queued,
  });
});

adminRouter.post("/repos/:id/status", async (req, res) => {
  const body = z
    .object({
      status: z.enum(["pending", "indexing", "ready", "failed"]),
      errorMessage: z.string().nullable().optional(),
      statusMessage: z.string().nullable().optional(),
    })
    .parse(req.body);

  const result = await query(
    `UPDATE repositories
     SET status = $2,
         error_message = CASE
           WHEN $2 = 'failed' THEN COALESCE($3, error_message, 'Marked failed by admin')
           WHEN $2 = 'ready' THEN NULL
           ELSE error_message
         END,
         status_message = COALESCE($4, status_message),
         progress = CASE WHEN $2 = 'ready' THEN 100 WHEN $2 = 'pending' THEN 0 ELSE progress END,
         updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [
      req.params.id,
      body.status,
      body.errorMessage ?? null,
      body.statusMessage ??
        (body.status === "ready"
          ? "Marked ready by admin"
          : body.status === "failed"
            ? "Marked failed by admin"
            : null),
    ]
  );
  if (!result.rows[0]) {
    return res.status(404).json({ success: false, error: "Repository not found" });
  }
  res.json({ success: true, data: mapRepo(result.rows[0] as never) });
});

adminRouter.get("/previews", async (req, res) => {
  const status = typeof req.query.status === "string" ? req.query.status : null;
  const result = await query(
    `SELECT lp.*, r.full_name AS repo_full_name, u.username, u.email
     FROM live_previews lp
     JOIN repositories r ON r.id = lp.repository_id
     JOIN users u ON u.id = lp.user_id
     WHERE ($1::text IS NULL OR lp.status = $1)
     ORDER BY lp.created_at DESC
     LIMIT 200`,
    [status]
  );
  res.json({
    success: true,
    data: result.rows.map((row) => ({
      id: row.id,
      repositoryId: row.repository_id,
      repoFullName: row.repo_full_name,
      username: row.username,
      email: row.email,
      status: row.status,
      previewUrl: row.preview_url,
      errorMessage: readableError(row.error_message),
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })),
  });
});

adminRouter.post("/previews/:id/approve", async (req, res) => {
  const out = await approvePreviewById(req.params.id);
  if (!out.ok) {
    return res.status(out.status).json({ success: false, error: out.message });
  }
  res.json({ success: true, message: out.message });
});

adminRouter.post("/previews/:id/deny", async (req, res) => {
  const out = await denyPreviewById(req.params.id);
  if (!out.ok) {
    return res.status(out.status).json({ success: false, error: out.message });
  }
  res.json({ success: true, message: out.message });
});

adminRouter.post("/previews/approve-all-pending", async (_req, res) => {
  const pending = await query<{ id: string }>(
    `SELECT id FROM live_previews WHERE status = 'pending' ORDER BY created_at ASC LIMIT 100`
  );
  let approved = 0;
  const errors: string[] = [];
  for (const row of pending.rows) {
    const out = await approvePreviewById(row.id);
    if (out.ok) approved += 1;
    else errors.push(`${row.id}: ${out.message}`);
  }
  res.json({
    success: true,
    data: { approved, total: pending.rows.length, errors },
  });
});

adminRouter.get("/settings", async (_req, res) => {
  const previewAutoApprove = await isPreviewAutoApprove();
  res.json({
    success: true,
    data: { previewAutoApprove },
  });
});

adminRouter.patch("/settings", async (req, res) => {
  const body = z
    .object({
      previewAutoApprove: z.boolean().optional(),
    })
    .parse(req.body);

  if (typeof body.previewAutoApprove === "boolean") {
    await setSetting(
      SETTING_KEYS.PREVIEW_AUTO_APPROVE,
      body.previewAutoApprove ? "true" : "false"
    );
  }

  const previewAutoApprove = await isPreviewAutoApprove();
  res.json({
    success: true,
    data: { previewAutoApprove },
  });
});

adminRouter.post("/previews/:id/expire", async (req, res) => {
  const result = await query(
    `UPDATE live_previews
     SET status = 'expired', updated_at = NOW()
     WHERE id = $1 AND status IN ('approved', 'building', 'live')
     RETURNING id`,
    [req.params.id]
  );
  if (!result.rows[0]) {
    return res.status(404).json({
      success: false,
      error: "Preview not found or not active",
    });
  }
  res.json({ success: true, message: "Preview marked expired" });
});

adminRouter.get("/ai/conversations", async (_req, res) => {
  const result = await query(
    `SELECT c.id, c.title, c.created_at, c.updated_at,
            c.user_id, c.repository_id,
            u.username, r.full_name AS repo_full_name,
            (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count
     FROM conversations c
     JOIN users u ON u.id = c.user_id
     JOIN repositories r ON r.id = c.repository_id
     ORDER BY c.updated_at DESC
     LIMIT 200`
  );
  res.json({
    success: true,
    data: result.rows.map((row) => ({
      id: row.id,
      title: row.title,
      userId: row.user_id,
      username: row.username,
      repositoryId: row.repository_id,
      repoFullName: row.repo_full_name,
      messageCount: Number(row.message_count || 0),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })),
  });
});

adminRouter.get("/ai/conversations/:id/messages", async (req, res) => {
  const conv = await query(
    `SELECT c.id, c.title, u.username, r.full_name AS repo_full_name
     FROM conversations c
     JOIN users u ON u.id = c.user_id
     JOIN repositories r ON r.id = c.repository_id
     WHERE c.id = $1`,
    [req.params.id]
  );
  if (!conv.rows[0]) {
    return res.status(404).json({ success: false, error: "Conversation not found" });
  }
  const messages = await query(
    `SELECT id, role, content, citations, created_at
     FROM messages
     WHERE conversation_id = $1
     ORDER BY created_at ASC
     LIMIT 500`,
    [req.params.id]
  );
  res.json({
    success: true,
    data: {
      conversation: conv.rows[0],
      messages: messages.rows.map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        citations: m.citations,
        createdAt: m.created_at,
      })),
    },
  });
});

adminRouter.delete("/ai/conversations/:id", async (req, res) => {
  const result = await query(
    `DELETE FROM conversations WHERE id = $1 RETURNING id`,
    [req.params.id]
  );
  if (!result.rows[0]) {
    return res.status(404).json({ success: false, error: "Conversation not found" });
  }
  res.json({ success: true, message: "Conversation deleted" });
});
