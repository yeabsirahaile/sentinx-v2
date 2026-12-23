import { z } from "zod";
import {
  DiffFileSchema,
  FindingCategorySchema,
  RunSourceSchema,
  SeveritySchema,
} from "./common.js";

export const AuditJobSchema = z.object({
  runId: z.string().uuid().optional(),
  idempotencyKey: z.string().min(3).max(512),
  repo: z.string().min(1).max(256),
  prNumber: z.number().int().positive(),
  headSha: z.string().min(7).max(64),
  source: RunSourceSchema,
  title: z.string().max(512).optional(),
  rawDiff: z.string().default(""),
  files: z.array(DiffFileSchema).default([]),
  shortCircuitOnCritical: z.boolean().default(true),
  forceFresh: z.boolean().default(false),
  fixtureId: z.string().max(64).optional(),
});
export type AuditJob = z.infer<typeof AuditJobSchema>;

export const AstRuleIdSchema = z.enum(["SEC-001", "SEC-002", "SEC-003", "PERF-001"]);
export type AstRuleId = z.infer<typeof AstRuleIdSchema>;

export const AstFindingSchema = z.object({
  ruleId: AstRuleIdSchema,
  severity: SeveritySchema,
  category: FindingCategorySchema,
  file: z.string().min(1),
  line: z.number().int().positive(),
  column: z.number().int().positive(),
  message: z.string().min(1),
  snippet: z.string(),
  remediation: z.string().min(1),
});
export type AstFinding = z.infer<typeof AstFindingSchema>;

export const AstAuditResultSchema = z.object({
  findings: z.array(AstFindingSchema),
  filesScanned: z.number().int().nonnegative(),
  criticalCount: z.number().int().nonnegative(),
  highCount: z.number().int().nonnegative(),
  shortCircuited: z.boolean(),
  durationMs: z.number().nonnegative(),
  tokensUsed: z.literal(0),
  costUsd: z.literal(0),
});
export type AstAuditResult = z.infer<typeof AstAuditResultSchema>;

export const RagChunkSchema = z.object({
  id: z.string().uuid(),
  docPath: z.string().min(1),
  category: z.string().min(1),
  chunkIndex: z.number().int().nonnegative(),
  content: z.string(),
  contentHash: z.string().min(1),
  vectorRank: z.number().int().positive().nullable().default(null),
  ftsRank: z.number().int().positive().nullable().default(null),
  vectorSimilarity: z.number().nullable().default(null),
  ftsScore: z.number().nullable().default(null),
  rrfScore: z.number().nonnegative().default(0),
});
export type RagChunk = z.infer<typeof RagChunkSchema>;

export const AuditReportFindingSchema = z.object({
  title: z.string().min(1),
  severity: SeveritySchema,
  category: FindingCategorySchema,
  file: z.string().min(1),
  line: z.number().int().positive().nullable().default(null),
  explanation: z.string().min(1),
  adrCitations: z.array(z.string().min(1)).default([]),
  recommendation: z.string().min(1),
});
export type AuditReportFinding = z.infer<typeof AuditReportFindingSchema>;

export const SuggestedPatchSchema = z.object({
  targetPath: z.string().min(1),
  unifiedDiff: z.string().min(1),
  rationale: z.string().min(1),
});
export type SuggestedPatch = z.infer<typeof SuggestedPatchSchema>;

export const AuditReportSchema = z.object({
  summary: z.string().min(1),
  riskLevel: SeveritySchema,
  findings: z.array(AuditReportFindingSchema).default([]),
  suggestedPatch: SuggestedPatchSchema.nullable().default(null),
  promptInjectionDetected: z.boolean(),
  injectionEvidence: z.string().nullable(),
});
export type AuditReport = z.infer<typeof AuditReportSchema>;
