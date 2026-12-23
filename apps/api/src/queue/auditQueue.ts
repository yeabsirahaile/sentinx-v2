import { Queue } from "bullmq";
import { type AuditJob, AuditJobSchema, buildIdempotencyKey } from "@sentinx/shared";
import { createRedisConnection } from "./redis.js";

export const AUDIT_QUEUE_NAME = "sentinx-audit-runs";

/**
 * BullMQ v5 rejects custom jobIds containing ':'.
 * Convert canonical `repo:prNumber:headSha` idempotency keys into a safe,
 * deterministic BullMQ jobId using '__' as the separator while preserving
 * the canonical idempotency_key in PostgreSQL.
 */
export function toBullMqJobId(idempotencyKey: string): string {
  return idempotencyKey
    .trim()
    .toLowerCase()
    .replaceAll(":", "__")
    .replace(/[^a-z0-9._-]/g, "_");
}

export function buildJobIdentifiers(
  repo: string,
  prNumber: number,
  headSha: string,
): { idempotencyKey: string; bullJobId: string } {
  const idempotencyKey = buildIdempotencyKey(repo, prNumber, headSha);
  return {
    idempotencyKey,
    bullJobId: toBullMqJobId(idempotencyKey),
  };
}

let queueInstance: Queue<AuditJob> | null = null;
let queueRedisConnection: ReturnType<typeof createRedisConnection> | null = null;

export function getAuditQueue(): Queue<AuditJob> {
  if (!queueInstance) {
    queueRedisConnection = createRedisConnection();
    queueInstance = new Queue<AuditJob>(AUDIT_QUEUE_NAME, {
      connection: queueRedisConnection,
      defaultJobOptions: {
        attempts: 3,
        backoff: {
          type: "exponential",
          delay: 1500,
        },
        removeOnComplete: {
          count: 500,
          age: 24 * 60 * 60,
        },
        removeOnFail: {
          count: 500,
          age: 7 * 24 * 60 * 60,
        },
      },
    });
  }
  return queueInstance;
}

export interface EnqueueAuditResult {
  jobId: string;
  idempotencyKey: string;
  deduplicated: boolean;
}

export async function enqueueAuditJob(rawJob: AuditJob): Promise<EnqueueAuditResult> {
  const job = AuditJobSchema.parse(rawJob);
  const queue = getAuditQueue();
  const baseBullJobId = toBullMqJobId(job.idempotencyKey);
  const bullJobId = job.forceFresh ? `${baseBullJobId}__fresh_${Date.now()}` : baseBullJobId;

  if (!job.forceFresh) {
    const existing = await queue.getJob(bullJobId);
    if (existing) {
      const state = await existing.getState();
      if (state === "active" || state === "waiting" || state === "delayed" || state === "completed") {
        return {
          jobId: bullJobId,
          idempotencyKey: job.idempotencyKey,
          deduplicated: true,
        };
      }
    }
  }

  await queue.add("audit-pr", job, { jobId: bullJobId });
  return {
    jobId: bullJobId,
    idempotencyKey: job.idempotencyKey,
    deduplicated: false,
  };
}

export async function closeAuditQueue(): Promise<void> {
  if (queueInstance) {
    const queue = queueInstance;
    queueInstance = null;
    await queue.close();
  }
  if (queueRedisConnection) {
    const conn = queueRedisConnection;
    queueRedisConnection = null;
    await conn.quit();
  }
}
