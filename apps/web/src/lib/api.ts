import type {
  AuditRunRecord,
  DiffFile,
  EvalSummary,
  McpProposal,
  McpProposalStatus,
  RagChunk,
  RunSource,
} from "@sentinx/shared";

export const API_BASE_URL = (
  process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001"
).replace(/\/+$/, "");

export const LANGFUSE_BASE_URL = (
  process.env.NEXT_PUBLIC_LANGFUSE_URL ?? "https://cloud.langfuse.com"
).replace(/\/+$/, "");

let cachedLangfuseProjectId: string | null =
  process.env.NEXT_PUBLIC_LANGFUSE_PROJECT_ID?.trim() || null;

export async function resolveLangfuseProjectId(): Promise<string | null> {
  if (cachedLangfuseProjectId) {
    return cachedLangfuseProjectId;
  }
  try {
    const health = await apiFetch<{ langfuseProjectId?: string | null }>("/health");
    if (health.langfuseProjectId) {
      cachedLangfuseProjectId = health.langfuseProjectId;
      return cachedLangfuseProjectId;
    }
  } catch {
    // Ignore transient health lookup failure
  }
  return null;
}

export function getLangfuseTraceUrl(traceId: string, projectId?: string | null): string {
  const effectiveProjectId = projectId ?? cachedLangfuseProjectId;
  if (effectiveProjectId) {
    return `${LANGFUSE_BASE_URL}/project/${encodeURIComponent(effectiveProjectId)}/traces/${encodeURIComponent(traceId)}`;
  }
  return `${LANGFUSE_BASE_URL}/trace/${encodeURIComponent(traceId)}`;
}

export interface SandboxFixture {
  id: "pr-101" | "pr-102" | "pr-103";
  repo: string;
  prNumber: number;
  headSha: string;
  title: string;
  description: string;
  expectedOutcome: "short_circuited" | "awaiting_approval" | "blocked";
  files: DiffFile[];
  rawDiff: string;
}

export interface ProposalWithSource extends McpProposal {
  runSource: RunSource | null;
  repo: string | null;
  prNumber: number | null;
}

export interface KnowledgeDocument {
  docPath: string;
  category: string;
  chunkCount: number;
  latestHash: string;
  updatedAt: string;
}

export interface KnowledgeSearchResponse {
  mode: "hybrid" | "vector" | "bm25";
  query: string;
  latencyMs: number;
  results: RagChunk[];
}

export interface EvalSummaryResponse {
  available: boolean;
  summary: EvalSummary | null;
}

export interface ReindexResponse {
  filesProcessed: number;
  inserted: number;
  updated: number;
  skipped: number;
  deleted: number;
  totalChunks: number;
}

export interface RequestOptions extends RequestInit {
  onSlow?: (slow: boolean) => void;
  slowThresholdMs?: number;
}

async function apiFetch<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { onSlow, slowThresholdMs = 3000, headers, ...init } = options;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let markedSlow = false;

  if (onSlow) {
    timer = setTimeout(() => {
      markedSlow = true;
      onSlow(true);
    }, slowThresholdMs);
  }

  try {
    const res = await fetch(`${API_BASE_URL}${path}`, {
      ...init,
      headers: {
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(headers ?? {}),
      },
      cache: "no-store",
    });

    if (!res.ok) {
      let message = `Request failed (${res.status})`;
      try {
        const errBody = (await res.json()) as { error?: string };
        if (errBody.error) {
          message = errBody.error;
        }
      } catch {
        // Ignore non-JSON error body
      }
      throw new Error(message);
    }

    return (await res.json()) as T;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    if (markedSlow && onSlow) {
      onSlow(false);
    }
  }
}

export function getRunStreamUrl(runId: string): string {
  return `${API_BASE_URL}/api/runs/${encodeURIComponent(runId)}/stream`;
}

export async function fetchSandboxFixtures(onSlow?: (slow: boolean) => void): Promise<SandboxFixture[]> {
  const data = await apiFetch<{ fixtures: SandboxFixture[] }>("/api/sandbox/fixtures", { onSlow });
  return data.fixtures;
}

export async function runSandboxFixture(
  fixtureId: "pr-101" | "pr-102" | "pr-103",
  force: boolean,
  onSlow?: (slow: boolean) => void,
): Promise<{
  runId: string;
  fixtureId: string;
  idempotencyKey: string;
  status: string;
  deduplicated: boolean;
}> {
  return apiFetch("/api/sandbox/run", {
    method: "POST",
    body: JSON.stringify({ fixtureId, force }),
    onSlow,
  });
}

export async function fetchRunById(
  runId: string,
  onSlow?: (slow: boolean) => void,
): Promise<AuditRunRecord> {
  return apiFetch<AuditRunRecord>(`/api/runs/${encodeURIComponent(runId)}`, { onSlow });
}

export async function fetchProposals(
  status?: McpProposalStatus,
  onSlow?: (slow: boolean) => void,
): Promise<ProposalWithSource[]> {
  const query = status ? `?status=${encodeURIComponent(status)}` : "";
  const data = await apiFetch<{ count: number; proposals: ProposalWithSource[] }>(
    `/api/governance/proposals${query}`,
    { onSlow },
  );
  return data.proposals;
}

export async function decideProposalApi(
  proposalId: string,
  decision: "approved" | "rejected",
  decidedBy = "sandbox-reviewer",
  governanceKey?: string,
): Promise<{ proposal: McpProposal }> {
  return apiFetch(`/api/governance/proposals/${encodeURIComponent(proposalId)}/decision`, {
    method: "POST",
    headers: governanceKey ? { "x-governance-key": governanceKey } : undefined,
    body: JSON.stringify({ decision, decidedBy }),
  });
}

export async function fetchKnowledgeDocs(
  onSlow?: (slow: boolean) => void,
): Promise<{ count: number; totalChunks: number; documents: KnowledgeDocument[] }> {
  return apiFetch("/api/knowledge", { onSlow });
}

export async function searchKnowledge(
  query: string,
  mode: "hybrid" | "vector" | "bm25",
  limit = 6,
  onSlow?: (slow: boolean) => void,
): Promise<KnowledgeSearchResponse> {
  return apiFetch("/api/knowledge/search", {
    method: "POST",
    body: JSON.stringify({ query, mode, limit }),
    onSlow,
  });
}

export async function reindexKnowledge(
  forceReindex = false,
  governanceKey?: string,
): Promise<ReindexResponse> {
  return apiFetch("/api/knowledge/reindex", {
    method: "POST",
    headers: governanceKey ? { "x-governance-key": governanceKey } : undefined,
    body: JSON.stringify({ forceReindex }),
  });
}

export async function fetchEvalSummary(
  onSlow?: (slow: boolean) => void,
): Promise<EvalSummaryResponse> {
  return apiFetch("/api/governance/evals", { onSlow });
}
