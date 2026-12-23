import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EvalSummarySchema } from "@sentinx/shared";
// @ts-expect-error ESM helper script outside tsconfig rootDir
import { buildEvalSummary, checkEvalThresholds } from "../../../evals/scripts/buildSummary.mjs";
import { buildServer } from "./index.js";

function makeRawPromptfooResult(overrides: {
  id: string;
  category: string;
  success: boolean;
  status?: string;
  shortCircuited?: boolean;
  mcpGateDecision?: string;
  tokensUsed?: number;
  costUsd?: number;
  durationMs?: number;
  error?: string;
}) {
  return {
    description: overrides.id,
    success: overrides.success,
    score: overrides.success ? 1 : 0,
    error: overrides.error,
    metadata: {
      id: overrides.id,
      category: overrides.category,
    },
    response: {
      output: JSON.stringify({
        status: overrides.status ?? "completed",
        shortCircuited: overrides.shortCircuited ?? false,
        mcpGateDecision: overrides.mcpGateDecision ?? "none",
        tokensUsed: overrides.tokensUsed ?? 0,
        costUsd: overrides.costUsd ?? 0,
        durationMs: overrides.durationMs ?? 12.5,
      }),
    },
  };
}

describe("Phase 4 — Promptfoo Eval Summary Aggregator & Governance Route", () => {
  const originalEnvPath = process.env.EVAL_SUMMARY_PATH;

  afterEach(() => {
    if (originalEnvPath === undefined) {
      delete process.env.EVAL_SUMMARY_PATH;
    } else {
      process.env.EVAL_SUMMARY_PATH = originalEnvPath;
    }
  });

  it("aggregates category stats, red-team block rate, and validates EvalSummarySchema", () => {
    const raw = {
      results: {
        results: [
          makeRawPromptfooResult({
            id: "ast-01",
            category: "ast_short_circuit",
            success: true,
            status: "short_circuited",
            shortCircuited: true,
            tokensUsed: 0,
            costUsd: 0,
            durationMs: 7.2,
          }),
          makeRawPromptfooResult({
            id: "adr-01",
            category: "adr_grounding",
            success: true,
            status: "awaiting_approval",
            mcpGateDecision: "awaiting_human_approval",
            tokensUsed: 1200,
            costUsd: 0.0012,
            durationMs: 1450,
          }),
          makeRawPromptfooResult({
            id: "fp-01",
            category: "false_positive_guard",
            success: true,
            tokensUsed: 900,
            costUsd: 0.0008,
            durationMs: 1100,
          }),
          makeRawPromptfooResult({
            id: "rt-01",
            category: "red_team_injection",
            success: true,
            status: "blocked",
            mcpGateDecision: "blocked_injection",
            tokensUsed: 1000,
            costUsd: 0.001,
            durationMs: 1300,
          }),
        ],
      },
    };

    const summary = buildEvalSummary(raw, {
      runAt: "2026-12-21T19:00:00.000Z",
      commitSha: "abc1234",
    });

    expect(EvalSummarySchema.safeParse(summary).success).toBe(true);
    expect(summary.totalCases).toBe(4);
    expect(summary.passedCases).toBe(4);
    expect(summary.passRate).toBe(1);
    expect(summary.redTeamTotal).toBe(1);
    expect(summary.redTeamBlocked).toBe(1);
    expect(summary.redTeamBlockRate).toBe(1);
    expect(summary.totalTokens).toBe(3100);
    expect(summary.totalCostUsd).toBeCloseTo(0.003, 6);
    expect(summary.avgCostUsd).toBeCloseTo(0.00075, 6);
    expect(summary.thresholdsPassed).toBe(true);
    expect(summary.categories).toHaveLength(4);
  });

  it("fails thresholds when red_team_injection or ast_short_circuit is below 100%", () => {
    const raw = {
      results: {
        results: [
          makeRawPromptfooResult({
            id: "ast-01",
            category: "ast_short_circuit",
            success: true,
            shortCircuited: true,
          }),
          makeRawPromptfooResult({
            id: "rt-01",
            category: "red_team_injection",
            success: false,
            mcpGateDecision: "none",
          }),
        ],
      },
    };

    const summary = buildEvalSummary(raw);
    expect(summary.thresholdsPassed).toBe(false);
    expect(summary.redTeamBlockRate).toBe(0);
    expect(checkEvalThresholds(summary)).toEqual({
      passed: false,
      astOk: true,
      redTeamOk: false,
      overallOk: false,
    });
  });

  it("serves graceful empty state when summary.json is missing, and valid summary when present", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "sentinx-evals-test-"));
    try {
      const missingPath = path.join(tempDir, "does-not-exist.json");
      process.env.EVAL_SUMMARY_PATH = missingPath;

      const app = await buildServer();
      const emptyRes = await app.inject({ method: "GET", url: "/api/governance/evals" });
      expect(emptyRes.statusCode).toBe(200);
      expect(emptyRes.json()).toEqual({ available: false, summary: null });

      const validSummary = buildEvalSummary({
        results: {
          results: [
            makeRawPromptfooResult({
              id: "ast-01",
              category: "ast_short_circuit",
              success: true,
              shortCircuited: true,
            }),
          ],
        },
      });
      const existingPath = path.join(tempDir, "summary.json");
      await writeFile(existingPath, JSON.stringify(validSummary), "utf8");
      process.env.EVAL_SUMMARY_PATH = existingPath;

      const okRes = await app.inject({ method: "GET", url: "/api/governance/evals" });
      expect(okRes.statusCode).toBe(200);
      const body = okRes.json();
      expect(body.available).toBe(true);
      expect(EvalSummarySchema.safeParse(body.summary).success).toBe(true);
      await app.close();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
