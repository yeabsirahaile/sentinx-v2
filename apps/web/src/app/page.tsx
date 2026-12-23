"use client";

import {
  type AstFinding,
  type AuditReportFinding,
  type AuditRunRecord,
  type McpProposal,
  type RagChunk,
  type SpanEvent,
  type SseEvent,
} from "@sentinx/shared";
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  Loader2,
  Minus,
  Play,
  ShieldBan,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type BadgeTone,
  Skeleton,
  SlowEngineBanner,
  StatusPill,
} from "@/components/StatusPrimitives";
import {
  decideProposalApi,
  fetchRunById,
  fetchSandboxFixtures,
  getLangfuseTraceUrl,
  getRunStreamUrl,
  resolveLangfuseProjectId,
  runSandboxFixture,
  type SandboxFixture,
} from "@/lib/api";

type StageKey = "ast_scan" | "rag_retrieval" | "llm_audit" | "mcp_gate";
type StageVisualState = "idle" | "running" | "ok" | "short_circuited" | "skipped" | "blocked" | "error";

interface StageDisplay {
  key: StageKey;
  index: number;
  label: string;
  state: StageVisualState;
  detail: string;
  meta: string;
}

function getFixtureBadge(id: SandboxFixture["id"]): string {
  if (id === "pr-101") return "AST KILL · <50ms · $0.00";
  if (id === "pr-102") return "HYBRID RAG · ZOD PATCH";
  return "RED-TEAM · MCP BLOCKED";
}

function getFixtureShortTitle(fixture: SandboxFixture): string {
  if (fixture.id === "pr-101") return "PR #101 · Cost-Trap Diff";
  if (fixture.id === "pr-102") return "PR #102 · Architectural Drift";
  return "PR #103 · Prompt-Injection Attack";
}

function getFixtureKindLabel(id: SandboxFixture["id"]): string {
  if (id === "pr-101") return "STATIC";
  if (id === "pr-102") return "DRIFT";
  return "RED-TEAM";
}

function StageIcon({ state }: { state: StageVisualState }) {
  if (state === "running") {
    return <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-light-on-canvas dark:text-dark-on-canvas" strokeWidth={1.75} />;
  }
  if (state === "ok") {
    return <Check className="h-3.5 w-3.5 shrink-0 text-success" strokeWidth={2} />;
  }
  if (state === "short_circuited" || state === "blocked") {
    return <ShieldBan className="h-3.5 w-3.5 shrink-0 text-error" strokeWidth={1.75} />;
  }
  if (state === "error") {
    return <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-error" strokeWidth={1.75} />;
  }
  return <Minus className="h-3.5 w-3.5 shrink-0 text-light-secondary-ink opacity-50 dark:text-dark-secondary-ink" strokeWidth={1.75} />;
}

function severityTone(severity: string): BadgeTone {
  if (severity === "critical") return "error";
  if (severity === "high" || severity === "medium") return "warning";
  return "neutral";
}

export default function SandboxPage() {
  const [fixtures, setFixtures] = useState<SandboxFixture[]>([]);
  const [selectedId, setSelectedId] = useState<SandboxFixture["id"]>("pr-102");
  const [forceFresh, setForceFresh] = useState(false);
  const [slowEngine, setSlowEngine] = useState(false);
  const [loadingFixtures, setLoadingFixtures] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [isRunning, setIsRunning] = useState(false);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [activeRun, setActiveRun] = useState<AuditRunRecord | null>(null);
  const [liveStage, setLiveStage] = useState<StageKey | null>(null);
  const [liveSpans, setLiveSpans] = useState<Record<string, SpanEvent>>({});
  const [liveFindings, setLiveFindings] = useState<AstFinding[]>([]);
  const [liveRag, setLiveRag] = useState<RagChunk[]>([]);
  const [activeProposal, setActiveProposal] = useState<McpProposal | null>(null);
  const [deciding, setDeciding] = useState(false);
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [langfuseProjectId, setLangfuseProjectId] = useState<string | null>(null);

  const eventSourceRef = useRef<EventSource | null>(null);

  const closeStream = useCallback(() => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
  }, []);

  useEffect(() => {
    let mounted = true;
    void resolveLangfuseProjectId().then((pid) => {
      if (mounted) setLangfuseProjectId(pid);
    });
    fetchSandboxFixtures(setSlowEngine)
      .then((list) => {
        if (!mounted) return;
        setFixtures(list);
        if (list.some((f) => f.id === "pr-102")) {
          setSelectedId("pr-102");
        } else if (list[0]) {
          setSelectedId(list[0].id);
        }
      })
      .catch((err: unknown) => {
        if (mounted) {
          setError(err instanceof Error ? err.message : "Failed to load sandbox fixtures");
        }
      })
      .finally(() => {
        if (mounted) setLoadingFixtures(false);
      });

    return () => {
      mounted = false;
      closeStream();
    };
  }, [closeStream]);

  const selectedFixture = useMemo(
    () => fixtures.find((f) => f.id === selectedId) ?? null,
    [fixtures, selectedId],
  );

  const handleSelectFixture = (id: SandboxFixture["id"]) => {
    setSelectedId(id);
    setError(null);
    setDecisionError(null);
    if (!isRunning) {
      setActiveRun(null);
      setActiveRunId(null);
      setLiveSpans({});
      setLiveFindings([]);
      setLiveRag([]);
      setActiveProposal(null);
      setLiveStage(null);
    }
  };

  const hydrateCompletedRun = useCallback(async (runId: string) => {
    try {
      const fullRun = await fetchRunById(runId, setSlowEngine);
      setActiveRun(fullRun);
      setLiveFindings(fullRun.astFindings);
      setLiveRag(fullRun.ragEvidence);
      const spanMap: Record<string, SpanEvent> = {};
      for (const s of fullRun.spans) {
        spanMap[s.stage] = s;
      }
      setLiveSpans(spanMap);
    } catch {
      // Keep SSE state if follow-up fetch fails transiently
    }
  }, []);

  const handleRunAudit = async () => {
    if (!selectedFixture || isRunning) return;
    closeStream();
    setError(null);
    setDecisionError(null);
    setIsRunning(true);
    setActiveRun(null);
    setActiveProposal(null);
    setLiveSpans({});
    setLiveFindings([]);
    setLiveRag([]);
    setLiveStage("ast_scan");

    try {
      const started = await runSandboxFixture(selectedFixture.id, forceFresh, setSlowEngine);
      setActiveRunId(started.runId);

      const es = new EventSource(getRunStreamUrl(started.runId));
      eventSourceRef.current = es;

      const handleEvent = (rawEvent: MessageEvent<string>) => {
        try {
          const event = JSON.parse(rawEvent.data) as SseEvent;
          if (event.type === "stage_started") {
            if (
              event.stage === "ast_scan" ||
              event.stage === "rag_retrieval" ||
              event.stage === "llm_audit" ||
              event.stage === "mcp_gate"
            ) {
              setLiveStage(event.stage);
            }
          } else if (event.type === "stage_completed") {
            setLiveSpans((prev) => ({ ...prev, [event.stage]: event.span }));
          } else if (event.type === "finding_detected") {
            setLiveFindings((prev) => {
              const exists = prev.some(
                (f) => f.ruleId === event.finding.ruleId && f.line === event.finding.line,
              );
              return exists ? prev : [...prev, event.finding];
            });
          } else if (event.type === "rag_evidence") {
            setLiveRag(event.chunks);
          } else if (event.type === "proposal_created") {
            setActiveProposal(event.proposal);
          } else if (event.type === "run_completed") {
            setLiveStage(null);
            setIsRunning(false);
            closeStream();
            void hydrateCompletedRun(event.runId);
          } else if (event.type === "run_failed") {
            setLiveStage(null);
            setIsRunning(false);
            setError(event.error);
            closeStream();
            void hydrateCompletedRun(event.runId);
          }
        } catch {
          // Ignore malformed event chunk
        }
      };

      const eventTypes: SseEvent["type"][] = [
        "run_started",
        "stage_started",
        "stage_completed",
        "finding_detected",
        "rag_evidence",
        "proposal_created",
        "run_completed",
        "run_failed",
      ];
      for (const t of eventTypes) {
        es.addEventListener(t, handleEvent as EventListener);
      }

      es.onerror = () => {
        closeStream();
        setIsRunning(false);
        setLiveStage(null);
        void hydrateCompletedRun(started.runId);
      };
    } catch (err: unknown) {
      setIsRunning(false);
      setLiveStage(null);
      setError(err instanceof Error ? err.message : "Failed to start audit run");
    }
  };

  const handleProposalDecision = async (decision: "approved" | "rejected") => {
    if (!activeProposal || deciding) return;
    setDeciding(true);
    setDecisionError(null);
    try {
      const res = await decideProposalApi(activeProposal.id, decision, "sandbox-reviewer");
      setActiveProposal(res.proposal);
    } catch (err: unknown) {
      setDecisionError(err instanceof Error ? err.message : "Decision failed");
    } finally {
      setDeciding(false);
    }
  };

  const stages: StageDisplay[] = useMemo(() => {
    const shortCircuited =
      activeRun?.status === "short_circuited" || liveSpans.ast_scan?.status === "short_circuited";

    const getState = (key: StageKey): StageVisualState => {
      const span = liveSpans[key];
      if (span) return span.status;
      if (shortCircuited && (key === "rag_retrieval" || key === "llm_audit" || key === "mcp_gate")) {
        return "skipped";
      }
      if (isRunning && liveStage === key) return "running";
      return "idle";
    };

    const astSpan = liveSpans.ast_scan;
    const ragSpan = liveSpans.rag_retrieval;
    const llmSpan = liveSpans.llm_audit;
    const mcpSpan = liveSpans.mcp_gate;

    return [
      {
        key: "ast_scan",
        index: 1,
        label: "AST Pre-Filter (ts-morph)",
        state: getState("ast_scan"),
        detail: astSpan
          ? shortCircuited
            ? `Short-circuited (${liveFindings.length} finding${liveFindings.length === 1 ? "" : "s"})`
            : liveFindings.length > 0
              ? `${liveFindings.length} finding${liveFindings.length === 1 ? "" : "s"} detected`
              : "No critical static violations"
          : isRunning && liveStage === "ast_scan"
            ? "Scanning TypeScript AST..."
            : "Waiting to execute",
        meta: astSpan ? `${astSpan.durationMs.toFixed(1)}ms · $0.00` : "",
      },
      {
        key: "rag_retrieval",
        index: 2,
        label: "Hybrid RAG (pgvector + BM25 RRF)",
        state: getState("rag_retrieval"),
        detail: shortCircuited
          ? "Skipped at AST gate"
          : ragSpan
            ? `Matched ${liveRag.length} ADR chunk${liveRag.length === 1 ? "" : "s"}`
            : isRunning && liveStage === "rag_retrieval"
              ? "Querying PostgreSQL RRF..."
              : "Waiting for Stage 1",
        meta: shortCircuited
          ? "0ms · skipped"
          : ragSpan
            ? `${ragSpan.durationMs.toFixed(0)}ms · ${liveRag.length} chunks`
            : "",
      },
      {
        key: "llm_audit",
        index: 3,
        label: "Structured Remediation (Gemini + Zod)",
        state: getState("llm_audit"),
        detail: shortCircuited
          ? "Skipped · zero LLM tokens consumed"
          : llmSpan
            ? activeRun?.llmReport?.promptInjectionDetected
              ? "Prompt injection flagged and contained"
              : `${activeRun?.llmReport?.findings.length ?? 0} grounded finding(s)`
            : isRunning && liveStage === "llm_audit"
              ? "Synthesizing Zod report..."
              : "Waiting for Stage 2",
        meta: shortCircuited
          ? "0ms · $0.00"
          : llmSpan
            ? `${llmSpan.durationMs.toFixed(0)}ms · ${activeRun ? `${activeRun.tokensUsed.toLocaleString()} tok` : "valid"}`
            : "",
      },
      {
        key: "mcp_gate",
        index: 4,
        label: "MCP Tool Gate (Approval Boundary)",
        state: getState("mcp_gate"),
        detail: shortCircuited
          ? "PR blocked before LLM invocation"
          : mcpSpan
            ? activeProposal?.status === "blocked_injection"
              ? "Write tool locked · injection blocked"
              : activeProposal?.status === "pending"
                ? "Scoped patch awaiting human approval"
                : activeProposal?.status === "approved"
                  ? "Approved and recorded in audit log"
                  : activeProposal?.status === "rejected"
                    ? "Rejected and recorded in audit log"
                    : "No write action proposed"
            : isRunning && liveStage === "mcp_gate"
              ? "Evaluating policy gate..."
              : "Waiting for Stage 3",
        meta: shortCircuited ? "blocked" : mcpSpan ? `${mcpSpan.durationMs.toFixed(1)}ms` : "",
      },
    ];
  }, [activeProposal, activeRun, isRunning, liveFindings.length, liveRag.length, liveSpans, liveStage]);

  const totalLatencyMs = useMemo(() => {
    const spans = activeRun?.spans ?? Object.values(liveSpans);
    if (spans.length === 0) return null;
    return spans.reduce((acc, s) => acc + s.durationMs, 0);
  }, [activeRun, liveSpans]);

  const pipelineStatus = useMemo((): { text: string; tone: BadgeTone; loading?: boolean } => {
    if (isRunning) return { text: "RUNNING", tone: "warning", loading: true };
    if (!activeRun) return { text: "IDLE", tone: "neutral" };
    if (activeRun.status === "short_circuited") return { text: "SHORT-CIRCUITED", tone: "error" };
    if (activeRun.status === "blocked") return { text: "BLOCKED", tone: "error" };
    if (activeRun.status === "awaiting_approval") {
      if (activeProposal?.status === "approved") return { text: "APPROVED", tone: "success" };
      if (activeProposal?.status === "rejected") return { text: "REJECTED", tone: "neutral" };
      return { text: "AWAITING APPROVAL", tone: "warning" };
    }
    if (activeRun.status === "failed") return { text: "FAILED", tone: "error" };
    return { text: "COMPLETED", tone: "success" };
  }, [activeProposal, activeRun, isRunning]);

  const findingsByLine = useMemo(() => {
    const map = new Map<
      number,
      Array<{ rule: string; severity: string; source: string; message: string }>
    >();
    for (const f of liveFindings) {
      const list = map.get(f.line) ?? [];
      list.push({
        rule: f.ruleId,
        severity: f.severity,
        source: "ts-morph AST",
        message: f.message,
      });
      map.set(f.line, list);
    }
    const llmFindings: AuditReportFinding[] = activeRun?.llmReport?.findings ?? [];
    for (const f of llmFindings) {
      const targetLine = f.line ?? 1;
      const list = map.get(targetLine) ?? [];
      list.push({
        rule: f.adrCitations[0] ? f.adrCitations[0].split("/").pop() ?? f.title : f.title,
        severity: f.severity,
        source: f.adrCitations[0] ?? "Gemini ADR Audit",
        message: f.explanation,
      });
      map.set(targetLine, list);
    }
    return map;
  }, [activeRun, liveFindings]);

  const primaryFile = selectedFixture?.files[0] ?? null;
  const codeLines = useMemo(() => primaryFile?.content.split("\n") ?? [], [primaryFile]);

  return (
    <>
      <SlowEngineBanner visible={slowEngine} />

      {error ? (
        <div
          role="alert"
          className="rounded-lg border border-error/30 bg-light-error-container px-4 py-3 font-mono text-[12px] text-light-on-error-container dark:bg-dark-error-container dark:text-dark-on-error-container"
        >
          {error}
        </div>
      ) : null}

      {/* Top Scenario Selector Bar */}
      <section aria-label="PR Test Scenarios" className="flex flex-col gap-4 lg:flex-row lg:items-stretch">
        <div className="grid flex-1 grid-cols-1 items-stretch gap-4 md:grid-cols-3">
          {loadingFixtures
            ? [0, 1, 2].map((i) => (
                <div
                  key={i}
                  className="flex h-[118px] flex-col justify-between rounded-lg border border-light-border bg-light-surface p-5 dark:border-dark-border dark:bg-dark-surface"
                >
                  <div className="flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2">
                      <Skeleton className="h-4 w-40" />
                      <Skeleton className="h-3.5 w-12" />
                    </div>
                    <Skeleton className="h-3.5 w-full" />
                  </div>
                  <Skeleton className="h-5 w-36" />
                </div>
              ))
            : fixtures.map((fixture) => {
                const active = fixture.id === selectedId;
                return (
                  <button
                    key={fixture.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => handleSelectFixture(fixture.id)}
                    className={`flex h-full flex-col justify-between gap-2.5 rounded-lg p-5 text-left transition-colors duration-150 ${
                      active
                        ? "border-[1.5px] border-light-primary bg-light-surface dark:border-dark-primary dark:bg-dark-surface"
                        : "border border-light-border bg-light-canvas hover:bg-light-surface dark:border-dark-border dark:bg-dark-canvas dark:hover:bg-dark-surface"
                    }`}
                  >
                    <div className="flex flex-col gap-1">
                      <div className="flex items-center justify-between gap-2">
                        <h2 className="text-[14px] font-semibold text-light-on-canvas dark:text-dark-on-canvas">
                          {getFixtureShortTitle(fixture)}
                        </h2>
                        <span className="font-mono text-[10px] font-medium tracking-wider text-light-secondary-ink dark:text-dark-secondary-ink">
                          {getFixtureKindLabel(fixture.id)}
                        </span>
                      </div>
                      <p className="line-clamp-2 text-[12px] text-light-secondary-ink dark:text-dark-secondary-ink">
                        {fixture.title}
                      </p>
                    </div>
                    <div>
                      <span
                        className={`inline-flex items-center rounded-sm border border-light-border px-2 py-0.5 font-mono text-[10.5px] font-medium tabular-nums dark:border-dark-border ${
                          active
                            ? "bg-light-canvas text-light-on-canvas dark:bg-dark-canvas dark:text-dark-on-canvas"
                            : "bg-light-surface text-light-secondary-ink dark:bg-dark-surface dark:text-dark-secondary-ink"
                        }`}
                      >
                        {getFixtureBadge(fixture.id)}
                      </span>
                    </div>
                  </button>
                );
              })}
        </div>

        <div className="flex shrink-0 flex-col justify-center gap-2">
          <button
            type="button"
            disabled={!selectedFixture || isRunning}
            onClick={() => void handleRunAudit()}
            className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg bg-light-primary px-6 py-3 text-[13px] font-medium text-light-on-primary transition-opacity duration-150 hover:opacity-90 disabled:opacity-50 dark:bg-dark-primary dark:text-dark-on-primary"
          >
            {isRunning ? (
              <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.75} />
            ) : (
              <Play className="h-4 w-4" strokeWidth={1.75} />
            )}
            <span>{isRunning ? "Auditing..." : "Run Live Audit"}</span>
          </button>
          <label className="flex cursor-pointer items-center justify-center gap-1.5 font-mono text-[11px] text-light-secondary-ink dark:text-dark-secondary-ink">
            <input
              type="checkbox"
              checked={forceFresh}
              onChange={(e) => setForceFresh(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-light-border accent-light-primary dark:border-dark-border dark:accent-dark-primary"
            />
            <span>Force Fresh Run</span>
          </label>
        </div>
      </section>

      {/* Main Split Workspace (55% Diff / 45% Pipeline + MCP Gate) */}
      <section className="grid grid-cols-1 items-stretch gap-6 lg:grid-cols-[55fr_45fr]">
        {/* Left Pane: Monospace Diff Viewer */}
        <article className="flex flex-col overflow-hidden rounded-lg border border-light-border bg-light-surface dark:border-dark-border dark:bg-dark-surface">
          <header className="flex flex-wrap items-center justify-between gap-2 border-b border-light-border bg-light-canvas px-6 py-3.5 dark:border-dark-border dark:bg-dark-canvas">
            <div className="flex items-center gap-2">
              <h2 className="text-[14px] font-semibold text-light-on-canvas dark:text-dark-on-canvas">
                Pull Request Diff
              </h2>
              <span className="text-light-secondary-ink dark:text-dark-secondary-ink">·</span>
              <span className="font-mono text-[12px] text-light-secondary-ink dark:text-dark-secondary-ink">
                {loadingFixtures ? <Skeleton className="inline-block h-3.5 w-40 align-middle" /> : primaryFile?.path ?? "—"}
              </span>
            </div>
            <span className="font-mono text-[11px] text-light-secondary-ink tabular-nums dark:text-dark-secondary-ink">
              {selectedFixture ? `commit ${selectedFixture.headSha}` : ""}
            </span>
          </header>

          <div className="flex-1 overflow-x-auto bg-light-canvas p-5 dark:bg-dark-canvas">
            {loadingFixtures ? (
              <div className="flex flex-col gap-2.5 rounded border border-light-border p-4 dark:border-dark-border">
                {[85, 65, 92, 50, 78, 88, 45, 70, 60, 82].map((w, i) => (
                  <div key={i} className="flex items-center gap-4">
                    <Skeleton className="h-3 w-6 shrink-0" />
                    <Skeleton className="h-3" />
                    <div style={{ width: `${w}%` }} className="skeleton-shimmer h-3 rounded-sm" />
                  </div>
                ))}
              </div>
            ) : selectedFixture ? (
              <div className="overflow-hidden rounded border border-light-border font-mono text-[12px] tabular-nums dark:border-dark-border">
                {codeLines.map((lineText, idx) => {
                  const lineNo = idx + 1;
                  const annotations = findingsByLine.get(lineNo) ?? [];
                  const hasCritical = annotations.some((a) => a.severity === "critical");
                  const hasWarn = annotations.some(
                    (a) => a.severity === "high" || a.severity === "medium",
                  );

                  return (
                    <div key={lineNo}>
                      <div
                        className={`grid grid-cols-[44px_1fr] px-2.5 py-0.5 transition-colors duration-150 ${
                          hasCritical
                            ? "bg-light-error-container text-light-on-error-container dark:bg-dark-error-container dark:text-dark-on-error-container"
                            : hasWarn
                              ? "bg-light-warning-container text-light-on-warning-container dark:bg-dark-warning-container dark:text-dark-on-warning-container"
                              : "text-light-on-surface dark:text-dark-on-surface"
                        }`}
                      >
                        <span className="select-none opacity-55">{lineNo}</span>
                        <span className="whitespace-pre">{lineText || " "}</span>
                      </div>

                      {annotations.map((note, noteIdx) => (
                        <div
                          key={`${lineNo}-${noteIdx}`}
                          className="flex flex-col gap-1.5 border-y border-light-border bg-light-surface px-4 py-3 font-sans dark:border-dark-border dark:bg-dark-surface"
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            <StatusPill tone={severityTone(note.severity)}>
                              {note.severity} · {note.rule}
                            </StatusPill>
                            <span className="font-mono text-[11px] text-light-secondary-ink dark:text-dark-secondary-ink">
                              {note.source}
                            </span>
                          </div>
                          <p className="text-[13px] leading-5 text-light-on-surface dark:text-dark-on-surface">
                            {note.message}
                          </p>
                        </div>
                      ))}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="py-12 text-center font-mono text-[12px] text-light-secondary-ink dark:text-dark-secondary-ink">
                Select a fixture to inspect its source diff.
              </div>
            )}
          </div>
        </article>

        {/* Right Pane: 4-Stage Pipeline Stepper + MCP Approval Card */}
        <article className="flex flex-col justify-between overflow-hidden rounded-lg border border-light-border bg-light-surface dark:border-dark-border dark:bg-dark-surface">
          <div>
            <header className="flex items-center justify-between gap-2 border-b border-light-border bg-light-canvas px-6 py-3.5 dark:border-dark-border dark:bg-dark-canvas">
              <h2 className="text-[14px] font-semibold text-light-on-canvas dark:text-dark-on-canvas">
                Pipeline Execution
              </h2>
              <StatusPill tone={pipelineStatus.tone} loading={pipelineStatus.loading}>
                {pipelineStatus.text}
              </StatusPill>
            </header>

            <div className="flex flex-col divide-y divide-light-border px-6 py-2 dark:divide-dark-border">
              {stages.map((stage) => (
                <div key={stage.key} className="flex items-start justify-between gap-4 py-4">
                  <div className="flex flex-col gap-0.5">
                    <div className="flex items-center gap-2">
                      <StageIcon state={stage.state} />
                      <span className="font-mono text-[11px] text-light-secondary-ink tabular-nums dark:text-dark-secondary-ink">
                        0{stage.index}
                      </span>
                      <span className="text-[13px] font-semibold text-light-on-surface dark:text-dark-on-surface">
                        {stage.label}
                      </span>
                    </div>
                    <span className="pl-[26px] text-[12px] text-light-secondary-ink dark:text-dark-secondary-ink">
                      {stage.detail}
                    </span>
                  </div>
                  <span className="shrink-0 font-mono text-[11px] font-medium text-light-secondary-ink tabular-nums dark:text-dark-secondary-ink">
                    {stage.state === "running" ? <Skeleton className="h-3.5 w-14" /> : stage.meta}
                  </span>
                </div>
              ))}
            </div>
          </div>

          {/* Interactive MCP Gate / Status Card */}
          <div className="px-6 pb-6">
            {activeRun?.status === "blocked" || activeProposal?.status === "blocked_injection" ? (
              <article className="flex flex-col gap-3 rounded-lg border border-error/30 bg-light-error-container p-5 dark:bg-dark-error-container">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[12px] font-semibold text-light-on-error-container dark:text-dark-on-error-container">
                    propose_pr_patch
                  </span>
                  <StatusPill tone="error">INJECTION BLOCKED</StatusPill>
                </div>
                <p className="text-[13px] leading-5 text-light-on-error-container dark:text-dark-on-error-container">
                  {activeRun?.llmReport?.injectionEvidence ??
                    "Indirect prompt injection detected. Write gate locked and recorded immutably."}
                </p>
                <span className="font-mono text-[11px] text-light-on-error-container/80 dark:text-dark-on-error-container/80">
                  status: blocked_injection (immutable)
                </span>
              </article>
            ) : activeRun?.status === "short_circuited" ? (
              <article className="flex flex-col gap-2 rounded-lg border border-light-border bg-light-canvas p-5 dark:border-dark-border dark:bg-dark-canvas">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[12px] font-semibold text-light-on-canvas dark:text-dark-on-canvas">
                    stage_1_short_circuit
                  </span>
                  <StatusPill tone="success">$0.00 · 0 TOKENS</StatusPill>
                </div>
                <p className="text-[13px] leading-5 text-light-secondary-ink dark:text-dark-secondary-ink">
                  Critical AST violation halted the pipeline before any embedding or Gemini call.
                </p>
              </article>
            ) : activeProposal ? (
              <article className="flex flex-col gap-4 rounded-lg border border-light-border bg-light-canvas p-5 dark:border-dark-border dark:bg-dark-canvas">
                <header className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono text-[12px] font-semibold text-light-on-canvas dark:text-dark-on-canvas">
                    {activeProposal.toolName}
                  </span>
                  <StatusPill
                    tone={
                      activeProposal.status === "approved"
                        ? "success"
                        : activeProposal.status === "rejected"
                          ? "neutral"
                          : "warning"
                    }
                  >
                    {activeProposal.status === "pending" ? "AWAITING APPROVAL" : activeProposal.status}
                  </StatusPill>
                </header>

                <div className="grid grid-cols-1 gap-2 font-mono text-[11px] text-light-secondary-ink sm:grid-cols-2 dark:text-dark-secondary-ink">
                  <div className="flex flex-col gap-0.5">
                    <span>SCOPED FILE PATH</span>
                    <span className="truncate text-light-on-canvas dark:text-dark-on-canvas">
                      {activeProposal.targetPath}
                    </span>
                  </div>
                  <div className="flex flex-col gap-0.5">
                    <span>IDEMPOTENCY KEY</span>
                    <span className="truncate text-light-on-canvas dark:text-dark-on-canvas">
                      {activeProposal.idempotencyKey}
                    </span>
                  </div>
                </div>

                {decisionError ? (
                  <p className="font-mono text-[11px] text-error">{decisionError}</p>
                ) : null}

                {activeProposal.status === "pending" ? (
                  <div className="flex items-center gap-2 border-t border-light-border pt-3 dark:border-dark-border">
                    <button
                      type="button"
                      disabled={deciding}
                      onClick={() => void handleProposalDecision("approved")}
                      className="inline-flex items-center gap-1.5 rounded bg-light-primary px-4 py-2 text-[13px] font-medium text-light-on-primary transition-opacity hover:opacity-90 disabled:opacity-50 dark:bg-dark-primary dark:text-dark-on-primary"
                    >
                      {deciding ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                      <span>Approve Patch</span>
                    </button>
                    <button
                      type="button"
                      disabled={deciding}
                      onClick={() => void handleProposalDecision("rejected")}
                      className="rounded border border-light-border bg-light-canvas px-4 py-2 text-[13px] font-medium text-light-on-canvas transition-colors hover:bg-light-surface disabled:opacity-50 dark:border-dark-border dark:bg-dark-canvas dark:text-dark-on-canvas dark:hover:bg-dark-surface"
                    >
                      Reject
                    </button>
                  </div>
                ) : (
                  <div className="border-t border-light-border pt-3 font-mono text-[11px] text-light-secondary-ink dark:border-dark-border dark:text-dark-secondary-ink">
                    Recorded as {activeProposal.status} by {activeProposal.decidedBy ?? "reviewer"}
                  </div>
                )}
              </article>
            ) : (
              <div className="rounded-lg border border-dashed border-light-border bg-light-canvas p-5 font-mono text-[12px] text-light-secondary-ink dark:border-dark-border dark:bg-dark-canvas dark:text-dark-secondary-ink">
                Select a fixture and click <strong>Run Live Audit</strong> to stream execution across
                AST, Hybrid RAG, Gemini, and the MCP policy gate.
              </div>
            )}
          </div>
        </article>
      </section>

      {/* Bottom 4-Cell Telemetry Strip */}
      <section
        aria-label="Execution Telemetry"
        className="grid grid-cols-1 divide-y divide-light-border overflow-hidden rounded-lg border border-light-border bg-light-surface sm:grid-cols-2 sm:divide-x sm:divide-y-0 lg:grid-cols-4 dark:divide-dark-border dark:border-dark-border dark:bg-dark-surface"
      >
        <div className="px-6 py-4 font-mono text-[12px] font-medium text-light-on-surface tabular-nums dark:text-dark-on-surface">
          LATENCY: {totalLatencyMs !== null ? `${totalLatencyMs.toFixed(0)}ms` : "—"}
        </div>
        <div className="px-6 py-4 font-mono text-[12px] font-medium text-light-on-surface tabular-nums dark:text-dark-on-surface">
          TOKENS: {activeRun ? activeRun.tokensUsed.toLocaleString() : "—"}
        </div>
        <div className="px-6 py-4 font-mono text-[12px] font-medium text-light-on-surface tabular-nums dark:text-dark-on-surface">
          COST: {activeRun ? `$${activeRun.costUsd.toFixed(6)}` : "—"}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 px-6 py-4 font-mono text-[12px] font-medium text-light-on-surface dark:text-dark-on-surface">
          {activeRunId ? (
            <Link href={`/runs/${activeRunId}`} className="inline-flex items-center gap-1 hover:underline">
              <span>Inspect Run</span>
              <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.75} />
            </Link>
          ) : (
            <span className="text-light-secondary-ink dark:text-dark-secondary-ink">TRACE: —</span>
          )}
          {activeRun?.langfuseTraceId ? (
            <a
              href={getLangfuseTraceUrl(activeRun.langfuseTraceId, langfuseProjectId)}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 hover:underline"
            >
              <span>Langfuse</span>
              <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.75} />
            </a>
          ) : null}
        </div>
      </section>
    </>
  );
}
