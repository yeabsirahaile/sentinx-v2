import { z } from "zod";

export const SeveritySchema = z.enum(["info", "low", "medium", "high", "critical"]);
export type Severity = z.infer<typeof SeveritySchema>;

export const FindingCategorySchema = z.enum([
  "security",
  "performance",
  "architecture",
  "reliability",
  "governance",
]);
export type FindingCategory = z.infer<typeof FindingCategorySchema>;

export const RunSourceSchema = z.enum(["webhook", "sandbox", "extension", "cli"]);
export type RunSource = z.infer<typeof RunSourceSchema>;

export const RunStatusSchema = z.enum([
  "queued",
  "running",
  "short_circuited",
  "awaiting_approval",
  "blocked",
  "completed",
  "failed",
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const StageNameSchema = z.enum([
  "queue_dequeue",
  "ast_scan",
  "rag_retrieval",
  "llm_audit",
  "mcp_gate",
]);
export type StageName = z.infer<typeof StageNameSchema>;

export const SpanStatusSchema = z.enum(["ok", "short_circuited", "blocked", "error"]);
export type SpanStatus = z.infer<typeof SpanStatusSchema>;

export const SpanEventSchema = z.object({
  stage: StageNameSchema,
  status: SpanStatusSchema,
  startedAt: z.string().datetime(),
  endedAt: z.string().datetime(),
  durationMs: z.number().nonnegative(),
  metadata: z.record(z.unknown()).optional(),
});
export type SpanEvent = z.infer<typeof SpanEventSchema>;

export const DiffFileSchema = z.object({
  path: z.string().min(1).max(512),
  content: z.string(),
  previousPath: z.string().min(1).max(512).optional(),
  language: z.string().min(1).max(64).optional(),
});
export type DiffFile = z.infer<typeof DiffFileSchema>;

export function buildIdempotencyKey(repo: string, prNumber: number, headSha: string): string {
  const normalizedRepo = repo.trim().toLowerCase();
  const normalizedSha = headSha.trim().toLowerCase();
  return `${normalizedRepo}:${prNumber}:${normalizedSha}`;
}
