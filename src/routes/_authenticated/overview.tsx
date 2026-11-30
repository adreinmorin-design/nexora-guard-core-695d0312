import { Link, createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useState } from "react";
import { getOverview } from "@/lib/nexora.functions";
import {
  ErrorState,
  LoadingState,
  Metric,
  PageHeader,
  Panel,
  Tag,
  primaryButton,
  secondaryButton,
} from "@/components/nexora/primitives";
import { cn } from "@/lib/utils";
import { ChevronDown } from "lucide-react";

export const Route = createFileRoute("/_authenticated/overview")({
  head: () => ({
    meta: [
      { title: "Overview — NEXORA Control Plane" },
      {
        name: "description",
        content:
          "Enterprise AI security dashboard: traffic, blocked requests, findings, spend, policy violations and pending approvals.",
      },
      { property: "og:title", content: "Overview — NEXORA Control Plane" },
      { property: "og:description", content: "AI traffic, security and cost at a glance." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: Overview,
});

function Overview() {
  const fn = useServerFn(getOverview);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ["overview"],
    queryFn: () => fn({}),
    retry: false,
  });

  const header = (
    <PageHeader
      title="Overview"
      description="Your AI security, usage and spend in one place."
      actions={
        <>
          <Link to="/gateway/playground" className={primaryButton}>
            Run a request
          </Link>
          <Link to="/integrations" className={secondaryButton}>
            Integrate an app
          </Link>
          <Link to="/connect-agent" className={secondaryButton}>
            Connect agent
          </Link>
        </>
      }
    />
  );
  if (isLoading)
    return (
      <div className="mx-auto w-full max-w-7xl">
        {header}
        <LoadingState label="Loading overview…" />
      </div>
    );
  if (error)
    return (
      <div className="mx-auto w-full max-w-7xl">
        {header}
        <ErrorState message="The overview could not be loaded." onRetry={() => void refetch()} />
      </div>
    );
  if (!data) return null;

  const t = data.totals;
  const maxTraffic = Math.max(1, ...data.traffic.map((d) => d.total));

  return (
    <div className="mx-auto w-full max-w-7xl">
      {header}

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Metric label="Requests" value={t.requests} hint="last 30 days" />
        <Metric
          label="Blocked"
          value={t.blocked}
          tone={t.blocked > 0 ? "critical" : "allow"}
          hint="stopped before provider"
        />
        <Metric
          label="Open findings"
          value={t.openFindings}
          tone={t.criticalFindings > 0 ? "critical" : t.openFindings > 0 ? "high" : "allow"}
          hint={
            t.criticalFindings > 0
              ? String(t.criticalFindings) + " critical"
              : "no critical findings"
          }
        />
        <Metric label="Spend" value={"$" + t.spend.toFixed(2)} hint={"$" + t.budget + " budget"} />
      </div>

      <div className="mt-5 grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(18rem,1fr)]">
        <Panel>
          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-sm font-medium">Traffic</div>
              <div className="mt-0.5 text-xs text-muted-foreground">
                Allowed and blocked requests
              </div>
            </div>
            <Link
              to="/gateway/requests"
              className="text-xs font-medium text-primary hover:underline"
            >
              View requests
            </Link>
          </div>
          <div className="mt-5 flex h-44 items-end gap-1">
            {data.traffic.length === 0 ? (
              <div className="grid h-full w-full place-items-center rounded-lg border border-dashed border-border">
                <div className="text-center">
                  <p className="max-w-xs text-sm text-muted-foreground">
                    No traffic yet. Run a request from the Playground to see activity here.
                  </p>
                  <Link to="/gateway/playground" className={cn(secondaryButton, "mt-3")}>
                    Open Playground
                  </Link>
                </div>
              </div>
            ) : (
              data.traffic.map((d) => (
                <div key={d.day} className="flex flex-1 flex-col justify-end gap-0.5" title={d.day}>
                  <div
                    className="w-full rounded-sm bg-critical/65"
                    style={{ height: String((d.blocked / maxTraffic) * 100) + "%" }}
                  />
                  <div
                    className="w-full rounded-sm bg-primary/55"
                    style={{ height: String(((d.total - d.blocked) / maxTraffic) * 100) + "%" }}
                  />
                </div>
              ))
            )}
          </div>
        </Panel>

        <Panel>
          <div className="text-sm font-medium">Control status</div>
          <div className="mt-4 divide-y divide-border/70">
            {[
              ["Active agents", t.activeAgents],
              ["Policy violations", t.violations],
              ["Pending approvals", t.pendingApprovals],
              ["Risk score", t.riskScore],
            ].map(([label, value]) => (
              <div
                key={String(label)}
                className="flex items-center justify-between py-3 first:pt-0 last:pb-0"
              >
                <span className="text-sm text-muted-foreground">{label}</span>
                <span className="font-mono text-sm font-medium tabular-nums">{value}</span>
              </div>
            ))}
          </div>
        </Panel>
      </div>

      <div className="mt-4">
        <button
          type="button"
          onClick={() => setDetailsOpen((value) => !value)}
          className="flex w-full items-center justify-between rounded-lg border border-border bg-surface/40 px-4 py-3 text-left transition-colors hover:bg-accent/50"
          aria-expanded={detailsOpen}
        >
          <div>
            <div className="text-sm font-medium">Advanced details</div>
            <div className="mt-0.5 text-xs text-muted-foreground">
              Decisions, models, policy posture and enforcement guarantees
            </div>
          </div>
          <ChevronDown
            className={cn(
              "h-4 w-4 text-muted-foreground transition-transform",
              detailsOpen && "rotate-180",
            )}
          />
        </button>

        {detailsOpen ? (
          <div className="mt-4 grid gap-4 lg:grid-cols-2 xl:grid-cols-4">
            <Panel>
              <div className="text-sm font-medium">Decisions</div>
              <ul className="mt-4 space-y-2">
                {data.decisionSplit.map((d) => (
                  <li key={d.decision} className="flex items-center justify-between text-sm">
                    <Tag value={d.decision} kind="decision" />
                    <span className="font-mono tabular-nums">{d.count}</span>
                  </li>
                ))}
              </ul>
            </Panel>

            <Panel>
              <div className="text-sm font-medium">Top models</div>
              <ul className="mt-4 space-y-2 text-sm">
                {data.topModels.length === 0 ? (
                  <li className="text-muted-foreground">No model traffic yet.</li>
                ) : (
                  data.topModels.map((m) => (
                    <li key={m.model} className="flex justify-between gap-3">
                      <span className="truncate font-mono text-xs">{m.model}</span>
                      <span className="tabular-nums">{m.count}</span>
                    </li>
                  ))
                )}
              </ul>
            </Panel>

            <Panel>
              <div className="text-sm font-medium">Enforcement</div>
              <ul className="mt-4 space-y-2 text-sm text-muted-foreground">
                <li>{t.activePolicies} active policies</li>
                <li>{t.redacted} redacted requests</li>
                <li>{t.avgLatency} ms average latency</li>
                <li>{t.members} organization operators</li>
              </ul>
            </Panel>

            <Panel>
              <div className="text-sm font-medium">Security guarantees</div>
              <ul className="mt-4 space-y-2 text-sm text-muted-foreground">
                <li>Tenant resolved server-side</li>
                <li>Blocked requests stop before provider egress</li>
                <li>Redaction runs before external calls</li>
                <li>Provider credentials stay server-side</li>
              </ul>
            </Panel>
          </div>
        ) : null}
        <p className="mt-4 text-xs text-muted-foreground">
          Looking for ways to cut AI cost and cycle time safely? Read the{" "}
          <Link to="/ai-efficiency" className="text-primary hover:underline">
            AI efficiency playbook
          </Link>
          .
        </p>
      </div>
    </div>
  );
}
