import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { getConfig } from "../config.js";
import { createOrGetAuditRun } from "../db/runsRepository.js";
import { buildJobIdentifiers, enqueueAuditJob } from "../queue/auditQueue.js";

/**
 * Verifies GitHub's X-Hub-Signature-256 header against the exact raw request
 * body bytes using constant-time comparison (crypto.timingSafeEqual).
 */
export function verifyGitHubSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!secret || !signatureHeader || !signatureHeader.startsWith("sha256=")) {
    return false;
  }

  const expectedHex = createHmac("sha256", secret).update(rawBody).digest("hex");
  const expected = Buffer.from(`sha256=${expectedHex}`, "utf8");
  const received = Buffer.from(signatureHeader.trim(), "utf8");

  if (expected.length !== received.length) {
    return false;
  }

  return timingSafeEqual(expected, received);
}

const GitHubPullRequestWebhookSchema = z.object({
  action: z.string(),
  number: z.number().int().positive(),
  repository: z.object({
    full_name: z.string().min(1),
  }),
  pull_request: z.object({
    title: z.string().default(""),
    head: z.object({
      sha: z.string().min(7),
    }),
    diff_url: z.string().url().optional(),
  }),
});

const SUPPORTED_PR_ACTIONS = new Set(["opened", "synchronize", "reopened"]);

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export const webhookRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  // Scoped JSON content-type parser that preserves the exact raw Buffer for HMAC verification
  app.addContentTypeParser(
    "application/json",
    { parseAs: "buffer" },
    (request, body, done) => {
      const rawBuffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
      request.rawBody = rawBuffer;
      try {
        const parsed = rawBuffer.length > 0 ? JSON.parse(rawBuffer.toString("utf8")) : {};
        done(null, parsed);
      } catch (err) {
        done(err instanceof Error ? err : new Error("Invalid JSON payload"));
      }
    },
  );

  app.post("/api/webhooks/github", async (request, reply) => {
    const config = getConfig();
    if (!config.GITHUB_WEBHOOK_SECRET) {
      return reply.code(503).send({
        error: "GITHUB_WEBHOOK_SECRET is not configured on this server.",
      });
    }

    const rawBody = request.rawBody;
    const signature = request.headers["x-hub-signature-256"];
    const signatureValue = Array.isArray(signature) ? signature[0] : signature;

    if (!rawBody || !verifyGitHubSignature(rawBody, signatureValue, config.GITHUB_WEBHOOK_SECRET)) {
      return reply.code(401).send({ error: "Invalid webhook signature" });
    }

    const eventHeader = request.headers["x-github-event"];
    const eventName = Array.isArray(eventHeader) ? eventHeader[0] : eventHeader;

    if (eventName === "ping") {
      return reply.code(200).send({ ok: true, event: "ping" });
    }

    if (eventName !== "pull_request") {
      return reply.code(202).send({
        ignored: true,
        reason: `Unsupported GitHub event '${eventName ?? "unknown"}'`,
      });
    }

    const parsed = GitHubPullRequestWebhookSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Invalid pull_request webhook payload",
        issues: parsed.error.issues,
      });
    }

    const { action, number: prNumber, repository, pull_request: pr } = parsed.data;
    if (!SUPPORTED_PR_ACTIONS.has(action)) {
      return reply.code(202).send({
        ignored: true,
        reason: `Ignored pull_request action '${action}'`,
      });
    }

    const { idempotencyKey } = buildJobIdentifiers(repository.full_name, prNumber, pr.head.sha);

    const { run, created } = await createOrGetAuditRun({
      idempotencyKey,
      repo: repository.full_name,
      prNumber,
      headSha: pr.head.sha,
      source: "webhook",
    });

    if (!created) {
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
      repo: repository.full_name,
      prNumber,
      headSha: pr.head.sha,
      source: "webhook",
      title: pr.title,
      rawDiff: pr.diff_url ? `PR diff URL: ${pr.diff_url}` : "",
      files: [],
      shortCircuitOnCritical: true,
      forceFresh: false,
    });

    return reply.code(enqueued.deduplicated ? 200 : 202).send({
      runId: run.id,
      idempotencyKey: enqueued.idempotencyKey,
      jobId: enqueued.jobId,
      status: run.status,
      deduplicated: enqueued.deduplicated,
    });
  });
};
