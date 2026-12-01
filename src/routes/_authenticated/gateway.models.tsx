import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { listCatalog, updateAdminAiControl } from "@/lib/nexora.functions";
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
          "Platform-approved models with platform pricing, security classification and organization enablement.",
      },
      { property: "og:title", content: "Model Registry — NEXORA" },
      { property: "og:description", content: "Approved models and model controls." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: Models,
});

/** Retired or uncatalogued keys are kept for history and never execute. */
const isRetired = (m: any) => m.platform_status !== "active" || m.platform_catalogued === false;

const price = (value: unknown) =>
  value === null || value === undefined ? "—" : `$${Number(value).toFixed(5)}`;

function executionBadge(m: any) {
  if (m.platform_status === "retired") return <StatusBadge value="retired" label="Retired" />;
  if (isRetired(m)) return <StatusBadge value="retired" label="Not in catalogue" />;
  if (m.status !== "active") return <StatusBadge value={m.status} />;
  if (m.execution_state !== "CONFIGURED")
    return <StatusBadge value="not_configured" label="No server key" />;
  return <StatusBadge value="active" label="Ready" />;
}

function Models() {
  const fn = useServerFn(listCatalog);
  const update = useServerFn(updateAdminAiControl);
  const queryClient = useQueryClient();
  const { data, error, isLoading, refetch } = useQuery({
    queryKey: ["catalog"],
    queryFn: () => fn({}),
  });
  const toggle = useMutation({
    mutationFn: (m: any) =>
      update({
        data: {
          action: "model-status",
          id: m.id,
          status: m.status === "active" ? "suspended" : "active",
        },
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["catalog"] }),
  });
  // Enabling and disabling is the only change an organization can make; keys
  // and prices belong to the platform catalogue. The server re-checks the role.
  const canToggle = ((data?.workspace?.roles ?? []) as string[]).some((r) =>
    ["platform_admin", "org_admin"].includes(r),
  );
  const models = ((data?.models ?? []) as any[]).slice().sort((a, b) => {
    const rank = (m: any) =>
      isRetired(m) ? 3 : m.status !== "active" ? 2 : m.execution_state !== "CONFIGURED" ? 1 : 0;
    return rank(a) - rank(b) || String(a.display_name).localeCompare(String(b.display_name));
  });

  return (
    <div>
      <PageHeader
        title="Models & providers"
        description="Models and prices come from the platform catalogue; your organization chooses which of them are enabled. Only an enabled catalogue model backed by a configured server credential can run. Anything else is blocked at the gateway before any provider call."
        tabs={CATALOG_TABS}
        actions={
          <Link to="/gateway/playground" className={secondaryButton}>
            Open Playground
          </Link>
        }
      />
      <DataTable
        columns={[
          "Model",
          "Provider",
          "Key",
          "Class",
          "Input /1k",
          "Output /1k",
          "Execution",
          ...(canToggle ? ["Enabled"] : []),
        ]}
        loading={isLoading}
        error={error}
        onRetry={() => void refetch()}
        empty={{
          title: "No models registered",
          body: "Models come from the platform catalogue. Contact support to request one.",
        }}
        rows={models.map((m) => [
          <span className={isRetired(m) ? "text-muted-foreground" : ""}>{m.display_name}</span>,
          m.provider_vendor,
          <span className="font-mono text-xs">{m.model_key}</span>,
          <Tag value={m.classification} />,
          <span className="tabular-nums">{price(m.input_cost_per_1k)}</span>,
          <span className="tabular-nums">{price(m.output_cost_per_1k)}</span>,
          executionBadge(m),
          ...(canToggle
            ? [
                isRetired(m) ? (
                  <span className="text-xs text-muted-foreground">—</span>
                ) : (
                  <button
                    type="button"
                    className={secondaryButton}
                    disabled={toggle.isPending}
                    onClick={() => toggle.mutate(m)}
                  >
                    {m.status === "active" ? "Disable" : "Enable"}
                  </button>
                ),
              ]
            : []),
        ])}
      />
      {toggle.error ? (
        <p className="mt-3 text-xs text-destructive">
          {toggle.error instanceof Error ? toggle.error.message : "Change could not be saved."}
        </p>
      ) : null}
      <p className="mt-4 text-xs text-muted-foreground">
        Prices are the platform's per-1k-token prices and are what the gateway charges. Ready:
        enabled with a server key. No server key: the provider's key is not configured on the
        server. Disabled, draft, retired and uncatalogued models never run.
      </p>
    </div>
  );
}
