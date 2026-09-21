import pg from "pg";
import { indexRepository } from "./indexer.js";

const pool = new pg.Pool({
  connectionString:
    process.env.DATABASE_URL ||
    "postgresql://codeatlas:codeatlas@localhost:5432/codeatlas",
});

const inFlight = new Set<string>();

export async function pollPendingRepositories() {
  const claimed: Array<{ id: string; user_id: string }> = [];

  for (let i = 0; i < 3; i++) {
    const result = await pool.query<{ id: string; user_id: string }>(
      `WITH picked AS (
         SELECT id FROM repositories
         WHERE status = 'pending'
         ORDER BY created_at ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE repositories AS r
       SET status = 'cloning',
           progress = 1,
           status_message = 'Claimed for indexing',
           updated_at = NOW()
       FROM picked
       WHERE r.id = picked.id
       RETURNING r.id, r.user_id`
    );
    const row = result.rows[0];
    if (!row) break;
    claimed.push(row);
  }

  for (const row of claimed) {
    if (inFlight.has(row.id)) continue;
    inFlight.add(row.id);
    console.log(`Poller picking pending repo ${row.id}`);
    indexRepository(row.id, row.user_id)
      .catch((err) =>
        console.error(
          `Poller index failed ${row.id}`,
          err instanceof Error ? err.message : err
        )
      )
      .finally(() => inFlight.delete(row.id));
  }
}
