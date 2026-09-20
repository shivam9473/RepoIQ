import { Router } from "express";
import { z } from "zod";
import bcrypt from "bcryptjs";
import crypto from "node:crypto";
import { query } from "../db/pool.js";
import { requireAuth, signToken } from "../middleware/auth.js";

export const authRouter = Router();

type AuthProvider = "email" | "github" | "google" | "demo";

interface DbUser {
  id: string;
  username: string;
  role: string;
  email?: string | null;
  display_name?: string | null;
  avatar_url?: string | null;
  auth_provider?: string;
}

interface GithubUser {
  id: number | string;
  login: string;
  email: string | null;
  avatar_url: string;
  name?: string | null;
}

interface GoogleUser {
  id: string;
  email: string;
  name?: string;
  picture?: string;
  verified_email?: boolean;
}

/** Short-lived OAuth CSRF state (in-memory; fine for single instance). */
const oauthStates = new Map<string, { provider: "github" | "google"; exp: number }>();

function putOAuthState(provider: "github" | "google") {
  const state = crypto.randomBytes(24).toString("hex");
  oauthStates.set(state, { provider, exp: Date.now() + 10 * 60 * 1000 });
  return state;
}

function takeOAuthState(state: string | undefined, provider: "github" | "google") {
  if (!state) return false;
  const row = oauthStates.get(state);
  oauthStates.delete(state);
  if (!row) return false;
  if (row.exp < Date.now()) return false;
  return row.provider === provider;
}

/** Very light per-IP rate limit for email auth. */
const rateBuckets = new Map<string, { count: number; reset: number }>();

function rateLimit(key: string, limit = 20, windowMs = 15 * 60 * 1000) {
  const now = Date.now();
  const row = rateBuckets.get(key);
  if (!row || row.reset < now) {
    rateBuckets.set(key, { count: 1, reset: now + windowMs });
    return true;
  }
  if (row.count >= limit) return false;
  row.count += 1;
  return true;
}

function clientKey(req: { ip?: string; headers: Record<string, unknown> }) {
  const fwd = req.headers["x-forwarded-for"];
  const forwarded = Array.isArray(fwd) ? fwd[0] : typeof fwd === "string" ? fwd.split(",")[0] : "";
  return (forwarded || req.ip || "unknown").trim();
}

function appUrl() {
  return process.env.APP_URL || "http://localhost:5173";
}

function publicUser(user: DbUser) {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    email: user.email ?? null,
    display_name: user.display_name ?? user.username,
    avatar_url: user.avatar_url ?? null,
    auth_provider: user.auth_provider ?? null,
  };
}

function sessionPayload(user: DbUser) {
  const token = signToken({
    id: user.id,
    username: user.username,
    role: user.role,
  });
  return { token, user: publicUser(user) };
}

async function uniqueUsername(base: string) {
  const cleaned =
    base
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "")
      .replace(/^-+|-+$/g, "")
      .slice(0, 28) || "user";
  for (let i = 0; i < 8; i++) {
    const candidate = i === 0 ? cleaned : `${cleaned}${Math.floor(Math.random() * 10000)}`;
    const exists = await query(`SELECT 1 FROM users WHERE username = $1 LIMIT 1`, [candidate]);
    if (!exists.rows[0]) return candidate;
  }
  return `${cleaned}${Date.now().toString(36).slice(-4)}`;
}

async function upsertGithubUser(profile: GithubUser, accessToken: string, provider: AuthProvider = "github") {
  const result = await query<DbUser>(
    `INSERT INTO users (
       github_id, username, display_name, email, avatar_url, access_token, auth_provider, email_verified
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (github_id) DO UPDATE SET
       username = EXCLUDED.username,
       display_name = COALESCE(EXCLUDED.display_name, users.display_name),
       email = COALESCE(EXCLUDED.email, users.email),
       avatar_url = EXCLUDED.avatar_url,
       access_token = EXCLUDED.access_token,
       auth_provider = EXCLUDED.auth_provider,
       updated_at = NOW()
     RETURNING id, username, role, email, display_name, avatar_url, auth_provider`,
    [
      String(profile.id),
      profile.login,
      profile.name || profile.login,
      profile.email,
      profile.avatar_url,
      accessToken,
      provider,
      Boolean(profile.email),
    ]
  );
  return result.rows[0];
}

async function upsertGoogleUser(profile: GoogleUser) {
  const byGoogle = await query<DbUser>(
    `SELECT id, username, role, email, display_name, avatar_url, auth_provider, password_hash
     FROM users WHERE google_id = $1 LIMIT 1`,
    [profile.id]
  );
  if (byGoogle.rows[0]) {
    const updated = await query<DbUser>(
      `UPDATE users SET
         email = COALESCE($2, email),
         display_name = COALESCE($3, display_name),
         avatar_url = COALESCE($4, avatar_url),
         email_verified = COALESCE($5, email_verified),
         auth_provider = 'google',
         updated_at = NOW()
       WHERE google_id = $1
       RETURNING id, username, role, email, display_name, avatar_url, auth_provider`,
      [
        profile.id,
        profile.email,
        profile.name || null,
        profile.picture || null,
        profile.verified_email ?? true,
      ]
    );
    return updated.rows[0];
  }

  if (profile.email) {
    const byEmail = await query<{ id: string; password_hash: string | null; google_id: string | null }>(
      `SELECT id, password_hash, google_id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1`,
      [profile.email]
    );
    if (byEmail.rows[0]) {
      if (byEmail.rows[0].password_hash && !byEmail.rows[0].google_id) {
        throw new Error("account_exists_email");
      }
      const linked = await query<DbUser>(
        `UPDATE users SET
           google_id = $2,
           auth_provider = 'google',
           avatar_url = COALESCE($3, avatar_url),
           display_name = COALESCE($4, display_name),
           email_verified = TRUE,
           updated_at = NOW()
         WHERE id = $1
         RETURNING id, username, role, email, display_name, avatar_url, auth_provider`,
        [byEmail.rows[0].id, profile.id, profile.picture || null, profile.name || null]
      );
      return linked.rows[0];
    }
  }

  const username = await uniqueUsername(
    (profile.name || profile.email?.split("@")[0] || "google-user").replace(/\s+/g, "")
  );
  const created = await query<DbUser>(
    `INSERT INTO users (
       google_id, username, display_name, email, avatar_url, auth_provider, email_verified
     ) VALUES ($1, $2, $3, $4, $5, 'google', $6)
     RETURNING id, username, role, email, display_name, avatar_url, auth_provider`,
    [
      profile.id,
      username,
      profile.name || username,
      profile.email,
      profile.picture || null,
      profile.verified_email ?? true,
    ]
  );
  return created.rows[0];
}

authRouter.get("/providers", (_req, res) => {
  res.json({
    success: true,
    data: {
      demo: true,
      email: true,
      github: Boolean(process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET),
      google: Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
    },
  });
});

authRouter.post("/signup", async (req, res) => {
  if (!rateLimit(`signup:${clientKey(req)}`)) {
    return res.status(429).json({ success: false, error: "Too many attempts. Try again later." });
  }

  const schema = z.object({
    name: z.string().min(2).max(80),
    email: z.string().email().max(255),
    password: z
      .string()
      .min(8, "Password must be at least 8 characters")
      .max(128)
      .regex(/[A-Za-z]/, "Password must include a letter")
      .regex(/[0-9]/, "Password must include a number"),
  });
  const body = schema.parse(req.body ?? {});
  const email = body.email.trim().toLowerCase();

  const existing = await query(`SELECT id, auth_provider FROM users WHERE LOWER(email) = $1 LIMIT 1`, [
    email,
  ]);
  if (existing.rows[0]) {
    return res.status(409).json({
      success: false,
      error: `An account already exists for this email (signed up with ${existing.rows[0].auth_provider}).`,
    });
  }

  const username = await uniqueUsername(body.name.replace(/\s+/g, "") || email.split("@")[0]);
  const passwordHash = await bcrypt.hash(body.password, 10);

  const created = await query<DbUser>(
    `INSERT INTO users (
       username, display_name, email, password_hash, auth_provider, email_verified
     ) VALUES ($1, $2, $3, $4, 'email', FALSE)
     RETURNING id, username, role, email, display_name, avatar_url, auth_provider`,
    [username, body.name.trim(), email, passwordHash]
  );

  res.status(201).json({ success: true, data: sessionPayload(created.rows[0]) });
});

authRouter.post("/login", async (req, res) => {
  if (!rateLimit(`login:${clientKey(req)}`)) {
    return res.status(429).json({ success: false, error: "Too many attempts. Try again later." });
  }

  const schema = z.object({
    email: z.string().email(),
    password: z.string().min(1).max(128),
  });
  const body = schema.parse(req.body ?? {});
  const email = body.email.trim().toLowerCase();

  const result = await query<DbUser & { password_hash: string | null }>(
    `SELECT id, username, role, email, display_name, avatar_url, auth_provider, password_hash
     FROM users WHERE LOWER(email) = $1 LIMIT 1`,
    [email]
  );
  const user = result.rows[0];
  if (!user?.password_hash) {
    const provider = user?.auth_provider;
    return res.status(401).json({
      success: false,
      error: provider && provider !== "email"
        ? `This email uses ${provider} sign-in. Continue with ${provider}.`
        : "Invalid email or password",
    });
  }

  const ok = await bcrypt.compare(body.password, user.password_hash);
  if (!ok) {
    return res.status(401).json({ success: false, error: "Invalid email or password" });
  }

  res.json({ success: true, data: sessionPayload(user) });
});

authRouter.get("/github", (req, res) => {
  const clientId = process.env.GITHUB_CLIENT_ID;
  if (!clientId) {
    return res.status(400).json({
      success: false,
      error: "GitHub OAuth is not configured. Use email signup or demo login.",
    });
  }

  const redirectUri =
    process.env.GITHUB_CALLBACK_URL ||
    "http://localhost:4000/api/auth/github/callback";
  const state = putOAuthState("github");
  const url = new URL("https://github.com/login/oauth/authorize");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", "read:user user:email repo");
  url.searchParams.set("state", state);
  res.redirect(url.toString());
});

authRouter.get("/github/callback", async (req, res) => {
  const code = req.query.code as string | undefined;
  const state = req.query.state as string | undefined;
  const front = appUrl();

  if (!takeOAuthState(state, "github")) {
    return res.redirect(`${front}/login?error=invalid_state`);
  }
  if (!code) {
    return res.redirect(`${front}/login?error=missing_code`);
  }

  try {
    const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        client_id: process.env.GITHUB_CLIENT_ID,
        client_secret: process.env.GITHUB_CLIENT_SECRET,
        code,
      }),
    });
    const tokenData = (await tokenRes.json()) as { access_token?: string };
    if (!tokenData.access_token) {
      return res.redirect(`${front}/login?error=token_exchange_failed`);
    }

    const userRes = await fetch("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${tokenData.access_token}`,
        Accept: "application/vnd.github+json",
      },
    });
    const profile = (await userRes.json()) as GithubUser;

    if (!profile.email) {
      const emailsRes = await fetch("https://api.github.com/user/emails", {
        headers: {
          Authorization: `Bearer ${tokenData.access_token}`,
          Accept: "application/vnd.github+json",
        },
      });
      if (emailsRes.ok) {
        const emails = (await emailsRes.json()) as Array<{
          email: string;
          primary: boolean;
          verified: boolean;
        }>;
        profile.email =
          emails.find((e) => e.primary && e.verified)?.email ||
          emails.find((e) => e.verified)?.email ||
          emails[0]?.email ||
          null;
      }
    }

    const user = await upsertGithubUser(profile, tokenData.access_token, "github");
    const jwt = signToken({
      id: user.id,
      username: user.username,
      role: user.role,
    });
    res.redirect(`${front}/auth/callback?token=${encodeURIComponent(jwt)}`);
  } catch (error) {
    console.error(error);
    res.redirect(`${front}/login?error=oauth_failed`);
  }
});

authRouter.get("/google", (_req, res) => {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  if (!clientId) {
    return res.status(400).json({
      success: false,
      error: "Google OAuth is not configured. Use email signup or demo login.",
    });
  }

  const redirectUri =
    process.env.GOOGLE_CALLBACK_URL ||
    "http://localhost:4000/api/auth/google/callback";
  const state = putOAuthState("google");
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid email profile");
  url.searchParams.set("state", state);
  url.searchParams.set("access_type", "online");
  url.searchParams.set("prompt", "select_account");
  res.redirect(url.toString());
});

authRouter.get("/google/callback", async (req, res) => {
  const code = req.query.code as string | undefined;
  const state = req.query.state as string | undefined;
  const front = appUrl();

  if (!takeOAuthState(state, "google")) {
    return res.redirect(`${front}/login?error=invalid_state`);
  }
  if (!code) {
    return res.redirect(`${front}/login?error=missing_code`);
  }

  try {
    const redirectUri =
      process.env.GOOGLE_CALLBACK_URL ||
      "http://localhost:4000/api/auth/google/callback";
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: process.env.GOOGLE_CLIENT_ID || "",
        client_secret: process.env.GOOGLE_CLIENT_SECRET || "",
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }),
    });
    const tokenData = (await tokenRes.json()) as {
      access_token?: string;
      error?: string;
    };
    if (!tokenData.access_token) {
      return res.redirect(`${front}/login?error=token_exchange_failed`);
    }

    const profileRes = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    const profile = (await profileRes.json()) as GoogleUser;
    if (!profile.id || !profile.email) {
      return res.redirect(`${front}/login?error=oauth_failed`);
    }

    const user = await upsertGoogleUser(profile);
    const jwt = signToken({
      id: user.id,
      username: user.username,
      role: user.role,
    });
    res.redirect(`${front}/auth/callback?token=${encodeURIComponent(jwt)}`);
  } catch (error) {
    console.error(error);
    const msg = error instanceof Error ? error.message : "";
    if (msg === "account_exists_email") {
      return res.redirect(`${front}/login?error=account_exists_email`);
    }
    res.redirect(`${front}/login?error=oauth_failed`);
  }
});

authRouter.post("/demo", async (req, res) => {
  const schema = z.object({
    /** Per-browser private id — never share across laptops. */
    sandboxId: z.string().min(8).max(64).optional(),
    /** Display label only; does NOT control which repos you see. */
    username: z.string().min(2).max(39).optional(),
  });
  const body = schema.parse(req.body ?? {});

  // Identity is always sandboxId (browser-local). Shared names like "demo-dev"
  // must NOT map two people onto one account.
  const sandboxRaw = (
    body.sandboxId?.trim() || crypto.randomBytes(10).toString("hex")
  )
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 64);
  const sandboxId =
    sandboxRaw.length >= 8 ? sandboxRaw : crypto.randomBytes(10).toString("hex");

  const labelRaw = (body.username?.trim() || `guest-${sandboxId.slice(0, 6)}`)
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 39);
  const label = labelRaw.length >= 2 ? labelRaw : `guest-${sandboxId.slice(0, 6)}`;

  const user = await upsertGithubUser(
    {
      id: `demo:sb:${sandboxId}`,
      login: label,
      email: null,
      avatar_url: `https://api.dicebear.com/9.x/shapes/svg?seed=${sandboxId}`,
      name: label,
    },
    "demo-token",
    "demo"
  );

  res.json({
    success: true,
    data: { ...sessionPayload(user), sandboxId },
  });
});

authRouter.get("/me", requireAuth, async (req, res) => {
  const result = await query<DbUser>(
    `SELECT id, github_id, google_id, username, display_name, email, avatar_url,
            auth_provider, role, email_verified, created_at
     FROM users WHERE id = $1`,
    [req.user!.id]
  );
  if (!result.rows[0]) {
    return res.status(404).json({ success: false, error: "User not found" });
  }
  res.json({ success: true, data: publicUser(result.rows[0]) });
});
