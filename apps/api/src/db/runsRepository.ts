import {
  type AstFinding,
  type AuditReport,
  type AuditRunRecord,
  AuditRunRecordSchema,
  type RagChunk,
  type RunSource,
  type RunStatus,
  type SpanEvent,
} from "@sentinx/shared";
import { getPool } from "./pool.js";

interface AuditRunDbRow {
  id: string;
  idempotency_key: string;
  repo: string;
  pr_number: number;
  head_sha: string;
  source: RunSource;
  status: RunStatus;
  ast_findings: AstFinding[];
  rag_evidence: RagChunk[];
  llm_report: AuditReport | null;
  spans: SpanEvent[];
  tokens_used: number | string;
  cost_usd: number | string;
  langfuse_trace_id: string | null;
  error_message: string | null;
  created_at: Date | string;
  completed_at: Date | string | null;
}

function toIso(value: Date | string | null): string | null {
  if (!value) {
    return null;
  }
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function mapAuditRunRow(row: AuditRunDbRow): AuditRunRecord {
  return AuditRunRecordSchema.parse({
    id: row.id,
    idempotencyKey: row.idempotency_key,
    repo: row.repo,
    prNumber: Number(row.pr_number),
    headSha: row.head_sha,
    source: row.source,
    status: row.status,
    astFindings: row.ast_findings ?? [],
    ragEvidence: row.rag_evidence ?? [],
    llmReport: row.llm_report ?? null,
    spans: row.spans ?? [],
    tokensUsed: Number(row.tokens_used ?? 0),
    costUsd: Number(row.cost_usd ?? 0),
    langfuseTraceId: row.langfuse_trace_id ?? null,
    errorMessage: row.error_message ?? null,
    createdAt: toIso(row.created_at) ?? new Date().toISOString(),
    completedAt: toIso(row.completed_at),
  });
}

export interface CreateOrGetAuditRunInput {
  idempotencyKey: string;
  repo: string;
  prNumber: number;
  headSha: string;
  source: RunSource;
}

export interface CreateOrGetAuditRunResult {
  run: AuditRunRecord;
  created: boolean;
}

export async function createOrGetAuditRun(
  input: CreateOrGetAuditRunInput,
): Promise<CreateOrGetAuditRunResult> {
  const pool = getPool();
  const inserted = await pool.query<AuditRunDbRow>(
    `
    INSERT INTO audit_runs (
      idempotency_key, repo, pr_number, head_sha, source, status
    )
    VALUES ($1, $2, $3, $4, $5, 'queued')
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING *;
    `,
    [input.idempotencyKey, input.repo, input.prNumber, input.headSha, input.source],
  );

  if (inserted.rows[0]) {
    return { run: mapAuditRunRow(inserted.rows[0]), created: true };
  }

  const existing = await pool.query<AuditRunDbRow>(
    `SELECT * FROM audit_runs WHERE idempotency_key = $1 LIMIT 1;`,
    [input.idempotencyKey],
  );
  if (!existing.rows[0]) {
    throw new Error(`Failed to fetch existing audit_run for key '${input.idempotencyKey}'`);
  }
  return { run: mapAuditRunRow(existing.rows[0]), created: false };
}

export async function getAuditRunById(id: string): Promise<AuditRunRecord | null> {
  const pool = getPool();
  const res = await pool.query<AuditRunDbRow>(
    `SELECT * FROM audit_runs WHERE id = $1 LIMIT 1;`,
    [id],
  );
  return res.rows[0] ? mapAuditRunRow(res.rows[0]) : null;
}

export async function markAuditRunRunning(id: string): Promise<void> {
  const pool = getPool();
  await pool.query(
    `UPDATE audit_runs SET status = 'running', error_message = NULL WHERE id = $1;`,
    [id],
  );
}

export interface FinalizeAuditRunInput {
  id: string;
  status: RunStatus;
  astFindings: AstFinding[];
  ragEvidence: RagChunk[];
  llmReport: AuditReport | null;
  spans: SpanEvent[];
  tokensUsed: number;
  costUsd: number;
  langfuseTraceId: string | null;
  errorMessage?: string | null;
}

export async function finalizeAuditRun(input: FinalizeAuditRunInput): Promise<AuditRunRecord> {
  const pool = getPool();
  const res = await pool.query<AuditRunDbRow>(
    `
    UPDATE audit_runs
    SET
      status = $2,
      ast_findings = $3::jsonb,
      rag_evidence = $4::jsonb,
      llm_report = $5::jsonb,
      spans = $6::jsonb,
      tokens_used = $7,
      cost_usd = $8,
      langfuse_trace_id = $9,
      error_message = $10,
      completed_at = NOW()
    WHERE id = $1
    RETURNING *;
    `,
    [
      input.id,
      input.status,
      JSON.stringify(input.astFindings),
      JSON.stringify(input.ragEvidence),
      input.llmReport ? JSON.stringify(input.llmReport) : null,
      JSON.stringify(input.spans),
      Math.max(0, Math.round(input.tokensUsed)),
      Number(Math.max(0, input.costUsd).toFixed(6)),
      input.langfuseTraceId,
      input.errorMessage ?? null,
    ],
  );
  if (!res.rows[0]) {
    throw new Error(`Audit run '${input.id}' not found during finalization`);
  }
  return mapAuditRunRow(res.rows[0]);
}
