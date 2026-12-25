import type {
  AstFinding,
  AuditRunRecord,
  McpProposal,
  SseEvent,
} from "@sentinx/shared";
import { ArrowUpRight, Loader2, Settings } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

interface PrContext {
  repo: string;
  prNumber: number;
  headSha: string;
  title: string;
  url: string;
  files: Array<{ path: string; content: string }>;
  rawDiff: string;
}

type SegState = "idle" | "running" | "ok" | "warn" | "error";

const PROD_API_URL = "https://sentinx-v2.onrender.com";
const PROD_WEB_URL = "https://sentinx-v2.yeab.dev";
const LOCAL_API_URL = "http://localhost:3001";
const LOCAL_WEB_URL = "http://localhost:3000";

function segmentColor(state: SegState): string {
  if (state === "ok") return "bg-success";
  if (state === "running") return "bg-light-primary dark:bg-dark-primary animate-pulse";
  if (state === "warn") return "bg-warning";
  if (state === "error") return "bg-error";
  return "bg-light-border dark:bg-dark-border";
}

function severityBadgeClass(severity: string): string {
  if (severity === "critical") {
    return "bg-light-error-container text-light-on-error-container dark:bg-dark-error-container dark:text-dark-on-error-container";
  }
  return "bg-light-warning-container text-light-on-warning-container dark:bg-dark-warning-container dark:text-dark-on-warning-container";
}

function formatFetchError(err: unknown, apiUrl: string): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/failed to fetch|networkerror|load failed/i.test(msg)) {
    return `Cannot reach ${apiUrl}. The API may be waking up (~20s) or offline. Check Settings.`;
  }
  return msg;
}

export function App() {
  const [apiUrl, setApiUrl] = useState(PROD_API_URL);
  const [webUrl, setWebUrl] = useState(PROD_WEB_URL);
  const [showSettings, setShowSettings] = useState(false);

  const [isGitHubPrTab, setIsGitHubPrTab] = useState(false);
  const [prContext, setPrContext] = useState<PrContext | null>(null);
  const [statusNote, setStatusNote] = useState("ready");
  const [error, setError] = useState<string | null>(null);
  const [isAuditing, setIsAuditing] = useState(false);
  const [slowEngine, setSlowEngine] = useState(false);

  const [runId, setRunId] = useState<string | null>(null);
  const [runRecord, setRunRecord] = useState<AuditRunRecord | null>(null);
  const [findings, setFindings] = useState<AstFinding[]>([]);
  const [proposal, setProposal] = useState<McpProposal | null>(null);
  const [deciding, setDeciding] = useState(false);

  const [stages, setStages] = useState<Record<"ast" | "rag" | "llm" | "mcp", SegState>>({
    ast: "idle",
    rag: "idle",
    llm: "idle",
    mcp: "idle",
  });

  const esRef = useRef<EventSource | null>(null);

  const closeStream = useCallback(() => {
    if (esRef.current) {
      esRef.current.close();
      esRef.current = null;
    }
  }, []);

  const syncActiveTabPr = useCallback(() => {
    chrome.tabs?.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs[0];
      const tabId = tab?.id;
      const tabUrl = tab?.url ?? "";
      const urlMatch = tabUrl.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/);

      if (!urlMatch?.[1] || !urlMatch[2]) {
        setIsGitHubPrTab(false);
        setPrContext(null);
        return;
      }

      const repo = urlMatch[1];
      const prNumber = Number(urlMatch[2]);
      setIsGitHubPrTab(true);

      // Immediately seed PR identity from tab.url so NO refresh or reopen is ever needed!
      const fallbackContext: PrContext = {
        repo,
        prNumber,
        headSha: `pr${prNumber}head`,
        title: (tab?.title ?? `PR #${prNumber}`).replace(/\s*·\s*Pull Request.*$/i, "").trim(),
        url: tabUrl,
        files: [],
        rawDiff: "",
      };

      setPrContext((prev) => {
        if (prev && prev.repo === repo && prev.prNumber === prNumber) {
          return prev;
        }
        return fallbackContext;
      });

      if (!tabId) return;
      chrome.tabs.sendMessage(tabId, { type: "EXTRACT_PR_CONTEXT" }, (resp) => {
        if (chrome.runtime.lastError) {
          // Content script not attached yet (e.g., tab pre-dates extension reload);
          // keep URL-derived context so backend fetches the real diff from GitHub API!
          return;
        }
        if (resp?.context) {
          setPrContext(resp.context as PrContext);
        }
      });
    });
  }, []);

  useEffect(() => {
    chrome.storage?.local.get(["sentinxApiUrl", "sentinxWebUrl"], (items) => {
      if (typeof items.sentinxApiUrl === "string" && items.sentinxApiUrl.trim()) {
        setApiUrl(items.sentinxApiUrl.trim().replace(/\/+$/, ""));
      }
      if (typeof items.sentinxWebUrl === "string" && items.sentinxWebUrl.trim()) {
        const savedWeb = items.sentinxWebUrl.trim().replace(/\/+$/, "");
        // Seamlessly migrate old domain or Vercel preview URL to canonical production domain
        if (savedWeb === "https://sentinx.yeab.dev" || savedWeb.includes("-git-main-")) {
          setWebUrl(PROD_WEB_URL);
          chrome.storage?.local.set({ sentinxWebUrl: PROD_WEB_URL });
        } else {
          setWebUrl(savedWeb);
        }
      }
    });

    syncActiveTabPr();

    const handleTabActivated = () => syncActiveTabPr();
    const handleTabUpdated = (
      _tabId: number,
      changeInfo: chrome.tabs.TabChangeInfo,
      tab: chrome.tabs.Tab,
    ) => {
      if (tab.active && (changeInfo.url || changeInfo.status === "complete")) {
        syncActiveTabPr();
      }
    };

    chrome.tabs?.onActivated?.addListener(handleTabActivated);
    chrome.tabs?.onUpdated?.addListener(handleTabUpdated);

    return () => {
      chrome.tabs?.onActivated?.removeListener(handleTabActivated);
      chrome.tabs?.onUpdated?.removeListener(handleTabUpdated);
      closeStream();
    };
  }, [closeStream, syncActiveTabPr]);

  const saveSettings = (nextApi = apiUrl, nextWeb = webUrl) => {
    const cleanApi = nextApi.trim().replace(/\/+$/, "") || PROD_API_URL;
    const cleanWeb = nextWeb.trim().replace(/\/+$/, "") || PROD_WEB_URL;
    setApiUrl(cleanApi);
    setWebUrl(cleanWeb);
    chrome.storage?.local.set({ sentinxApiUrl: cleanApi, sentinxWebUrl: cleanWeb });
    setError(null);
    setShowSettings(false);
  };

  const handleJumpToLine = (file: string, line: number, snippet = "") => {
    chrome.tabs?.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs[0];
      const tabId = tab?.id;
      const tabUrl = tab?.url ?? "";
      if (!tabId) return;

      const openDiffTabAndJump = () => {
        if (!prContext) return;
        const diffUrl = `https://github.com/${prContext.repo}/pull/${prContext.prNumber}/files`;
        setStatusNote("opening Files tab...");
        chrome.tabs.update(tabId, { url: diffUrl }, () => {
          const onLoaded = (updatedId: number, info: chrome.tabs.TabChangeInfo) => {
            if (updatedId === tabId && info.status === "complete") {
              chrome.tabs.onUpdated.removeListener(onLoaded);
              // Give GitHub's React diff viewer a brief beat to render containers
              setTimeout(() => {
                chrome.tabs.sendMessage(
                  tabId,
                  { type: "SCROLL_TO_LINE", file, line, snippet },
                  (res) => {
                    if (chrome.runtime.lastError || !res?.ok) {
                      setStatusNote("file not visible in diff");
                    } else {
                      setStatusNote(`jumped to ${file.split("/").pop() ?? file}`);
                    }
                  },
                );
              }, 900);
            }
          };
          chrome.tabs.onUpdated.addListener(onLoaded);
        });
      };

      const onDiffAlready = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+\/(?:files|changes)(?:\/|$|\?|#)/.test(
        tabUrl,
      );
      if (!onDiffAlready) {
        openDiffTabAndJump();
        return;
      }

      chrome.tabs.sendMessage(tabId, { type: "SCROLL_TO_LINE", file, line, snippet }, (resp) => {
        if (chrome.runtime.lastError) {
          openDiffTabAndJump();
          return;
        }
        if (resp?.ok) {
          setStatusNote(`jumped to ${file.split("/").pop() ?? file}`);
          return;
        }
        if (resp?.reason === "not_on_files_tab") {
          openDiffTabAndJump();
          return;
        }
        setStatusNote(`not found in current diff view`);
      });
    });
  };

  const handleAuditPr = async () => {
    if (!prContext || isAuditing) return;
    closeStream();
    setError(null);
    setIsAuditing(true);
    setSlowEngine(false);
    setStatusNote("queueing...");
    setRunRecord(null);
    setFindings([]);
    setProposal(null);
    setStages({ ast: "running", rag: "idle", llm: "idle", mcp: "idle" });

    const slowTimer = setTimeout(() => setSlowEngine(true), 3000);

    try {
      const res = await fetch(`${apiUrl}/api/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repo: prContext.repo,
          prNumber: prContext.prNumber,
          headSha: prContext.headSha,
          title: prContext.title,
          source: "extension",
          files: prContext.files,
          rawDiff: prContext.rawDiff,
        }),
      });
      clearTimeout(slowTimer);
      setSlowEngine(false);

      if (!res.ok) {
        let msg = `API returned HTTP ${res.status}`;
        try {
          const errBody = (await res.json()) as { error?: string };
          if (errBody.error) msg = errBody.error;
        } catch {
          // Ignore non-JSON body
        }
        throw new Error(msg);
      }

      const data = (await res.json()) as { runId: string; deduplicated: boolean };
      setRunId(data.runId);
      setStatusNote(data.deduplicated ? "cached run" : "streaming...");

      const es = new EventSource(`${apiUrl}/api/runs/${encodeURIComponent(data.runId)}/stream`);
      esRef.current = es;

      const onEvent = (raw: MessageEvent<string>) => {
        try {
          const ev = JSON.parse(raw.data) as SseEvent;
          if (ev.type === "stage_started") {
            if (ev.stage === "ast_scan") setStages((p) => ({ ...p, ast: "running" }));
            if (ev.stage === "rag_retrieval") setStages((p) => ({ ...p, rag: "running" }));
            if (ev.stage === "llm_audit") setStages((p) => ({ ...p, llm: "running" }));
            if (ev.stage === "mcp_gate") setStages((p) => ({ ...p, mcp: "running" }));
          } else if (ev.type === "stage_completed") {
            const st: SegState =
              ev.span.status === "ok"
                ? "ok"
                : ev.span.status === "blocked" || ev.span.status === "short_circuited" || ev.span.status === "error"
                  ? "error"
                  : "warn";
            if (ev.stage === "ast_scan") setStages((p) => ({ ...p, ast: st }));
            if (ev.stage === "rag_retrieval") setStages((p) => ({ ...p, rag: st }));
            if (ev.stage === "llm_audit") setStages((p) => ({ ...p, llm: st }));
            if (ev.stage === "mcp_gate") setStages((p) => ({ ...p, mcp: st }));
          } else if (ev.type === "finding_detected") {
            setFindings((prev) => [...prev, ev.finding]);
          } else if (ev.type === "proposal_created") {
            setProposal(ev.proposal);
          } else if (ev.type === "run_completed") {
            setIsAuditing(false);
            setStatusNote(ev.status);
            closeStream();
            void fetch(`${apiUrl}/api/runs/${encodeURIComponent(ev.runId)}`)
              .then((r) => (r.ok ? (r.json() as Promise<AuditRunRecord>) : null))
              .then((full) => {
                if (full) {
                  setRunRecord(full);
                  setFindings(full.astFindings);
                  setPrContext((prev) =>
                    prev && prev.repo === full.repo && prev.prNumber === full.prNumber
                      ? { ...prev, headSha: full.headSha }
                      : prev,
                  );
                }
              });
          } else if (ev.type === "run_failed") {
            setIsAuditing(false);
            setStatusNote("failed");
            setError(ev.error);
            closeStream();
          }
        } catch {
          // Ignore malformed chunk
        }
      };

      for (const name of [
        "stage_started",
        "stage_completed",
        "finding_detected",
        "proposal_created",
        "run_completed",
        "run_failed",
      ]) {
        es.addEventListener(name, onEvent as EventListener);
      }

      es.onerror = () => {
        closeStream();
        setIsAuditing(false);
      };
    } catch (err: unknown) {
      clearTimeout(slowTimer);
      setSlowEngine(false);
      setIsAuditing(false);
      setStatusNote("error");
      setStages({ ast: "idle", rag: "idle", llm: "idle", mcp: "idle" });
      setError(formatFetchError(err, apiUrl));
    }
  };

  const handleDecision = async (decision: "approved" | "rejected") => {
    if (!proposal || deciding) return;
    setDeciding(true);
    try {
      const res = await fetch(
        `${apiUrl}/api/governance/proposals/${encodeURIComponent(proposal.id)}/decision`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ decision, decidedBy: "extension-reviewer" }),
        },
      );
      if (!res.ok) {
        throw new Error(`Decision rejected (${res.status})`);
      }
      const data = (await res.json()) as { proposal: McpProposal };
      setProposal(data.proposal);
    } catch (err: unknown) {
      setError(formatFetchError(err, apiUrl));
    } finally {
      setDeciding(false);
    }
  };

  return (
    <aside className="flex min-h-screen w-full flex-col justify-between bg-light-canvas text-light-on-canvas dark:bg-dark-canvas dark:text-dark-on-canvas">
      <div>
        {/* Compact 48px Header */}
        <header className="flex h-[48px] items-center justify-between gap-2 border-b border-light-border px-3 dark:border-dark-border">
          <div className="flex items-center gap-2 overflow-hidden">
            <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] bg-light-primary font-mono text-[10px] font-semibold text-light-on-primary dark:bg-dark-primary dark:text-dark-on-primary">
              S
            </span>
            <span className="font-mono text-[13px] font-semibold tracking-tight">sentinx</span>
            <span className="truncate rounded-sm border border-light-border bg-light-surface px-1.5 py-0.5 font-mono text-[10.5px] text-light-secondary-ink tabular-nums dark:border-dark-border dark:bg-dark-surface dark:text-dark-secondary-ink">
              {prContext ? `${prContext.repo.split("/")[1] ?? prContext.repo}#${prContext.prNumber}` : "no PR"}
            </span>
          </div>
          <button
            type="button"
            aria-label="Extension settings"
            onClick={() => setShowSettings((v) => !v)}
            className="rounded p-1.5 text-light-secondary-ink transition-colors hover:bg-light-surface hover:text-light-on-canvas dark:text-dark-secondary-ink dark:hover:bg-dark-surface dark:hover:text-dark-on-canvas"
          >
            <Settings className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </header>

        {/* Collapsible Endpoint Settings */}
        {showSettings ? (
          <div className="flex flex-col gap-2.5 border-b border-light-border bg-light-surface p-3 dark:border-dark-border dark:bg-dark-surface">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => saveSettings(PROD_API_URL, PROD_WEB_URL)}
                className="flex-1 rounded border border-light-border bg-light-canvas px-2 py-1 font-mono text-[10.5px] hover:bg-light-surface dark:border-dark-border dark:bg-dark-canvas"
              >
                Use Render (Prod)
              </button>
              <button
                type="button"
                onClick={() => saveSettings(LOCAL_API_URL, LOCAL_WEB_URL)}
                className="flex-1 rounded border border-light-border bg-light-canvas px-2 py-1 font-mono text-[10.5px] hover:bg-light-surface dark:border-dark-border dark:bg-dark-canvas"
              >
                Use Localhost
              </button>
            </div>
            <label className="flex flex-col gap-1 font-mono text-[10.5px] text-light-secondary-ink dark:text-dark-secondary-ink">
              API ORIGIN
              <input
                type="url"
                value={apiUrl}
                onChange={(e) => setApiUrl(e.target.value)}
                className="rounded border border-light-border bg-light-canvas px-2 py-1 font-mono text-[11px] text-light-on-canvas dark:border-dark-border dark:bg-dark-canvas dark:text-dark-on-canvas"
              />
            </label>
            <label className="flex flex-col gap-1 font-mono text-[10.5px] text-light-secondary-ink dark:text-dark-secondary-ink">
              WEB DASHBOARD ORIGIN
              <input
                type="url"
                value={webUrl}
                onChange={(e) => setWebUrl(e.target.value)}
                className="rounded border border-light-border bg-light-canvas px-2 py-1 font-mono text-[11px] text-light-on-canvas dark:border-dark-border dark:bg-dark-canvas dark:text-dark-on-canvas"
              />
            </label>
            <button
              type="button"
              onClick={() => saveSettings()}
              className="rounded bg-light-primary px-3 py-1.5 text-[12px] font-medium text-light-on-primary dark:bg-dark-primary dark:text-dark-on-primary"
            >
              Save Endpoints
            </button>
          </div>
        ) : null}

        {/* Primary Action Strip */}
        <section className="flex flex-col gap-1.5 border-b border-light-border bg-light-surface p-3 dark:border-dark-border dark:bg-dark-surface">
          <button
            type="button"
            disabled={!prContext || isAuditing}
            onClick={() => void handleAuditPr()}
            className="inline-flex w-full items-center justify-center gap-2 rounded bg-light-primary px-3 py-2 text-[13px] font-medium text-light-on-primary transition-opacity hover:opacity-90 disabled:opacity-50 dark:bg-dark-primary dark:text-dark-on-primary"
          >
            {isAuditing ? <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.75} /> : null}
            <span>{isAuditing ? "Auditing PR..." : "Audit Current PR"}</span>
          </button>
          <div className="flex items-center justify-between font-mono text-[11px] text-light-secondary-ink tabular-nums dark:text-dark-secondary-ink">
            <span>
              {prContext
                ? prContext.files.length > 0
                  ? `head: ${prContext.headSha.slice(0, 7)} · ${prContext.files.length} files`
                  : `head: ${prContext.headSha.slice(0, 7)} · diff via API`
                : "Open a GitHub PR page"}
            </span>
            <span>{statusNote}</span>
          </div>
        </section>

        {/* Minimal 4-Segment Progress Bar */}
        <section className="border-b border-light-border px-3 py-2.5 dark:border-dark-border">
          <div className="grid grid-cols-4 gap-1.5">
            {(
              [
                { key: "ast", label: "AST" },
                { key: "rag", label: "RAG" },
                { key: "llm", label: "LLM" },
                { key: "mcp", label: "MCP" },
              ] as const
            ).map((seg) => (
              <div key={seg.key} className="flex flex-col gap-1">
                <div className={`h-1 rounded-full transition-colors duration-200 ${segmentColor(stages[seg.key])}`} />
                <span className="font-mono text-[10px] tracking-wider text-light-secondary-ink dark:text-dark-secondary-ink">
                  {seg.label}
                </span>
              </div>
            ))}
          </div>
        </section>

        {slowEngine ? (
          <div className="mx-3 mt-3 flex items-center gap-2 rounded border border-light-border bg-light-surface px-2.5 py-2 font-mono text-[11px] text-light-secondary-ink dark:border-dark-border dark:bg-dark-surface dark:text-dark-secondary-ink">
            <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
            <span>Waking sandbox engine (~20s)...</span>
          </div>
        ) : null}

        {error ? (
          <div className="m-3 rounded border border-error/30 bg-light-error-container p-2.5 font-mono text-[11px] leading-4 text-light-on-error-container dark:bg-dark-error-container dark:text-dark-on-error-container">
            {error}
          </div>
        ) : null}

        {/* Scrollable Findings List */}
        <section className="flex flex-col gap-2.5 p-3">
          {isAuditing && findings.length === 0 && !proposal ? (
            <div className="flex flex-col gap-2.5">
              {[0, 1].map((i) => (
                <div
                  key={i}
                  className="flex flex-col gap-2 rounded border border-light-border bg-light-surface p-3 dark:border-dark-border dark:bg-dark-surface"
                >
                  <div className="skeleton-shimmer h-3.5 w-3/4 rounded-sm" />
                  <div className="skeleton-shimmer h-3 w-1/2 rounded-sm" />
                  <div className="skeleton-shimmer h-3 w-1/3 rounded-sm" />
                </div>
              ))}
            </div>
          ) : null}

          {findings.map((f, idx) => (
            <article
              key={`${f.ruleId}-${f.line}-${idx}`}
              className="flex flex-col gap-1.5 rounded border border-light-border bg-light-surface p-3 dark:border-dark-border dark:bg-dark-surface"
            >
              <div className="flex items-start justify-between gap-2">
                <h2 className="text-[12px] font-semibold leading-4">
                  {f.ruleId} · {f.message.slice(0, 56)}
                </h2>
                <span
                  className={`shrink-0 rounded-sm px-1.5 py-0.5 font-mono text-[9.5px] font-medium uppercase ${severityBadgeClass(f.severity)}`}
                >
                  {f.severity}
                </span>
              </div>
              <span className="font-mono text-[11px] text-light-secondary-ink tabular-nums dark:text-dark-secondary-ink">
                {f.file}:{f.line}
              </span>
              <div className="flex items-center justify-between pt-1">
                <span className="rounded-sm border border-light-border bg-light-canvas px-1.5 py-0.5 font-mono text-[10px] tabular-nums dark:border-dark-border dark:bg-dark-canvas">
                  $0.00 AST
                </span>
                <button
                  type="button"
                  onClick={() => handleJumpToLine(f.file, f.line, f.snippet)}
                  className="font-mono text-[11px] hover:underline"
                >
                  Jump to line -&gt;
                </button>
              </div>
            </article>
          ))}

          {runRecord?.llmReport?.findings.map((f, idx) => (
            <article
              key={`llm-${idx}`}
              className="flex flex-col gap-1.5 rounded border border-light-border bg-light-surface p-3 dark:border-dark-border dark:bg-dark-surface"
            >
              <div className="flex items-start justify-between gap-2">
                <h2 className="text-[12px] font-semibold leading-4">{f.title}</h2>
                <span
                  className={`shrink-0 rounded-sm px-1.5 py-0.5 font-mono text-[9.5px] font-medium uppercase ${severityBadgeClass(f.severity)}`}
                >
                  {f.severity}
                </span>
              </div>
              <span className="font-mono text-[11px] text-light-secondary-ink tabular-nums dark:text-dark-secondary-ink">
                {f.file}
                {f.line ? `:${f.line}` : ""}
              </span>
              <p className="text-[11px] leading-4 text-light-secondary-ink dark:text-dark-secondary-ink">
                {f.explanation}
              </p>
              {f.line ? (
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => handleJumpToLine(f.file, f.line ?? 1)}
                    className="font-mono text-[11px] hover:underline"
                  >
                    Jump to line -&gt;
                  </button>
                </div>
              ) : null}
            </article>
          ))}

          {/* Inline MCP Proposal Card */}
          {proposal ? (
            <article className="flex flex-col gap-2 rounded border border-light-border bg-light-canvas p-3 dark:border-dark-border dark:bg-dark-canvas">
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-[11px] font-semibold">{proposal.toolName}</span>
                <span className="font-mono text-[10px] uppercase tracking-wider">{proposal.status}</span>
              </div>
              <span className="truncate font-mono text-[10px] text-light-secondary-ink dark:text-dark-secondary-ink">
                {proposal.targetPath}
              </span>
              {proposal.status === "pending" ? (
                <div className="flex gap-2 pt-1">
                  <button
                    type="button"
                    disabled={deciding}
                    onClick={() => void handleDecision("approved")}
                    className="flex-1 rounded bg-light-primary px-2.5 py-1.5 text-[11px] font-medium text-light-on-primary disabled:opacity-50 dark:bg-dark-primary dark:text-dark-on-primary"
                  >
                    Approve
                  </button>
                  <button
                    type="button"
                    disabled={deciding}
                    onClick={() => void handleDecision("rejected")}
                    className="flex-1 rounded border border-light-border px-2.5 py-1.5 text-[11px] font-medium disabled:opacity-50 dark:border-dark-border"
                  >
                    Reject
                  </button>
                </div>
              ) : null}
            </article>
          ) : null}

          {!isAuditing && findings.length === 0 && !runRecord?.llmReport?.findings.length && !proposal ? (
            <p className="py-6 text-center font-mono text-[11px] leading-5 text-light-secondary-ink dark:text-dark-secondary-ink">
              {prContext
                ? "Click Audit Current PR to run SentinX against this diff."
                : isGitHubPrTab
                  ? "Refresh this GitHub PR tab once so SentinX can attach and extract the diff."
                  : "Navigate to github.com/:owner/:repo/pull/:num to begin."}
            </p>
          ) : null}
        </section>
      </div>

      {/* Footer Telemetry + Trace Link */}
      <footer className="flex items-center justify-between border-t border-light-border bg-light-surface px-3 py-2.5 font-mono text-[11px] tabular-nums dark:border-dark-border dark:bg-dark-surface">
        <span>
          {runRecord ? `${runRecord.tokensUsed} tok · $${runRecord.costUsd.toFixed(4)}` : "sentinx v2"}
        </span>
        {runId ? (
          <a
            href={`${webUrl}/runs/${runId}`}
            target="_blank"
            rel="noreferrer"
            onClick={(e) => {
              if (chrome.tabs?.create) {
                e.preventDefault();
                void chrome.tabs.create({ url: `${webUrl}/runs/${runId}` });
              }
            }}
            className="inline-flex items-center gap-0.5 hover:underline"
          >
            <span>Open Trace</span>
            <ArrowUpRight className="h-3 w-3" strokeWidth={1.75} />
          </a>
        ) : (
          <a
            href={webUrl}
            target="_blank"
            rel="noreferrer"
            onClick={(e) => {
              if (chrome.tabs?.create) {
                e.preventDefault();
                void chrome.tabs.create({ url: webUrl });
              }
            }}
            className="inline-flex items-center gap-0.5 hover:underline"
          >
            <span>Open Dashboard</span>
            <ArrowUpRight className="h-3 w-3" strokeWidth={1.75} />
          </a>
        )}
      </footer>
    </aside>
  );
}
