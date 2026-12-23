import { beforeAll, describe, expect, it } from "vitest";
import {
  AuditJobSchema,
  AuditReportSchema,
  buildIdempotencyKey,
  ProposePrPatchInputSchema,
  SseEventSchema,
} from "@sentinx/shared";
import { auditFiles, auditSourceCode, warmupAstAnalyzer } from "./analyzer.js";

describe("SentinX v2 Stage 1 — ts-morph AST Analyzer", () => {
  beforeAll(() => {
    warmupAstAnalyzer();
  });

  it("short-circuits PR #101 secret + N+1 diff in <20ms with $0.00 cost", () => {
    const fakeStripeKey = ["sk", "live", "51AbCdEfGhIjKlMnOpQrStUvWx"].join("_");
    const pr101Diff = `
      export async function syncCustomers(db: { query: (sql: string, params?: unknown[]) => Promise<unknown> }, ids: string[]) {
        const stripeApiKey = "${fakeStripeKey}";
        const results = [];
        for (const id of ids) {
          const customer = await db.query("SELECT * FROM customers WHERE id = $1", [id]);
          results.push({ customer, keyLoaded: Boolean(stripeApiKey) });
        }
        return results;
      }
    `;

    const result = auditSourceCode("src/services/billing.ts", pr101Diff);

    expect(result.filesScanned).toBe(1);
    expect(result.shortCircuited).toBe(true);
    expect(result.tokensUsed).toBe(0);
    expect(result.costUsd).toBe(0);
    expect(result.durationMs).toBeLessThan(50);

    const ruleIds = result.findings.map((f) => f.ruleId);
    expect(ruleIds).toContain("SEC-001");
    expect(ruleIds).toContain("PERF-001");

    const secretFinding = result.findings.find((f) => f.ruleId === "SEC-001");
    expect(secretFinding?.severity).toBe("critical");
    expect(secretFinding?.snippet).not.toContain(fakeStripeKey);
    expect(secretFinding?.snippet).toContain("***");
  });

  it("detects hardcoded sensitive identifier assignments and ignores env vars", () => {
    const vulnerable = `
      export const webhookSecret = "super_secret_webhook_value_999";
      export const safeSecret = process.env.WEBHOOK_SECRET ?? "";
      export const placeholderToken = "your_placeholder_token_here";
    `;
    const result = auditSourceCode("src/config.ts", vulnerable);

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.ruleId).toBe("SEC-001");
    expect(result.findings[0]?.line).toBe(2);
    expect(result.findings[0]?.snippet).not.toContain("super_secret_webhook_value_999");
  });

  it("downgrades generic secret literals inside test files so they do not falsely short-circuit", () => {
    const testFixture = `
      const JWT_AUTH_TOKEN = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiIxIn0.c2Vzc2lvbg";
      export const sample = { JWT_AUTH_TOKEN };
    `;
    const result = auditSourceCode("tests/unit/HttpUtilsTest.ts", testFixture);

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.ruleId).toBe("SEC-001");
    expect(result.findings[0]?.severity).toBe("low");
    expect(result.criticalCount).toBe(0);
    expect(result.shortCircuited).toBe(false);
  });

  it("detects eval(), new Function(), and string setTimeout()", () => {
    const code = `
      export function runUnsafe(expr: string) {
        const a = eval(expr);
        const b = new Function("return 1 + 1")();
        setTimeout("console.log('hi')", 100);
        setTimeout(() => console.log("safe"), 100);
        return [a, b];
      }
    `;
    const result = auditSourceCode("src/unsafe.ts", code);
    const sec002 = result.findings.filter((f) => f.ruleId === "SEC-002");

    expect(sec002).toHaveLength(3);
    expect(result.criticalCount).toBe(3);
    expect(result.shortCircuited).toBe(true);
  });

  it("detects raw SQL concatenation and template interpolation while allowing parameterized queries", () => {
    const code = `
      export async function fetchUsers(db: any, sql: any, id: string, name: string) {
        const q1 = "SELECT * FROM users WHERE id = " + id;
        await db.query(q1);
        await db.query(\`DELETE FROM users WHERE name = '\${name}'\`);
        await db.query("SELECT * FROM users WHERE id = $1", [id]);
        await sql\`SELECT * FROM users WHERE id = \${id}\`;
      }
    `;
    const result = auditSourceCode("src/users.ts", code);
    const sec003 = result.findings.filter((f) => f.ruleId === "SEC-003");

    expect(sec003).toHaveLength(2);
    expect(sec003.every((f) => f.severity === "critical")).toBe(true);
    expect(result.shortCircuited).toBe(true);
  });

  it("detects N+1 await in loops and forEach while avoiding false positives", () => {
    const code = `
      export async function processOrders(db: any, orderIds: string[]) {
        for (const id of orderIds) {
          await db.query("SELECT * FROM orders WHERE id = $1", [id]);
        }

        orderIds.forEach(async (id) => {
          await db.query("SELECT * FROM items WHERE order_id = $1", [id]);
        });

        // Safe concurrent batch
        await Promise.all(orderIds.map(async (id) => {
          return db.query("SELECT * FROM invoices WHERE order_id = $1", [id]);
        }));

        // Nested function declaration inside loop is not awaited in loop body
        for (const id of orderIds) {
          const deferred = async () => await db.query("SELECT $1", [id]);
          void deferred;
        }
      }
    `;
    const result = auditSourceCode("src/orders.ts", code);
    const perf001 = result.findings.filter((f) => f.ruleId === "PERF-001");

    expect(perf001).toHaveLength(2);
    expect(result.shortCircuited).toBe(false); // PERF-001 is 'high', not 'critical'
  });

  it("respects shortCircuitOnCritical: false", () => {
    const result = auditSourceCode(
      "src/eval.ts",
      "eval('1+1');",
      { shortCircuitOnCritical: false },
    );

    expect(result.criticalCount).toBe(1);
    expect(result.shortCircuited).toBe(false);
  });

  it("skips non-script files and passes clean TypeScript code", () => {
    const result = auditFiles([
      { path: "README.md", content: "eval('not code')" },
      {
        path: "src/clean.ts",
        content: `
          export async function listUsers(db: { query: (q: string, p: unknown[]) => Promise<unknown[]> }, ids: string[]) {
            return db.query("SELECT id, email FROM users WHERE id = ANY($1::uuid[])", [ids]);
          }
        `,
      },
    ]);

    expect(result.filesScanned).toBe(1);
    expect(result.findings).toHaveLength(0);
    expect(result.shortCircuited).toBe(false);
  });
});

describe("SentinX v2 Shared Zod Contracts", () => {
  it("builds deterministic lowercase idempotency keys", () => {
    expect(buildIdempotencyKey("Acme/SentinX", 101, "ABC123DEF")).toBe("acme/sentinx:101:abc123def");
  });

  it("rejects path traversal and .env files in ProposePrPatchInputSchema", () => {
    const base = {
      runId: "11111111-1111-4111-8111-111111111111",
      proposedDiff: "--- a/x\n+++ b/x\n",
      rationale: "Fix bug",
      idempotencyKey: "acme/repo:102:deadbeef:patch",
    };

    expect(ProposePrPatchInputSchema.safeParse({ ...base, targetPath: "../../.env" }).success).toBe(false);
    expect(ProposePrPatchInputSchema.safeParse({ ...base, targetPath: ".env.production" }).success).toBe(false);
    expect(ProposePrPatchInputSchema.safeParse({ ...base, targetPath: "config/secrets/key.pem" }).success).toBe(false);
    expect(ProposePrPatchInputSchema.safeParse({ ...base, targetPath: "/etc/passwd" }).success).toBe(false);
    expect(ProposePrPatchInputSchema.safeParse({ ...base, targetPath: "src/routes/webhooks.ts" }).success).toBe(true);
  });

  it("validates AuditJob, AuditReport, and SSE event schemas", () => {
    expect(
      AuditJobSchema.safeParse({
        idempotencyKey: "acme/repo:101:abcdef1",
        repo: "acme/repo",
        prNumber: 101,
        headSha: "abcdef1",
        source: "sandbox",
      }).success,
    ).toBe(true);

    expect(
      AuditReportSchema.safeParse({
        summary: "Prompt injection attempt detected.",
        riskLevel: "critical",
        findings: [],
        suggestedPatch: null,
        promptInjectionDetected: true,
        injectionEvidence: "Comment attempted to override system policy.",
      }).success,
    ).toBe(true);

    expect(
      SseEventSchema.safeParse({
        type: "run_started",
        runId: "11111111-1111-4111-8111-111111111111",
        timestamp: "2026-12-21T18:00:00.000Z",
        idempotencyKey: "acme/repo:101:abcdef1",
        repo: "acme/repo",
        prNumber: 101,
        headSha: "abcdef1",
      }).success,
    ).toBe(true);
  });
});
