import { pathToFileURL } from "node:url";
import cors from "@fastify/cors";
import Fastify, { type FastifyInstance } from "fastify";
import { z } from "zod";
import {
  DiffFileSchema,
  RunSourceSchema,
  type SseEvent,
} from "@sentinx/shared";
import { warmupAstAnalyzer } from "./ast/analyzer.js";
import { getConfig } from "./config.js";
import { searchAdrs } from "./db/hybridSearch.js";
import { checkDatabaseHealth, closeDatabasePool } from "./db/pool.js";
import { createOrGetAuditRun, getAuditRunById } from "./db/runsRepository.js";
import { fetchGitHubPullRequest } from "./github/fetchPr.js";
import { shutdownTelemetry } from "./llm/telemetry.js";
import {
  buildJobIdentifiers,
  closeAuditQueue,
  enqueueAuditJob,
} from "./queue/auditQueue.js";
import { startAuditWorker, stopAuditWorker } from "./queue/auditWorker.js";
import {
  checkRedisHealth,
  closeRedisConnections,
  createRedisConnection,
  getRunEventsChannel,
} from "./queue/redis.js";
import { embedText } from "./rag/embedder.js";
import { governanceRoutes } from "./routes/governance.js";
import { mcpRoutes } from "./routes/mcp.js";
import { sandboxRoutes } from "./routes/sandbox.js";
import { webhookRoutes } from "./routes/webhooks.js";

const CreateRunBodySchema = z.object({
  repo: z.string().min(1).max(256),
  prNumber: z.number().int().positive(),
  headSha: z.string().min(7).max(64),
  source: RunSourceSchema.default("cli"),
  title: z.string().max(512).optional(),
  rawDiff: z.string().default(""),
  files: z.array(DiffFileSchema).default([]),
  shortCircuitOnCritical: z.boolean().default(true),
  forceFresh: z.boolean().default(false),
});

const KnowledgeSearchBodySchema = z.object({
  query: z.string().min(2).max(1000),
  mode: z.enum(["hybrid", "vector", "bm25"]).default("hybrid"),
  limit: z.number().int().min(1).max(20).default(6),
});

const UuidParamSchema = z.object({
  id: z.string().uuid(),
});

const TERMINAL_RUN_STATUSES = new Set([
  "short_circuited",
  "awaiting_approval",
  "blocked",
  "completed",
  "failed",
]);

function writeSseEvent(raw: { write: (chunk: string) => void }, event: SseEvent): void {
  raw.write(`event: ${event.type}\n`);
  raw.write(`data: ${JSON.stringify(event)}\n\n`);
}

function parseAllowedOrigins(config: { CORS_ORIGINS: string; CORS_ORIGIN?: string }): string[] {
  const raw = config.CORS_ORIGIN && config.CORS_ORIGIN !== "*" ? config.CORS_ORIGIN : config.CORS_ORIGINS;
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function isOriginAllowed(origin: string | undefined, allowedOrigins: readonly string[]): boolean {
  if (!origin) {
    return true;
  }
  if (allowedOrigins.includes("*")) {
    return true;
  }
  if (origin.startsWith("chrome-extension://")) {
    return true;
  }
  return allowedOrigins.some((pattern) => {
    if (pattern === origin) {
      return true;
    }
    if (pattern.includes("*")) {
      const escaped = pattern
        .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
        .replaceAll("*", "[a-zA-Z0-9.-]+");
      return new RegExp(`^${escaped}$`).test(origin);
    }
    return false;
  });
}

export async function buildServer(): Promise<FastifyInstance> {
  const config = getConfig();
  const allowedOrigins = parseAllowedOrigins(config);
  const app = Fastify({
    logger: {
      level: config.LOG_LEVEL,
    },
    bodyLimit: 2 * 1024 * 1024, // 2 MB PR diff limit
  });

  await app.register(cors, {
    origin: (origin, callback) => {
      callback(null, isOriginAllowed(origin, allowedOrigins));
    },
    methods: ["GET", "POST", "OPTIONS", "DELETE"],
    allowedHeaders: ["Content-Type", "Authorization", "x-governance-key", "x-hub-signature-256"],
  });

  // Register encapsulated Phase 3 route plugins (webhooks uses its own raw-body Buffer parser)
  await app.register(webhookRoutes);
  await app.register(sandboxRoutes);
  await app.register(governanceRoutes);
  await app.register(mcpRoutes);

  // -------------------------------------------------------------------------
  // Health Check (PostgreSQL pgvector + Redis)
  // -------------------------------------------------------------------------
  app.get("/health", async (_request, reply) => {
    const [db, redis] = await Promise.all([checkDatabaseHealth(), checkRedisHealth()]);
    const healthy = db.ok && redis.ok;
    const rawProjectCandidate = config.LANGFUSE_PUBLIC_KEY?.trim() ?? "";
    const langfuseProjectId =
      rawProjectCandidate &&
      !rawProjectCandidate.startsWith("pk-lf-") &&
      !rawProjectCandidate.startsWith("sk-lf-")
        ? rawProjectCandidate
        : null;

    return reply.code(healthy ? 200 : 503).send({
      status: healthy ? "ok" : "degraded",
      service: "sentinx-api",
      workerCoLocated: config.RUN_WORKER,
      langfuseProjectId,
      langfuseBaseUrl: config.LANGFUSE_BASE_URL,
      checks: {
        postgres: db,
        redis,
      },
      timestamp: new Date().toISOString(),
    });
  });

  // -------------------------------------------------------------------------
  // Enqueue Idempotent PR Audit Run
  // -------------------------------------------------------------------------
  app.post("/api/runs", async (request, reply) => {
    const parsed = CreateRunBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Invalid request body",
        issues: parsed.error.issues,
      });
    }

    const body = parsed.data;
    let effectiveHeadSha = body.headSha;
    let effectiveTitle = body.title;
    let effectiveFiles = body.files;
    let effectiveRawDiff = body.rawDiff;

    // When triggered from Chrome extension (or webhook) without inline diff content,
    // hydrate real head SHA, title, and changed file patches from GitHub's public REST API.
    const needsGitHubFetch =
      effectiveFiles.length === 0 &&
      effectiveRawDiff.trim().length === 0 &&
      (body.source === "extension" || body.source === "webhook");

    if (needsGitHubFetch) {
      const fetched = await fetchGitHubPullRequest(body.repo, body.prNumber);
      if (fetched) {
        effectiveHeadSha = fetched.headSha;
        effectiveTitle = fetched.title || effectiveTitle;
        effectiveFiles = fetched.files;
        effectiveRawDiff = fetched.rawDiff;
      }
    }

    const { idempotencyKey } = buildJobIdentifiers(body.repo, body.prNumber, effectiveHeadSha);

    const effectiveKey = body.forceFresh
      ? `${idempotencyKey}:fresh-${Date.now()}`
      : idempotencyKey;

    const { run, created } = await createOrGetAuditRun({
      idempotencyKey: effectiveKey,
      repo: body.repo,
      prNumber: body.prNumber,
      headSha: effectiveHeadSha,
      source: body.source,
    });

    if (!created && !body.forceFresh) {
      return reply.code(200).send({
        runId: run.id,
        idempotencyKey: run.idempotencyKey,
        status: run.status,
        deduplicated: true,
      });
    }

    const enqueued = await enqueueAuditJob({
      runId: run.id,
      idempotencyKey: run.idempotencyKey,
      repo: body.repo,
      prNumber: body.prNumber,
      headSha: effectiveHeadSha,
      source: body.source,
      title: effectiveTitle,
      rawDiff: effectiveRawDiff,
      files: effectiveFiles,
      shortCircuitOnCritical: body.shortCircuitOnCritical,
      forceFresh: body.forceFresh,
    });

    return reply.code(enqueued.deduplicated ? 200 : 202).send({
      runId: run.id,
      idempotencyKey: enqueued.idempotencyKey,
      jobId: enqueued.jobId,
      status: run.status,
      deduplicated: enqueued.deduplicated,
    });
  });

  // -------------------------------------------------------------------------
  // Retrieve Audit Run Record
  // -------------------------------------------------------------------------
  app.get("/api/runs/:id", async (request, reply) => {
    const parsedParams = UuidParamSchema.safeParse(request.params);
    if (!parsedParams.success) {
      return reply.code(400).send({ error: "Invalid run ID (expected UUID)" });
    }

    const run = await getAuditRunById(parsedParams.data.id);
    if (!run) {
      return reply.code(404).send({ error: "Audit run not found" });
    }
    return reply.code(200).send(run);
  });

  // -------------------------------------------------------------------------
  // Live SSE Stream for Audit Run Progress
  // -------------------------------------------------------------------------
  app.get("/api/runs/:id/stream", async (request, reply) => {
    const parsedParams = UuidParamSchema.safeParse(request.params);
    if (!parsedParams.success) {
      return reply.code(400).send({ error: "Invalid run ID (expected UUID)" });
    }

    const runId = parsedParams.data.id;
    const run = await getAuditRunById(runId);
    if (!run) {
      return reply.code(404).send({ error: "Audit run not found" });
    }

    const requestOrigin = request.headers.origin;
    const sseHeaders: Record<string, string> = {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    };
    if (requestOrigin && isOriginAllowed(requestOrigin, allowedOrigins)) {
      sseHeaders["Access-Control-Allow-Origin"] = requestOrigin;
      sseHeaders["Vary"] = "Origin";
    }

    reply.hijack();
    reply.raw.writeHead(200, sseHeaders);

    // If the run already reached a terminal state, emit snapshot immediately and close
    if (TERMINAL_RUN_STATUSES.has(run.status)) {
      if (run.status === "failed") {
        writeSseEvent(reply.raw, {
          type: "run_failed",
          runId: run.id,
          timestamp: run.completedAt ?? new Date().toISOString(),
          error: run.errorMessage ?? "Audit run failed",
        });
      } else {
        writeSseEvent(reply.raw, {
          type: "run_completed",
          runId: run.id,
          timestamp: run.completedAt ?? new Date().toISOString(),
          status: run.status,
          tokensUsed: run.tokensUsed,
          costUsd: run.costUsd,
          langfuseTraceId: run.langfuseTraceId,
          llmReport: run.llmReport,
        });
      }
      reply.raw.end();
      return;
    }

    const subscriber = createRedisConnection();
    const channel = getRunEventsChannel(runId);
    let closed = false;

    const cleanup = async (): Promise<void> => {
      if (closed) {
        return;
      }
      closed = true;
      clearInterval(keepAlive);
      try {
        await subscriber.unsubscribe(channel);
      } catch {
        // Ignore unsubscribe errors during shutdown
      }
      try {
        await subscriber.quit();
      } catch {
        subscriber.disconnect();
      }
      if (!reply.raw.writableEnded) {
        reply.raw.end();
      }
    };

    const keepAlive = setInterval(() => {
      if (!reply.raw.writableEnded) {
        reply.raw.write(": ping\n\n");
      }
    }, 15_000);

    request.raw.on("close", () => {
      void cleanup();
    });

    subscriber.on("message", (_ch: string, message: string) => {
      if (closed || reply.raw.writableEnded) {
        return;
      }
      try {
        const event = JSON.parse(message) as SseEvent;
        writeSseEvent(reply.raw, event);
        if (event.type === "run_completed" || event.type === "run_failed") {
          void cleanup();
        }
      } catch (err) {
        app.log.warn({ err }, "Failed to parse SSE pub/sub payload");
      }
    });

    await subscriber.subscribe(channel);
    reply.raw.write(`: connected to ${runId}\n\n`);
  });

  // -------------------------------------------------------------------------
  // Hybrid / Vector / BM25 Knowledge Search Endpoint
  // -------------------------------------------------------------------------
  app.post("/api/knowledge/search", async (request, reply) => {
    const parsed = KnowledgeSearchBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Invalid search request",
        issues: parsed.error.issues,
      });
    }

    const { query, mode, limit } = parsed.data;
    const startedAt = performance.now();

    let queryEmbedding: number[] | undefined;
    if (mode === "hybrid" || mode === "vector") {
      queryEmbedding = await embedText(query, { taskType: "RETRIEVAL_QUERY" });
    }

    const results = await searchAdrs({
      queryText: query,
      queryEmbedding,
      mode,
      limit,
    });

    return reply.code(200).send({
      mode,
      query,
      latencyMs: Number((performance.now() - startedAt).toFixed(2)),
      results,
    });
  });

  return app;
}

const isDirectExecution =
  process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isDirectExecution) {
  const config = getConfig();
  warmupAstAnalyzer();

  const app = await buildServer();

  if (config.RUN_WORKER) {
    startAuditWorker({ concurrency: config.WORKER_CONCURRENCY });
    app.log.info(
      { concurrency: config.WORKER_CONCURRENCY },
      "Started co-located BullMQ audit worker",
    );
  }

  const shutdown = async (signal: string): Promise<void> => {
    app.log.info({ signal }, "Shutting down SentinX API...");
    await app.close();
    await stopAuditWorker();
    await closeAuditQueue();
    await closeRedisConnections();
    await closeDatabasePool();
    await shutdownTelemetry();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await app.listen({ port: config.PORT, host: config.HOST });
}
