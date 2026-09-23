import { Router } from "express";
import { randomBytes } from "node:crypto";
import { query } from "../db/pool.js";
import { requireAuth } from "../middleware/auth.js";
import { sendAdminPreviewRequestEmail } from "../utils/mail.js";
import { isPreviewAutoApprove } from "../utils/settings.js";

export const previewsRouter = Router();

const PREVIEW_TTL_MS = 5 * 60 * 1000;

type PreviewRow = {
  id: string;
  user_id: string;
  repository_id: string;
  status: string;
  admin_token: string;
  preview_url: string | null;
  error_message: string | null;
  expires_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

function readablePreviewError(message: string | null) {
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

function mapPreview(row: PreviewRow) {
  const expiresAt = row.expires_at?.toISOString() ?? null;
  const remainingMs =
    row.expires_at && row.status === "live"
      ? Math.max(0, row.expires_at.getTime() - Date.now())
      : null;
  return {
    id: row.id,
    repositoryId: row.repository_id,
    status: row.status,
    previewUrl: row.preview_url,
    errorMessage: readablePreviewError(row.error_message),
    expiresAt,
    remainingMs,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

async function expireIfNeeded(row: PreviewRow) {
  if (
    row.expires_at &&
    row.expires_at.getTime() <= Date.now() &&
    ["approved", "building", "live"].includes(row.status)
  ) {
    await query(
      `UPDATE live_previews
       SET status = 'expired', updated_at = NOW()
       WHERE id = $1`,
      [row.id]
    );
    row.status = "expired";
    void teardownPreview(row.id);
  }
  return row;
}

async function teardownPreview(previewId: string) {
  const base = (process.env.PREVIEW_SERVICE_URL || "").replace(/\/$/, "");
  const secret = process.env.PREVIEW_SHARED_SECRET || "";
  if (!base || !secret) return;
  try {
    await fetch(`${base}/teardown/${previewId}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}` },
    });
  } catch (error) {
    console.warn("Preview teardown failed", error instanceof Error ? error.message : error);
  }
}

async function startPreviewBuild(previewId: string) {
  const base = (process.env.PREVIEW_SERVICE_URL || "").replace(/\/$/, "");
  const secret = process.env.PREVIEW_SHARED_SECRET || "";
  if (!base || !secret) {
    await query(
      `UPDATE live_previews
       SET status = 'failed',
           error_message = 'PREVIEW_SERVICE_URL / PREVIEW_SHARED_SECRET not configured',
           updated_at = NOW()
       WHERE id = $1`,
      [previewId]
    );
    return;
  }

  const result = await query<{
    id: string;
    clone_url: string;
    full_name: string;
    access_token: string;
    user_id: string;
  }>(
    `SELECT lp.id, r.clone_url, r.full_name, u.access_token, lp.user_id
     FROM live_previews lp
     JOIN repositories r ON r.id = lp.repository_id
     JOIN users u ON u.id = lp.user_id
     WHERE lp.id = $1`,
    [previewId]
  );
  const row = result.rows[0];
  if (!row) return;

  await query(
    `UPDATE live_previews SET status = 'building', updated_at = NOW() WHERE id = $1`,
    [previewId]
  );

  const apiUrl = (process.env.API_URL || "http://localhost:4000").replace(/\/$/, "");
  const payload = JSON.stringify({
    previewId: row.id,
    cloneUrl: row.clone_url,
    accessToken:
      row.access_token && row.access_token !== "demo-token"
        ? row.access_token
        : undefined,
    callbackUrl: `${apiUrl}/api/previews/internal/status`,
    ttlSeconds: 300,
  });

  try {
    let lastError = "Preview build failed";
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        await fetch(`${base}/health`).catch(() => undefined);
        const res = await fetch(`${base}/build`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${secret}`,
            "Content-Type": "application/json",
          },
          body: payload,
        });
        if (res.ok) return;
        const text = await res.text();
        lastError =
          readablePreviewError(text) || `Preview build HTTP ${res.status}`;
        if (res.status !== 502 && res.status !== 503) break;
      } catch (error) {
        lastError =
          error instanceof Error ? error.message : "Preview build failed";
      }
      await new Promise((resolve) => setTimeout(resolve, 12_000));
    }
    throw new Error(lastError);
  } catch (error) {
    await query(
      `UPDATE live_previews
       SET status = 'failed',
           error_message = $2,
           updated_at = NOW()
       WHERE id = $1`,
      [previewId, error instanceof Error ? error.message : "Preview build failed"]
    );
  }
}

previewsRouter.post("/:repoId/request", requireAuth, async (req, res) => {
  const repoId = req.params.repoId;
  const repo = await query<{ id: string; full_name: string; status: string }>(
    `SELECT id, full_name, status FROM repositories WHERE id = $1 AND user_id = $2`,
    [repoId, req.user!.id]
  );
  if (!repo.rows[0]) {
    return res.status(404).json({ success: false, error: "Repository not found" });
  }

  const active = await query<PreviewRow>(
    `SELECT * FROM live_previews
     WHERE user_id = $1 AND repository_id = $2
       AND status IN ('pending', 'approved', 'building', 'live')
     ORDER BY created_at DESC LIMIT 1`,
    [req.user!.id, repoId]
  );
  if (active.rows[0]) {
    const row = await expireIfNeeded(active.rows[0]);
    if (["pending", "approved", "building", "live"].includes(row.status)) {
      return res.json({ success: true, data: mapPreview(row), existing: true });
    }
  }

  const adminToken = randomBytes(24).toString("hex");
  const inserted = await query<PreviewRow>(
    `INSERT INTO live_previews (user_id, repository_id, status, admin_token)
     VALUES ($1, $2, 'pending', $3)
     RETURNING *`,
    [req.user!.id, repoId, adminToken]
  );
  const preview = inserted.rows[0];

  // Automatic path: admin enabled auto-approve (or PREVIEW_AUTO_APPROVE=true)
  if (await isPreviewAutoApprove()) {
    const approved = await approvePreviewById(preview.id);
    const refreshed = await query<PreviewRow>(
      `SELECT * FROM live_previews WHERE id = $1`,
      [preview.id]
    );
    return res.status(201).json({
      success: true,
      data: mapPreview(refreshed.rows[0] || preview),
      emailSent: false,
      autoApproved: approved.ok,
    });
  }

  // Manual path: email link + Admin dashboard Approve/Deny
  const mail = await sendAdminPreviewRequestEmail({
    previewId: preview.id,
    adminToken,
    username: req.user!.username,
    repoFullName: repo.rows[0].full_name,
    repoId,
  });

  res.status(201).json({
    success: true,
    data: mapPreview(preview),
    emailSent: mail.sent,
    autoApproved: false,
  });
});

previewsRouter.get("/:repoId/status", requireAuth, async (req, res) => {
  const result = await query<PreviewRow>(
    `SELECT * FROM live_previews
     WHERE user_id = $1 AND repository_id = $2
     ORDER BY created_at DESC LIMIT 1`,
    [req.user!.id, req.params.repoId]
  );
  if (!result.rows[0]) {
    return res.json({ success: true, data: null });
  }
  const row = await expireIfNeeded(result.rows[0]);
  res.json({ success: true, data: mapPreview(row) });
});

/** Shared approve used by email link + Admin dashboard. */
export async function approvePreviewById(previewId: string): Promise<
  { ok: true; message: string } | { ok: false; status: number; message: string }
> {
  const result = await query<PreviewRow>(
    `SELECT * FROM live_previews WHERE id = $1`,
    [previewId]
  );
  const row = result.rows[0];
  if (!row) {
    return { ok: false, status: 404, message: "Preview not found" };
  }
  if (row.status === "denied") {
    return { ok: false, status: 400, message: "This request was already denied" };
  }
  if (["approved", "building", "live"].includes(row.status)) {
    return { ok: true, message: "Already approved. Preview is building or live." };
  }
  if (row.status !== "pending") {
    return {
      ok: false,
      status: 400,
      message: `Cannot approve from status: ${row.status}`,
    };
  }

  // Safety window while building; reset to 5 minutes when status becomes live.
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
  await query(
    `UPDATE live_previews
     SET status = 'approved', expires_at = $2, updated_at = NOW()
     WHERE id = $1`,
    [row.id, expiresAt]
  );

  void startPreviewBuild(row.id);
  return {
    ok: true,
    message:
      "Approved. Preview is building now and will stay live for 5 minutes after it becomes ready.",
  };
}

export async function denyPreviewById(previewId: string): Promise<
  { ok: true; message: string } | { ok: false; status: number; message: string }
> {
  const result = await query(
    `UPDATE live_previews
     SET status = 'denied', updated_at = NOW()
     WHERE id = $1 AND status = 'pending'
     RETURNING id`,
    [previewId]
  );
  if (!result.rows[0]) {
    return {
      ok: false,
      status: 404,
      message: "Preview not found or already handled",
    };
  }
  return { ok: true, message: "Denied. The user will see this request was rejected." };
}

previewsRouter.get("/admin/approve/:token", async (req, res) => {
  const result = await query<{ id: string }>(
    `SELECT id FROM live_previews WHERE admin_token = $1`,
    [req.params.token]
  );
  if (!result.rows[0]) {
    return res.status(404).send("Invalid or expired approval link.");
  }
  const out = await approvePreviewById(result.rows[0].id);
  if (!out.ok) {
    return res.status(out.status).send(out.message);
  }
  res.send(out.message);
});

previewsRouter.get("/admin/deny/:token", async (req, res) => {
  const result = await query<{ id: string }>(
    `SELECT id FROM live_previews WHERE admin_token = $1`,
    [req.params.token]
  );
  if (!result.rows[0]) {
    return res.status(404).send("Invalid link or request already handled.");
  }
  const out = await denyPreviewById(result.rows[0].id);
  if (!out.ok) {
    return res.status(out.status).send(out.message);
  }
  res.send(out.message);
});
previewsRouter.post("/internal/status", async (req, res) => {
  const secret = process.env.PREVIEW_SHARED_SECRET || "";
  const header = req.headers.authorization || "";
  if (!secret || header !== `Bearer ${secret}`) {
    return res.status(401).json({ success: false, error: "Unauthorized" });
  }

  const { previewId, status, previewUrl, errorMessage } = req.body as {
    previewId?: string;
    status?: string;
    previewUrl?: string;
    errorMessage?: string;
  };
  if (!previewId || !status) {
    return res.status(400).json({ success: false, error: "previewId and status required" });
  }

  await query(
    `UPDATE live_previews
     SET status = $2,
         preview_url = COALESCE($3, preview_url),
         error_message = $4,
         expires_at = CASE
           WHEN $2 = 'live' THEN NOW() + INTERVAL '5 minutes'
           ELSE expires_at
         END,
         updated_at = NOW()
     WHERE id = $1`,
    [previewId, status, previewUrl ?? null, errorMessage ?? null]
  );
  res.json({ success: true });
});
