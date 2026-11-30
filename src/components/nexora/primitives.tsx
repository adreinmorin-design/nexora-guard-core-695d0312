import { Link, useRouterState } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { humanizeEnum } from "./format";

export function Panel({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn("panel p-5", className)}>{children}</div>;
}

/** Shared action button styles so every page uses the same two button looks. */
export const primaryButton =
  "inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50";
export const secondaryButton =
  "inline-flex items-center justify-center rounded-md border border-border px-3 py-2 text-sm text-foreground transition-colors hover:bg-accent disabled:opacity-50";

/**
 * The one page header used by every console page: title, short description,
 * optional primary actions and optional section tabs below.
 */
export function PageHeader({
  title,
  subtitle,
  description,
  actions,
  tabs,
}: {
  title: string;
  /** @deprecated use description */
  subtitle?: string | undefined;
  description?: ReactNode | undefined;
  actions?: ReactNode | undefined;
  tabs?: SectionTab[] | undefined;
}) {
  const body = description ?? subtitle;
  return (
    <div className="mb-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold">{title}</h1>
          {body ? <p className="mt-1 max-w-2xl text-sm text-muted-foreground">{body}</p> : null}
        </div>
        {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
      </div>
      {tabs?.length ? <SectionTabs tabs={tabs} /> : null}
    </div>
  );
}

export type SectionTab = { label: string; to: string };

/** Route-backed tabs: each tab is its own URL, so deep links keep working. */
export function SectionTabs({ tabs }: { tabs: SectionTab[] }) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  return (
    <nav
      aria-label="Sections"
      className="mt-5 flex gap-1 overflow-x-auto border-b border-border"
      role="tablist"
    >
      {tabs.map((tab) => {
        const active = pathname === tab.to;
        return (
          <Link
            key={tab.to}
            to={tab.to}
            role="tab"
            aria-selected={active}
            className={cn(
              "-mb-px border-b-2 px-3 py-2 text-sm whitespace-nowrap transition-colors",
              active
                ? "border-primary font-medium text-primary"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {tab.label}
          </Link>
        );
      })}
    </nav>
  );
}

const decisionTone: Record<string, string> = {
  ALLOW: "border-allow/30 bg-allow/10 text-allow",
  LOG: "border-info/30 bg-info/10 text-info",
  REDACT: "border-medium/30 bg-medium/10 text-medium",
  REQUIRE_APPROVAL: "border-high/30 bg-high/10 text-high",
  BLOCK: "border-critical/40 bg-critical/10 text-critical",
};

const severityTone: Record<string, string> = {
  critical: "border-critical/40 bg-critical/10 text-critical",
  high: "border-high/30 bg-high/10 text-high",
  medium: "border-medium/30 bg-medium/10 text-medium",
  low: "border-low/30 bg-low/10 text-low",
  info: "border-info/30 bg-info/10 text-info",
};

const good = "border-allow/30 bg-allow/10 text-allow";
const warn = "border-medium/30 bg-medium/10 text-medium";
const bad = "border-critical/40 bg-critical/10 text-critical";
const neutral = "border-border bg-secondary text-secondary-foreground";

/** Lifecycle and readiness states, mapped to the same tones everywhere. */
const statusTone: Record<string, string> = {
  active: good,
  configured: good,
  connected: good,
  completed: good,
  approved: good,
  resolved: good,
  pass: good,
  managed: good,
  draft: warn,
  pending: warn,
  pending_approval: warn,
  open: warn,
  trialing: warn,
  not_configured: warn,
  retired: neutral,
  archived: neutral,
  coming_soon: neutral,
  suspended: bad,
  revoked: bad,
  rejected: bad,
  denied: bad,
  blocked: bad,
  error: bad,
  failed: bad,
  fail: bad,
  provider_error: bad,
  canceled: bad,
  past_due: bad,
};

export function Tag({
  value,
  kind = "neutral",
  className,
}: {
  value: string;
  kind?: "decision" | "severity" | "status" | "neutral" | undefined;
  className?: string | undefined;
}) {
  const raw = String(value ?? "");
  const tone =
    kind === "decision"
      ? (decisionTone[raw] ?? decisionTone["LOG"])
      : kind === "severity"
        ? (severityTone[raw] ?? severityTone["info"])
        : kind === "status"
          ? (statusTone[raw.toLowerCase()] ?? neutral)
          : neutral;
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-sm border px-2 py-0.5 font-mono text-[11px] tracking-wide whitespace-nowrap uppercase",
        tone,
        className,
      )}
    >
      {raw.replace(/_/g, " ")}
    </span>
  );
}

/** A status badge with a readable label (no raw enum text in tables). */
export function StatusBadge({ value, label }: { value: string; label?: string | undefined }) {
  const raw = String(value ?? "");
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs whitespace-nowrap",
        statusTone[raw.toLowerCase()] ?? neutral,
      )}
    >
      <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-current" />
      {label ?? humanizeEnum(raw)}
    </span>
  );
}

export function Metric({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: string | number;
  hint?: string | undefined;
  tone?: "critical" | "high" | "allow" | "primary" | undefined;
}) {
  const toneClass =
    tone === "critical"
      ? "text-critical"
      : tone === "high"
        ? "text-high"
        : tone === "allow"
          ? "text-allow"
          : tone === "primary"
            ? "text-primary"
            : "text-foreground";
  return (
    <div className="panel p-4">
      <div className="label-caps">{label}</div>
      <div className={cn("mt-2 font-display text-2xl font-semibold tabular-nums", toneClass)}>
        {value}
      </div>
      {hint ? <div className="mt-1 text-xs text-muted-foreground">{hint}</div> : null}
    </div>
  );
}

export type EmptyAction = { label: string; to: string };
export type EmptyConfig = {
  title: string;
  body?: string | undefined;
  action?: EmptyAction | undefined;
};

export function EmptyState({
  title,
  body,
  action,
  className,
}: {
  title: string;
  body?: string | undefined;
  action?: EmptyAction | undefined;
  className?: string | undefined;
}) {
  return (
    <div
      className={cn(
        "panel grid-lines flex flex-col items-center justify-center p-12 text-center",
        className,
      )}
    >
      <h3 className="font-display text-base font-semibold">{title}</h3>
      {body ? <p className="mt-2 max-w-md text-sm text-muted-foreground">{body}</p> : null}
      {action ? (
        <Link to={action.to} className={cn(primaryButton, "mt-5")}>
          {action.label}
        </Link>
      ) : null}
    </div>
  );
}

export function ErrorState({
  message,
  onRetry,
  className,
}: {
  message: string;
  onRetry?: (() => void) | undefined;
  className?: string | undefined;
}) {
  return (
    <div
      className={cn(
        "panel flex flex-wrap items-center justify-between gap-3 border-critical/30 p-5",
        className,
      )}
    >
      <p role="alert" className="text-sm text-critical">
        {message}
      </p>
      {onRetry ? (
        <button type="button" className={secondaryButton} onClick={onRetry}>
          Retry
        </button>
      ) : null}
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cn("animate-pulse rounded bg-muted/60", className)} />;
}

export function LoadingState({ label = "Loading…", rows = 4 }: { label?: string; rows?: number }) {
  return (
    <div className="panel space-y-3 p-5" role="status" aria-live="polite">
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} className={cn("h-4", i % 2 ? "w-2/3" : "w-full")} />
      ))}
    </div>
  );
}

/** Shown in place of a plan-gated module when the organization's plan lacks it. */
export function UpgradePrompt({
  feature,
  reason,
  canManageBilling,
}: {
  feature: string;
  reason: "plan" | "inactive_subscription";
  canManageBilling: boolean;
}) {
  return (
    <div className="panel p-8">
      <StatusBadge
        value="coming_soon"
        label={reason === "plan" ? "Team plan feature" : "Subscription inactive"}
      />
      <h2 className="mt-4 font-display text-xl font-semibold">{feature}</h2>
      <p className="mt-2 max-w-2xl text-sm text-muted-foreground">
        {reason === "plan"
          ? `${feature} is included in the Team and Enterprise plans. Upgrade to turn it on for this organization.`
          : "This organization's subscription or trial is not active. Renew it to use this feature."}
      </p>
      <div className="mt-5 flex flex-wrap items-center gap-2">
        {canManageBilling ? (
          <Link to="/admin/billing" search={{ plan: undefined }} className={primaryButton}>
            {reason === "plan" ? "View plans" : "Manage billing"}
          </Link>
        ) : (
          <p className="text-sm text-muted-foreground">
            Ask an organization administrator to upgrade the plan.
          </p>
        )}
        <Link to="/pricing" className={secondaryButton}>
          Compare plans
        </Link>
      </div>
    </div>
  );
}

export function NotConfigured({ module, note }: { module: string; note?: string }) {
  return (
    <div className="panel p-8">
      <StatusBadge value="not_configured" />
      <h2 className="mt-4 font-display text-xl font-semibold">{module}</h2>
      <p className="mt-2 max-w-2xl text-sm text-muted-foreground">
        {note ??
          "This module is part of the NEXORA architecture but has no backend enforcement wired up yet. Nothing here is simulated — no data is shown until the module is implemented server-side."}
      </p>
    </div>
  );
}

export function DataTable({
  columns,
  rows,
  loading,
  error,
  onRetry,
  empty,
  minWidth = 720,
}: {
  columns: string[];
  rows: ReactNode[][];
  loading?: boolean | undefined;
  error?: { message: string } | null | undefined;
  onRetry?: (() => void) | undefined;
  empty?: EmptyConfig | undefined;
  minWidth?: number | undefined;
}) {
  if (error) return <ErrorState message={error.message} onRetry={onRetry} />;
  return (
    <div className="panel overflow-x-auto">
      <table className="w-full text-sm" style={{ minWidth }}>
        <thead>
          <tr className="border-b border-border">
            {columns.map((c) => (
              <th key={c} className="label-caps px-4 py-3 text-left font-normal">
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {loading
            ? Array.from({ length: 3 }, (_, i) => (
                <tr key={i} className="border-b border-border/60 last:border-0">
                  {columns.map((c) => (
                    <td key={c} className="px-4 py-3">
                      <Skeleton className="h-4 w-3/4" />
                    </td>
                  ))}
                </tr>
              ))
            : rows.map((row, i) => (
                <tr key={i} className="border-b border-border/60 last:border-0 hover:bg-accent/40">
                  {row.map((cell, j) => (
                    <td key={j} className="px-4 py-3 align-top">
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
        </tbody>
      </table>
      {loading ? (
        <span className="sr-only" role="status">
          Loading…
        </span>
      ) : null}
      {!loading && rows.length === 0 ? (
        <div className="flex flex-col items-center px-4 py-10 text-center">
          <p className="text-sm font-medium">{empty?.title ?? "No records yet."}</p>
          {empty?.body ? (
            <p className="mt-1 max-w-md text-sm text-muted-foreground">{empty.body}</p>
          ) : null}
          {empty?.action ? (
            <Link to={empty.action.to} className={cn(secondaryButton, "mt-4")}>
              {empty.action.label}
            </Link>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
