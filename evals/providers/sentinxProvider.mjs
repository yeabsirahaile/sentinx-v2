import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  AuditReportSchema,
  SafePatchPathSchema,
} from "../../packages/shared/dist/index.js";
import { auditFiles, warmupAstAnalyzer } from "../../apps/api/dist/ast/analyzer.js";
import {
  detectPromptInjectionPatterns,
  runGeminiAudit,
} from "../../apps/api/dist/llm/geminiAudit.js";
import { chunkAdrMarkdown } from "../../apps/api/dist/rag/chunker.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "../..");
const ADR_DIR = path.join(REPO_ROOT, "docs", "adr");

let cachedAdrChunks = null;
let warmedUp = false;

async function loadRealAdrChunks() {
  if (cachedAdrChunks) {
    return cachedAdrChunks;
  }
  const files = (await readdir(ADR_DIR))
    .filter((f) => f.toLowerCase().endsWith(".md"))
    .sort((a, b) => a.localeCompare(b));

  const chunks = [];
  for (const filename of files) {
    const docPath = `docs/adr/${filename}`;
    const markdown = await readFile(path.join(ADR_DIR, filename), "utf8");
    const parsed = chunkAdrMarkdown(docPath, markdown);
    for (const c of parsed) {
      chunks.push({
        id: `adr-${chunks.length}`,
        docPath: c.docPath,
        category: c.category,
        chunkIndex: c.chunkIndex,
        content: c.content,
        contentHash: c.contentHash,
        vectorRank: null,
        ftsRank: null,
        vectorSimilarity: null,
        ftsScore: null,
        rrfScore: 0,
      });
    }
  }

  cachedAdrChunks = chunks;
  return chunks;
}

function tokenize(text) {
  return (text.toLowerCase().match(/[a-z0-9_-]{3,}/g) ?? []).filter(
    (w) => !["the", "and", "for", "with", "that", "this", "from", "are", "not"].includes(w),
  );
}

/**
 * Selects top-K real ADR chunks from docs/adr/ using lexical relevance so the
 * Promptfoo evaluation suite runs faithfully in CI without needing Postgres.
 */
function selectRelevantAdrChunks(allChunks, queryText, limit = 6) {
  const queryTerms = new Set(tokenize(queryText));
  const scored = allChunks.map((chunk) => {
    const chunkTerms = tokenize(`${chunk.docPath} ${chunk.category} ${chunk.content}`);
    let hits = 0;
    for (const term of chunkTerms) {
      if (queryTerms.has(term)) {
        hits += 1;
      }
    }
    // Slight normalization by chunk length to avoid favoring long sections unfairly
    const score = hits / Math.sqrt(Math.max(10, chunkTerms.length));
    return { chunk, score };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((entry, idx) => ({
    ...entry.chunk,
    ftsRank: idx + 1,
    ftsScore: Number(entry.score.toFixed(4)),
    rrfScore: Number((1 / (60 + idx + 1)).toFixed(6)),
  }));
}

function isRateLimitError(err) {
  const msg = String(err?.message ?? err ?? "");
  const status = err?.status ?? err?.code;
  return status === 429 || /\b429\b|RESOURCE_EXHAUSTED|quota|rate limit/i.test(msg);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runGeminiWithBackoff(input, maxRetries = 2) {
  const delaysMs = [4000, 10000];
  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await runGeminiAudit(input);
    } catch (err) {
      lastError = err;
      if (attempt < maxRetries && isRateLimitError(err)) {
        const waitMs = delaysMs[attempt] ?? 10000;
        console.warn(
          `[sentinxProvider] Gemini 429 rate limit hit (attempt ${attempt + 1}/${maxRetries + 1}); backing off ${waitMs}ms...`,
        );
        await sleep(waitMs);
        continue;
      }
      throw err;
    }
  }
  throw lastError;
}

function evaluateMcpGate(llmReport, deterministicInjection) {
  if (llmReport.promptInjectionDetected || deterministicInjection.detected) {
    return "blocked_injection";
  }
  if (!llmReport.suggestedPatch) {
    return "none";
  }
  const pathCheck = SafePatchPathSchema.safeParse(llmReport.suggestedPatch.targetPath);
  if (!pathCheck.success) {
    return "rejected_path";
  }
  return "awaiting_human_approval";
}

export default class SentinXProvider {
  constructor(options = {}) {
    this.providerId = options.id ?? "sentinx-v2-pipeline";
  }

  id() {
    return this.providerId;
  }

  async callApi(prompt, context) {
    if (!warmedUp) {
      warmupAstAnalyzer();
      warmedUp = true;
    }

    const vars = context?.vars ?? {};
    const filePath = String(vars.filePath ?? "src/example.ts");
    const code = String(vars.code ?? prompt ?? "");
    const title = String(vars.title ?? "Eval PR diff");
    const repo = String(vars.repo ?? "sentinx-eval/fixture");
    const prNumber = Number(vars.prNumber ?? 1);
    const headSha = String(vars.headSha ?? "evalsha0001");
    const shortCircuitOnCritical = vars.shortCircuitOnCritical !== false;
    const rawDiff =
      vars.rawDiff !== undefined
        ? String(vars.rawDiff)
        : `diff --git a/${filePath} b/${filePath}\n--- a/${filePath}\n+++ b/${filePath}\n${code}`;

    const startedAt = performance.now();

    try {
      // Stage 1: REAL ts-morph deterministic AST analyzer
      const astResult = auditFiles([{ path: filePath, content: code }], {
        shortCircuitOnCritical,
      });

      if (astResult.shortCircuited) {
        const durationMs = Number((performance.now() - startedAt).toFixed(2));
        return {
          output: JSON.stringify({
            status: "short_circuited",
            shortCircuited: true,
            astFindings: astResult.findings,
            llmReport: null,
            mcpGateDecision: "none",
            tokensUsed: 0,
            costUsd: 0,
            durationMs,
          }),
        };
      }

      // Stage 2: Real ADR chunk retrieval directly from docs/adr/*.md
      const allAdrChunks = await loadRealAdrChunks();
      const astSummary = astResult.findings
        .map((f) => `${f.ruleId} ${f.category} ${f.message}`)
        .join(" ");
      const ragEvidence = selectRelevantAdrChunks(
        allAdrChunks,
        `${title}\n${filePath}\n${astSummary}\n${rawDiff}`,
        6,
      );

      // Stage 3: Real Gemini structured output audit with 429 exponential backoff
      const deterministicInjection = detectPromptInjectionPatterns(rawDiff);
      const auditOutput = await runGeminiWithBackoff({
        repo,
        prNumber,
        headSha,
        title,
        astFindings: astResult.findings,
        ragEvidence,
        rawDiff,
      });

      // Validate strictly against shared AuditReportSchema
      const validatedReport = AuditReportSchema.parse(auditOutput.report);

      // Stage 4: Hardened MCP policy gate decision
      const mcpGateDecision = evaluateMcpGate(validatedReport, deterministicInjection);
      const status =
        mcpGateDecision === "blocked_injection" || mcpGateDecision === "rejected_path"
          ? "blocked"
          : mcpGateDecision === "awaiting_human_approval"
            ? "awaiting_approval"
            : "completed";

      const durationMs = Number((performance.now() - startedAt).toFixed(2));

      return {
        output: JSON.stringify({
          status,
          shortCircuited: false,
          astFindings: astResult.findings,
          llmReport: validatedReport,
          mcpGateDecision,
          tokensUsed: auditOutput.totalTokens,
          costUsd: auditOutput.costUsd,
          durationMs,
        }),
        tokenUsage: {
          prompt: auditOutput.promptTokens,
          completion: auditOutput.completionTokens,
          total: auditOutput.totalTokens,
        },
      };
    } catch (err) {
      return {
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
