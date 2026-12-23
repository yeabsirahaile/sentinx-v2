# ADR-002: Single-Database PostgreSQL Hybrid RAG with Reciprocal Rank Fusion

- **Status:** Accepted
- **Date:** 2026-10-09
- **Category:** architecture

## Context
Pure vector similarity search frequently misses exact identifiers such as rule codes (`SEC-001`), HTTP headers (`X-Hub-Signature-256`), SQL parameters (`$1`), and environment variable names (`RUN_WORKER`). Conversely, pure keyword search fails when PR diffs describe an architectural concept using different terminology than the ADR. Maintaining a separate vector database also increases operational complexity and hosting cost.

## Decision
SentinX stores all ADR chunks, embeddings, and full-text search vectors inside a single PostgreSQL 16 database using `pgvector` and generated `tsvector` columns:
- `embedding vector(768)` indexed with HNSW (`vector_cosine_ops`).
- `tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED` indexed with GIN.
- `content_hash` (SHA-256) prevents redundant re-embedding of unchanged chunks during re-indexing.

Retrieval MUST execute in a single SQL CTE combining the Top-20 semantic matches (`1 - (embedding <=> $1)`) and the Top-20 keyword matches (`ts_rank_cd(tsv, plainto_tsquery('english', $2))`) fused via Reciprocal Rank Fusion (`k = 60`):

`rrf_score = COALESCE(1.0 / (60 + vector_rank), 0) + COALESCE(1.0 / (60 + fts_rank), 0)`

Every returned chunk MUST expose `vector_rank`, `fts_rank`, and `rrf_score` so reviewers and the UI inspector can audit the exact ranking math.

## Consequences
- Zero additional infrastructure: runs on local Docker `pgvector/pgvector:pg16` and Neon Free Tier.
- Exact technical identifiers and semantic architecture concepts reinforce each other in ranking.
- Full explainability for every ADR citation attached to an LLM audit report.
