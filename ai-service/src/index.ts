import OpenAI from "openai";
import type { CodeCitation, ArchitectureOverview } from "@codeatlas/shared";

export interface RagContextChunk {
  filePath: string;
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
  content: string;
  score?: number;
}

type LlmProvider = "gemini" | "openai" | "offline";

function resolveProvider(): LlmProvider {
  const forced = (process.env.AI_PROVIDER || "").toLowerCase();
  if (forced === "gemini" && process.env.GEMINI_API_KEY) return "gemini";
  if (forced === "openai" && process.env.OPENAI_API_KEY) return "openai";
  if (forced === "offline") return "offline";
  if (process.env.GEMINI_API_KEY) return "gemini";
  if (process.env.OPENAI_API_KEY) return "openai";
  return "offline";
}

function getOpenAI() {
  const key = process.env.OPENAI_API_KEY;
  if (!key) return null;
  return new OpenAI({ apiKey: key });
}

function getGeminiKey() {
  return process.env.GEMINI_API_KEY || null;
}

function geminiModel() {
  return process.env.GEMINI_CHAT_MODEL || "gemini-3.6-flash";
}

function geminiModelCandidates(): string[] {
  const primary = geminiModel();
  const extras = (process.env.GEMINI_FALLBACK_MODELS ||
    "gemini-flash-latest,gemini-3.1-flash-lite,gemini-3-flash-preview")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set([primary, ...extras])];
}

function isRetryableGeminiStatus(status: number) {
  return status === 429 || status === 503 || status === 500;
}

function formatContext(chunks: RagContextChunk[]): string {
  return chunks
    .map(
      (c, i) =>
        `[${i + 1}] ${c.filePath} :: ${c.kind} ${c.name} (L${c.startLine}-L${c.endLine})\n\`\`\`\n${c.content.slice(0, 2500)}\n\`\`\``
    )
    .join("\n\n");
}

function citationsFromChunks(chunks: RagContextChunk[]): CodeCitation[] {
  return chunks.map((c) => ({
    filePath: c.filePath,
    name: c.name,
    kind: c.kind as CodeCitation["kind"],
    startLine: c.startLine,
    endLine: c.endLine,
    score: c.score,
  }));
}

function offlineAnswer(question: string, chunks: RagContextChunk[]): string {
  if (chunks.length === 0) {
    return `I couldn't find indexed code matching "${question}". Make sure the repository has finished indexing.`;
  }

  const lines = [
    `Based on the indexed codebase, here is what I found for: **${question}**\n`,
    ...chunks.slice(0, 5).map(
      (c, i) =>
        `### ${i + 1}. \`${c.name}\` (${c.kind})\n` +
        `- File: \`${c.filePath}\`\n` +
        `- Lines: ${c.startLine}-${c.endLine}\n` +
        `- Preview:\n\`\`\`\n${c.content.slice(0, 400)}\n\`\`\`\n`
    ),
    "\n_Running in offline demo mode (no LLM API key). Add GEMINI_API_KEY or OPENAI_API_KEY for full answers._",
  ];
  return lines.join("\n");
}

async function geminiGenerate(system: string, user: string): Promise<string> {
  const key = getGeminiKey();
  if (!key) throw new Error("GEMINI_API_KEY not set");

  const payload = JSON.stringify({
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: "user", parts: [{ text: user }] }],
    generationConfig: { temperature: 0.3 },
  });

  let lastError = "Gemini generate failed";
  for (const model of geminiModelCandidates()) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
    });

    if (!res.ok) {
      const body = await res.text();
      lastError = `Gemini generate failed (${model}): ${res.status} ${body}`;
      if (isRetryableGeminiStatus(res.status) || res.status === 404) {
        console.warn(lastError);
        continue;
      }
      throw new Error(lastError);
    }

    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    return data.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
  }

  throw new Error(lastError);
}

async function* geminiStreamModel(
  model: string,
  system: string,
  user: string
): AsyncGenerator<string> {
  const key = getGeminiKey();
  if (!key) throw new Error("GEMINI_API_KEY not set");

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse&key=${encodeURIComponent(key)}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text: user }] }],
      generationConfig: { temperature: 0.3 },
    }),
  });

  if (!res.ok || !res.body) {
    const body = await res.text();
    throw new Error(`Gemini stream failed (${model}): ${res.status} ${body}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const json = JSON.parse(payload) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const text =
          json.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") ||
          "";
        if (text) yield text;
      } catch {
        // ignore partial JSON
      }
    }
  }
}

async function* geminiStream(
  system: string,
  user: string
): AsyncGenerator<string> {
  let lastError: Error | null = null;
  for (const model of geminiModelCandidates()) {
    try {
      let yielded = false;
      for await (const token of geminiStreamModel(model, system, user)) {
        yielded = true;
        yield token;
      }
      if (yielded) return;
      // Empty stream — try next model / non-stream fallback later
      lastError = new Error(`Gemini stream empty (${model})`);
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      console.warn(lastError.message);
      const retryable = /:\s*(429|500|503|404)\b/.test(lastError.message);
      if (!retryable) throw lastError;
    }
  }
  if (lastError) throw lastError;
}

async function completeText(system: string, user: string): Promise<string> {
  const provider = resolveProvider();

  if (provider === "gemini") {
    return geminiGenerate(system, user);
  }

  if (provider === "openai") {
    const openai = getOpenAI();
    if (!openai) return "";
    const model = process.env.OPENAI_CHAT_MODEL || "gpt-4o-mini";
    const response = await openai.chat.completions.create({
      model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    });
    return response.choices[0]?.message?.content || "";
  }

  return "";
}

export async function* streamRagAnswer(
  question: string,
  chunks: RagContextChunk[],
  systemExtra?: string
): AsyncGenerator<{ type: "token" | "citations" | "done"; data: unknown }> {
  const citations = citationsFromChunks(chunks);
  yield { type: "citations", data: citations };

  const system = [
    "You are CodeAtlas AI, an expert code intelligence assistant for an already-indexed GitHub repository.",
    "The Context section contains retrieved source code from that repository — treat it as the codebase.",
    "Never ask the user to paste code, files, or project structure; answer from Context.",
    "If Context is empty, say indexing may still be running or the repo has no chunks yet.",
    "Always cite file names, symbol names, and line ranges from Context.",
    "Be precise, structured, and developer-friendly.",
    systemExtra || "",
  ]
    .filter(Boolean)
    .join(" ");
  const context =
    chunks.length > 0
      ? formatContext(chunks)
      : "(No indexed code chunks were retrieved for this repository.)";
  const user = `Repository context (indexed code):\n${context}\n\nUser question: ${question}`;
  const provider = resolveProvider();

  if (provider === "offline") {
    const answer = offlineAnswer(question, chunks);
    for (const word of answer.split(/(\s+)/)) {
      yield { type: "token", data: word };
    }
    yield { type: "done", data: { citations } };
    return;
  }

  if (provider === "gemini") {
    let answered = false;
    try {
      for await (const token of geminiStream(system, user)) {
        answered = true;
        yield { type: "token", data: token };
      }
    } catch (err) {
      console.warn("Gemini stream failed, falling back to generateContent", err);
    }

    if (!answered) {
      try {
        const full = await geminiGenerate(system, user);
        if (full.trim()) {
          answered = true;
          for (const word of full.split(/(\s+)/)) {
            yield { type: "token", data: word };
          }
        }
      } catch (err) {
        console.warn("Gemini generate failed, falling back to offline answer", err);
      }
    }

    if (!answered) {
      const answer =
        offlineAnswer(question, chunks) +
        "\n\n_Note: Gemini API was temporarily unavailable (high demand). Showing indexed-code fallback._";
      for (const word of answer.split(/(\s+)/)) {
        yield { type: "token", data: word };
      }
    }

    yield { type: "done", data: { citations } };
    return;
  }

  const openai = getOpenAI();
  if (!openai) {
    const answer = offlineAnswer(question, chunks);
    for (const word of answer.split(/(\s+)/)) {
      yield { type: "token", data: word };
    }
    yield { type: "done", data: { citations } };
    return;
  }

  const model = process.env.OPENAI_CHAT_MODEL || "gpt-4o-mini";
  const stream = await openai.chat.completions.create({
    model,
    stream: true,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
  });

  for await (const part of stream) {
    const token = part.choices[0]?.delta?.content;
    if (token) yield { type: "token", data: token };
  }

  yield { type: "done", data: { citations } };
}

export async function generateReadme(
  repoName: string,
  chunks: RagContextChunk[]
): Promise<string> {
  const overview = chunks
    .slice(0, 20)
    .map((c) => `- ${c.filePath}: ${c.kind} ${c.name}`)
    .join("\n");

  if (resolveProvider() === "offline") {
    return [
      `# ${repoName}`,
      "",
      "## Overview",
      `AI-generated documentation draft for **${repoName}**.`,
      "",
      "## Key Symbols",
      overview || "- No indexed symbols yet.",
      "",
      "## Getting Started",
      "1. Install dependencies",
      "2. Configure environment variables",
      "3. Run the application",
      "",
      "_Generated by CodeAtlas AI (offline mode)_",
    ].join("\n");
  }

  return completeText(
    "Generate a clear, professional README.md from repository structure and code symbols.",
    `Repository: ${repoName}\n\nSymbols:\n${overview}\n\nCode samples:\n${formatContext(chunks.slice(0, 8))}`
  );
}

export async function generateApiDocs(chunks: RagContextChunk[]): Promise<string> {
  const apiLike = chunks.filter((c) =>
    /route|controller|handler|api|endpoint|router/i.test(`${c.filePath} ${c.name}`)
  );

  if (resolveProvider() === "offline") {
    return [
      "# API Documentation",
      "",
      ...apiLike.slice(0, 15).map(
        (c) => `## ${c.name}\n- File: \`${c.filePath}\`\n- Lines: ${c.startLine}-${c.endLine}\n`
      ),
      apiLike.length === 0 ? "_No obvious API handlers found in index._" : "",
    ].join("\n");
  }

  return completeText(
    "Produce API documentation in Markdown from the provided handlers and routes.",
    formatContext(apiLike.length ? apiLike : chunks.slice(0, 12))
  );
}

export async function reviewCode(chunks: RagContextChunk[]): Promise<string> {
  if (resolveProvider() === "offline") {
    const issues = chunks.slice(0, 8).map((c, i) => {
      const suggestions: string[] = [];
      if (c.content.length > 1200) suggestions.push("Consider splitting this large symbol into smaller units.");
      if (/TODO|FIXME/i.test(c.content)) suggestions.push("Contains TODO/FIXME markers.");
      if (/password|secret|api[_-]?key/i.test(c.content)) suggestions.push("Possible hardcoded secret — review carefully.");
      if (suggestions.length === 0) suggestions.push("Looks structurally fine; add unit tests if missing.");
      return `### ${i + 1}. ${c.filePath} :: ${c.name}\n${suggestions.map((s) => `- ${s}`).join("\n")}`;
    });
    return ["# AI Code Review (offline heuristics)", "", ...issues].join("\n");
  }

  return completeText(
    "Perform a constructive code review. Cover bugs, security, performance, readability, and suggest concrete improvements with file references.",
    formatContext(chunks.slice(0, 15))
  );
}

export function detectDuplicates(chunks: RagContextChunk[]): Array<{
  a: RagContextChunk;
  b: RagContextChunk;
  similarity: number;
}> {
  const pairs: Array<{ a: RagContextChunk; b: RagContextChunk; similarity: number }> = [];
  const normalize = (s: string) =>
    s.replace(/\s+/g, " ").replace(/["'`]/g, "").toLowerCase().slice(0, 500);

  for (let i = 0; i < chunks.length; i++) {
    for (let j = i + 1; j < chunks.length; j++) {
      const a = normalize(chunks[i].content);
      const b = normalize(chunks[j].content);
      if (a.length < 40 || b.length < 40) continue;
      const shorter = a.length < b.length ? a : b;
      const longer = a.length < b.length ? b : a;
      if (longer.includes(shorter) || levenshteinRatio(a, b) > 0.85) {
        pairs.push({ a: chunks[i], b: chunks[j], similarity: 0.9 });
      }
      if (pairs.length >= 25) return pairs;
    }
  }
  return pairs;
}

function levenshteinRatio(a: string, b: string): number {
  const m = Math.min(a.length, 200);
  const n = Math.min(b.length, 200);
  const s = a.slice(0, m);
  const t = b.slice(0, n);
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] =
        s[i - 1] === t[j - 1]
          ? dp[i - 1][j - 1]
          : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return 1 - dp[m][n] / Math.max(m, n);
}

export async function generateArchitectureOverview(
  repoName: string,
  files: string[],
  chunks: RagContextChunk[]
): Promise<ArchitectureOverview> {
  const layersMap = new Map<string, string[]>();
  for (const file of files) {
    const parts = file.split(/[\\/]/);
    const layer = parts.length > 1 ? parts[0] : "root";
    if (!layersMap.has(layer)) layersMap.set(layer, []);
    layersMap.get(layer)!.push(file);
  }

  const layers = [...layersMap.entries()].slice(0, 8).map(([name, layerFiles]) => ({
    name,
    description: `Contains ${layerFiles.length} files related to ${name}.`,
    files: layerFiles.slice(0, 12),
  }));

  const entryPoints = files.filter((f) =>
    /index\.(ts|js|tsx|jsx)|main\.(ts|js|py|go)|app\.(ts|js|tsx)|server\.(ts|js)/i.test(f)
  );

  const keyModules = chunks
    .filter((c) => c.kind === "class" || c.kind === "module")
    .slice(0, 10)
    .map((c) => ({ name: c.name, purpose: `Defined in ${c.filePath}` }));

  if (resolveProvider() === "offline") {
    return {
      summary: `${repoName} appears organized into ${layers.length} top-level areas with ${files.length} indexed files.`,
      layers,
      entryPoints: entryPoints.slice(0, 10),
      keyModules,
    };
  }

  const summary = await completeText(
    "Summarize repository architecture in 2-4 sentences. Return plain text summary only.",
    `Repo: ${repoName}\nLayers: ${layers.map((l) => l.name).join(", ")}\nEntry points: ${entryPoints.join(", ")}\nModules: ${keyModules.map((m) => m.name).join(", ")}`
  );

  return {
    summary,
    layers,
    entryPoints: entryPoints.slice(0, 10),
    keyModules,
  };
}
