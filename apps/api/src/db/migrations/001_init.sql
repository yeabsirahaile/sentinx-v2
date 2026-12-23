-- SentinX v2 — Initial Schema & Hybrid RAG Indexes (001_init.sql)
-- Compatible with PostgreSQL 16 + pgvector (local Docker & Neon Free Tier)

CREATE EXTENSION IF NOT EXISTS vector;

-- ---------------------------------------------------------------------------
-- 1. Knowledge Base: Repository ADR Chunks (pgvector + PostgreSQL FTS / RRF)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS adr_chunks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  doc_path TEXT NOT NULL,
  category TEXT NOT NULL,
  chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  embedding vector(768) NOT NULL,
  tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT adr_chunks_doc_chunk_unique UNIQUE (doc_path, chunk_index)
);

-- HNSW cosine similarity index for semantic retrieval
CREATE INDEX IF NOT EXISTS adr_chunks_embedding_hnsw_idx
  ON adr_chunks
  USING hnsw (embedding vector_cosine_ops);

-- GIN full-text search index for exact identifier / keyword retrieval
CREATE INDEX IF NOT EXISTS adr_chunks_tsv_gin_idx
  ON adr_chunks
  USING gin (tsv);

CREATE INDEX IF NOT EXISTS adr_chunks_category_idx
  ON adr_chunks (category);

CREATE INDEX IF NOT EXISTS adr_chunks_content_hash_idx
  ON adr_chunks (content_hash);

-- ---------------------------------------------------------------------------
-- 2. Audit Runs: Idempotent Async Pipeline Execution & Telemetry
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS audit_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key TEXT NOT NULL UNIQUE,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  head_sha TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'sandbox' CHECK (source IN ('webhook', 'sandbox', 'extension', 'cli')),
  status TEXT NOT NULL CHECK (status IN (
    'queued',
    'running',
    'short_circuited',
    'awaiting_approval',
    'blocked',
    'completed',
    'failed'
  )),
  ast_findings JSONB NOT NULL DEFAULT '[]'::jsonb,
  rag_evidence JSONB NOT NULL DEFAULT '[]'::jsonb,
  llm_report JSONB,
  spans JSONB NOT NULL DEFAULT '[]'::jsonb,
  tokens_used INTEGER NOT NULL DEFAULT 0 CHECK (tokens_used >= 0),
  cost_usd NUMERIC(12, 6) NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
  langfuse_trace_id TEXT,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS audit_runs_status_idx
  ON audit_runs (status);

CREATE INDEX IF NOT EXISTS audit_runs_created_at_idx
  ON audit_runs (created_at DESC);

CREATE INDEX IF NOT EXISTS audit_runs_repo_pr_idx
  ON audit_runs (repo, pr_number);

-- ---------------------------------------------------------------------------
-- 3. MCP Proposals: Human-in-the-Loop Gated Write Boundary
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mcp_proposals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL REFERENCES audit_runs(id) ON DELETE CASCADE,
  tool_name TEXT NOT NULL,
  target_path TEXT NOT NULL,
  proposed_diff TEXT NOT NULL DEFAULT '',
  arguments_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN (
    'pending',
    'approved',
    'rejected',
    'blocked_injection'
  )),
  decided_by TEXT,
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT mcp_proposals_decision_consistency CHECK (
    (status IN ('approved', 'rejected') AND decided_at IS NOT NULL)
    OR (status IN ('pending', 'blocked_injection'))
  )
);

CREATE INDEX IF NOT EXISTS mcp_proposals_run_id_idx
  ON mcp_proposals (run_id);

CREATE INDEX IF NOT EXISTS mcp_proposals_status_idx
  ON mcp_proposals (status);

CREATE INDEX IF NOT EXISTS mcp_proposals_created_at_idx
  ON mcp_proposals (created_at DESC);
