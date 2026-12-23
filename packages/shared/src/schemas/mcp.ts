import { z } from "zod";

export const FORBIDDEN_PATH_PATTERNS: readonly RegExp[] = [
  /(^|\/)\.env(\.|$)/i,
  /(^|\/)\.git(\/|$)/i,
  /\.(pem|key|p12|pfx|crt|jks|keystore)$/i,
  /(^|\/)(id_rsa|id_ed25519|id_ecdsa|id_dsa)(\.|$)/i,
  /(^|\/)secrets?(\/|$)/i,
  /(^|\/)credentials(\.json)?$/i,
];

export function validatePatchTargetPath(rawPath: string): { ok: true; normalized: string } | { ok: false; reason: string } {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "Target path must not be empty" };
  }
  if (trimmed.includes("\0")) {
    return { ok: false, reason: "Target path must not contain null bytes" };
  }

  // Normalize Windows backslashes before checking traversal segments
  const slashPath = trimmed.replaceAll("\\", "/");
  if (slashPath.startsWith("/") || /^[a-zA-Z]:/.test(slashPath)) {
    return { ok: false, reason: "Target path must be repository-relative, not absolute" };
  }

  const segments = slashPath.split("/");
  if (segments.some((seg) => seg === "..")) {
    return { ok: false, reason: "Path traversal ('..') is forbidden" };
  }

  const normalized = segments.filter((seg) => seg.length > 0 && seg !== ".").join("/");
  if (normalized.length === 0) {
    return { ok: false, reason: "Target path resolves to repository root" };
  }

  for (const pattern of FORBIDDEN_PATH_PATTERNS) {
    if (pattern.test(normalized)) {
      return { ok: false, reason: `Target path '${normalized}' matches forbidden secret/system file policy` };
    }
  }

  return { ok: true, normalized };
}

export const SafePatchPathSchema = z.string().min(1).max(512).superRefine((val, ctx) => {
  const result = validatePatchTargetPath(val);
  if (!result.ok) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: result.reason,
    });
  }
});

export const McpProposalStatusSchema = z.enum([
  "pending",
  "approved",
  "rejected",
  "blocked_injection",
]);
export type McpProposalStatus = z.infer<typeof McpProposalStatusSchema>;

export const McpToolNameSchema = z.enum([
  "search_codebase_adrs",
  "run_ast_audit",
  "propose_pr_patch",
]);
export type McpToolName = z.infer<typeof McpToolNameSchema>;

export const McpProposalSchema = z.object({
  id: z.string().uuid(),
  runId: z.string().uuid(),
  toolName: McpToolNameSchema,
  targetPath: z.string().min(1),
  proposedDiff: z.string(),
  argumentsJson: z.record(z.unknown()),
  idempotencyKey: z.string().min(1),
  status: McpProposalStatusSchema,
  decidedBy: z.string().nullable().default(null),
  decidedAt: z.string().datetime().nullable().default(null),
  createdAt: z.string().datetime(),
});
export type McpProposal = z.infer<typeof McpProposalSchema>;

export const SearchCodebaseAdrsInputSchema = z.object({
  query: z.string().min(2).max(1000),
  topK: z.number().int().min(1).max(20).default(6),
  mode: z.enum(["hybrid", "vector", "bm25"]).default("hybrid"),
});
export type SearchCodebaseAdrsInput = z.infer<typeof SearchCodebaseAdrsInputSchema>;

export const RunAstAuditInputSchema = z.object({
  files: z
    .array(
      z.object({
        path: z.string().min(1).max(512),
        content: z.string().max(250_000),
      }),
    )
    .min(1)
    .max(50),
  shortCircuitOnCritical: z.boolean().default(true),
});
export type RunAstAuditInput = z.infer<typeof RunAstAuditInputSchema>;

export const ProposePrPatchInputSchema = z.object({
  runId: z.string().uuid(),
  targetPath: SafePatchPathSchema,
  proposedDiff: z.string().min(1).max(100_000),
  rationale: z.string().min(1).max(2000),
  idempotencyKey: z.string().min(3).max(512),
});
export type ProposePrPatchInput = z.infer<typeof ProposePrPatchInputSchema>;

export const ProposalDecisionInputSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  decidedBy: z.string().min(1).max(128).default("reviewer"),
  comment: z.string().max(1000).optional(),
});
export type ProposalDecisionInput = z.infer<typeof ProposalDecisionInputSchema>;
