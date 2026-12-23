import { z } from "zod";
import { AstFindingSchema, AuditReportSchema, RagChunkSchema } from "./audit.js";
import { RunSourceSchema, RunStatusSchema, SpanEventSchema } from "./common.js";

export const AuditRunRecordSchema = z.object({
  id: z.string().uuid(),
  idempotencyKey: z.string().min(1),
  repo: z.string().min(1),
  prNumber: z.number().int().positive(),
  headSha: z.string().min(1),
  source: RunSourceSchema,
  status: RunStatusSchema,
  astFindings: z.array(AstFindingSchema).default([]),
  ragEvidence: z.array(RagChunkSchema).default([]),
  llmReport: AuditReportSchema.nullable().default(null),
  spans: z.array(SpanEventSchema).default([]),
  tokensUsed: z.number().int().nonnegative().default(0),
  costUsd: z.number().nonnegative().default(0),
  langfuseTraceId: z.string().nullable().default(null),
  errorMessage: z.string().nullable().default(null),
  createdAt: z.string().datetime(),
  completedAt: z.string().datetime().nullable().default(null),
});
export type AuditRunRecord = z.infer<typeof AuditRunRecordSchema>;
