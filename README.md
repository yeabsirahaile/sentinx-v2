# SentinX v2

[![Promptfoo CI Evals](https://github.com/yeabsirahaile/sentinx-v2/actions/workflows/evals.yml/badge.svg)](https://github.com/yeabsirahaile/sentinx-v2/actions/workflows/evals.yml)

**Live Sandbox:** https://sentinx.yeab.dev

SentinX v2 is a Pull Request governance and codebase intelligence system. It combines deterministic AST static analysis, PostgreSQL hybrid retrieval over Architecture Decision Records (ADRs), structured LLM remediation with prompt-injection defenses, a human-gated Model Context Protocol (MCP) boundary, Langfuse tracing, and blocking Promptfoo CI evaluations.

## System Architecture

```text
+--------------------+    +--------------------+    +------------------------+
| GitHub PR Webhook  |    | Next.js Sandbox    |    | Chrome MV3 Side Panel  |
| HMAC-SHA256 raw    |    | apps/web (/)       |    | apps/extension         |
+---------+----------+    +---------+----------+    +-----------+------------+
          |                         |                           |
          +-------------------------+---------------------------+
                                    |
                                    v
                  +-----------------------------------+
                  | Fastify API (apps/api)            |
                  | REST + SSE + Stateless /mcp       |
                  +-----------------+-----------------+
                                    |
                  idempotency_key: repo:prNumber:headSha
                                    v
                  +-----------------------------------+
                  | Redis + BullMQ Audit Queue        |
                  | maxmemory-policy: noeviction      |
                  +-----------------+-----------------+
                                    |
                                    v
+----------------------------------------------------------------------------+
| Audit Worker (co-located RUN_WORKER=true or standalone start:worker)       |
|                                                                            |
|  [1] AST Pre-Filter (ts-morph)                                             |
|      SEC-001 secrets, SEC-002 eval/Function, SEC-003 SQL concat,           |
|      PERF-001 await-in-loop. Critical hit short-circuits: 0 tokens, $0.00. |
|                                   |                                        |
|                                   v                                        |
|  [2] Hybrid RAG (PostgreSQL 16 + pgvector + tsvector)                      |
|      Single CTE: Top-20 cosine (<=>) + Top-20 ts_rank_cd fused via RRF     |
|      score = 1/(60 + vector_rank) + 1/(60 + fts_rank)                      |
|                                   |                                        |
|                                   v                                        |
|  [3] Structured Audit (Gemini + Zod + Langfuse)                            |
|      Diff isolated in <untrusted_pr_diff>...</untrusted_pr_diff>.          |
|      1 bounded repair retry, promptInjectionDetected flag, token/USD cost. |
|                                   |                                        |
|                                   v                                        |
|  [4] Hardened MCP Policy Gate (mcp_proposals)                              |
|      Rejects .., .env, .git, keys. Injection sets status=blocked_injection.|
|      Valid patches wait in status=pending for atomic human Approve/Reject. |
+----------------------------------------------------------------------------+
```

## Why These Architectural Tradeoffs

| Decision | Tradeoff Rationale |
| :--- | :--- |
| Deterministic AST before LLM | Calling an LLM for hardcoded secrets, `eval()`, or raw SQL concatenation wastes tokens, adds seconds of latency, and risks non-determinism. Running `ts-morph` first terminates critical defects in `<50ms` at `$0.00`. |
| Hybrid RRF over vector-only RAG | Pure vector search misses exact identifiers (`SEC-001`, `X-Hub-Signature-256`, `$1`). Pure keyword search misses paraphrased concepts. PostgreSQL `pgvector` HNSW + `tsvector` GIN fused via Reciprocal Rank Fusion (`k=60`) handles both inside one database with zero extra infrastructure. |
| Untrusted MCP approval gate | Agents and PR diffs are untrusted inputs. `propose_pr_patch` never mutates files on disk, runs shell commands, or merges PRs. It validates paths via `SafePatchPathSchema`, blocks injection-flagged runs, and writes an idempotent `pending` record guarded by `WHERE id = $1 AND status = 'pending'`. |
| CI red-team gating | Prompt changes silently degrade security over time. Running 18 Promptfoo regression and indirect prompt-injection cases in GitHub Actions blocks merges if `ast_short_circuit` or `red_team_injection` drops below 100% or overall pass rate drops below 90%. |

## Repository Structure

```text
packages/shared/       Zod schemas and TypeScript contracts shared across all apps
apps/api/              Fastify API, BullMQ worker, ts-morph analyzer, Hybrid RAG, MCP server
apps/web/              Next.js App Router dashboard (/, /runs/[id], /knowledge, /governance)
apps/extension/        Chrome Manifest V3 Side Panel extension for GitHub Pull Requests
docs/adr/              6 Architecture Decision Records indexed into pgvector
evals/                 Promptfoo provider, 18 golden/red-team YAML cases, summary aggregator
.github/workflows/     Blocking CI workflow (evals.yml)
```

## Local Setup

Prerequisites: Node.js 20+, pnpm 10 (`corepack enable`), Docker Desktop, and a Google AI Studio `GEMINI_API_KEY`.

```powershell
# 1. Configure environment
Copy-Item .env.example .env
# Add GEMINI_API_KEY (and optional LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY) to .env

# 2. Install dependencies and build workspace packages
pnpm install
pnpm -r build

# 3. Start PostgreSQL 16 (pgvector) and Redis 7 (noeviction)
docker compose up -d

# 4. Run database migration (works against local Docker or Neon without psql) and seed ADRs
pnpm --filter @sentinx/api db:migrate
pnpm --filter @sentinx/api seed:adrs

# 5. Start API + co-located BullMQ worker (Terminal 1)
pnpm --filter @sentinx/api dev

# 6. Start Next.js dashboard (Terminal 2)
Copy-Item apps/web/.env.example apps/web/.env.local
pnpm --filter @sentinx/web dev
```

Open `http://localhost:3000` for the sandbox, `/knowledge` for the live Hybrid RAG tester, and `/governance` for MCP approvals and CI eval summaries.

## Verification Commands

### Unit Tests and Typecheck

```powershell
pnpm -r typecheck
pnpm -r test
```

### MCP Inspector Verification

```powershell
pnpm --filter @sentinx/api build
npx @modelcontextprotocol/inspector node apps/api/dist/mcp/stdio.js
```

Call `propose_pr_patch` with `targetPath: "../../.env"` to verify path traversal rejection, or pass a valid `runId` from `POST /api/sandbox/run` (`pr-102`) to verify `{ "status": "awaiting_human_approval", "proposalId": "..." }`.

### Promptfoo Evaluation Suite

```powershell
pnpm evals:run
```

Results write to `evals/results/latest.json` (gitignored) and `evals/results/summary.json` (tracked for `GET /api/governance/evals` and the dashboard badge). Runs are serialized (`maxConcurrency: 1`, `delay: 2500`) to respect Gemini free-tier RPM limits.

### Chrome MV3 Extension (Load Unpacked)

1. Build (or package for GitHub Releases):
   ```powershell
   pnpm --filter @sentinx/extension build
   # Optional release archive -> dist/sentinx-chrome-extension.zip
   pnpm package:extension
   ```
2. Open `chrome://extensions` and enable **Developer mode**.
3. Click **Load unpacked** and select `apps/extension/dist`.

Open any public GitHub Pull Request (`https://github.com/<owner>/<repo>/pull/<num>`) and open the SentinX Side Panel. Use the settings icon in the panel header to point at a deployed Render API and Vercel dashboard origin.
