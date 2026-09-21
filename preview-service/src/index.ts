import dotenv from "dotenv";
import path from "node:path";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import express from "express";
import cors from "cors";
import { simpleGit } from "simple-git";

dotenv.config({ path: path.resolve(process.cwd(), "../.env") });
dotenv.config();

const PORT = Number(process.env.PREVIEW_SERVICE_PORT || process.env.PORT || 4005);
const ROOT = path.resolve(process.env.PREVIEW_ROOT || "./previews");
const PUBLIC_BASE = (process.env.PREVIEW_PUBLIC_URL || `http://localhost:${PORT}`).replace(
  /\/$/,
  ""
);
const SECRET = process.env.PREVIEW_SHARED_SECRET || "";

type Job = {
  status: "building" | "live" | "failed" | "expired";
  serveDir?: string;
  error?: string;
  expiresAt?: number;
};

const jobs = new Map<string, Job>();

function requireSecret(req: express.Request, res: express.Response): boolean {
  if (!SECRET || req.headers.authorization !== `Bearer ${SECRET}`) {
    res.status(401).json({ success: false, error: "Unauthorized" });
    return false;
  }
  return true;
}

function run(cmd: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...env, CI: "true", npm_config_yes: "true" },
      shell: process.platform === "win32",
    });
    let stderr = "";
    child.stderr.on("data", (d) => {
      stderr += String(d);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.slice(-2000) || `${cmd} exited ${code}`));
    });
  });
}

async function detectServeDir(repoDir: string): Promise<string | null> {
  const candidates = ["dist", "build", "out", "public"];
  for (const c of candidates) {
    const p = path.join(repoDir, c);
    if (existsSync(path.join(p, "index.html"))) return p;
  }
  if (existsSync(path.join(repoDir, "index.html"))) return repoDir;
  return null;
}

async function callbackStatus(
  callbackUrl: string | undefined,
  body: Record<string, unknown>
) {
  if (!callbackUrl) return;
  try {
    await fetch(callbackUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${SECRET}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  } catch (error) {
    console.warn("Callback failed", error instanceof Error ? error.message : error);
  }
}

async function buildPreview(input: {
  previewId: string;
  cloneUrl: string;
  accessToken?: string;
  callbackUrl?: string;
  ttlSeconds?: number;
}) {
  const { previewId, cloneUrl, accessToken, callbackUrl } = input;
  const ttlMs = (input.ttlSeconds ?? 300) * 1000;
  const workDir = path.join(ROOT, previewId);

  jobs.set(previewId, { status: "building" });
  await callbackStatus(callbackUrl, { previewId, status: "building" });

  try {
    await fs.rm(workDir, { recursive: true, force: true });
    await fs.mkdir(ROOT, { recursive: true });

    let url = cloneUrl;
    if (accessToken && url.startsWith("https://")) {
      url = url.replace("https://", `https://x-access-token:${accessToken}@`);
    }

    const git = simpleGit();
    await git.clone(url, workDir, ["--depth", "1"]);

    const pkgPath = path.join(workDir, "package.json");
    if (existsSync(pkgPath)) {
      if (existsSync(path.join(workDir, "pnpm-lock.yaml"))) {
        await run("corepack", ["enable"], workDir).catch(() => undefined);
        await run("pnpm", ["install", "--frozen-lockfile"], workDir).catch(() =>
          run("pnpm", ["install"], workDir)
        );
      } else if (existsSync(path.join(workDir, "yarn.lock"))) {
        await run("yarn", ["install", "--frozen-lockfile"], workDir).catch(() =>
          run("yarn", ["install"], workDir)
        );
      } else if (existsSync(path.join(workDir, "package-lock.json"))) {
        await run("npm", ["ci", "--legacy-peer-deps"], workDir).catch(() =>
          run("npm", ["install", "--legacy-peer-deps"], workDir)
        );
      } else {
        await run("npm", ["install", "--legacy-peer-deps"], workDir);
      }

      const pkg = JSON.parse(await fs.readFile(pkgPath, "utf8")) as {
        scripts?: Record<string, string>;
      };
      if (pkg.scripts?.build) {
        await run("npm", ["run", "build"], workDir);
      }
    }

    const serveDir = await detectServeDir(workDir);
    if (!serveDir) {
      throw new Error(
        "No static site found (need index.html or dist/build/out after npm run build)"
      );
    }

    const expiresAt = Date.now() + ttlMs;
    jobs.set(previewId, { status: "live", serveDir, expiresAt });
    const previewUrl = `${PUBLIC_BASE}/p/${previewId}/`;
    await callbackStatus(callbackUrl, {
      previewId,
      status: "live",
      previewUrl,
    });
    console.log(`Preview live: ${previewId} -> ${serveDir}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Build failed";
    jobs.set(previewId, { status: "failed", error: message });
    await callbackStatus(callbackUrl, {
      previewId,
      status: "failed",
      errorMessage: message,
    });
    console.error(`Preview failed ${previewId}`, message);
  }
}

async function teardown(previewId: string) {
  jobs.set(previewId, { status: "expired" });
  await fs.rm(path.join(ROOT, previewId), { recursive: true, force: true });
}

const app = express();
app.use(cors());
app.use(express.json({ limit: "1mb" }));

app.get("/health", (_req, res) => {
  res.json({ status: "ok", service: "preview-service" });
});

app.post("/build", async (req, res) => {
  if (!requireSecret(req, res)) return;
  const { previewId, cloneUrl, accessToken, callbackUrl, ttlSeconds } = req.body as {
    previewId?: string;
    cloneUrl?: string;
    accessToken?: string;
    callbackUrl?: string;
    ttlSeconds?: number;
  };
  if (!previewId || !cloneUrl) {
    return res.status(400).json({ success: false, error: "previewId and cloneUrl required" });
  }
  res.json({ success: true, accepted: true });
  void buildPreview({ previewId, cloneUrl, accessToken, callbackUrl, ttlSeconds });
});

app.post("/teardown/:previewId", async (req, res) => {
  if (!requireSecret(req, res)) return;
  await teardown(req.params.previewId);
  res.json({ success: true });
});

app.use("/p/:previewId", (req, res, next) => {
  const job = jobs.get(req.params.previewId);
  if (!job || job.status !== "live" || !job.serveDir) {
    return res.status(410).send("Preview expired or not ready.");
  }
  if (job.expiresAt && job.expiresAt <= Date.now()) {
    void teardown(req.params.previewId);
    return res.status(410).send("Preview expired.");
  }
  express.static(job.serveDir, { index: ["index.html"] })(req, res, next);
});

setInterval(() => {
  const now = Date.now();
  for (const [id, job] of jobs.entries()) {
    if (job.expiresAt && job.expiresAt <= now && job.status === "live") {
      void teardown(id);
    }
  }
}, 15_000);

app.listen(PORT, () => {
  console.log(`Preview service listening on :${PORT}`);
});
