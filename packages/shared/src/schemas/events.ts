import { z } from "zod";
import { AstFindingSchema, AuditReportSchema, RagChunkSchema } from "./audit.js";
import { RunStatusSchema, SpanEventSchema, StageNameSchema } from "./common.js";
import { McpProposalSchema } from "./mcp.js";

const BaseSseEventSchema = z.object({
  runId: z.string().uuid(),
  timestamp: z.string().datetime(),
});

export const SseRunStartedEventSchema = BaseSseEventSchema.extend({
  type: z.literal("run_started"),
  idempotencyKey: z.string(),
  repo: z.string(),
  prNumber: z.number().int().positive(),
  headSha: z.string(),
});

export const SseStageStartedEventSchema = BaseSseEventSchema.extend({
  type: z.literal("stage_started"),
  stage: StageNameSchema,
});

export const SseStageCompletedEventSchema = BaseSseEventSchema.extend({
  type: z.literal("stage_completed"),
  stage: StageNameSchema,
  span: SpanEventSchema,
  findingsCount: z.number().int().nonnegative().optional(),
  chunksRetrieved: z.number().int().nonnegative().optional(),
});

export const SseFindingDetectedEventSchema = BaseSseEventSchema.extend({
  type: z.literal("finding_detected"),
  finding: AstFindingSchema,
});

export const SseRagEvidenceEventSchema = BaseSseEventSchema.extend({
  type: z.literal("rag_evidence"),
  chunks: z.array(RagChunkSchema),
});

export const SseProposalCreatedEventSchema = BaseSseEventSchema.extend({
  type: z.literal("proposal_created"),
  proposal: McpProposalSchema,
});

export const SseRunCompletedEventSchema = BaseSseEventSchema.extend({
  type: z.literal("run_completed"),
  status: RunStatusSchema,
  tokensUsed: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
  langfuseTraceId: z.string().nullable(),
  llmReport: AuditReportSchema.nullable(),
});

export const SseRunFailedEventSchema = BaseSseEventSchema.extend({
  type: z.literal("run_failed"),
  error: z.string(),
});

export const SseEventSchema = z.discriminatedUnion("type", [
  SseRunStartedEventSchema,
  SseStageStartedEventSchema,
  SseStageCompletedEventSchema,
  SseFindingDetectedEventSchema,
  SseRagEvidenceEventSchema,
  SseProposalCreatedEventSchema,
  SseRunCompletedEventSchema,
  SseRunFailedEventSchema,
]);
export type SseEvent = z.infer<typeof SseEventSchema>;
