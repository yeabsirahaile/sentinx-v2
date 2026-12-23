import { Loader2 } from "lucide-react";
import type { ReactNode } from "react";

export type BadgeTone = "success" | "warning" | "error" | "neutral";

const PILL_CLASS: Record<BadgeTone, string> = {
  success:
    "border border-light-on-success-container/15 bg-light-success-container text-light-on-success-container dark:border-dark-on-success-container/20 dark:bg-dark-success-container dark:text-dark-on-success-container",
  warning:
    "border border-light-on-warning-container/15 bg-light-warning-container text-light-on-warning-container dark:border-dark-on-warning-container/20 dark:bg-dark-warning-container dark:text-dark-on-warning-container",
  error:
    "border border-light-on-error-container/15 bg-light-error-container text-light-on-error-container dark:border-dark-on-error-container/20 dark:bg-dark-error-container dark:text-dark-on-error-container",
  neutral:
    "border border-light-border bg-light-surface text-light-secondary-ink dark:border-dark-border dark:bg-dark-surface dark:text-dark-secondary-ink",
};

export function StatusPill({
  tone,
  children,
  loading = false,
}: {
  tone: BadgeTone;
  children: ReactNode;
  loading?: boolean;
}) {
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-sm px-2 py-0.5 font-mono text-[10.5px] font-medium uppercase tracking-wider ${PILL_CLASS[tone]}`}
    >
      {loading ? <Loader2 className="h-3 w-3 animate-spin" strokeWidth={1.75} /> : null}
      <span>{children}</span>
    </span>
  );
}

export function Skeleton({ className = "" }: { className?: string }) {
  return (
    <div
      aria-hidden="true"
      className={`skeleton-shimmer rounded-sm ${className}`}
    />
  );
}

export function SlowEngineBanner({ visible }: { visible: boolean }) {
  if (!visible) {
    return null;
  }
  return (
    <div
      role="status"
      className="flex items-center gap-2 rounded-lg border border-light-border bg-light-surface px-4 py-2.5 font-mono text-[12px] text-light-secondary-ink dark:border-dark-border dark:bg-dark-surface dark:text-dark-secondary-ink"
    >
      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" strokeWidth={1.75} />
      <span>Waking sandbox engine (~20s)...</span>
    </div>
  );
}
