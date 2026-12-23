import { warmupAstAnalyzer } from "./ast/analyzer.js";
import { getConfig } from "./config.js";
import { closeDatabasePool } from "./db/pool.js";
import { shutdownTelemetry } from "./llm/telemetry.js";
import { startAuditWorker, stopAuditWorker } from "./queue/auditWorker.js";
import { closeRedisConnections } from "./queue/redis.js";

const config = getConfig();
warmupAstAnalyzer();

startAuditWorker({ concurrency: config.WORKER_CONCURRENCY });
console.log(
  JSON.stringify({
    level: "info",
    event: "standalone_worker_started",
    concurrency: config.WORKER_CONCURRENCY,
  }),
);

async function shutdown(signal: string): Promise<void> {
  console.log(`[worker] Received ${signal}, shutting down gracefully...`);
  await stopAuditWorker();
  await closeRedisConnections();
  await closeDatabasePool();
  await shutdownTelemetry();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
