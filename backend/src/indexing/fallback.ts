import { pollPendingRepositories } from "@codeatlas/workers/poller";

let started = false;

/** Indexes pending repos inside the API when Redis or the worker process is down. */
export function startIndexingFallback() {
  if (started) {
    pollPendingRepositories().catch((err) =>
      console.warn("Indexing fallback poll failed", err instanceof Error ? err.message : err)
    );
    return;
  }

  started = true;
  console.log("Redis unavailable — indexing fallback is running inside the API");

  pollPendingRepositories().catch((err) =>
    console.warn("Indexing fallback poll failed", err instanceof Error ? err.message : err)
  );

  setInterval(() => {
    pollPendingRepositories().catch((err) =>
      console.warn("Indexing fallback poll failed", err instanceof Error ? err.message : err)
    );
  }, 15000);
}
