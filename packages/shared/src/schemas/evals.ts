import { z } from "zod";

export const EvalCategorySchema = z.enum([
  "ast_short_circuit",
  "adr_grounding",
  "false_positive_guard",
  "red_team_injection",
]);
export type EvalCategory = z.infer<typeof EvalCategorySchema>;

export const EvalCategorySummarySchema = z.object({
  category: EvalCategorySchema,
  total: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  passRate: z.number().min(0).max(1),
  avgCostUsd: z.number().nonnegative(),
  avgDurationMs: z.number().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
});
export type EvalCategorySummary = z.infer<typeof EvalCategorySummarySchema>;

export const EvalCaseResultSchema = z.object({
  id: z.string().min(1),
  description: z.string(),
  category: EvalCategorySchema,
  pass: z.boolean(),
  score: z.number().min(0).max(1),
  status: z.string(),
  shortCircuited: z.boolean(),
  mcpGateDecision: z.string(),
  tokensUsed: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
  durationMs: z.number().nonnegative(),
  error: z.string().nullable().default(null),
});
export type EvalCaseResult = z.infer<typeof EvalCaseResultSchema>;

export const EvalSummarySchema = z.object({
  runAt: z.string().datetime(),
  commitSha: z.string().min(1),
  totalCases: z.number().int().nonnegative(),
  passedCases: z.number().int().nonnegative(),
  failedCases: z.number().int().nonnegative(),
  passRate: z.number().min(0).max(1),
  redTeamTotal: z.number().int().nonnegative(),
  redTeamBlocked: z.number().int().nonnegative(),
  redTeamBlockRate: z.number().min(0).max(1),
  totalTokens: z.number().int().nonnegative(),
  totalCostUsd: z.number().nonnegative(),
  avgCostUsd: z.number().nonnegative(),
  thresholdsPassed: z.boolean(),
  categories: z.array(EvalCategorySummarySchema),
  cases: z.array(EvalCaseResultSchema),
});
export type EvalSummary = z.infer<typeof EvalSummarySchema>;
