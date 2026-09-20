import { Router } from "express";
import { z } from "zod";
import { query } from "../db/pool.js";
import { requireAuth } from "../middleware/auth.js";
import { embedQuery } from "@codeatlas/embedding-service";
import { searchVectors, type SearchHit } from "@codeatlas/vector-service";
import { streamRagAnswer, type RagContextChunk } from "@codeatlas/ai-service";

export const chatRouter = Router();
chatRouter.use(requireAuth);

async function assertRepoAccess(repoId: string, userId: string) {
  const result = await query(
    `SELECT id, name, status FROM repositories WHERE id = $1 AND user_id = $2`,
    [repoId, userId]
  );
  return result.rows[0] as { id: string; name: string; status: string } | undefined;
}

chatRouter.get("/conversations", async (req, res) => {
  const repoId = req.query.repositoryId as string | undefined;
  const params: unknown[] = [req.user!.id];
  let sql = `SELECT * FROM conversations WHERE user_id = $1`;
  if (repoId) {
    params.push(repoId);
    sql += ` AND repository_id = $2`;
  }
  sql += ` ORDER BY updated_at DESC LIMIT 50`;
  const result = await query(sql, params);
  res.json({ success: true, data: result.rows });
});

chatRouter.post("/conversations", async (req, res) => {
  const schema = z.object({
    repositoryId: z.string().uuid(),
    title: z.string().optional(),
  });
  const body = schema.parse(req.body);
  const repo = await assertRepoAccess(body.repositoryId, req.user!.id);
  if (!repo) {
    return res.status(404).json({ success: false, error: "Repository not found" });
  }

  const result = await query(
    `INSERT INTO conversations (user_id, repository_id, title)
     VALUES ($1, $2, $3) RETURNING *`,
    [req.user!.id, body.repositoryId, body.title || `Chat · ${repo.name}`]
  );
  res.status(201).json({ success: true, data: result.rows[0] });
});

chatRouter.get("/conversations/:id/messages", async (req, res) => {
  const conv = await query(
    `SELECT id FROM conversations WHERE id = $1 AND user_id = $2`,
    [req.params.id, req.user!.id]
  );
  if (!conv.rows[0]) {
    return res.status(404).json({ success: false, error: "Conversation not found" });
  }
  const result = await query(
    `SELECT * FROM messages WHERE conversation_id = $1 ORDER BY created_at ASC`,
    [req.params.id]
  );
  res.json({ success: true, data: result.rows });
});

function mapChunkRows(
  rows: Array<Record<string, unknown>>,
  score?: number
): RagContextChunk[] {
  return rows.map((r) => ({
    filePath: String(r.file_path),
    name: String(r.name),
    kind: String(r.kind),
    startLine: Number(r.start_line),
    endLine: Number(r.end_line),
    content: String(r.content || ""),
    score,
  }));
}

function isBroadQuestion(question: string) {
  const q = question.toLowerCase().trim();
  if (q.split(/\s+/).length <= 3) return true;
  return /(architecture|structure|overview|explain|working|how does|what is|summary|pipeline|flow)/i.test(
    q
  );
}

/** Always-available Postgres sample so chat never gets empty context after vector memory resets. */
async function loadRepoOverviewChunks(
  repositoryId: string,
  limit = 12
): Promise<RagContextChunk[]> {
  const result = await query(
    `SELECT file_path, name, kind, start_line, end_line, content
     FROM code_chunks
     WHERE repository_id = $1
     ORDER BY
       CASE
         WHEN LOWER(file_path) ~ '(^|/)(index|main|app|server|src/index|src/main)\\.' THEN 0
         WHEN kind IN ('module', 'class') THEN 1
         WHEN kind = 'function' THEN 2
         ELSE 3
       END,
       file_path,
       start_line
     LIMIT $2`,
    [repositoryId, limit]
  );
  return mapChunkRows(result.rows);
}

function dedupeChunks(chunks: RagContextChunk[]): RagContextChunk[] {
  const seen = new Set<string>();
  const out: RagContextChunk[] = [];
  for (const c of chunks) {
    const key = `${c.filePath}:${c.startLine}:${c.endLine}:${c.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

async function retrieveContext(repositoryId: string, question: string): Promise<RagContextChunk[]> {
  const embedded = await embedQuery(question);
  const hits = await searchVectors(repositoryId, embedded.embedding, 8);

  const fromVectors = hits
    .filter((h: SearchHit) => h.metadata?.content && String(h.metadata.content).trim().length > 0)
    .map((h: SearchHit) => ({
      filePath: h.metadata.filePath,
      name: h.metadata.name,
      kind: h.metadata.kind,
      startLine: h.metadata.startLine,
      endLine: h.metadata.endLine,
      content: h.metadata.content,
      score: h.score,
    }));

  // Keyword search in Postgres (vectors are in-memory and wipe on Render restart)
  const stop = new Set([
    "the",
    "and",
    "for",
    "with",
    "this",
    "that",
    "from",
    "what",
    "how",
    "does",
    "code",
    "please",
    "explain",
  ]);
  const words = question
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((w) => w.length > 2 && !stop.has(w))
    .slice(0, 6);

  let fromKeywords: RagContextChunk[] = [];
  if (words.length > 0) {
    const likeClauses = words.map(
      (_, i) =>
        `(LOWER(name) LIKE $${i + 2} OR LOWER(content) LIKE $${i + 2} OR LOWER(file_path) LIKE $${i + 2})`
    );
    const params = [repositoryId, ...words.map((w) => `%${w}%`)];
    const result = await query(
      `SELECT file_path, name, kind, start_line, end_line, content
       FROM code_chunks
       WHERE repository_id = $1 AND (${likeClauses.join(" OR ")})
       LIMIT 10`,
      params
    );
    fromKeywords = mapChunkRows(result.rows);
  }

  let chunks = dedupeChunks([...fromVectors, ...fromKeywords]);

  // Broad / short questions (e.g. "architecture") often match nothing by keyword —
  // always seed with a structural overview of the indexed repo.
  if (chunks.length === 0 || isBroadQuestion(question)) {
    const overview = await loadRepoOverviewChunks(repositoryId, 12);
    chunks = dedupeChunks([...chunks, ...overview]).slice(0, 14);
  }

  if (chunks.length === 0) {
    chunks = await loadRepoOverviewChunks(repositoryId, 8);
  }

  return chunks;
}

chatRouter.post("/ask", async (req, res) => {
  const schema = z.object({
    repositoryId: z.string().uuid(),
    conversationId: z.string().uuid().optional(),
    question: z.string().min(2),
  });
  const body = schema.parse(req.body);

  const repo = await assertRepoAccess(body.repositoryId, req.user!.id);
  if (!repo) {
    return res.status(404).json({ success: false, error: "Repository not found" });
  }

  let conversationId = body.conversationId;
  if (!conversationId) {
    const created = await query(
      `INSERT INTO conversations (user_id, repository_id, title)
       VALUES ($1, $2, $3) RETURNING id`,
      [req.user!.id, body.repositoryId, body.question.slice(0, 80)]
    );
    conversationId = created.rows[0].id;
  }

  await query(
    `INSERT INTO messages (conversation_id, role, content) VALUES ($1, 'user', $2)`,
    [conversationId, body.question]
  );
  await query(
    `INSERT INTO search_history (user_id, repository_id, query) VALUES ($1, $2, $3)`,
    [req.user!.id, body.repositoryId, body.question]
  );

  const chunks = await retrieveContext(body.repositoryId, body.question);

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();
  res.write(`data: ${JSON.stringify({ type: "conversation", data: { conversationId } })}\n\n`);

  let full = "";
  let citations: unknown[] = [];

  try {
    for await (const event of streamRagAnswer(body.question, chunks)) {
      if (event.type === "token") full += String(event.data);
      if (event.type === "citations") citations = event.data as unknown[];
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    }

    await query(
      `INSERT INTO messages (conversation_id, role, content, citations)
       VALUES ($1, 'assistant', $2, $3::jsonb)`,
      [conversationId, full, JSON.stringify(citations)]
    );
    await query(`UPDATE conversations SET updated_at = NOW() WHERE id = $1`, [
      conversationId,
    ]);
  } catch (err) {
    console.error("chat/ask stream failed", err);
    const message =
      err instanceof Error ? err.message : "Failed to generate answer";
    if (!full.trim()) {
      full = `Sorry — AI answer failed: ${message}`;
      res.write(
        `data: ${JSON.stringify({ type: "token", data: full })}\n\n`
      );
    }
    res.write(
      `data: ${JSON.stringify({ type: "error", data: { message } })}\n\n`
    );
  }

  res.write("data: [DONE]\n\n");
  res.end();
});
