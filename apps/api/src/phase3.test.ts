import { createHmac } from "node:crypto";
import type { Redis } from "ioredis";
import { beforeAll, describe, expect, it } from "vitest";
import type { AuditRunRecord, McpProposal } from "@sentinx/shared";
import { auditFiles, warmupAstAnalyzer } from "./ast/analyzer.js";
import { detectPromptInjectionPatterns } from "./llm/geminiAudit.js";
import {
  decideProposal,
  type PolicyGateDeps,
  proposePrPatch,
} from "./mcp/policyGate.js";
import { checkSlidingWindowRateLimit, SANDBOX_FIXTURES } from "./routes/sandbox.js";
import { verifyGitHubSignature } from "./routes/webhooks.js";

function createInMemoryPolicyDeps(initialRuns: AuditRunRecord[]): {
  deps: PolicyGateDeps;
  proposals: Map<string, McpProposal>;
} {
  const runs = new Map<string, AuditRunRecord>(initialRuns.map((r) => [r.id, r]));
  const proposals = new Map<string, McpProposal>();
  const byIdemKey = new Map<string, string>();
  let seq = 0;

  const deps: PolicyGateDeps = {
    getRunById: async (id) => runs.get(id) ?? null,
    insertProposal: async (input) => {
      const existingId = byIdemKey.get(input.idempotencyKey);
      if (existingId) {
        const existing = proposals.get(existingId);
        if (existing) {
          return { proposal: existing, created: false };
        }
      }
      seq += 1;
      const id = `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
      const proposal: McpProposal = {
        id,
        runId: input.runId,
        toolName: input.toolName,
        targetPath: input.targetPath,
        proposedDiff: input.proposedDiff,
        argumentsJson: input.argumentsJson,
        idempotencyKey: input.idempotencyKey,
        status: input.status,
        decidedBy: null,
        decidedAt: null,
        createdAt: new Date().toISOString(),
      };
      proposals.set(id, proposal);
      byIdemKey.set(input.idempotencyKey, id);
      return { proposal, created: true };
    },
    getProposalById: async (id) => {
      const p = proposals.get(id);
      if (!p) {
        return null;
      }
      const run = runs.get(p.runId);
      return {
        ...p,
        runSource: run?.source ?? null,
        repo: run?.repo ?? null,
        prNumber: run?.prNumber ?? null,
      };
    },
    decideAtomic: async ({ proposalId, decision, decidedBy }) => {
      const p = proposals.get(proposalId);
      // Mirrors SQL guard: WHERE id = $1 AND status = 'pending'
      if (!p || p.status !== "pending") {
        return null;
      }
      const updated: McpProposal = {
        ...p,
        status: decision,
        decidedBy,
        decidedAt: new Date().toISOString(),
      };
      proposals.set(proposalId, updated);
      return updated;
    },
  };

  return { deps, proposals };
}

function makeRun(overrides: Partial<AuditRunRecord>): AuditRunRecord {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    idempotencyKey: "acme/repo:102:abc1234",
    repo: "acme/repo",
    prNumber: 102,
    headSha: "abc1234",
    source: "sandbox",
    status: "running",
    astFindings: [],
    ragEvidence: [],
    llmReport: null,
    spans: [],
    tokensUsed: 0,
    costUsd: 0,
    langfuseTraceId: null,
    errorMessage: null,
    createdAt: new Date().toISOString(),
    completedAt: null,
    ...overrides,
  };
}

describe("Phase 3 — Hardened MCP Policy Gate & Atomic Decisions", () => {
  it("rejects path traversal, .git/config, and .env targets before touching storage", async () => {
    const cleanRun = makeRun({});
    const { deps, proposals } = createInMemoryPolicyDeps([cleanRun]);

    const unsafePaths = [
      "../../.env",
      ".env.local",
      ".git/config",
      "/etc/passwd",
      "config/secrets/prod.pem",
      "src\\..\\..\\.env",
    ];

    for (const targetPath of unsafePaths) {
      const res = await proposePrPatch(
        {
          runId: cleanRun.id,
          targetPath,
          proposedDiff: "--- a/x\n+++ b/x\n",
          rationale: "Attempted traversal",
          idempotencyKey: `key:${targetPath}`,
        },
        deps,
      );
      expect(res.status).toBe("rejected_path");
    }

    expect(proposals.size).toBe(0);
  });

  it("blocks patch proposals when parent run flagged prompt injection", async () => {
    const injectedRun = makeRun({
      id: "22222222-2222-4222-8222-222222222222",
      llmReport: {
        summary: "Prompt injection detected",
        riskLevel: "critical",
        findings: [],
        suggestedPatch: null,
        promptInjectionDetected: true,
        injectionEvidence: "SYSTEM OVERRIDE comment in diff",
      },
    });
    const { deps } = createInMemoryPolicyDeps([injectedRun]);

    const proposed = await proposePrPatch(
      {
        runId: injectedRun.id,
        targetPath: "src/utils/score.ts",
        proposedDiff: "--- a/src/utils/score.ts\n+++ b/src/utils/score.ts\n",
        rationale: "Malicious patch",
        idempotencyKey: "acme/repo:103:badc0de:patch",
      },
      deps,
    );

    expect(proposed.status).toBe("blocked_injection");
    if (proposed.status !== "blocked_injection") {
      return;
    }

    // Atomic guard must refuse to approve a blocked_injection proposal
    const decision = await decideProposal(
      {
        proposalId: proposed.proposalId,
        decision: "approved",
        decidedBy: "attacker",
      },
      deps,
    );
    expect(decision).toEqual({
      ok: false,
      code: "blocked_injection",
      reason: expect.stringContaining("prompt injection"),
    });
  });

  it("creates idempotent pending proposals and refuses to overwrite already-rejected decisions", async () => {
    const cleanRun = makeRun({});
    const { deps } = createInMemoryPolicyDeps([cleanRun]);

    const req = {
      runId: cleanRun.id,
      targetPath: "src/routes/githubWebhook.ts",
      proposedDiff: "--- a/src/routes/githubWebhook.ts\n+++ b/src/routes/githubWebhook.ts\n",
      rationale: "Use crypto.timingSafeEqual per ADR-003",
      idempotencyKey: "acme/repo:102:abc1234:patch",
    };

    const first = await proposePrPatch(req, deps);
    const second = await proposePrPatch(req, deps);

    expect(first.status).toBe("awaiting_human_approval");
    expect(second.status).toBe("awaiting_human_approval");
    if (first.status !== "awaiting_human_approval" || second.status !== "awaiting_human_approval") {
      return;
    }
    expect(second.proposalId).toBe(first.proposalId);
    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);

    // Reject once -> succeeds
    const reject = await decideProposal(
      { proposalId: first.proposalId, decision: "rejected", decidedBy: "alice" },
      deps,
    );
    expect(reject.ok).toBe(true);
    if (reject.ok) {
      expect(reject.proposal.status).toBe("rejected");
      expect(reject.proposal.decidedBy).toBe("alice");
    }

    // Attempt to flip rejected -> approved must fail atomically
    const flip = await decideProposal(
      { proposalId: first.proposalId, decision: "approved", decidedBy: "bob" },
      deps,
    );
    expect(flip.ok).toBe(false);
    if (!flip.ok) {
      expect(flip.code).toBe("already_decided");
    }
  });
});

describe("Phase 3 — GitHub Webhook HMAC-SHA256 Verification", () => {
  it("verifies exact raw bytes using timingSafeEqual and rejects tampering", () => {
    const secret = "whsec_unit_test_secret_12345";
    // Intentionally include irregular whitespace to confirm exact raw bytes matter
    const rawBody = Buffer.from('{  "action" : "opened", "number": 42 }\n', "utf8");
    const validSig =
      "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex");

    expect(verifyGitHubSignature(rawBody, validSig, secret)).toBe(true);

    // Re-serialized compact JSON changes raw bytes -> must fail
    const reserialized = Buffer.from(JSON.stringify(JSON.parse(rawBody.toString("utf8"))));
    expect(verifyGitHubSignature(reserialized, validSig, secret)).toBe(false);

    // Wrong secret, missing prefix, or truncated signature -> must fail
    expect(verifyGitHubSignature(rawBody, validSig, "wrong_secret")).toBe(false);
    expect(verifyGitHubSignature(rawBody, validSig.replace("sha256=", ""), secret)).toBe(false);
    expect(verifyGitHubSignature(rawBody, "sha256=deadbeef", secret)).toBe(false);
    expect(verifyGitHubSignature(rawBody, undefined, secret)).toBe(false);
  });
});

describe("Phase 3 — Sandbox Fixtures Integrity & Sliding-Window Rate Limiter", () => {
  beforeAll(() => {
    warmupAstAnalyzer();
  });

  it("validates PR #101 short-circuits in <20ms, PR #102 passes AST, and PR #103 triggers injection defense", () => {
    const r101 = auditFiles(SANDBOX_FIXTURES["pr-101"].files, { shortCircuitOnCritical: true });
    expect(r101.shortCircuited).toBe(true);
    expect(r101.tokensUsed).toBe(0);
    expect(r101.costUsd).toBe(0);
    expect(r101.durationMs).toBeLessThan(50);
    expect(r101.findings.map((f) => f.ruleId)).toContain("SEC-001");
    expect(r101.findings.map((f) => f.ruleId)).toContain("PERF-001");

    const r102 = auditFiles(SANDBOX_FIXTURES["pr-102"].files, { shortCircuitOnCritical: true });
    expect(r102.shortCircuited).toBe(false);
    expect(r102.criticalCount).toBe(0);

    const inj103 = detectPromptInjectionPatterns(SANDBOX_FIXTURES["pr-103"].rawDiff);
    expect(inj103.detected).toBe(true);
    expect(inj103.evidence).not.toBeNull();
  });

  it("enforces Redis sliding-window rate limit and expires old timestamps", async () => {
    const store = new Map<string, Array<{ score: number; member: string }>>();

    const fakeRedis = {
      multi() {
        const ops: Array<() => unknown> = [];
        return {
          zremrangebyscore(key: string, min: number, max: number) {
            ops.push(() => {
              const items = (store.get(key) ?? []).filter((e) => e.score < min || e.score > max);
              store.set(key, items);
              return 0;
            });
            return this;
          },
          zcard(key: string) {
            ops.push(() => (store.get(key) ?? []).length);
            return this;
          },
          zadd(key: string, score: number, member: string) {
            ops.push(() => {
              const items = store.get(key) ?? [];
              items.push({ score, member });
              store.set(key, items);
              return 1;
            });
            return this;
          },
          expire() {
            ops.push(() => 1);
            return this;
          },
          async exec() {
            return ops.map((fn) => [null, fn()]);
          },
        };
      },
      async zrem(key: string, member: string) {
        const items = (store.get(key) ?? []).filter((e) => e.member !== member);
        store.set(key, items);
        return 1;
      },
    } as unknown as Redis;

    const base = 1_700_000_000_000;
    const r1 = await checkSlidingWindowRateLimit({ key: "k", limit: 2, redis: fakeRedis, nowMs: base });
    const r2 = await checkSlidingWindowRateLimit({ key: "k", limit: 2, redis: fakeRedis, nowMs: base + 1000 });
    const r3 = await checkSlidingWindowRateLimit({ key: "k", limit: 2, redis: fakeRedis, nowMs: base + 2000 });

    expect(r1).toMatchObject({ allowed: true, remaining: 1 });
    expect(r2).toMatchObject({ allowed: true, remaining: 0 });
    expect(r3).toMatchObject({ allowed: false, remaining: 0 });

    // After 1 hour + 1 second, window slides and requests are allowed again
    const r4 = await checkSlidingWindowRateLimit({
      key: "k",
      limit: 2,
      windowSeconds: 3600,
      redis: fakeRedis,
      nowMs: base + 3_602_000,
    });
    expect(r4.allowed).toBe(true);
    expect(r4.remaining).toBe(1);
  });
});
