# ADR-006: Hardened MCP Server & Human-in-the-Loop Approval Boundary

- **Status:** Accepted
- **Date:** 2026-11-04
- **Category:** governance

## Context
Model Context Protocol (MCP) tools allow autonomous coding agents and LLMs to invoke structured backend capabilities. Treating the LLM or external MCP client as a trusted caller creates severe blast radius if a model hallucinates or is compromised via prompt injection.

## Decision
SentinX exposes strictly three MCP tools via `@modelcontextprotocol/sdk`, each guarded by Zod runtime validation from `@sentinx/shared`:
1. `search_codebase_adrs` *(read-only)*: Executes PostgreSQL RRF hybrid search and returns ranked ADR chunks.
2. `run_ast_audit` *(read-only)*: Runs `ts-morph` deterministic checks on submitted TypeScript/JavaScript code.
3. `propose_pr_patch` *(gated write)*: Validates that `targetPath` is repository-relative and rejects path traversal (`..`), null bytes, absolute paths, `.env*`, `.git/*`, private keys (`*.pem`, `*.key`), and `secrets/` paths. It also checks the parent run for `promptInjectionDetected === true`.

`propose_pr_patch` MUST NEVER mutate repository files on disk, commit code, or merge PRs directly. It only inserts a `pending` row in `mcp_proposals` with a unique `idempotency_key` and returns `{ status: "awaiting_human_approval", proposalId }`.

Explicit human decisions (`approved` or `rejected`) MUST record `decided_by` and `decided_at` in PostgreSQL.

## Consequences
- Zero autonomous filesystem mutation or unreviewed PR merges.
- Path traversal attacks such as `../../.env` fail Zod validation before hitting database logic.
- Full immutable audit trail of proposed patches and reviewer decisions across both the Web Governance Dashboard and Chrome MV3 Side Panel.
