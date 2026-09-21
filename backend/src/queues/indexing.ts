import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { QUEUE_NAMES } from "@codeatlas/shared";
import { startIndexingFallback } from "../indexing/fallback.js";

let connection: Redis | null = null;
let indexingQueue: Queue | null = null;

function getRedis() {
  const url = process.env.REDIS_URL;
  if (!url) {
    throw new Error("REDIS_URL is not set");
  }
  if (!connection) {
    connection = new Redis(url, {
      maxRetriesPerRequest: 1,
      connectTimeout: 2500,
      enableOfflineQueue: false,
      lazyConnect: true,
      retryStrategy: () => null,
    });
  }
  return connection;
}

function getIndexingQueue() {
  if (!indexingQueue) {
    indexingQueue = new Queue(QUEUE_NAMES.INDEXING, {
      connection: getRedis(),
    });
  }
  return indexingQueue;
}

function resetRedis() {
  try {
    connection?.disconnect();
  } catch {
    // ignore
  }
  connection = null;
  indexingQueue = null;
}

async function wakeWorker() {
  const wakeUrl = (process.env.WORKER_WAKE_URL || "").replace(/\/$/, "");
  if (!wakeUrl) return;
  // Free-tier cold start can take 30–60s — hit health a few times without blocking the request.
  const ping = () => fetch(`${wakeUrl}/health`).catch(() => undefined);
  void ping();
  setTimeout(() => void ping(), 5_000);
  setTimeout(() => void ping(), 20_000);
}

export async function enqueueIndexing(repositoryId: string, userId: string) {
  if (!process.env.REDIS_URL) {
    startIndexingFallback();
    return { queued: false as const, fallback: true as const };
  }

  try {
    const redis = getRedis();
    if (redis.status !== "ready") {
      await redis.connect();
    }
    const queue = getIndexingQueue();
    await queue.add(
      "index-repository",
      { repositoryId, userId },
      {
        attempts: 3,
        backoff: { type: "exponential", delay: 8_000 },
        removeOnComplete: 100,
        removeOnFail: 50,
      }
    );
    wakeWorker();
    return { queued: true as const, fallback: false as const };
  } catch (error) {
    console.warn(
      "Redis queue unavailable, indexing inside the API instead",
      error instanceof Error ? error.message : error
    );
    resetRedis();
    wakeWorker();
    startIndexingFallback();
    return { queued: false as const, fallback: true as const };
  }
}

export async function ensureIndexing() {
  if (!process.env.REDIS_URL) {
    startIndexingFallback();
    return;
  }

  try {
    const redis = getRedis();
    if (redis.status !== "ready") {
      await redis.connect();
    }
    await redis.ping();
  } catch (error) {
    console.warn(
      "Redis ping failed, indexing inside the API instead",
      error instanceof Error ? error.message : error
    );
    resetRedis();
    startIndexingFallback();
  }
}
