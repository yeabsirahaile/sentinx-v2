import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { auditFiles } from "../ast/analyzer.js";
import { searchAdrs } from "../db/hybridSearch.js";
import { embedText } from "../rag/embedder.js";
import { proposePrPatch } from "./policyGate.js";

/**
 * Creates a hardened SentinX v2 MCP server exposing strictly 3 Zod-validated tools:
 *  1. search_codebase_adrs (read-only)
 *  2. run_ast_audit (read-only)
 *  3. propose_pr_patch (human-gated write; never mutates disk or merges PRs)
 */
export function createSentinXMcpServer(): McpServer {
  const server = new McpServer({
    name: "sentinx-v2-mcp",
    version: "0.1.0",
  });

  // 1. Read-only Hybrid RAG search over PostgreSQL ADR chunks
  server.tool(
    "search_codebase_adrs",
    "Search repository Architecture Decision Records (ADRs) using PostgreSQL pgvector + BM25 Reciprocal Rank Fusion (RRF). Read-only.",
    {
      query: z.string().min(2).max(1000).describe("Natural language or symbol query"),
      topK: z.number().int().min(1).max(20).default(6).describe("Maximum chunks to return"),
      mode: z
        .enum(["hybrid", "vector", "bm25"])
        .default("hybrid")
        .describe("Retrieval mode (default: hybrid RRF)"),
    },
    {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ query, topK, mode }) => {
      try {
        const queryEmbedding =
          mode === "bm25" ? undefined : await embedText(query, { taskType: "RETRIEVAL_QUERY" });
        const chunks = await searchAdrs({
          queryText: query,
          queryEmbedding,
          mode,
          limit: topK,
        });

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  mode,
                  query,
                  count: chunks.length,
                  results: chunks.map((c) => ({
                    docPath: c.docPath,
                    category: c.category,
                    chunkIndex: c.chunkIndex,
                    vectorRank: c.vectorRank,
                    ftsRank: c.ftsRank,
                    rrfScore: c.rrfScore,
                    content: c.content,
                  })),
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                error: err instanceof Error ? err.message : String(err),
              }),
            },
          ],
        };
      }
    },
  );

  // 2. Read-only deterministic ts-morph AST analyzer
  server.tool(
    "run_ast_audit",
    "Run deterministic ts-morph static analysis rules (hardcoded secrets, eval/Function, raw SQL concat, N+1 await-in-loop). Read-only.",
    {
      files: z
        .array(
          z.object({
            path: z.string().min(1).max(512).describe("Repository-relative file path"),
            content: z.string().max(250_000).describe("TypeScript or JavaScript source text"),
          }),
        )
        .min(1)
        .max(50),
      shortCircuitOnCritical: z.boolean().default(true),
    },
    {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ files, shortCircuitOnCritical }) => {
      const result = auditFiles(files, { shortCircuitOnCritical });
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    },
  );

  // 3. Human-gated write proposal (NEVER mutates disk, runs shell, or merges PRs)
  server.tool(
    "propose_pr_patch",
    "Propose a scoped PR patch for explicit human approval. Rejects path traversal ('..'), .env/secret files, and prompt-injection-flagged runs. Never mutates files or merges PRs automatically.",
    {
      runId: z.string().uuid().describe("Parent audit_runs UUID"),
      targetPath: z
        .string()
        .min(1)
        .max(512)
        .describe("Repository-relative target file path (no '..', .env, keys, or secrets)"),
      proposedDiff: z.string().min(1).max(100_000).describe("Unified diff payload"),
      rationale: z.string().min(1).max(2000).describe("Explanation grounded in ADRs/findings"),
      idempotencyKey: z
        .string()
        .min(3)
        .max(512)
        .describe("Deterministic key preventing duplicate proposals"),
    },
    {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ runId, targetPath, proposedDiff, rationale, idempotencyKey }) => {
      const result = await proposePrPatch({
        runId,
        targetPath,
        proposedDiff,
        rationale,
        idempotencyKey,
      });

      if (result.status === "awaiting_human_approval") {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  status: result.status,
                  proposalId: result.proposalId,
                  targetPath: result.targetPath,
                  deduplicated: result.deduplicated,
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                status: result.status,
                ...("proposalId" in result ? { proposalId: result.proposalId } : {}),
                reason: result.reason,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  return server;
}
