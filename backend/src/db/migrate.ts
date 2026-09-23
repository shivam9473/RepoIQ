import { pool } from "./pool.js";

const SQL = `
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  github_id TEXT UNIQUE,
  google_id TEXT UNIQUE,
  username TEXT NOT NULL,
  display_name TEXT,
  email TEXT,
  password_hash TEXT,
  auth_provider TEXT NOT NULL DEFAULT 'github',
  avatar_url TEXT,
  access_token TEXT NOT NULL DEFAULT '',
  email_verified BOOLEAN NOT NULL DEFAULT FALSE,
  role TEXT NOT NULL DEFAULT 'user',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Existing DBs: widen schema without wiping data
ALTER TABLE users ALTER COLUMN github_id DROP NOT NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS google_id TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS display_name TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS auth_provider TEXT NOT NULL DEFAULT 'github';
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT FALSE;

CREATE UNIQUE INDEX IF NOT EXISTS users_google_id_unique
  ON users (google_id) WHERE google_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_unique
  ON users (LOWER(email)) WHERE email IS NOT NULL AND email <> '';

CREATE TABLE IF NOT EXISTS repositories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  github_id BIGINT NOT NULL,
  full_name TEXT NOT NULL,
  name TEXT NOT NULL,
  owner TEXT NOT NULL,
  description TEXT,
  default_branch TEXT NOT NULL DEFAULT 'main',
  is_private BOOLEAN NOT NULL DEFAULT FALSE,
  language TEXT,
  clone_url TEXT NOT NULL,
  html_url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  progress INTEGER NOT NULL DEFAULT 0,
  status_message TEXT,
  error_message TEXT,
  total_files INTEGER NOT NULL DEFAULT 0,
  total_chunks INTEGER NOT NULL DEFAULT 0,
  total_embeddings INTEGER NOT NULL DEFAULT 0,
  total_functions INTEGER NOT NULL DEFAULT 0,
  total_classes INTEGER NOT NULL DEFAULT 0,
  last_indexed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(user_id, github_id)
);

CREATE TABLE IF NOT EXISTS code_chunks (
  id UUID PRIMARY KEY,
  repository_id UUID NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  file_path TEXT NOT NULL,
  language TEXT NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  signature TEXT,
  content TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  parent_name TEXT,
  hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chunks_repo ON code_chunks(repository_id);
CREATE INDEX IF NOT EXISTS idx_chunks_file ON code_chunks(repository_id, file_path);

CREATE TABLE IF NOT EXISTS conversations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  repository_id UUID NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT 'New chat',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  citations JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS search_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  repository_id UUID NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  query TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_search_user ON search_history(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS live_previews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  repository_id UUID NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending',
  admin_token TEXT NOT NULL UNIQUE,
  preview_url TEXT,
  error_message TEXT,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_live_previews_repo_user
  ON live_previews(repository_id, user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_live_previews_status
  ON live_previews(status, expires_at);

CREATE TABLE IF NOT EXISTS system_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO system_settings (key, value)
VALUES ('preview_auto_approve', 'false')
ON CONFLICT (key) DO NOTHING;
`;

/** Old demos shared one account (999001 or name-based demo:demo-dev). Wipe those sandboxes. */
async function revokeLegacySharedDemo() {
  const legacy = await pool.query<{ id: string; github_id: string }>(
    `SELECT id, github_id FROM users
     WHERE github_id = '999001'
        OR github_id = 'demo:demo-dev'
        OR github_id = 'demo:demo'
        OR (auth_provider = 'demo' AND github_id NOT LIKE 'demo:sb:%' AND github_id NOT LIKE 'demo:legacy-revoked:%')`
  );
  for (const row of legacy.rows) {
    await pool.query(`DELETE FROM repositories WHERE user_id = $1`, [row.id]);
    await pool.query(
      `UPDATE users SET
         github_id = $2,
         username = 'legacy-shared-demo',
         display_name = 'Legacy shared demo (revoked)',
         access_token = '',
         updated_at = NOW()
       WHERE id = $1`,
      [row.id, `demo:legacy-revoked:${row.id}`]
    );
    console.log(`Revoked legacy shared demo user ${row.id} (${row.github_id})`);
  }
}

/** Promote admin accounts on boot (email and/or username). */
async function seedAdminFromEnv() {
  const email = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  const username = (
    process.env.ADMIN_USERNAME ||
    (email.includes("@") ? email.split("@")[0] : "") ||
    "shivam9473"
  )
    .trim()
    .toLowerCase();

  const result = await pool.query(
    `UPDATE users
     SET role = 'admin', updated_at = NOW()
     WHERE role IS DISTINCT FROM 'admin'
       AND (
         ($1 <> '' AND LOWER(COALESCE(email, '')) = $1)
         OR LOWER(username) = $2
       )
     RETURNING id, username, email, role`,
    [email, username]
  );
  for (const row of result.rows) {
    console.log(
      `Promoted admin user: ${row.username} (${row.email || "no-email"})`
    );
  }
}

export async function migrate() {
  await pool.query(SQL);
  await revokeLegacySharedDemo();
  await seedAdminFromEnv();
  console.log("Database migrations applied");
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}` || process.argv[1]?.endsWith("migrate.ts") || process.argv[1]?.endsWith("migrate.js")) {
  migrate()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
