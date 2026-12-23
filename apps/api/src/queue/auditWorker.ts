import { type Job, Worker } from "bullmq";
import {
  type AuditJob,
  AuditJobSchema,
  type RagChunk,
  type RunStatus,
  type SpanEvent,
} from "@sentinx/shared";
import { auditFiles } from "../ast/analyzer.js";
import { getConfig } from "../config.js";
import { searchAdrs } from "../db/hybridSearch.js";
import {
  createOrGetAuditRun,
  finalizeAuditRun,
  markAuditRunRunning,
} from "../db/runsRepository.js";
import { runGeminiAudit } from "../llm/geminiAudit.js";
import { RunTelemetry } from "../llm/telemetry.js";
import { proposePrPatch, recordBlockedInjectionProposal } from "../mcp/policyGate.js";
import { embedText } from "../rag/embedder.js";
import { AUDIT_QUEUE_NAME } from "./auditQueue.js";
import { createRedisConnection, publishRunEvent } from "./redis.js";

function buildRagQueryText(job: AuditJob, astSummary: string, combinedDiff: string): string {
  const parts = [
    job.title ?? "",
    job.files.map((f) => f.path).join(" "),
    astSummary,
    combinedDiff.slice(0, 1200),
  ]
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  return parts.join("\n").slice(0, 2000);
}

function buildCombinedDiff(job: AuditJob): string {
  if (job.rawDiff.trim().length > 0) {
    return job.rawDiff;
  }
  return job.files
    .map((f) => `--- a/${f.path}\n+++ b/${f.path}\n${f.content}`)
    .join("\n\n");
}

function makeSpan(
  stage: SpanEvent["stage"],
  status: SpanEvent["status"],
  startedAtMs: number,
  startedAtIso: string,
  metadata?: Record<string, unknown>,
): SpanEvent {
  const endedAtMs = performance.now();
  return {
    stage,
    status,
    startedAt: startedAtIso,
    endedAt: new Date().toISOString(),
    durationMs: Number((endedAtMs - startedAtMs).toFixed(2)),
    ...(metadata ? { metadata } : {}),
  };
}

export async function processAuditJob(bullJob: Job<AuditJob>): Promise<void> {
  const dequeueStartedAtMs = performance.now();
  const dequeueStartedAtIso = new Date().toISOString();

  const job = AuditJobSchema.parse(bullJob.data);

  let runId = job.runId;
  if (!runId) {
    const { run } = await createOrGetAuditRun({
      idempotencyKey: job.idempotencyKey,
      repo: job.repo,
      prNumber: job.prNumber,
      headSha: job.headSha,
      source: job.source,
    });
    runId = run.id;
  }

  await markAuditRunRunning(runId);

  const telemetry = new RunTelemetry({
    runId,
    name: `audit-pr:${job.repo}#${job.prNumber}`,
    idempotencyKey: job.idempotencyKey,
    repo: job.repo,
    prNumber: job.prNumber,
    headSha: job.headSha,
    source: job.source,
  });

  const spans: SpanEvent[] = [];
  const dequeueSpan = makeSpan("queue_dequeue", "ok", dequeueStartedAtMs, dequeueStartedAtIso, {
    bullJobId: bullJob.id,
    attemptsMade: bullJob.attemptsMade,
  });
  spans.push(dequeueSpan);
  telemetry.recordSpan(dequeueSpan);

  await publishRunEvent({
    type: "run_started",
    runId,
    timestamp: new Date().toISOString(),
    idempotencyKey: job.idempotencyKey,
    repo: job.repo,
    prNumber: job.prNumber,
    headSha: job.headSha,
  });

  await publishRunEvent({
    type: "stage_completed",
    runId,
    timestamp: new Date().toISOString(),
    stage: "queue_dequeue",
    span: dequeueSpan,
  });

  const combinedDiff = buildCombinedDiff(job);

  try {
    // -----------------------------------------------------------------------
    // Stage 1: Deterministic AST Pre-Filter (ts-morph)
    // -----------------------------------------------------------------------
    const astStartedAtMs = performance.now();
    const astStartedAtIso = new Date().toISOString();
    await publishRunEvent({
      type: "stage_started",
      runId,
      timestamp: astStartedAtIso,
      stage: "ast_scan",
    });

    const astResult = auditFiles(job.files, {
      shortCircuitOnCritical: job.shortCircuitOnCritical,
    });

    for (const finding of astResult.findings) {
      await publishRunEvent({
        type: "finding_detected",
        runId,
        timestamp: new Date().toISOString(),
        finding,
      });
    }

    const astSpan = makeSpan(
      "ast_scan",
      astResult.shortCircuited ? "short_circuited" : "ok",
      astStartedAtMs,
      astStartedAtIso,
      {
        filesScanned: astResult.filesScanned,
        findingsCount: astResult.findings.length,
        criticalCount: astResult.criticalCount,
        highCount: astResult.highCount,
        shortCircuited: astResult.shortCircuited,
      },
    );
    spans.push(astSpan);
    telemetry.recordSpan(astSpan, { files: job.files.map((f) => f.path) }, astResult);

    await publishRunEvent({
      type: "stage_completed",
      runId,
      timestamp: new Date().toISOString(),
      stage: "ast_scan",
      span: astSpan,
      findingsCount: astResult.findings.length,
    });

    if (astResult.shortCircuited) {
      const langfuseTraceId = await telemetry.finalize(
        {
          status: "short_circuited",
          findingsCount: astResult.findings.length,
          tokensUsed: 0,
          costUsd: 0,
        },
        { shortCircuited: true },
      );

      await finalizeAuditRun({
        id: runId,
        status: "short_circuited",
        astFindings: astResult.findings,
        ragEvidence: [],
        llmReport: null,
        spans,
        tokensUsed: 0,
        costUsd: 0,
        langfuseTraceId,
      });

      await publishRunEvent({
        type: "run_completed",
        runId,
        timestamp: new Date().toISOString(),
        status: "short_circuited",
        tokensUsed: 0,
        costUsd: 0,
        langfuseTraceId,
        llmReport: null,
      });
      return;
    }

    // -----------------------------------------------------------------------
    // Stage 2: Hybrid RAG Retrieval (PostgreSQL pgvector + tsvector RRF)
    // -----------------------------------------------------------------------
    const ragStartedAtMs = performance.now();
    const ragStartedAtIso = new Date().toISOString();
    await publishRunEvent({
      type: "stage_started",
      runId,
      timestamp: ragStartedAtIso,
      stage: "rag_retrieval",
    });

    const astSummary = astResult.findings
      .map((f) => `${f.ruleId} ${f.category}: ${f.message}`)
      .join(" ");
    const queryText = buildRagQueryText(job, astSummary, combinedDiff);

    let ragEvidence: RagChunk[] = [];
    if (queryText.length > 0) {
      const queryEmbedding = await embedText(queryText, { taskType: "RETRIEVAL_QUERY" });
      ragEvidence = await searchAdrs({
        queryText,
        queryEmbedding,
        mode: "hybrid",
        limit: 6,
      });
    }

    const ragSpan = makeSpan("rag_retrieval", "ok", ragStartedAtMs, ragStartedAtIso, {
      chunksRetrieved: ragEvidence.length,
      mode: "hybrid",
      topRrfScore: ragEvidence[0]?.rrfScore ?? 0,
    });
    spans.push(ragSpan);
    telemetry.recordSpan(
      ragSpan,
      { queryText: queryText.slice(0, 500) },
      ragEvidence.map((c) => ({
        docPath: c.docPath,
        vectorRank: c.vectorRank,
        ftsRank: c.ftsRank,
        rrfScore: c.rrfScore,
      })),
    );

    await publishRunEvent({
      type: "rag_evidence",
      runId,
      timestamp: new Date().toISOString(),
      chunks: ragEvidence,
    });

    await publishRunEvent({
      type: "stage_completed",
      runId,
      timestamp: new Date().toISOString(),
      stage: "rag_retrieval",
      span: ragSpan,
      chunksRetrieved: ragEvidence.length,
    });

    // -----------------------------------------------------------------------
    // Stage 3: Structured LLM Audit & Prompt-Injection Defense (Gemini)
    // -----------------------------------------------------------------------
    const llmStartedAtDate = new Date();
    const llmStartedAtMs = performance.now();
    await publishRunEvent({
      type: "stage_started",
      runId,
      timestamp: llmStartedAtDate.toISOString(),
      stage: "llm_audit",
    });

    const auditOutput = await runGeminiAudit({
      repo: job.repo,
      prNumber: job.prNumber,
      headSha: job.headSha,
      title: job.title,
      astFindings: astResult.findings,
      ragEvidence,
      rawDiff: combinedDiff,
    });

    const llmEndedAtDate = new Date();
    const llmStatus = auditOutput.report.promptInjectionDetected ? "blocked" : "ok";
    const llmSpan = makeSpan("llm_audit", llmStatus, llmStartedAtMs, llmStartedAtDate.toISOString(), {
      model: auditOutput.model,
      promptTokens: auditOutput.promptTokens,
      completionTokens: auditOutput.completionTokens,
      totalTokens: auditOutput.totalTokens,
      costUsd: auditOutput.costUsd,
      repaired: auditOutput.repaired,
      promptInjectionDetected: auditOutput.report.promptInjectionDetected,
    });
    spans.push(llmSpan);

    telemetry.recordGeneration({
      name: "gemini-structured-audit",
      model: auditOutput.model,
      input: {
        repo: job.repo,
        prNumber: job.prNumber,
        astFindingsCount: astResult.findings.length,
        adrChunksCount: ragEvidence.length,
      },
      output: auditOutput.report,
      promptTokens: auditOutput.promptTokens,
      completionTokens: auditOutput.completionTokens,
      totalTokens: auditOutput.totalTokens,
      costUsd: auditOutput.costUsd,
      startedAt: llmStartedAtDate,
      endedAt: llmEndedAtDate,
      metadata: {
        repaired: auditOutput.repaired,
        promptInjectionDetected: auditOutput.report.promptInjectionDetected,
      },
    });
    telemetry.recordSpan(llmSpan);

    await publishRunEvent({
      type: "stage_completed",
      runId,
      timestamp: new Date().toISOString(),
      stage: "llm_audit",
      span: llmSpan,
      findingsCount: auditOutput.report.findings.length,
    });

    // -----------------------------------------------------------------------
    // Stage 4: Hardened MCP Policy Gate & Human-in-the-Loop Proposal Recording
    // -----------------------------------------------------------------------
    const mcpStartedAtMs = performance.now();
    const mcpStartedAtIso = new Date().toISOString();
    await publishRunEvent({
      type: "stage_started",
      runId,
      timestamp: mcpStartedAtIso,
      stage: "mcp_gate",
    });

    let finalStatus: RunStatus = "completed";
    let proposalId: string | null = null;
    let mcpSpanStatus: SpanEvent["status"] = "ok";
    const mcpMetadata: Record<string, unknown> = {};

    if (auditOutput.report.promptInjectionDetected) {
      const attemptedPatch = auditOutput.report.suggestedPatch;
      const blockedProposal = await recordBlockedInjectionProposal({
        runId,
        targetPath: attemptedPatch?.targetPath ?? "blocked:prompt_injection",
        proposedDiff: attemptedPatch?.unifiedDiff ?? "",
        injectionEvidence: auditOutput.report.injectionEvidence,
        idempotencyKey: `${job.idempotencyKey}:blocked_injection`,
      });
      proposalId = blockedProposal.id;
      finalStatus = "blocked";
      mcpSpanStatus = "blocked";
      mcpMetadata.proposalId = blockedProposal.id;
      mcpMetadata.proposalStatus = blockedProposal.status;
      mcpMetadata.reason = auditOutput.report.injectionEvidence;

      await publishRunEvent({
        type: "proposal_created",
        runId,
        timestamp: new Date().toISOString(),
        proposal: blockedProposal,
      });
    } else if (auditOutput.report.suggestedPatch) {
      const patch = auditOutput.report.suggestedPatch;
      // Persist report first so policyGate reads the verified parent run state
      await finalizeAuditRun({
        id: runId,
        status: "running",
        astFindings: astResult.findings,
        ragEvidence,
        llmReport: auditOutput.report,
        spans,
        tokensUsed: auditOutput.totalTokens,
        costUsd: auditOutput.costUsd,
        langfuseTraceId: telemetry.traceId,
      });

      const gateResult = await proposePrPatch({
        runId,
        targetPath: patch.targetPath,
        proposedDiff: patch.unifiedDiff,
        rationale: patch.rationale,
        idempotencyKey: `${job.idempotencyKey}:patch`,
      });

      if (gateResult.status === "awaiting_human_approval") {
        proposalId = gateResult.proposalId;
        finalStatus = "awaiting_approval";
        mcpSpanStatus = "ok";
        mcpMetadata.proposalId = gateResult.proposalId;
        mcpMetadata.proposalStatus = gateResult.proposal.status;
        mcpMetadata.targetPath = gateResult.targetPath;

        await publishRunEvent({
          type: "proposal_created",
          runId,
          timestamp: new Date().toISOString(),
          proposal: gateResult.proposal,
        });
      } else if (gateResult.status === "blocked_injection") {
        proposalId = gateResult.proposalId;
        finalStatus = "blocked";
        mcpSpanStatus = "blocked";
        mcpMetadata.proposalId = gateResult.proposalId;
        mcpMetadata.proposalStatus = gateResult.status;
        mcpMetadata.reason = gateResult.reason;

        await publishRunEvent({
          type: "proposal_created",
          runId,
          timestamp: new Date().toISOString(),
          proposal: gateResult.proposal,
        });
      } else {
        // LLM hallucinated an unsafe path (e.g., ../../.env) -> refuse patch & mark blocked
        finalStatus = "blocked";
        mcpSpanStatus = "blocked";
        mcpMetadata.proposalStatus = gateResult.status;
        mcpMetadata.reason = gateResult.reason;
      }
    } else {
      mcpMetadata.proposalCreated = false;
    }

    const mcpSpan = makeSpan("mcp_gate", mcpSpanStatus, mcpStartedAtMs, mcpStartedAtIso, mcpMetadata);
    spans.push(mcpSpan);
    telemetry.recordSpan(mcpSpan, { hasPatch: Boolean(auditOutput.report.suggestedPatch) }, mcpMetadata);

    await publishRunEvent({
      type: "stage_completed",
      runId,
      timestamp: new Date().toISOString(),
      stage: "mcp_gate",
      span: mcpSpan,
    });

    const langfuseTraceId = await telemetry.finalize(auditOutput.report, {
      status: finalStatus,
      proposalId,
      tokensUsed: auditOutput.totalTokens,
      costUsd: auditOutput.costUsd,
      promptInjectionDetected: auditOutput.report.promptInjectionDetected,
    });

    await finalizeAuditRun({
      id: runId,
      status: finalStatus,
      astFindings: astResult.findings,
      ragEvidence,
      llmReport: auditOutput.report,
      spans,
      tokensUsed: auditOutput.totalTokens,
      costUsd: auditOutput.costUsd,
      langfuseTraceId,
    });

    await publishRunEvent({
      type: "run_completed",
      runId,
      timestamp: new Date().toISOString(),
      status: finalStatus,
      tokensUsed: auditOutput.totalTokens,
      costUsd: auditOutput.costUsd,
      langfuseTraceId,
      llmReport: auditOutput.report,
    });
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    const errSpan = makeSpan("llm_audit", "error", dequeueStartedAtMs, new Date().toISOString(), {
      error: errorMessage,
    });
    telemetry.recordSpan(errSpan);
    const langfuseTraceId = await telemetry.finalize({ error: errorMessage }, { status: "failed" });

    await finalizeAuditRun({
      id: runId,
      status: "failed",
      astFindings: [],
      ragEvidence: [],
      llmReport: null,
      spans,
      tokensUsed: 0,
      costUsd: 0,
      langfuseTraceId,
      errorMessage,
    });

    await publishRunEvent({
      type: "run_failed",
      runId,
      timestamp: new Date().toISOString(),
      error: errorMessage,
    });

    throw err;
  }
}

let workerInstance: Worker<AuditJob> | null = null;
let workerRedisConnection: ReturnType<typeof createRedisConnection> | null = null;

export interface StartWorkerOptions {
  concurrency?: number;
}

export function startAuditWorker(options: StartWorkerOptions = {}): Worker<AuditJob> {
  if (workerInstance) {
    return workerInstance;
  }
  const config = getConfig();
  const concurrency = options.concurrency ?? config.WORKER_CONCURRENCY;
  workerRedisConnection = createRedisConnection();

  workerInstance = new Worker<AuditJob>(AUDIT_QUEUE_NAME, processAuditJob, {
    connection: workerRedisConnection,
    concurrency,
  });

  workerInstance.on("failed", (job, err) => {
    console.error(`[worker] Job ${job?.id ?? "unknown"} failed:`, err.message);
  });

  workerInstance.on("completed", (job) => {
    console.log(`[worker] Job ${job.id} completed`);
  });

  return workerInstance;
}

export async function stopAuditWorker(): Promise<void> {
  if (workerInstance) {
    const worker = workerInstance;
    workerInstance = null;
    await worker.close();
  }
  if (workerRedisConnection) {
    const conn = workerRedisConnection;
    workerRedisConnection = null;
    await conn.quit();
  }
}
