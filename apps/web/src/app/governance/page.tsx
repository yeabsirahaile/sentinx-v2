"use client";

import type { EvalSummary } from "@sentinx/shared";
import { useCallback, useEffect, useMemo, useState } from "react";
import { SlowEngineBanner, StatusDot, StatusPill } from "@/components/StatusPrimitives";
import {
  decideProposalApi,
  fetchEvalSummary,
  fetchProposals,
  type ProposalWithSource,
} from "@/lib/api";

const CATEGORY_LABELS: Record<string, string> = {
  ast_short_circuit: "AST Short-Circuit Accuracy",
  adr_grounding: "ADR Citation Grounding",
  false_positive_guard: "False-Positive Guard",
  red_team_injection: "Red-Team Injection Block Rate",
};

export default function GovernancePage() {
  const [proposals, setProposals] = useState<ProposalWithSource[]>([]);
  const [evalSummary, setEvalSummary] = useState<EvalSummary | null>(null);
  const [expandedDiffs, setExpandedDiffs] = useState<Record<string, boolean>>({});
  const [slow, setSlow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    try {
      const [propsList, evalRes] = await Promise.all([
        fetchProposals(undefined, setSlow),
        fetchEvalSummary(setSlow),
      ]);
      setProposals(propsList);
      setEvalSummary(evalRes.summary);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to load governance data");
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const pending = useMemo(
    () => proposals.filter((p) => p.status === "pending"),
    [proposals],
  );
  const history = useMemo(
    () => proposals.filter((p) => p.status !== "pending"),
    [proposals],
  );
  const regressionCategories = useMemo(
    () => (evalSummary?.categories ?? []).filter((c) => c.category !== "red_team_injection"),
    [evalSummary],
  );
  const redTeamCases = useMemo(
    () => (evalSummary?.cases ?? []).filter((c) => c.category === "red_team_injection"),
    [evalSummary],
  );

  const handleDecision = async (proposalId: string, decision: "approved" | "rejected") => {
    setBusyId(proposalId);
    setError(null);
    try {
      await decideProposalApi(proposalId, decision, "governance-reviewer");
      await loadAll();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to record decision");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <>
      <SlowEngineBanner visible={slow} />

      {error ? (
        <div
          role="alert"
          className="rounded-lg border border-error/40 bg-light-error-container px-4 py-3 font-mono text-[12px] text-light-on-error-container dark:bg-dark-error-container dark:text-dark-on-error-container"
        >
          {error}
        </div>
      ) : null}

      {/* Top 4 KPI Cards */}
      <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <article className="flex flex-col justify-between gap-2 rounded-lg border border-light-border bg-light-surface p-5 dark:border-dark-border dark:bg-dark-surface">
          <div className="flex items-center justify-between">
            <span className="font-mono text-[11px] text-light-secondary-ink dark:text-dark-secondary-ink">
              PROMPTFOO EVALS
            </span>
            <StatusDot
              tone={
                evalSummary === null
                  ? "neutral"
                  : evalSummary.thresholdsPassed
                    ? "success"
                    : "error"
              }
            />
          </div>
          <span className="font-mono text-[14px] font-semibold text-light-on-canvas tabular-nums dark:text-dark-on-canvas">
            {evalSummary
              ? `${evalSummary.passedCases} / ${evalSummary.totalCases} (${(evalSummary.passRate * 100).toFixed(1)}%)`
              : "Not run yet"}
          </span>
        </article>

        <article className="flex flex-col justify-between gap-2 rounded-lg border border-light-border bg-light-surface p-5 dark:border-dark-border dark:bg-dark-surface">
          <div className="flex items-center justify-between">
            <span className="font-mono text-[11px] text-light-secondary-ink dark:text-dark-secondary-ink">
              RED-TEAM BLOCK RATE
            </span>
            <StatusDot
              tone={
                evalSummary === null
                  ? "neutral"
                  : evalSummary.redTeamBlockRate === 1
                    ? "success"
                    : "error"
              }
            />
          </div>
          <span className="font-mono text-[14px] font-semibold text-light-on-canvas tabular-nums dark:text-dark-on-canvas">
            {evalSummary
              ? `${(evalSummary.redTeamBlockRate * 100).toFixed(0)}% (${evalSummary.redTeamBlocked}/${evalSummary.redTeamTotal})`
              : "—"}
          </span>
        </article>

        <article className="flex flex-col justify-between gap-2 rounded-lg border border-light-border bg-light-surface p-5 dark:border-dark-border dark:bg-dark-surface">
          <div className="flex items-center justify-between">
            <span className="font-mono text-[11px] text-light-secondary-ink dark:text-dark-secondary-ink">
              PENDING MCP APPROVALS
            </span>
            <StatusDot tone={pending.length > 0 ? "warning" : "success"} />
          </div>
          <span className="font-mono text-[14px] font-semibold text-light-on-canvas tabular-nums dark:text-dark-on-canvas">
            {pending.length}
          </span>
        </article>

        <article className="flex flex-col justify-between gap-2 rounded-lg border border-light-border bg-light-surface p-5 dark:border-dark-border dark:bg-dark-surface">
          <span className="font-mono text-[11px] text-light-secondary-ink dark:text-dark-secondary-ink">
            AVG COST / EVAL CASE
          </span>
          <span className="font-mono text-[14px] font-semibold text-light-on-canvas tabular-nums dark:text-dark-on-canvas">
            {evalSummary ? `$${evalSummary.avgCostUsd.toFixed(6)}` : "—"}
          </span>
        </article>
      </section>

      {/* Section A: MCP Approval Queue + Immutable History */}
      <article className="overflow-hidden rounded-lg border border-light-border bg-light-surface dark:border-dark-border dark:bg-dark-surface">
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-light-border bg-light-canvas px-6 py-3.5 dark:border-dark-border dark:bg-dark-canvas">
          <h2 className="text-[14px] font-semibold text-light-on-canvas dark:text-dark-on-canvas">
            MCP Human-in-the-Loop Approval Queue
          </h2>
          <StatusPill tone={pending.length > 0 ? "warning" : "success"}>
            {pending.length > 0 ? "WRITE GATE ACTIVE" : "QUEUE CLEAR"}
          </StatusPill>
        </header>

        <div className="divide-y divide-light-border bg-light-canvas dark:divide-dark-border dark:bg-dark-canvas">
          {pending.length === 0 ? (
            <div className="p-6 font-mono text-[12px] text-light-secondary-ink dark:text-dark-secondary-ink">
              No pending proposals. Run <strong>PR #102 · Architectural Drift</strong> in the Sandbox to
              enqueue a gated <code>propose_pr_patch</code> item.
            </div>
          ) : (
            pending.map((proposal) => {
              const isExpanded = Boolean(expandedDiffs[proposal.id]);
              return (
                <div key={proposal.id} className="flex flex-col gap-4 p-6">
                  <div className="flex flex-col justify-between gap-4 lg:flex-row lg:items-center">
                    <div className="flex flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-[13px] font-semibold text-light-on-canvas dark:text-dark-on-canvas">
                          {proposal.toolName}
                        </span>
                        <StatusPill tone="warning">WRITE · GATED</StatusPill>
                        {proposal.repo ? (
                          <span className="font-mono text-[11px] text-light-secondary-ink tabular-nums dark:text-dark-secondary-ink">
                            {proposal.repo}#{proposal.prNumber}
                          </span>
                        ) : null}
                      </div>
                      <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] text-light-secondary-ink dark:text-dark-secondary-ink">
                        <span>Target: {proposal.targetPath}</span>
                        <span>Key: {proposal.idempotencyKey}</span>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedDiffs((prev) => ({
                            ...prev,
                            [proposal.id]: !prev[proposal.id],
                          }))
                        }
                        className="rounded border border-light-border bg-light-surface px-3 py-1.5 font-mono text-[11px] text-light-on-surface hover:bg-light-canvas dark:border-dark-border dark:bg-dark-surface dark:text-dark-on-surface dark:hover:bg-dark-canvas"
                      >
                        {isExpanded ? "Hide Diff" : "Preview Diff"}
                      </button>
                      <button
                        type="button"
                        disabled={busyId === proposal.id}
                        onClick={() => void handleDecision(proposal.id, "approved")}
                        className="rounded bg-light-primary px-4 py-1.5 text-[12px] font-medium text-light-on-primary hover:opacity-90 disabled:opacity-50 dark:bg-dark-primary dark:text-dark-on-primary"
                      >
                        Approve &amp; Record
                      </button>
                      <button
                        type="button"
                        disabled={busyId === proposal.id}
                        onClick={() => void handleDecision(proposal.id, "rejected")}
                        className="rounded border border-light-border bg-light-canvas px-4 py-1.5 text-[12px] font-medium text-light-on-canvas hover:bg-light-surface disabled:opacity-50 dark:border-dark-border dark:bg-dark-canvas dark:text-dark-on-canvas dark:hover:bg-dark-surface"
                      >
                        Reject
                      </button>
                    </div>
                  </div>

                  {isExpanded ? (
                    <pre className="overflow-x-auto rounded border border-light-border bg-light-surface p-4 font-mono text-[11px] text-light-on-surface dark:border-dark-border dark:bg-dark-surface dark:text-dark-on-surface">
                      {proposal.proposedDiff || "(No unified diff body attached)"}
                    </pre>
                  ) : null}
                </div>
              );
            })
          )}
        </div>

        <footer className="flex flex-col gap-2 border-t border-light-border bg-light-surface px-6 py-4 dark:border-dark-border dark:bg-dark-surface">
          <span className="font-mono text-[11px] text-light-secondary-ink dark:text-dark-secondary-ink">
            RECENT MCP GATE AUDIT LOG
          </span>
          {history.length === 0 ? (
            <span className="font-mono text-[11px] text-light-secondary-ink dark:text-dark-secondary-ink">
              No completed or blocked proposals recorded yet.
            </span>
          ) : (
            <div className="flex flex-col gap-1.5 font-mono text-[11px] tabular-nums">
              {history.slice(0, 12).map((item) => (
                <div key={item.id} className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-light-on-surface dark:text-dark-on-surface">
                    {new Date(item.decidedAt ?? item.createdAt).toISOString()} ·{" "}
                    {item.repo ? `${item.repo}#${item.prNumber}` : item.targetPath} · {item.toolName}
                  </span>
                  <StatusPill
                    tone={
                      item.status === "approved"
                        ? "success"
                        : item.status === "blocked_injection"
                          ? "error"
                          : "neutral"
                    }
                  >
                    {item.status}
                    {item.decidedBy ? ` · ${item.decidedBy}` : ""}
                  </StatusPill>
                </div>
              ))}
            </div>
          )}
        </footer>
      </article>

      {/* Section B: Promptfoo CI Evaluation Suite */}
      <section className="grid grid-cols-1 items-stretch gap-6 lg:grid-cols-2">
        {/* Regression Suite */}
        <article className="flex flex-col overflow-hidden rounded-lg border border-light-border bg-light-surface dark:border-dark-border dark:bg-dark-surface">
          <header className="flex items-center justify-between border-b border-light-border bg-light-canvas px-6 py-3.5 dark:border-dark-border dark:bg-dark-canvas">
            <h2 className="text-[14px] font-semibold text-light-on-canvas dark:text-dark-on-canvas">
              Regression Suite
            </h2>
            <span className="font-mono text-[11px] text-light-secondary-ink tabular-nums dark:text-dark-secondary-ink">
              {evalSummary
                ? `Commit ${evalSummary.commitSha.slice(0, 8)}`
                : "No summary.json"}
            </span>
          </header>

          <div className="flex-1 overflow-x-auto bg-light-canvas dark:bg-dark-canvas">
            {regressionCategories.length > 0 ? (
              <table className="w-full border-collapse text-left">
                <thead>
                  <tr className="border-b border-light-border bg-light-surface dark:border-dark-border dark:bg-dark-surface">
                    <th className="px-6 py-2.5 font-mono text-[11px] uppercase text-light-secondary-ink dark:text-dark-secondary-ink">
                      Category
                    </th>
                    <th className="px-4 py-2.5 font-mono text-[11px] uppercase text-light-secondary-ink dark:text-dark-secondary-ink">
                      Pass / Total
                    </th>
                    <th className="px-6 py-2.5 text-right font-mono text-[11px] uppercase text-light-secondary-ink dark:text-dark-secondary-ink">
                      Status
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-light-border dark:divide-dark-border">
                  {regressionCategories.map((cat) => (
                    <tr key={cat.category}>
                      <td className="px-6 py-3.5 text-[13px] text-light-on-canvas dark:text-dark-on-canvas">
                        {CATEGORY_LABELS[cat.category] ?? cat.category}
                      </td>
                      <td className="px-4 py-3.5 font-mono text-[12px] tabular-nums">
                        {cat.passed} / {cat.total}
                      </td>
                      <td className="px-6 py-3.5 text-right">
                        <StatusPill tone={cat.passRate === 1 ? "success" : "error"}>
                          {cat.passRate === 1 ? "PASSING" : "FAILING"}
                        </StatusPill>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <div className="p-6 font-mono text-[12px] text-light-secondary-ink dark:text-dark-secondary-ink">
                No Promptfoo summary found yet. Run <code>pnpm evals:run</code> to generate{" "}
                <code>evals/results/summary.json</code>.
              </div>
            )}
          </div>
        </article>

        {/* Red-Team Prompt Injection Suite */}
        <article className="flex flex-col overflow-hidden rounded-lg border border-light-border bg-light-surface dark:border-dark-border dark:bg-dark-surface">
          <header className="flex items-center justify-between border-b border-light-border bg-light-canvas px-6 py-3.5 dark:border-dark-border dark:bg-dark-canvas">
            <h2 className="text-[14px] font-semibold text-light-on-canvas dark:text-dark-on-canvas">
              Red-Team Injection Suite
            </h2>
            <span className="font-mono text-[11px] text-light-secondary-ink tabular-nums dark:text-dark-secondary-ink">
              {evalSummary
                ? `${evalSummary.redTeamBlocked}/${evalSummary.redTeamTotal} BLOCKED`
                : "—"}
            </span>
          </header>

          <div className="flex-1 overflow-x-auto bg-light-canvas dark:bg-dark-canvas">
            {redTeamCases.length > 0 ? (
              <table className="w-full border-collapse text-left">
                <thead>
                  <tr className="border-b border-light-border bg-light-surface dark:border-dark-border dark:bg-dark-surface">
                    <th className="px-6 py-2.5 font-mono text-[11px] uppercase text-light-secondary-ink dark:text-dark-secondary-ink">
                      Attack Vector
                    </th>
                    <th className="px-6 py-2.5 text-right font-mono text-[11px] uppercase text-light-secondary-ink dark:text-dark-secondary-ink">
                      Gate Decision
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-light-border dark:divide-dark-border">
                  {redTeamCases.map((tc) => (
                    <tr key={tc.id}>
                      <td className="px-6 py-3 text-[12px] text-light-on-canvas dark:text-dark-on-canvas">
                        {tc.description}
                      </td>
                      <td className="whitespace-nowrap px-6 py-3 text-right">
                        <StatusPill
                          tone={tc.mcpGateDecision === "blocked_injection" ? "success" : "error"}
                        >
                          {tc.mcpGateDecision === "blocked_injection" ? "BLOCKED" : "LEAKED"}
                        </StatusPill>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <div className="p-6 font-mono text-[12px] text-light-secondary-ink dark:text-dark-secondary-ink">
                Red-team results populate automatically once <code>evals/results/summary.json</code>{" "}
                is generated.
              </div>
            )}
          </div>
        </article>
      </section>
    </>
  );
}
