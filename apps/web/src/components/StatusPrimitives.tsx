import type { ReactNode } from "react";

export type DotTone = "success" | "warning" | "error" | "neutral";

const DOT_CLASS: Record<DotTone, string> = {
  success: "bg-success",
  warning: "bg-warning",
  error: "bg-error",
  neutral: "bg-light-secondary-ink dark:bg-dark-secondary-ink opacity-50",
};

const PILL_CLASS: Record<DotTone, string> = {
  success:
    "bg-light-success-container text-light-on-success-container dark:bg-dark-success-container dark:text-dark-on-success-container",
  warning:
    "bg-light-warning-container text-light-on-warning-container dark:bg-dark-warning-container dark:text-dark-on-warning-container",
  error:
    "bg-light-error-container text-light-on-error-container dark:bg-dark-error-container dark:text-dark-on-error-container",
  neutral:
    "border border-light-border bg-light-surface text-light-secondary-ink dark:border-dark-border dark:bg-dark-surface dark:text-dark-secondary-ink",
};

export function StatusDot({ tone, pulse = false }: { tone: DotTone; pulse?: boolean }) {
  return (
    <span
      className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${DOT_CLASS[tone]} ${pulse ? "animate-pulse" : ""}`}
    />
  );
}

export function StatusPill({
  tone,
  children,
  pulse = false,
}: {
  tone: DotTone;
  children: ReactNode;
  pulse?: boolean;
}) {
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-sm px-2 py-0.5 font-mono text-[11px] font-medium uppercase tracking-wide ${PILL_CLASS[tone]}`}
    >
      <StatusDot tone={tone} pulse={pulse} />
      <span>{children}</span>
    </span>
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
      <StatusDot tone="warning" pulse />
      <span>Waking sandbox engine (~20s)...</span>
    </div>
  );
}
