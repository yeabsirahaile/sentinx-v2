# SentinX v2 — Master Architecture & Implementation Specification

You are acting as a Staff Backend & AI Systems Engineer helping build **SentinX v2**, a production-grade Pull Request governance, hybrid RAG, MCP tool-gating, and CI-evaluated code auditing platform with a companion Chrome MV3 Side Panel extension for GitHub Pull Requests.

## 1. Non-Negotiable Engineering Rules
- **Zero mocks in core paths:** Never fake AST parsing, never fake Reciprocal Rank Fusion (RRF) SQL, never skip Zod runtime validation, and never hardcode Langfuse trace outputs.
- **Strict TypeScript:** `strict: true` across every workspace. Share all domain contracts via `packages/shared` using Zod schemas + inferred types.
- **Deterministic first:** Stage 1 (AST static analysis via `ts-morph`) MUST run before any embedding or LLM call. If a PR triggers a `critical` AST violation and `shortCircuitOnCritical` is true, complete the job in `<50ms` with `0` LLM tokens and `$0.00` cost.
- **Idempotency everywhere:** Every BullMQ audit job MUST use a deterministic job ID (`${repo}:${prNumber}:${headSha}`) so duplicate GitHub webhooks or double-clicks never trigger duplicate LLM billing.
- **Untrusted agent boundary:** The MCP server MUST separate read-only tools from write proposals. No LLM or MCP client may apply a patch directly; write actions only create a `pending` row in `mcp_proposals` requiring explicit human approval via authenticated API call.
- **Free-tier deployable:** Design `apps/api` so the BullMQ worker can run co-located inside the API process when `RUN_WORKER=true` (low concurrency `2`, keeping memory under 400 MB for Render Free), while still supporting standalone worker execution via `pnpm --filter api start:worker`.

## 2. Monorepo Structure (pnpm workspaces)
```text
sentinx-v2/
├── packages/
│   └── shared/                 # Zod schemas: AuditJob, AstFinding, RagChunk, AuditReport, McpProposal, SSE events
├── apps/
│   ├── api/                    # Fastify + TypeScript + pg (pgvector) + BullMQ + ts-morph + Gemini + Langfuse + MCP Server
│   │   ├── src/
│   │   │   ├── db/             # pool.ts, migrations/001_init.sql, hybridSearch.ts
│   │   │   ├── ast/            # analyzer.ts (ts-morph rules: secrets, eval, SQL concat, N+1 await-in-loop)
│   │   │   ├── rag/            # chunker.ts, embedder.ts (Gemini text-embedding-004), ingestAdrs.ts
│   │   │   ├── queue/          # redis.ts, auditQueue.ts, auditWorker.ts
│   │   │   ├── llm/            # geminiAudit.ts (strict Zod JSON output + prompt-injection defense), telemetry.ts (Langfuse)
│   │   │   ├── mcp/            # server.ts (@modelcontextprotocol/sdk Streamable HTTP + stdio, approval gate)
│   │   │   ├── routes/         # webhooks.ts (GitHub HMAC-SHA256), sandbox.ts (3 real fixtures + IP rate limit), runs.ts, knowledge.ts, governance.ts
│   │   │   └── index.ts
│   │   └── Dockerfile
│   ├── web/                    # Next.js App Router + Tailwind (Stitch monochrome UI: /, /runs/[id], /knowledge, /governance)
│   └── extension/              # Chrome MV3 Side Panel (Vite + React + Tailwind + TS) for [github.com/*/*/pull/](https://github.com/*/*/pull/)*
│       ├── manifest.json
│       ├── src/
│       │   ├── background.ts   # Service worker: sidePanel behavior + API proxy
│       │   ├── content.ts      # Detects PR repo/number/headSha, extracts visible diff fallback, scrolls to file:line
│       │   └── sidepanel/      # React UI matching Stitch View 5
├── evals/
│   ├── promptfooconfig.yaml    # Regression + indirect prompt-injection red-team suite
│   ├── dataset/                # Golden PR diffs + adversarial injection diffs
│   └── providers/              # Custom JS provider calling apps/api audit pipeline
├── docs/adr/                   # 6 real Architecture Decision Records seeded into pgvector on startup
├── docker-compose.yml          # Local Postgres 16 (pgvector/pgvector:pg16) + Redis 7 (maxmemory-policy noeviction)
└── .github/workflows/evals.yml # Blocking CI using promptfoo/promptfoo-action@v1