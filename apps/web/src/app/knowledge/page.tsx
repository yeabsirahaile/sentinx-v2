"use client";

import type { RagChunk } from "@sentinx/shared";
import { Loader2, RefreshCw, Search } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Skeleton, SlowEngineBanner, StatusPill } from "@/components/StatusPrimitives";
import {
  fetchKnowledgeDocs,
  reindexKnowledge,
  searchKnowledge,
  type KnowledgeDocument,
  type ReindexResponse,
} from "@/lib/api";

type Mode = "hybrid" | "vector" | "bm25";

export default function KnowledgePage() {
  const [docs, setDocs] = useState<KnowledgeDocument[]>([]);
  const [loadingDocs, setLoadingDocs] = useState(true);
  const [totalChunks, setTotalChunks] = useState(0);
  const [slow, setSlow] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [query, setQuery] = useState("webhook HMAC signature idempotency");
  const [mode, setMode] = useState<Mode>("hybrid");
  const [searching, setSearching] = useState(false);
  const [queryLatency, setQueryLatency] = useState<number | null>(null);
  const [results, setResults] = useState<RagChunk[]>([]);

  const [reindexing, setReindexing] = useState(false);
  const [reindexSummary, setReindexSummary] = useState<ReindexResponse | null>(null);

  const loadDocs = useCallback(async () => {
    try {
      const data = await fetchKnowledgeDocs(setSlow);
      setDocs(data.documents);
      setTotalChunks(data.totalChunks);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to load indexed ADRs");
    } finally {
      setLoadingDocs(false);
    }
  }, []);

  useEffect(() => {
    void loadDocs();
  }, [loadDocs]);

  const handleSearch = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (query.trim().length < 2 || searching) return;
    setSearching(true);
    setError(null);
    try {
      const res = await searchKnowledge(query.trim(), mode, 6, setSlow);
      setResults(res.results);
      setQueryLatency(res.latencyMs);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Search query failed");
    } finally {
      setSearching(false);
    }
  };

  const handleReindex = async () => {
    if (reindexing) return;
    setReindexing(true);
    setError(null);
    setReindexSummary(null);
    try {
      const summary = await reindexKnowledge(false);
      setReindexSummary(summary);
      await loadDocs();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Re-indexing failed");
    } finally {
      setReindexing(false);
    }
  };

  return (
    <>
      <SlowEngineBanner visible={slow} />

      {error ? (
        <div
          role="alert"
          className="rounded-lg border border-error/30 bg-light-error-container px-4 py-3 font-mono text-[12px] text-light-on-error-container dark:bg-dark-error-container dark:text-dark-on-error-container"
        >
          {error}
        </div>
      ) : null}

      {reindexSummary ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-light-border bg-light-success-container px-4 py-3 font-mono text-[12px] text-light-on-success-container dark:border-dark-border dark:bg-dark-success-container dark:text-dark-on-success-container">
          <span>
            Re-index complete · {reindexSummary.filesProcessed} files · +{reindexSummary.inserted} inserted ·{" "}
            {reindexSummary.updated} updated · {reindexSummary.skipped} skipped (unchanged hash)
          </span>
        </div>
      ) : null}

      {/* Page Header */}
      <section className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="text-[20px] font-semibold tracking-tight text-light-on-canvas dark:text-dark-on-canvas">
            Indexed Architecture &amp; ADRs
          </h1>
          <div className="font-mono text-[12px] text-light-secondary-ink tabular-nums dark:text-dark-secondary-ink">
            {loadingDocs ? (
              <Skeleton className="h-4 w-72" />
            ) : (
              `${docs.length} Documents · ${totalChunks} Chunks · pgvector HNSW (768-dim) + PostgreSQL tsvector`
            )}
          </div>
        </div>

        <button
          type="button"
          disabled={reindexing}
          onClick={() => void handleReindex()}
          className="inline-flex items-center gap-2 rounded border border-light-border bg-light-canvas px-4 py-2 text-[13px] font-medium text-light-on-canvas transition-colors hover:bg-light-surface disabled:opacity-50 dark:border-dark-border dark:bg-dark-canvas dark:text-dark-on-canvas dark:hover:bg-dark-surface"
        >
          <RefreshCw className={`h-4 w-4 ${reindexing ? "animate-spin" : ""}`} strokeWidth={1.75} />
          <span>{reindexing ? "Re-indexing..." : "Re-index Repository"}</span>
        </button>
      </section>

      {/* Live Hybrid Retrieval Tester */}
      <article className="overflow-hidden rounded-lg border border-light-border bg-light-surface dark:border-dark-border dark:bg-dark-surface">
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-light-border bg-light-canvas px-6 py-3.5 dark:border-dark-border dark:bg-dark-canvas">
          <h2 className="text-[14px] font-semibold text-light-on-canvas dark:text-dark-on-canvas">
            Live Hybrid Retrieval Tester
          </h2>
          <span className="font-mono text-[11px] text-light-secondary-ink tabular-nums dark:text-dark-secondary-ink">
            Query Time: {queryLatency !== null ? `${queryLatency.toFixed(1)}ms` : "—"}
          </span>
        </header>

        <div className="flex flex-col gap-4 bg-light-canvas p-6 dark:bg-dark-canvas">
          <form onSubmit={(e) => void handleSearch(e)} className="flex flex-col gap-3 lg:flex-row lg:items-center">
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Test a hybrid retrieval query (e.g., 'webhook retry idempotency key')..."
              className="flex-1 rounded border border-light-border bg-light-surface px-3.5 py-2 font-mono text-[12px] text-light-on-canvas placeholder:text-light-secondary-ink focus:border-light-primary dark:border-dark-border dark:bg-dark-surface dark:text-dark-on-canvas dark:placeholder:text-dark-secondary-ink dark:focus:border-dark-primary"
            />

            <div className="flex flex-wrap items-center gap-2">
              <div
                role="group"
                aria-label="Retrieval mode"
                className="inline-flex items-center gap-0.5 rounded border border-light-border bg-light-surface p-0.5 dark:border-dark-border dark:bg-dark-surface"
              >
                {(
                  [
                    { id: "hybrid", label: "Hybrid (RRF)" },
                    { id: "vector", label: "Vector Only" },
                    { id: "bm25", label: "BM25 Only" },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setMode(item.id)}
                    className={`rounded-sm px-2.5 py-1 font-mono text-[11px] transition-colors ${
                      mode === item.id
                        ? "border border-light-border bg-light-canvas text-light-on-canvas dark:border-dark-border dark:bg-dark-canvas dark:text-dark-on-canvas"
                        : "border border-transparent text-light-secondary-ink hover:text-light-on-canvas dark:text-dark-secondary-ink dark:hover:text-dark-on-canvas"
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              <button
                type="submit"
                disabled={searching}
                className="inline-flex items-center gap-1.5 rounded bg-light-primary px-4 py-2 text-[13px] font-medium text-light-on-primary transition-opacity hover:opacity-90 disabled:opacity-50 dark:bg-dark-primary dark:text-dark-on-primary"
              >
                {searching ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.75} />
                ) : (
                  <Search className="h-3.5 w-3.5" strokeWidth={1.75} />
                )}
                <span>{searching ? "Querying..." : "Query Postgres"}</span>
              </button>
            </div>
          </form>

          {searching ? (
            <div className="divide-y divide-light-border rounded border border-light-border dark:divide-dark-border dark:border-dark-border">
              {[0, 1, 2].map((i) => (
                <div key={i} className="grid grid-cols-5 gap-4 px-4 py-3.5">
                  <Skeleton className="h-4 w-40" />
                  <Skeleton className="h-4 w-14" />
                  <Skeleton className="h-4 w-14" />
                  <Skeleton className="h-4 w-16" />
                  <Skeleton className="h-4 w-full" />
                </div>
              ))}
            </div>
          ) : results.length > 0 ? (
            <div className="overflow-x-auto rounded border border-light-border dark:border-dark-border">
              <table className="w-full border-collapse text-left">
                <thead>
                  <tr className="border-b border-light-border bg-light-surface dark:border-dark-border dark:bg-dark-surface">
                    <th className="px-4 py-2 font-mono text-[11px] uppercase text-light-secondary-ink dark:text-dark-secondary-ink">
                      ADR Chunk
                    </th>
                    <th className="px-4 py-2 font-mono text-[11px] uppercase text-light-secondary-ink dark:text-dark-secondary-ink">
                      Vector Rank
                    </th>
                    <th className="px-4 py-2 font-mono text-[11px] uppercase text-light-secondary-ink dark:text-dark-secondary-ink">
                      BM25 Rank
                    </th>
                    <th className="px-4 py-2 font-mono text-[11px] uppercase text-light-secondary-ink dark:text-dark-secondary-ink">
                      RRF Score
                    </th>
                    <th className="px-4 py-2 font-mono text-[11px] uppercase text-light-secondary-ink dark:text-dark-secondary-ink">
                      Excerpt
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-light-border dark:divide-dark-border">
                  {results.map((chunk) => (
                    <tr key={`${chunk.id}-${chunk.chunkIndex}`}>
                      <td className="whitespace-nowrap px-4 py-3 align-top font-mono text-[12px]">
                        <div className="text-light-on-canvas dark:text-dark-on-canvas">{chunk.docPath}</div>
                        <div className="text-[11px] text-light-secondary-ink dark:text-dark-secondary-ink">
                          #{chunk.chunkIndex} · {chunk.category}
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 align-top font-mono text-[12px] tabular-nums">
                        {chunk.vectorRank !== null
                          ? `#${chunk.vectorRank}${chunk.vectorSimilarity !== null ? ` (${chunk.vectorSimilarity.toFixed(3)})` : ""}`
                          : "—"}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 align-top font-mono text-[12px] tabular-nums">
                        {chunk.ftsRank !== null
                          ? `#${chunk.ftsRank}${chunk.ftsScore !== null ? ` (${chunk.ftsScore.toFixed(2)})` : ""}`
                          : "—"}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 align-top font-mono text-[12px] font-semibold tabular-nums">
                        {chunk.rrfScore.toFixed(4)}
                      </td>
                      <td className="max-w-md px-4 py-3 align-top font-mono text-[11px] text-light-secondary-ink dark:text-dark-secondary-ink">
                        <p className="line-clamp-2">{chunk.content}</p>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="font-mono text-[12px] text-light-secondary-ink dark:text-dark-secondary-ink">
              Run a query to compare Hybrid RRF, Vector-only, and BM25-only ranking live against PostgreSQL.
            </p>
          )}
        </div>
      </article>

      {/* Indexed ADR Documents Table */}
      <article className="overflow-hidden rounded-lg border border-light-border bg-light-surface dark:border-dark-border dark:bg-dark-surface">
        <header className="flex items-center justify-between border-b border-light-border bg-light-canvas px-6 py-3.5 dark:border-dark-border dark:bg-dark-canvas">
          <h2 className="text-[14px] font-semibold text-light-on-canvas dark:text-dark-on-canvas">
            Indexed Repository Documents
          </h2>
          {loadingDocs ? (
            <Skeleton className="h-5 w-16" />
          ) : (
            <StatusPill tone={docs.length > 0 ? "success" : "neutral"}>
              {docs.length > 0 ? "INDEXED" : "EMPTY"}
            </StatusPill>
          )}
        </header>

        <div className="overflow-x-auto bg-light-canvas dark:bg-dark-canvas">
          <table className="w-full border-collapse text-left">
            <thead>
              <tr className="border-b border-light-border bg-light-surface dark:border-dark-border dark:bg-dark-surface">
                <th className="px-6 py-2.5 font-mono text-[11px] uppercase text-light-secondary-ink dark:text-dark-secondary-ink">
                  Document Path
                </th>
                <th className="px-4 py-2.5 font-mono text-[11px] uppercase text-light-secondary-ink dark:text-dark-secondary-ink">
                  Category
                </th>
                <th className="px-4 py-2.5 font-mono text-[11px] uppercase text-light-secondary-ink dark:text-dark-secondary-ink">
                  Chunks
                </th>
                <th className="px-4 py-2.5 font-mono text-[11px] uppercase text-light-secondary-ink dark:text-dark-secondary-ink">
                  Content Hash
                </th>
                <th className="px-6 py-2.5 text-right font-mono text-[11px] uppercase text-light-secondary-ink dark:text-dark-secondary-ink">
                  Updated
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-light-border dark:divide-dark-border">
              {loadingDocs
                ? [0, 1, 2, 3, 4, 5].map((i) => (
                    <tr key={i}>
                      <td className="px-6 py-3.5"><Skeleton className="h-4 w-64" /></td>
                      <td className="px-4 py-3.5"><Skeleton className="h-5 w-20" /></td>
                      <td className="px-4 py-3.5"><Skeleton className="h-4 w-8" /></td>
                      <td className="px-4 py-3.5"><Skeleton className="h-4 w-24" /></td>
                      <td className="px-6 py-3.5"><Skeleton className="ml-auto h-4 w-32" /></td>
                    </tr>
                  ))
                : docs.map((doc) => (
                    <tr key={doc.docPath}>
                      <td className="whitespace-nowrap px-6 py-3.5 font-mono text-[12px] font-medium text-light-on-canvas dark:text-dark-on-canvas">
                        {doc.docPath}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3.5">
                        <span className="rounded-sm border border-light-border bg-light-surface px-2 py-0.5 font-mono text-[11px] text-light-secondary-ink dark:border-dark-border dark:bg-dark-surface dark:text-dark-secondary-ink">
                          {doc.category}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3.5 font-mono text-[12px] tabular-nums">
                        {doc.chunkCount}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3.5 font-mono text-[11px] text-light-secondary-ink tabular-nums dark:text-dark-secondary-ink">
                        {doc.latestHash.slice(0, 12)}
                      </td>
                      <td className="whitespace-nowrap px-6 py-3.5 text-right font-mono text-[11px] text-light-secondary-ink tabular-nums dark:text-dark-secondary-ink">
                        {new Date(doc.updatedAt).toLocaleString()}
                      </td>
                    </tr>
                  ))}
              {!loadingDocs && docs.length === 0 ? (
                <tr>
                  <td
                    colSpan={5}
                    className="px-6 py-8 text-center font-mono text-[12px] text-light-secondary-ink dark:text-dark-secondary-ink"
                  >
                    No ADRs indexed yet. Click <strong>Re-index Repository</strong> or run{" "}
                    <code>pnpm --filter @sentinx/api seed:adrs</code>.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </article>
    </>
  );
}
