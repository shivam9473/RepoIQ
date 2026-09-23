import dotenv from "dotenv";
import path from "node:path";
import fs from "node:fs";

dotenv.config({ path: path.resolve(process.cwd(), "../.env") });
dotenv.config();

import express from "express";
import cors from "cors";
import "express-async-errors";
import { pool } from "./db/pool.js";
import { migrate } from "./db/migrate.js";
import { authRouter } from "./routes/auth.js";
import { reposRouter } from "./routes/repos.js";
import { chatRouter } from "./routes/chat.js";
import { insightsRouter } from "./routes/insights.js";
import { dashboardRouter } from "./routes/dashboard.js";
import { previewsRouter } from "./routes/previews.js";
import { adminRouter } from "./routes/admin.js";
import { ensureIndexing } from "./queues/indexing.js";

function resolveFrontendDist() {
  const candidates = [
    path.resolve(process.cwd(), "frontend/dist"),
    path.resolve(process.cwd(), "../frontend/dist"),
  ];
  return candidates.find((dir) => fs.existsSync(path.join(dir, "index.html")));
}

async function main() {
  await migrate();

  const app = express();
  const allowedOrigins = [
    process.env.APP_URL,
    process.env.API_URL,
    "http://localhost:5173",
  ].filter(Boolean) as string[];

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin) return callback(null, true);
        if (allowedOrigins.some((o) => origin === o.replace(/\/$/, ""))) {
          return callback(null, true);
        }
        // Same-origin UI served from this API (Render) — allow API host too
        if (process.env.API_URL && origin.replace(/\/$/, "") === process.env.API_URL.replace(/\/$/, "")) {
          return callback(null, true);
        }
        return callback(null, true);
      },
      credentials: true,
    })
  );
  app.use(express.json({ limit: "5mb" }));

  app.get("/health", async (_req, res) => {
    try {
      await pool.query("SELECT 1");
      res.json({ status: "ok", service: "backend" });
    } catch {
      res.status(503).json({ status: "degraded", service: "backend" });
    }
  });

  app.use("/api/auth", authRouter);
  app.use("/api/repos", reposRouter);
  app.use("/api/chat", chatRouter);
  app.use("/api/insights", insightsRouter);
  app.use("/api/dashboard", dashboardRouter);
  app.use("/api/previews", previewsRouter);
  app.use("/api/admin", adminRouter);

  const frontendDist = resolveFrontendDist();
  if (frontendDist) {
    app.use(express.static(frontendDist, { index: false }));
    app.get(/^(?!\/api(?:\/|$)|\/health(?:\/|$)).*/, (_req, res) => {
      res.sendFile(path.join(frontendDist, "index.html"));
    });
    console.log(`Serving frontend from ${frontendDist}`);
  }

  app.use(
    (
      err: Error,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      console.error(err);
      if (res.headersSent) return;
      res.status(500).json({
        success: false,
        error: err.message || "Internal server error",
      });
    }
  );

  await ensureIndexing();

  const port = Number(process.env.BACKEND_PORT || 4000);
  app.listen(port, () => {
    console.log(`CodeAtlas backend listening on :${port}`);
  });
}

main().catch((err) => {
  console.error("Failed to start backend", err);
  process.exit(1);
});
