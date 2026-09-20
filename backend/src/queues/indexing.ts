import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { QUEUE_NAMES } from "@codeatlas/shared";

let connection: Redis | null = null;
let indexingQueue: Queue | null = null;

export function getRedis() {
  if (!connection) {
    connection = new Redis(process.env.REDIS_URL || "redis://localhost:6379", {
      maxRetriesPerRequest: null,
    });
  }
  return connection;
}

export function getIndexingQueue() {
  if (!indexingQueue) {
    indexingQueue = new Queue(QUEUE_NAMES.INDEXING, {
      connection: getRedis(),
    });
  }
  return indexingQueue;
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
  const redisUrl = process.env.REDIS_URL || "redis://localhost:6379";
  try {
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
    return { queued: true as const };
  } catch (error) {
    console.warn("Queue unavailable, will rely on workers or inline fallback", error);
    void redisUrl;
    wakeWorker();
    return { queued: false as const };
  }
}
