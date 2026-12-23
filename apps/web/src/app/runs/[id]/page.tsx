"use client";

import type { AuditRunRecord } from "@sentinx/shared";
import { ArrowUpRight, Check, Copy } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import {
  type BadgeTone,
  Skeleton,
  SlowEngineBanner,
  StatusPill,
} from "@/components/StatusPrimitives";
import { fetchRunById, getLangfuseTraceUrl, resolveLangfuseProjectId } from "@/lib/api";

type InspectorTab = "retrieval" | "zod" | "waterfall";

function statusTone(status: AuditRunRecord["status"]): BadgeTone {
  if (status === "completed") return "success";
  if (status === "awaiting_approval" || status === "running" || status === "queued") return "warning";
  return "error";
}

export default function RunInspectorPage() {
  const params = useParams<{ id: string }>();
  const runId = params?.id ?? "";
  const [run, setRun] = useState<AuditRunRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<InspectorTab>("retrieval");
  const [slow, setSlow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [langfuseProjectId, setLangfuseProjectId] = useState<string | null>(null);

  useEffect(() => {
    if (!runId) return;
    let active = true;
    setLoading(true);
    void resolveLangfuseProjectId().then((pid) => {
      if (active) setLangfuseProjectId(pid);
    });
    fetchRunById(runId, setSlow)
      .then((data) => {
        if (active) setRun(data);
      })
      .catch((err: unknown) => {
        if (active) setError(err instanceof Error ? err.message : "Failed to load audit run");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [runId]);

  const waterfall = useMemo(() => {
    const spans = run?.spans ?? [];
    const totalMs = spans.reduce((acc, s) => acc + Math.max(0, s.durationMs), 0);
    const safeTotal = Math.max(1, totalMs);
    let offset = 0;
    const rows = spans.map((span) => {
      const startPct = (offset / safeTotal) * 100;
      const widthPct = Math.max(1.5, (span.durationMs / safeTotal) * 100);
      offset += span.durationMs;
      return { span, startPct, widthPct: Math.min(widthPct, 100 - startPct) };
    });
    return { totalMs, rows };
  }, [run]);

  const jsonPayload = useMemo(() => {
    if (!run) return "";
    return JSON.stringify(
      run.llmReport ?? {
        status: run.status,
        astFindings: run.astFindings,
        tokensUsed: run.tokensUsed,
        costUsd: run.costUsd,
      },
      null,
      2,
    );
  }, [run]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(jsonPayload);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  if (error) {
    return (
      <div className="rounded-lg border border-error/30 bg-light-error-container p-6 font-mono text-[13px] text-light-on-error-container dark:bg-dark-error-container dark:text-dark-on-error-container">
        {error}
      </div>
    );
  }

  return (
    <>
      <SlowEngineBanner visible={slow} />

      {/* Summary Header */}
      <section className="flex flex-col gap-4 rounded-lg border border-light-border bg-light-surface p-6 dark:border-dark-border dark:bg-dark-surface">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-2.5">
            <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 font-mono text-[13px]">
              <Link
                href="/"
                className="text-light-secondary-ink hover:text-light-on-canvas dark:text-dark-secondary-ink dark:hover:text-dark-on-canvas"
              >
                Sandbox
              </Link>
              <span className="text-light-secondary-ink dark:text-dark-secondary-ink">/</span>
              <span className="text-light-on-canvas dark:text-dark-on-canvas">
                {run ? `run_${run.id.slice(0, 8)}` : runId.slice(0, 12)}
              </span>
            </nav>

            {loading ? (
              <Skeleton className="h-5 w-48" />
            ) : run ? (
              <span className="inline-flex items-center rounded-sm border border-light-border bg-light-canvas px-2 py-0.5 font-mono text-[11px] text-light-secondary-ink tabular-nums dark:border-dark-border dark:bg-dark-canvas dark:text-dark-secondary-ink">
                {run.repo} · PR #{run.prNumber} · sha {run.headSha.slice(0, 8)}
              </span>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {loading ? (
              <Skeleton className="h-5 w-24" />
            ) : run ? (
              <StatusPill tone={statusTone(run.status)}>{run.status}</StatusPill>
            ) : null}
            {run?.langfuseTraceId ? (
              <a
                href={getLangfuseTraceUrl(run.langfuseTraceId, langfuseProjectId)}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 rounded border border-light-border bg-light-canvas px-3 py-1 text-[12px] font-medium text-light-on-canvas transition-colors hover:bg-light-surface dark:border-dark-border dark:bg-dark-canvas dark:text-dark-on-canvas dark:hover:bg-dark-surface"
              >
                <span>View in Langfuse</span>
                <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.75} />
              </a>
            ) : null}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 border-t border-light-border pt-4 sm:grid-cols-2 lg:grid-cols-4 dark:border-dark-border">
          {[
            { label: "IDEMPOTENCY KEY", value: run?.idempotencyKey },
            { label: "TRACE DURATION", value: run ? `${waterfall.totalMs.toFixed(1)}ms (${run.spans.length} spans)` : undefined },
            { label: "TOKENS / COST", value: run ? `${run.tokensUsed.toLocaleString()} · $${run.costUsd.toFixed(6)}` : undefined },
            { label: "RETRIEVAL STRATEGY", value: "pgvector + BM25 RRF (k=60)" },
          ].map((item) => (
            <div key={item.label} className="flex flex-col gap-1">
              <span className="font-mono text-[10.5px] tracking-wider text-light-secondary-ink dark:text-dark-secondary-ink">
                {item.label}
              </span>
              {loading && !item.value ? (
                <Skeleton className="h-4 w-36" />
              ) : (
                <span className="truncate font-mono text-[12px] text-light-on-surface tabular-nums dark:text-dark-on-surface">
                  {item.value ?? "—"}
                </span>
              )}
            </div>
          ))}
        </div>
      </section>

      {/* 3-Tab Switcher */}
      <div
        role="tablist"
        aria-label="Run Inspector Views"
        className="flex items-center gap-6 border-b border-light-border dark:border-dark-border"
      >
        {(
          [
            { id: "retrieval", label: "Retrieval & Evidence" },
            { id: "zod", label: "Zod Structured Output (JSON)" },
            { id: "waterfall", label: "Span Waterfall (OTel)" },
          ] as const
        ).map((item) => (
          <button
            key={item.id}
            role="tab"
            type="button"
            aria-selected={tab === item.id}
            onClick={() => setTab(item.id)}
            className={`border-b-[1.5px] pb-2.5 text-[13px] font-medium transition-colors duration-150 ${
              tab === item.id
                ? "border-light-primary text-light-on-canvas dark:border-dark-primary dark:text-dark-on-canvas"
                : "border-transparent text-light-secondary-ink hover:text-light-on-canvas dark:text-dark-secondary-ink dark:hover:text-dark-on-canvas"
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {/* Tab 1: Retrieval & Evidence */}
      {tab === "retrieval" ? (
        <article className="overflow-hidden rounded-lg border border-light-border bg-light-surface dark:border-dark-border dark:bg-dark-surface">
          <header className="flex items-center justify-between border-b border-light-border bg-light-canvas px-6 py-3.5 dark:border-dark-border dark:bg-dark-canvas">
            <h2 className="text-[14px] font-semibold text-light-on-canvas dark:text-dark-on-canvas">
              Hybrid RAG Retrieved Chunks (Reciprocal Rank Fusion)
            </h2>
            <span className="font-mono text-[11px] text-light-secondary-ink tabular-nums dark:text-dark-secondary-ink">
              {loading ? <Skeleton className="h-3.5 w-24" /> : run ? `${run.ragEvidence.length} chunks · RRF k=60` : "—"}
            </span>
          </header>

          <div className="overflow-x-auto bg-light-canvas dark:bg-dark-canvas">
            {loading ? (
              <div className="divide-y divide-light-border dark:divide-dark-border">
                {[0, 1, 2].map((i) => (
                  <div key={i} className="grid grid-cols-5 gap-4 px-6 py-4">
                    <Skeleton className="h-4 w-40" />
                    <Skeleton className="h-4 w-16" />
                    <Skeleton className="h-4 w-16" />
                    <Skeleton className="h-4 w-16" />
                    <Skeleton className="h-4 w-full" />
                  </div>
                ))}
              </div>
            ) : run && run.ragEvidence.length > 0 ? (
              <table className="w-full border-collapse text-left">
                <thead>
                  <tr className="border-b border-light-border bg-light-surface dark:border-dark-border dark:bg-dark-surface">
                    <th className="px-6 py-2.5 font-mono text-[11px] font-medium uppercase text-light-secondary-ink dark:text-dark-secondary-ink">
                      ADR Path
                    </th>
                    <th className="px-4 py-2.5 font-mono text-[11px] font-medium uppercase text-light-secondary-ink dark:text-dark-secondary-ink">
                      Vector Rank
                    </th>
                    <th className="px-4 py-2.5 font-mono text-[11px] font-medium uppercase text-light-secondary-ink dark:text-dark-secondary-ink">
                      BM25 Rank
                    </th>
                    <th className="px-4 py-2.5 font-mono text-[11px] font-medium uppercase text-light-secondary-ink dark:text-dark-secondary-ink">
                      RRF Score
                    </th>
                    <th className="px-6 py-2.5 font-mono text-[11px] font-medium uppercase text-light-secondary-ink dark:text-dark-secondary-ink">
                      Matched Excerpt
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-light-border dark:divide-dark-border">
                  {run.ragEvidence.map((chunk) => (
                    <tr key={`${chunk.id}-${chunk.chunkIndex}`}>
                      <td className="whitespace-nowrap px-6 py-4 align-top">
                        <div className="font-mono text-[12px] font-medium text-light-on-canvas dark:text-dark-on-canvas">
                          {chunk.docPath}
                        </div>
                        <div className="font-mono text-[11px] text-light-secondary-ink dark:text-dark-secondary-ink">
                          {chunk.category} · chunk #{chunk.chunkIndex}
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-4 py-4 align-top font-mono text-[12px] tabular-nums">
                        {chunk.vectorRank !== null
                          ? `#${chunk.vectorRank}${chunk.vectorSimilarity !== null ? ` (${chunk.vectorSimilarity.toFixed(3)})` : ""}`
                          : "—"}
                      </td>
                      <td className="whitespace-nowrap px-4 py-4 align-top font-mono text-[12px] tabular-nums">
                        {chunk.ftsRank !== null
                          ? `#${chunk.ftsRank}${chunk.ftsScore !== null ? ` (${chunk.ftsScore.toFixed(2)})` : ""}`
                          : "—"}
                      </td>
                      <td className="whitespace-nowrap px-4 py-4 align-top font-mono text-[13px] font-semibold tabular-nums">
                        {chunk.rrfScore.toFixed(4)}
                      </td>
                      <td className="max-w-md px-6 py-4 align-top font-mono text-[11px] text-light-secondary-ink dark:text-dark-secondary-ink">
                        <p className="line-clamp-3">{chunk.content}</p>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <div className="p-8 text-center font-mono text-[12px] text-light-secondary-ink dark:text-dark-secondary-ink">
                {run?.status === "short_circuited"
                  ? "No RAG retrieval executed — run short-circuited at Stage 1 AST gate ($0.00)."
                  : "No retrieved ADR chunks recorded for this run."}
              </div>
            )}
          </div>
        </article>
      ) : null}

      {/* Tab 2: Zod Structured Output */}
      {tab === "zod" ? (
        <article className="overflow-hidden rounded-lg border border-light-border bg-light-surface dark:border-dark-border dark:bg-dark-surface">
          <header className="flex items-center justify-between border-b border-light-border bg-light-canvas px-6 py-3.5 dark:border-dark-border dark:bg-dark-canvas">
            <h2 className="text-[14px] font-semibold text-light-on-canvas dark:text-dark-on-canvas">
              Validated Zod Output Payload
            </h2>
            <div className="flex items-center gap-2">
              <StatusPill tone="success">SCHEMA VALID</StatusPill>
              <button
                type="button"
                onClick={() => void handleCopy()}
                className="inline-flex items-center gap-1 rounded border border-light-border bg-light-surface px-2.5 py-1 font-mono text-[11px] text-light-on-canvas transition-colors hover:bg-light-canvas dark:border-dark-border dark:bg-dark-surface dark:text-dark-on-canvas dark:hover:bg-dark-canvas"
              >
                {copied ? <Check className="h-3.5 w-3.5" strokeWidth={1.75} /> : <Copy className="h-3.5 w-3.5" strokeWidth={1.75} />}
                <span>{copied ? "Copied" : "Copy"}</span>
              </button>
            </div>
          </header>
          {loading ? (
            <div className="flex flex-col gap-2 bg-light-canvas p-6 dark:bg-dark-canvas">
              <Skeleton className="h-3.5 w-1/3" />
              <Skeleton className="h-3.5 w-2/3" />
              <Skeleton className="h-3.5 w-1/2" />
              <Skeleton className="h-3.5 w-3/4" />
            </div>
          ) : (
            <pre className="overflow-x-auto bg-light-canvas p-6 font-mono text-[12px] leading-5 text-light-on-canvas tabular-nums dark:bg-dark-canvas dark:text-dark-on-canvas">
              {jsonPayload}
            </pre>
          )}
        </article>
      ) : null}

      {/* Tab 3: Span Waterfall */}
      {tab === "waterfall" ? (
        <article className="overflow-hidden rounded-lg border border-light-border bg-light-surface dark:border-dark-border dark:bg-dark-surface">
          <header className="flex items-center justify-between border-b border-light-border bg-light-canvas px-6 py-3.5 dark:border-dark-border dark:bg-dark-canvas">
            <h2 className="text-[14px] font-semibold text-light-on-canvas dark:text-dark-on-canvas">
              Execution Span Waterfall
            </h2>
            <span className="font-mono text-[11px] text-light-secondary-ink tabular-nums dark:text-dark-secondary-ink">
              0ms — {waterfall.totalMs.toFixed(1)}ms total
            </span>
          </header>

          <div className="flex flex-col gap-4 bg-light-canvas p-6 dark:bg-dark-canvas">
            <div className="hidden grid-cols-[240px_1fr_80px] gap-4 border-b border-light-border pb-2 font-mono text-[11px] text-light-secondary-ink tabular-nums md:grid dark:border-dark-border dark:text-dark-secondary-ink">
              <span>SPAN STAGE</span>
              <div className="flex items-center justify-between">
                <span>0ms</span>
                <span>{(waterfall.totalMs / 2).toFixed(0)}ms</span>
                <span>{waterfall.totalMs.toFixed(0)}ms</span>
              </div>
              <span className="text-right">DURATION</span>
            </div>

            {loading ? (
              [0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-5 w-full" />)
            ) : waterfall.rows.length > 0 ? (
              waterfall.rows.map(({ span, startPct, widthPct }, idx) => (
                <div
                  key={`${span.stage}-${idx}`}
                  className="grid grid-cols-1 items-center gap-2 md:grid-cols-[240px_1fr_80px] md:gap-4"
                >
                  <div className="flex items-center gap-2 font-mono text-[12px] text-light-on-canvas dark:text-dark-on-canvas">
                    <span className="font-semibold">{span.stage}</span>
                    <span className="text-[11px] text-light-secondary-ink dark:text-dark-secondary-ink">
                      ({span.status})
                    </span>
                  </div>
                  <div className="relative h-5 overflow-hidden rounded-sm border border-light-border bg-light-surface dark:border-dark-border dark:bg-dark-surface">
                    <div
                      className={`absolute bottom-0 top-0 ${
                        span.status === "blocked" || span.status === "error" || span.status === "short_circuited"
                          ? "bg-error"
                          : "bg-light-primary dark:bg-dark-primary"
                      }`}
                      style={{ left: `${startPct}%`, width: `${widthPct}%` }}
                    />
                  </div>
                  <span className="font-mono text-[12px] text-light-on-canvas tabular-nums md:text-right dark:text-dark-on-canvas">
                    {span.durationMs.toFixed(1)}ms
                  </span>
                </div>
              ))
            ) : (
              <p className="font-mono text-[12px] text-light-secondary-ink dark:text-dark-secondary-ink">
                No execution spans recorded yet.
              </p>
            )}
          </div>
        </article>
      ) : null}
    </>
  );
}
