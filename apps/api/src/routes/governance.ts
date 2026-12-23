import { timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import { z } from "zod";
import {
  EvalSummarySchema,
  McpProposalStatusSchema,
  ProposalDecisionInputSchema,
} from "@sentinx/shared";
import { getConfig } from "../config.js";
import { getPool } from "../db/pool.js";
import { getProposalWithRunById, listProposals } from "../db/proposalsRepository.js";
import { decideProposal } from "../mcp/policyGate.js";
import { ingestAdrs } from "../rag/ingestAdrs.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_EVAL_SUMMARY_PATH = path.resolve(
  __dirname,
  "../../../../evals/results/summary.json",
);

const ProposalsQuerySchema = z.object({
  status: McpProposalStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const UuidParamSchema = z.object({
  id: z.string().uuid(),
});

const ReindexBodySchema = z.object({
  forceReindex: z.boolean().default(false),
});

function verifyGovernanceKey(provided: string | string[] | undefined, expected: string): boolean {
  const value = Array.isArray(provided) ? provided[0] : provided;
  if (!value) {
    return false;
  }
  const a = Buffer.from(value, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

interface KnowledgeDocRow {
  doc_path: string;
  category: string;
  chunk_count: string | number;
  latest_hash: string;
  updated_at: Date | string;
}

export const governanceRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  // -------------------------------------------------------------------------
  // List MCP proposals (optional ?status= filter)
  // -------------------------------------------------------------------------
  app.get("/api/governance/proposals", async (request, reply) => {
    const parsed = ProposalsQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Invalid query parameters",
        issues: parsed.error.issues,
      });
    }

    const proposals = await listProposals({
      status: parsed.data.status,
      limit: parsed.data.limit,
    });
    return reply.code(200).send({
      count: proposals.length,
      proposals,
    });
  });

  // -------------------------------------------------------------------------
  // Approve or Reject a Pending MCP Proposal (Atomic SQL Guard)
  // -------------------------------------------------------------------------
  app.post("/api/governance/proposals/:id/decision", async (request, reply) => {
    const params = UuidParamSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: "Invalid proposal ID (expected UUID)" });
    }

    const body = ProposalDecisionInputSchema.safeParse(request.body);
    if (!body.success) {
      return reply.code(400).send({
        error: "Invalid decision body",
        issues: body.error.issues,
      });
    }

    const existing = await getProposalWithRunById(params.data.id);
    if (!existing) {
      return reply.code(404).send({ error: "Proposal not found" });
    }

    // Require x-governance-key when configured, EXCEPT on public sandbox runs
    const config = getConfig();
    if (
      config.GOVERNANCE_API_KEY &&
      existing.runSource !== "sandbox" &&
      !verifyGovernanceKey(request.headers["x-governance-key"], config.GOVERNANCE_API_KEY)
    ) {
      return reply.code(401).send({
        error: "Missing or invalid x-governance-key header for non-sandbox proposal",
      });
    }

    const result = await decideProposal({
      proposalId: params.data.id,
      decision: body.data.decision,
      decidedBy: body.data.decidedBy,
    });

    if (!result.ok) {
      const code = result.code === "not_found" ? 404 : 409;
      return reply.code(code).send({
        error: result.reason,
        code: result.code,
      });
    }

    return reply.code(200).send({
      proposal: result.proposal,
    });
  });

  // -------------------------------------------------------------------------
  // List Indexed ADR Documents
  // -------------------------------------------------------------------------
  app.get("/api/knowledge", async (_request, reply) => {
    const pool = getPool();
    const res = await pool.query<KnowledgeDocRow>(
      `
      SELECT
        doc_path,
        MAX(category) AS category,
        COUNT(*)::int AS chunk_count,
        (ARRAY_AGG(content_hash ORDER BY updated_at DESC, chunk_index DESC))[1] AS latest_hash,
        MAX(updated_at) AS updated_at
      FROM adr_chunks
      GROUP BY doc_path
      ORDER BY doc_path ASC;
      `,
    );

    const documents = res.rows.map((row) => ({
      docPath: row.doc_path,
      category: row.category,
      chunkCount: Number(row.chunk_count),
      latestHash: row.latest_hash,
      updatedAt:
        row.updated_at instanceof Date
          ? row.updated_at.toISOString()
          : new Date(row.updated_at).toISOString(),
    }));

    return reply.code(200).send({
      count: documents.length,
      totalChunks: documents.reduce((acc, d) => acc + d.chunkCount, 0),
      documents,
    });
  });

  // -------------------------------------------------------------------------
  // Trigger Idempotent ADR Re-indexing
  // -------------------------------------------------------------------------
  app.post("/api/knowledge/reindex", async (request, reply) => {
    const config = getConfig();
    if (
      config.GOVERNANCE_API_KEY &&
      !verifyGovernanceKey(request.headers["x-governance-key"], config.GOVERNANCE_API_KEY)
    ) {
      return reply.code(401).send({
        error: "Missing or invalid x-governance-key header",
      });
    }

    const parsed = ReindexBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Invalid reindex request",
        issues: parsed.error.issues,
      });
    }

    const summary = await ingestAdrs({ forceReindex: parsed.data.forceReindex });
    return reply.code(200).send(summary);
  });

  // -------------------------------------------------------------------------
  // Latest Promptfoo Evaluation Summary (graceful empty state if ungenerated)
  // -------------------------------------------------------------------------
  app.get("/api/governance/evals", async (_request, reply) => {
    const summaryPath = process.env.EVAL_SUMMARY_PATH ?? DEFAULT_EVAL_SUMMARY_PATH;
    try {
      const raw = await readFile(summaryPath, "utf8");
      const parsed = EvalSummarySchema.safeParse(JSON.parse(raw));
      if (!parsed.success) {
        app.log.warn({ issues: parsed.error.issues }, "Invalid eval summary JSON schema");
        return reply.code(200).send({ available: false, summary: null });
      }
      return reply.code(200).send({
        available: true,
        summary: parsed.data,
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        return reply.code(200).send({ available: false, summary: null });
      }
      app.log.warn({ err }, "Failed to read eval summary");
      return reply.code(200).send({ available: false, summary: null });
    }
  });
};
