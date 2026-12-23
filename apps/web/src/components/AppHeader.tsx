"use client";

import { ArrowUpRight, ShieldCheck, X } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { fetchEvalSummary, type EvalSummaryResponse } from "@/lib/api";
import { Skeleton } from "./StatusPrimitives";
import { ThemeToggle } from "./ThemeToggle";

const NAV_ITEMS = [
  { href: "/", label: "Sandbox", match: (p: string) => p === "/" },
  { href: "/knowledge", label: "ADR Index", match: (p: string) => p.startsWith("/knowledge") },
  { href: "/governance", label: "Governance & Evals", match: (p: string) => p.startsWith("/governance") },
];

function getContextBadge(pathname: string): string {
  if (pathname.startsWith("/runs/")) return "RUN INSPECTOR";
  if (pathname.startsWith("/knowledge")) return "ADR INDEX";
  if (pathname.startsWith("/governance")) return "GOVERNANCE";
  return "SANDBOX";
}

export function AppHeader() {
  const pathname = usePathname();
  const [evalData, setEvalData] = useState<EvalSummaryResponse | null>(null);
  const [loadingEval, setLoadingEval] = useState(true);
  const [extModalOpen, setExtModalOpen] = useState(false);

  useEffect(() => {
    let active = true;
    fetchEvalSummary()
      .then((res) => {
        if (active) setEvalData(res);
      })
      .catch(() => {
        if (active) setEvalData({ available: false, summary: null });
      })
      .finally(() => {
        if (active) setLoadingEval(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const summary = evalData?.summary ?? null;
  const ciClass =
    summary === null
      ? "border-light-border bg-light-surface text-light-secondary-ink dark:border-dark-border dark:bg-dark-surface dark:text-dark-secondary-ink"
      : summary.thresholdsPassed
        ? "border-light-on-success-container/15 bg-light-success-container text-light-on-success-container dark:border-dark-on-success-container/20 dark:bg-dark-success-container dark:text-dark-on-success-container"
        : "border-light-on-error-container/15 bg-light-error-container text-light-on-error-container dark:border-dark-on-error-container/20 dark:bg-dark-error-container dark:text-dark-on-error-container";

  const ciLabel =
    summary === null
      ? "CI Evals: Pending"
      : `CI Evals: ${summary.passedCases}/${summary.totalCases} ${summary.thresholdsPassed ? "Passing" : "Failing"}`;

  return (
    <>
      <header className="sticky top-0 z-30 h-nav-height border-b border-light-border bg-light-canvas/95 px-4 backdrop-blur-sm sm:px-6 dark:border-dark-border dark:bg-dark-canvas/95">
        <div className="mx-auto flex h-full max-w-[1440px] items-center justify-between gap-4">
          {/* Left: subtle geometric mark + mono wordmark */}
          <Link href="/" className="flex shrink-0 items-center gap-2.5">
            <span className="inline-flex h-5 w-5 items-center justify-center rounded-[4px] bg-light-primary font-mono text-[11px] font-semibold text-light-on-primary dark:bg-dark-primary dark:text-dark-on-primary">
              S
            </span>
            <span className="font-mono text-[13px] font-semibold tracking-tight text-light-on-canvas dark:text-dark-on-canvas">
              sentinx
            </span>
            <span className="hidden items-center rounded-sm border border-light-border bg-light-surface px-2 py-0.5 font-mono text-[10.5px] font-medium tracking-wider text-light-secondary-ink sm:inline-flex dark:border-dark-border dark:bg-dark-surface dark:text-dark-secondary-ink">
              {getContextBadge(pathname)}
            </span>
          </Link>

          {/* Center nav links */}
          <nav aria-label="Primary navigation" className="hidden h-full items-center gap-6 md:flex">
            {NAV_ITEMS.map((item) => {
              const active = item.match(pathname);
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className={`flex h-full items-center border-b-[1.5px] text-[13px] font-medium transition-colors duration-150 ${
                    active
                      ? "border-light-primary text-light-on-canvas dark:border-dark-primary dark:text-dark-on-canvas"
                      : "border-transparent text-light-secondary-ink hover:text-light-on-canvas dark:text-dark-secondary-ink dark:hover:text-dark-on-canvas"
                  }`}
                >
                  {item.label}
                </Link>
              );
            })}
            {pathname.startsWith("/runs/") ? (
              <span className="flex h-full items-center border-b-[1.5px] border-light-primary text-[13px] font-medium text-light-on-canvas dark:border-dark-primary dark:text-dark-on-canvas">
                Run Inspector
              </span>
            ) : null}
          </nav>

          {/* Right: CI evals badge, Chrome Extension guide trigger, theme toggle */}
          <div className="flex shrink-0 items-center gap-3">
            {loadingEval ? (
              <Skeleton className="hidden h-6 w-28 sm:block" />
            ) : (
              <Link
                href="/governance"
                className={`hidden items-center gap-1.5 rounded-sm border px-2 py-1 font-mono text-[10.5px] font-medium tabular-nums transition-opacity hover:opacity-85 sm:inline-flex ${ciClass}`}
              >
                <ShieldCheck className="h-3 w-3 shrink-0" strokeWidth={1.75} />
                <span>{ciLabel}</span>
              </Link>
            )}

            <button
              type="button"
              onClick={() => setExtModalOpen(true)}
              className="hidden items-center gap-1 text-[12px] font-medium text-light-secondary-ink transition-colors duration-150 hover:text-light-on-canvas lg:inline-flex dark:text-dark-secondary-ink dark:hover:text-dark-on-canvas"
            >
              <span>Chrome Extension</span>
              <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.75} />
            </button>

            <ThemeToggle />
          </div>
        </div>
      </header>

      {/* Mobile nav strip */}
      <nav
        aria-label="Mobile navigation"
        className="flex items-center gap-4 border-b border-light-border bg-light-surface px-4 py-2 md:hidden dark:border-dark-border dark:bg-dark-surface"
      >
        {NAV_ITEMS.map((item) => {
          const active = item.match(pathname);
          return (
            <Link
              key={item.href}
              href={item.href}
              className={`font-mono text-[12px] transition-colors ${
                active
                  ? "font-semibold text-light-on-canvas dark:text-dark-on-canvas"
                  : "text-light-secondary-ink dark:text-dark-secondary-ink"
              }`}
            >
              {item.label}
            </Link>
          );
        })}
      </nav>

      {/* Chrome Extension Load Unpacked Modal */}
      {extModalOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="ext-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
          onClick={() => setExtModalOpen(false)}
        >
          <div
            className="w-full max-w-lg rounded-lg border border-light-border bg-light-canvas p-6 dark:border-dark-border dark:bg-dark-canvas"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-4 flex items-center justify-between border-b border-light-border pb-3 dark:border-dark-border">
              <h2
                id="ext-modal-title"
                className="font-mono text-[13px] font-semibold text-light-on-canvas dark:text-dark-on-canvas"
              >
                SentinX MV3 Chrome Extension
              </h2>
              <button
                type="button"
                aria-label="Close modal"
                onClick={() => setExtModalOpen(false)}
                className="rounded p-1 text-light-secondary-ink transition-colors hover:bg-light-surface hover:text-light-on-canvas dark:text-dark-secondary-ink dark:hover:bg-dark-surface dark:hover:text-dark-on-canvas"
              >
                <X className="h-4 w-4" strokeWidth={1.75} />
              </button>
            </div>
            <p className="mb-4 text-[13px] leading-5 text-light-secondary-ink dark:text-dark-secondary-ink">
              Dock SentinX beside any public GitHub Pull Request (<code>github.com/*/*/pull/*</code>) to
              stream 4-stage audits, jump to flagged diff lines, and approve or reject MCP patches inline.
            </p>
            <ol className="space-y-2.5 rounded border border-light-border bg-light-surface p-4 font-mono text-[12px] text-light-on-surface dark:border-dark-border dark:bg-dark-surface dark:text-dark-on-surface">
              <li>1. Build the extension: <code>pnpm --filter @sentinx/extension build</code></li>
              <li>2. Open <code>chrome://extensions</code> and enable <strong>Developer mode</strong>.</li>
              <li>3. Click <strong>Load unpacked</strong> and select <code>apps/extension/dist</code>.</li>
            </ol>
            <p className="mt-4 font-mono text-[11px] text-light-secondary-ink dark:text-dark-secondary-ink">
              Permissions: sidePanel, activeTab, storage (minimal, strictly scoped).
            </p>
          </div>
        </div>
      ) : null}
    </>
  );
}
