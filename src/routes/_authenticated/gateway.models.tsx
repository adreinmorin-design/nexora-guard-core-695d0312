import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { listCatalog } from "@/lib/nexora.functions";
import {
  DataTable,
  PageHeader,
  StatusBadge,
  Tag,
  secondaryButton,
} from "@/components/nexora/primitives";
import { CATALOG_TABS } from "@/components/nexora/sections";

export const Route = createFileRoute("/_authenticated/gateway/models")({
  head: () => ({
    meta: [
      { title: "Model Registry — NEXORA" },
      {
        name: "description",
        content:
          "Approved models with pricing metadata, security classification, context window and lifecycle status.",
      },
      { property: "og:title", content: "Model Registry — NEXORA" },
      { property: "og:description", content: "Approved models and model controls." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: Models,
});

/** Model keys retired upstream: kept for history, never executable. */
const RETIRED_MODELS = new Set(["google/gemini-2.5-flash"]);

function executionBadge(m: any) {
  if (RETIRED_MODELS.has(m.model_key)) return <StatusBadge value="retired" label="Retired" />;
  if (m.status !== "active") return <StatusBadge value={m.status} />;
  if (m.execution_state !== "CONFIGURED")
    return <StatusBadge value="not_configured" label="No server key" />;
  return <StatusBadge value="active" label="Ready" />;
}

function Models() {
  const fn = useServerFn(listCatalog);
  const { data, error, isLoading, refetch } = useQuery({
    queryKey: ["catalog"],
    queryFn: () => fn({}),
  });
  const models = ((data?.models ?? []) as any[]).slice().sort((a, b) => {
    const rank = (m: any) =>
      RETIRED_MODELS.has(m.model_key)
        ? 3
        : m.status !== "active"
          ? 2
          : m.execution_state !== "CONFIGURED"
            ? 1
            : 0;
    return rank(a) - rank(b) || String(a.display_name).localeCompare(String(b.display_name));
  });

  return (
    <div>
      <PageHeader
        title="Models & providers"
        description="Only a model that is registered, active, and backed by a configured server credential can run. Anything else is blocked at the gateway before any provider call."
        tabs={CATALOG_TABS}
        actions={
          <Link to="/gateway/playground" className={secondaryButton}>
            Open Playground
          </Link>
        }
      />
      <DataTable
        columns={["Model", "Provider", "Key", "Class", "Input /1k", "Output /1k", "Execution"]}
        loading={isLoading}
        error={error}
        onRetry={() => void refetch()}
        empty={{
          title: "No models registered",
          body: "Models are registered per organization. Contact an administrator to add one.",
        }}
        rows={models.map((m) => [
          <span className={RETIRED_MODELS.has(m.model_key) ? "text-muted-foreground" : ""}>
            {m.display_name}
          </span>,
          m.provider_vendor,
          <span className="font-mono text-xs">{m.model_key}</span>,
          <Tag value={m.classification} />,
          <span className="tabular-nums">${Number(m.input_cost_per_1k).toFixed(5)}</span>,
          <span className="tabular-nums">${Number(m.output_cost_per_1k).toFixed(5)}</span>,
          executionBadge(m),
        ])}
      />
      <p className="mt-4 text-xs text-muted-foreground">
        Ready: active with a server key. No server key: the provider's key is not configured on the
        server. Draft, suspended and retired models never run.
      </p>
    </div>
  );
}
