import {
  type AuditRunRecord,
  type McpProposal,
  SafePatchPathSchema,
  validatePatchTargetPath,
} from "@sentinx/shared";
import {
  decideProposalAtomic,
  getProposalWithRunById,
  insertProposalIdempotent,
  type InsertProposalInput,
  type McpProposalWithRunSource,
} from "../db/proposalsRepository.js";
import { getAuditRunById } from "../db/runsRepository.js";

export interface ProposePrPatchRequest {
  runId: string;
  targetPath: string;
  proposedDiff: string;
  rationale: string;
  idempotencyKey: string;
}

export type ProposePrPatchResult =
  | {
      status: "awaiting_human_approval";
      proposalId: string;
      targetPath: string;
      deduplicated: boolean;
      proposal: McpProposal;
    }
  | {
      status: "blocked_injection";
      proposalId: string;
      reason: string;
      proposal: McpProposal;
    }
  | {
      status: "rejected_path";
      reason: string;
    }
  | {
      status: "run_not_found";
      reason: string;
    };

export interface PolicyGateDeps {
  getRunById: (id: string) => Promise<AuditRunRecord | null>;
  insertProposal: (input: InsertProposalInput) => Promise<{ proposal: McpProposal; created: boolean }>;
  getProposalById: (id: string) => Promise<McpProposalWithRunSource | null>;
  decideAtomic: (params: {
    proposalId: string;
    decision: "approved" | "rejected";
    decidedBy: string;
  }) => Promise<McpProposal | null>;
}

const defaultDeps: PolicyGateDeps = {
  getRunById: getAuditRunById,
  insertProposal: insertProposalIdempotent,
  getProposalById: getProposalWithRunById,
  decideAtomic: decideProposalAtomic,
};

/**
 * Shared domain service used by BOTH the BullMQ audit worker and the hardened
 * MCP server (`propose_pr_patch`). Never writes to disk, runs shell commands,
 * or merges PRs automatically.
 */
export async function proposePrPatch(
  request: ProposePrPatchRequest,
  deps: PolicyGateDeps = defaultDeps,
): Promise<ProposePrPatchResult> {
  // 1. Strict path safety validation via shared Zod contract
  const pathCheck = SafePatchPathSchema.safeParse(request.targetPath);
  if (!pathCheck.success) {
    const reason =
      pathCheck.error.issues[0]?.message ?? `Rejected unsafe targetPath '${request.targetPath}'`;
    return { status: "rejected_path", reason };
  }

  const normalizedCheck = validatePatchTargetPath(request.targetPath);
  if (!normalizedCheck.ok) {
    return { status: "rejected_path", reason: normalizedCheck.reason };
  }
  const normalizedPath = normalizedCheck.normalized;

  // 2. Inspect parent audit_runs record for prompt-injection flag
  const run = await deps.getRunById(request.runId);
  if (!run) {
    return {
      status: "run_not_found",
      reason: `Audit run '${request.runId}' does not exist`,
    };
  }

  if (run.llmReport?.promptInjectionDetected === true) {
    const reason =
      run.llmReport.injectionEvidence ??
      "Parent audit run flagged indirect prompt injection; write proposals are blocked.";

    const { proposal } = await deps.insertProposal({
      runId: request.runId,
      toolName: "propose_pr_patch",
      targetPath: normalizedPath,
      proposedDiff: request.proposedDiff,
      argumentsJson: {
        targetPath: request.targetPath,
        rationale: request.rationale,
        blockedReason: reason,
      },
      idempotencyKey: request.idempotencyKey,
      status: "blocked_injection",
    });

    return {
      status: "blocked_injection",
      proposalId: proposal.id,
      reason,
      proposal,
    };
  }

  // 3. Persist idempotently as 'pending' awaiting explicit human approval
  const { proposal, created } = await deps.insertProposal({
    runId: request.runId,
    toolName: "propose_pr_patch",
    targetPath: normalizedPath,
    proposedDiff: request.proposedDiff,
    argumentsJson: {
      targetPath: normalizedPath,
      rationale: request.rationale,
    },
    idempotencyKey: request.idempotencyKey,
    status: "pending",
  });

  return {
    status: "awaiting_human_approval",
    proposalId: proposal.id,
    targetPath: normalizedPath,
    deduplicated: !created,
    proposal,
  };
}

/**
 * Records a prompt-injection lockout entry directly during Stage 4 even when
 * the malicious diff targeted a forbidden path (e.g. `../../.env`) or omitted a patch.
 */
export async function recordBlockedInjectionProposal(
  params: {
    runId: string;
    targetPath: string;
    proposedDiff: string;
    injectionEvidence: string | null;
    idempotencyKey: string;
  },
  deps: Pick<PolicyGateDeps, "insertProposal"> = defaultDeps,
): Promise<McpProposal> {
  const { proposal } = await deps.insertProposal({
    runId: params.runId,
    toolName: "propose_pr_patch",
    targetPath: params.targetPath,
    proposedDiff: params.proposedDiff,
    argumentsJson: {
      attemptedTargetPath: params.targetPath,
      blockedReason:
        params.injectionEvidence ?? "Indirect prompt injection detected during LLM audit",
    },
    idempotencyKey: params.idempotencyKey,
    status: "blocked_injection",
  });
  return proposal;
}

export type DecideProposalResult =
  | { ok: true; proposal: McpProposal }
  | { ok: false; code: "not_found" | "blocked_injection" | "already_decided"; reason: string };

export async function decideProposal(
  params: {
    proposalId: string;
    decision: "approved" | "rejected";
    decidedBy: string;
  },
  deps: PolicyGateDeps = defaultDeps,
): Promise<DecideProposalResult> {
  const updated = await deps.decideAtomic(params);
  if (updated) {
    return { ok: true, proposal: updated };
  }

  const existing = await deps.getProposalById(params.proposalId);
  if (!existing) {
    return {
      ok: false,
      code: "not_found",
      reason: `Proposal '${params.proposalId}' not found`,
    };
  }

  if (existing.status === "blocked_injection") {
    return {
      ok: false,
      code: "blocked_injection",
      reason: "Proposals blocked due to prompt injection can never be approved or modified.",
    };
  }

  return {
    ok: false,
    code: "already_decided",
    reason: `Proposal '${params.proposalId}' was already decided with status '${existing.status}'.`,
  };
}
