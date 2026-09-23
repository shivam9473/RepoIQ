import { query } from "../db/pool.js";

export const SETTING_KEYS = {
  PREVIEW_AUTO_APPROVE: "preview_auto_approve",
} as const;

export async function getSetting(key: string, fallback = ""): Promise<string> {
  const result = await query<{ value: string }>(
    `SELECT value FROM system_settings WHERE key = $1`,
    [key]
  );
  return result.rows[0]?.value ?? fallback;
}

export async function setSetting(key: string, value: string): Promise<void> {
  await query(
    `INSERT INTO system_settings (key, value, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [key, value]
  );
}

/** Admin UI toggle wins (DB). Env only seeds initial value on migrate. */
export async function isPreviewAutoApprove(): Promise<boolean> {
  const stored = await getSetting(SETTING_KEYS.PREVIEW_AUTO_APPROVE, "false");
  return stored === "true" || stored === "1";
}
