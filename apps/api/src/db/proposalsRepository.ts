import {
  type McpProposal,
  McpProposalSchema,
  type McpProposalStatus,
  type McpToolName,
  type RunSource,
} from "@sentinx/shared";
import { getPool } from "./pool.js";

export interface McpProposalDbRow {
  id: string;
  run_id: string;
  tool_name: McpToolName;
  target_path: string;
  proposed_diff: string;
  arguments_json: Record<string, unknown>;
  idempotency_key: string;
  status: McpProposalStatus;
  decided_by: string | null;
  decided_at: Date | string | null;
  created_at: Date | string;
}

export interface McpProposalWithRunSource extends McpProposal {
  runSource: RunSource | null;
  repo: string | null;
  prNumber: number | null;
}

interface McpProposalJoinedRow extends McpProposalDbRow {
  run_source: RunSource | null;
  repo: string | null;
  pr_number: number | null;
}

function toIso(value: Date | string | null): string | null {
  if (!value) {
    return null;
  }
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function mapProposalRow(row: McpProposalDbRow): McpProposal {
  return McpProposalSchema.parse({
    id: row.id,
    runId: row.run_id,
    toolName: row.tool_name,
    targetPath: row.target_path,
    proposedDiff: row.proposed_diff ?? "",
    argumentsJson: row.arguments_json ?? {},
    idempotencyKey: row.idempotency_key,
    status: row.status,
    decidedBy: row.decided_by ?? null,
    decidedAt: toIso(row.decided_at),
    createdAt: toIso(row.created_at) ?? new Date().toISOString(),
  });
}

export interface InsertProposalInput {
  runId: string;
  toolName: McpToolName;
  targetPath: string;
  proposedDiff: string;
  argumentsJson: Record<string, unknown>;
  idempotencyKey: string;
  status: McpProposalStatus;
}

export async function insertProposalIdempotent(
  input: InsertProposalInput,
): Promise<{ proposal: McpProposal; created: boolean }> {
  const pool = getPool();
  const inserted = await pool.query<McpProposalDbRow>(
    `
    INSERT INTO mcp_proposals (
      run_id,
      tool_name,
      target_path,
      proposed_diff,
      arguments_json,
      idempotency_key,
      status
    )
    VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING *;
    `,
    [
      input.runId,
      input.toolName,
      input.targetPath,
      input.proposedDiff,
      JSON.stringify(input.argumentsJson),
      input.idempotencyKey,
      input.status,
    ],
  );

  if (inserted.rows[0]) {
    return { proposal: mapProposalRow(inserted.rows[0]), created: true };
  }

  const existing = await pool.query<McpProposalDbRow>(
    `SELECT * FROM mcp_proposals WHERE idempotency_key = $1 LIMIT 1;`,
    [input.idempotencyKey],
  );
  if (!existing.rows[0]) {
    throw new Error(
      `Failed to fetch existing mcp_proposal for idempotency_key '${input.idempotencyKey}'`,
    );
  }
  return { proposal: mapProposalRow(existing.rows[0]), created: false };
}

export async function getProposalWithRunById(
  id: string,
): Promise<McpProposalWithRunSource | null> {
  const pool = getPool();
  const res = await pool.query<McpProposalJoinedRow>(
    `
    SELECT
      p.*,
      r.source AS run_source,
      r.repo,
      r.pr_number
    FROM mcp_proposals p
    LEFT JOIN audit_runs r ON r.id = p.run_id
    WHERE p.id = $1
    LIMIT 1;
    `,
    [id],
  );

  const row = res.rows[0];
  if (!row) {
    return null;
  }

  return {
    ...mapProposalRow(row),
    runSource: row.run_source ?? null,
    repo: row.repo ?? null,
    prNumber: row.pr_number !== null ? Number(row.pr_number) : null,
  };
}

export async function listProposals(options: {
  status?: McpProposalStatus;
  limit?: number;
} = {}): Promise<McpProposalWithRunSource[]> {
  const pool = getPool();
  const limit = Math.max(1, Math.min(200, options.limit ?? 50));

  const res = options.status
    ? await pool.query<McpProposalJoinedRow>(
        `
        SELECT
          p.*,
          r.source AS run_source,
          r.repo,
          r.pr_number
        FROM mcp_proposals p
        LEFT JOIN audit_runs r ON r.id = p.run_id
        WHERE p.status = $1
        ORDER BY p.created_at DESC
        LIMIT $2;
        `,
        [options.status, limit],
      )
    : await pool.query<McpProposalJoinedRow>(
        `
        SELECT
          p.*,
          r.source AS run_source,
          r.repo,
          r.pr_number
        FROM mcp_proposals p
        LEFT JOIN audit_runs r ON r.id = p.run_id
        ORDER BY p.created_at DESC
        LIMIT $1;
        `,
        [limit],
      );

  return res.rows.map((row) => ({
    ...mapProposalRow(row),
    runSource: row.run_source ?? null,
    repo: row.repo ?? null,
    prNumber: row.pr_number !== null ? Number(row.pr_number) : null,
  }));
}

/**
 * Atomic SQL state transition guard: ONLY rows currently in 'pending' status
 * may transition to 'approved' or 'rejected'. blocked_injection and already-decided
 * proposals can never be overwritten or race-flipped.
 */
export async function decideProposalAtomic(params: {
  proposalId: string;
  decision: "approved" | "rejected";
  decidedBy: string;
}): Promise<McpProposal | null> {
  const pool = getPool();
  const res = await pool.query<McpProposalDbRow>(
    `
    UPDATE mcp_proposals
    SET status = $2, decided_by = $3, decided_at = NOW()
    WHERE id = $1 AND status = 'pending'
    RETURNING *;
    `,
    [params.proposalId, params.decision, params.decidedBy],
  );
  return res.rows[0] ? mapProposalRow(res.rows[0]) : null;
}
