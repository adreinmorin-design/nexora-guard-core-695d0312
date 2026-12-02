import { createFileRoute, redirect, useParams } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useState, type FormEvent, type ReactNode } from "react";
import {
  DataTable,
  ErrorState,
  LoadingState,
  PageHeader,
  Panel,
  StatusBadge,
  Tag,
  UpgradePrompt,
  secondaryButton,
  type EmptyConfig,
} from "@/components/nexora/primitives";
import { AGENT_TABS, MODULE_REDIRECTS, moduleTitle } from "@/components/nexora/sections";
import {
  createAgent,
  getAgentWorkbench,
  listControlPlane,
  manageAgentTools,
  manageControlPlane,
  runSecurityTests,
  type ControlMutation,
  type ToolAdminInput,
} from "@/lib/nexora.functions";

export const Route = createFileRoute("/_authenticated/module/$slug")({
  beforeLoad: ({ params }) => {
    const target = MODULE_REDIRECTS[params.slug];
    if (target) throw redirect({ to: target.to, search: target.search ?? {}, replace: true });
  },
  head: ({ params }) => {
    const label = moduleTitle(params.slug);
    const title = `${label} — NEXORA`;
    const description = `NEXORA ${label} control plane and tenant-scoped governance records.`;
    return {
      meta: [
        { title },
        { name: "description", content: description },
        { property: "og:title", content: title },
        { property: "og:description", content: description },
        { property: "og:type", content: "website" },
        { name: "twitter:card", content: "summary_large_image" },
      ],
    };
  },
  component: ModulePage,
});

const NOTES: Record<string, string> = {
  "agent-registry":
    "Agent identities and their lifecycle. Register an identity here, then issue a consent-scoped credential under Connections.",
  "agent-tools":
    "Capabilities granted to each agent. MCP tools also need an explicit tool grant before an agent can call them.",
  "mcp-gateway":
    "Register HTTPS MCP endpoints. Discovery and invocation need an administrator allowlist, server credentials, approved tool definitions, capabilities and per-agent grants.",
  "ai-discovery":
    "AI desktop apps and local runtimes reported by enrolled NEXORA device agents. A browser cannot inspect a desktop; discovery starts once a device agent is installed and connected.",
  "security-tests":
    "Run synthetic request and response fixtures against your active policies and detectors. Tests do not call AI providers and do not verify model behaviour.",
  latency:
    "Latency and decisions for the latest 200 governed requests, and the latest 200 provider errors or execution failures. Policy blocks are listed in Requests.",
  settings: "Organization identity and the security controls the gateway enforces.",
};

type Column = [label: string, key: string, render?: (row: any) => ReactNode];

const when = (value: string | null | undefined) => (value ? new Date(value).toLocaleString() : "—");
const mono = (value: unknown) => (
  <span className="font-mono text-xs">{value == null ? "—" : String(value)}</span>
);

const FIELDS: Record<string, Column[]> = {
  "agent-registry": [
    ["Name", "name"],
    ["Slug", "slug", (r) => mono(r.slug)],
    ["Status", "status", (r) => <StatusBadge value={r.status} />],
    ["Created", "created_at", (r) => when(r.created_at)],
  ],
  "agent-tools": [
    ["Agent", "agent_name", (r) => r.agents?.name ?? mono(r.agent_id)],
    ["Capability", "capability", (r) => mono(r.capability)],
    ["Granted", "created_at", (r) => when(r.created_at)],
  ],
  "mcp-gateway": [
    ["Name", "name"],
    ["Endpoint", "url", (r) => mono(r.url)],
    ["Transport", "transport"],
    ["Status", "status", (r) => <StatusBadge value={r.status} />],
    [
      "Server credential",
      "readiness",
      (r) => (
        <div className="space-y-1">
          <StatusBadge value={String(r.readiness ?? "")} />
          {r.readiness === "CREDENTIAL_REQUIRED" && (
            <div className="text-xs text-muted-foreground">Worker secret {mono(r.secret_name)}</div>
          )}
        </div>
      ),
    ],
  ],
  "ai-discovery": [
    ["Device", "device_label"],
    ["Platform", "platform"],
    ["AI product", "app_name"],
    ["Vendor", "vendor"],
    ["Detection", "observation_type"],
    [
      "Status",
      "active",
      (r) =>
        r.active ? (
          <StatusBadge value="active" />
        ) : (
          <StatusBadge value="archived" label="Not currently seen" />
        ),
    ],
    ["Last seen", "last_seen", (r) => when(r.last_seen)],
  ],
  latency: [
    ["Model", "model", (r) => mono(r.model)],
    [
      "Decision",
      "decision",
      (r) => (r.decision ? <Tag value={r.decision} kind="decision" /> : "—"),
    ],
    ["Status", "status", (r) => <StatusBadge value={r.status} />],
    [
      "Latency",
      "latency_ms",
      (r) => <span className="tabular-nums">{Number(r.latency_ms ?? 0)} ms</span>,
    ],
    ["Time", "created_at", (r) => when(r.created_at)],
  ],
  errors: [
    ["Model", "model", (r) => mono(r.model)],
    ["Status", "status", (r) => <StatusBadge value={r.status} />],
    ["Time", "created_at", (r) => when(r.created_at)],
  ],
};

const EMPTY: Record<string, EmptyConfig> = {
  "agent-registry": {
    title: "No agents registered yet",
    body: "Connect an agent to issue a scoped credential, or register an identity above.",
    action: { label: "Connect an agent", to: "/connect-agent" },
  },
  "agent-tools": {
    title: "No capabilities granted yet",
    body: "Capabilities are granted when an agent connects, or by an administrator above.",
    action: { label: "Connect an agent", to: "/connect-agent" },
  },
  "mcp-gateway": {
    title: "No MCP servers registered yet",
    body: "Register an HTTPS MCP endpoint above, then approve its tools in AI control.",
  },
  "ai-discovery": {
    title: "No devices reporting yet",
    body: "Install and connect a NEXORA device agent to inventory desktop AI apps.",
    action: { label: "Connect an agent", to: "/connect-agent" },
  },
  latency: {
    title: "No requests yet",
    body: "Latency appears after the first governed request.",
    action: { label: "Open Playground", to: "/gateway/playground" },
  },
  errors: { title: "No provider errors recorded" },
};

const inputStyle = "mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm";
const ADMIN = ["platform_admin", "org_admin"];

function ModulePage() {
  const { slug } = useParams({ from: "/_authenticated/module/$slug" });
  return <ModuleContent key={slug} slug={slug} />;
}

function useModule(slug: string, enabled = true) {
  const list = useServerFn(listControlPlane);
  return useQuery({
    queryKey: ["control-plane", slug],
    queryFn: () => list({ data: { module: slug } }),
    retry: false,
    enabled,
  });
}

function ModuleContent({ slug }: { slug: string }) {
  const client = useQueryClient();
  const create = useServerFn(createAgent);
  const manage = useServerFn(manageControlPlane);
  const manageTools = useServerFn(manageAgentTools);
  const [message, setMessage] = useState("");
  const query = useModule(slug, slug !== "security-tests");
  const roles: string[] = query.data?.workspace.roles ?? [];
  const canAdmin = roles.some((r) => ADMIN.includes(r));
  const canAgent = canAdmin || roles.some((r) => ["agent_admin", "security_admin"].includes(r));
  const agents = useModule("agent-registry", slug === "agent-tools");
  const mutation = useMutation({
    mutationFn: (data: ControlMutation) => manage({ data }),
    onSuccess: async () => {
      setMessage("Saved.");
      await client.invalidateQueries();
    },
  });
  const creation = useMutation({
    mutationFn: (data: { name: string; slug: string; description: string }) => create({ data }),
    onSuccess: async () => {
      setMessage("Agent registered in draft.");
      await client.invalidateQueries();
    },
  });
  const discovery = useMutation({
    mutationFn: (serverId: string) => manageTools({ data: { action: "discover", serverId } }),
    onSuccess: async (result: any) => {
      setMessage(
        `Discovered ${result?.discovered ?? 0} tools. Approve each tool before granting it.`,
      );
      await client.invalidateQueries();
    },
  });
  const archive = useMutation({
    mutationFn: (serverId: string) =>
      manageTools({ data: { action: "server-status", serverId, status: "archived" } }),
    onSuccess: async () => {
      setMessage("Server archived.");
      await client.invalidateQueries();
    },
  });
  const pending =
    mutation.isPending || creation.isPending || discovery.isPending || archive.isPending;
  const error = mutation.error || creation.error || discovery.error || archive.error;

  const tabs = slug === "agent-registry" || slug === "agent-tools" ? AGENT_TABS : undefined;
  const header = (
    <PageHeader
      title={moduleTitle(slug)}
      description={NOTES[slug] ?? "Unknown module."}
      tabs={tabs}
    />
  );

  if (slug === "security-tests") {
    return (
      <div className="space-y-6">
        {header}
        <SuiteSection module="security-tests" title="Policy checks" />
        <SuiteSection module="attack-simulation" title="Attack simulation" />
      </div>
    );
  }

  if (query.isLoading) {
    return (
      <div>
        {header}
        <LoadingState />
      </div>
    );
  }
  if (query.error) {
    return (
      <div>
        {header}
        <ErrorState message={query.error.message} onRetry={() => void query.refetch()} />
      </div>
    );
  }
  const locked = (query.data as any)?.locked;
  if (locked) {
    return (
      <div>
        {header}
        <UpgradePrompt feature={locked.label} reason={locked.reason} canManageBilling={canAdmin} />
      </div>
    );
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setMessage("");
    const form = new FormData(event.currentTarget);
    const value = (key: string) => String(form.get(key) ?? "").trim();
    if (slug === "agent-registry")
      creation.mutate({
        name: value("name"),
        slug: value("slug"),
        description: value("description"),
      });
    if (slug === "agent-tools")
      mutation.mutate({
        action: "grant-capability",
        id: value("agent"),
        capability: value("capability"),
      });
    if (slug === "mcp-gateway")
      mutation.mutate({
        action: "register-mcp",
        name: value("name"),
        url: value("url"),
        authMode: value("authMode") === "none" ? "none" : "bearer",
      });
    if (slug === "settings")
      mutation.mutate({ action: "rename-organization", name: value("name") });
  }

  const rows: any[] = query.data?.rows ?? [];
  const fields = FIELDS[slug] ?? [];
  const actions = ["agent-registry", "agent-tools", "mcp-gateway"].includes(slug) && canAgent;
  const showForm =
    (canAgent && ["agent-registry", "agent-tools", "mcp-gateway"].includes(slug)) ||
    (canAdmin && slug === "settings");

  return (
    <div className="space-y-5">
      {header}
      {error && (
        <p role="alert" className="text-sm text-critical">
          {error.message}
        </p>
      )}
      {message && (
        <p role="status" className="text-sm text-allow">
          {message}
        </p>
      )}
      {showForm && (
        <Panel>
          <h2 className="mb-3 text-sm font-semibold">
            {slug === "settings"
              ? "Organization name"
              : slug === "agent-tools"
                ? "Grant a capability"
                : slug === "mcp-gateway"
                  ? "Register an MCP server"
                  : "Register an agent identity"}
          </h2>
          <form onSubmit={submit} className="grid max-w-xl gap-3 text-sm">
            {slug !== "agent-tools" && (
              <label>
                Name
                <input
                  className={inputStyle}
                  name="name"
                  minLength={2}
                  maxLength={100}
                  required
                  defaultValue={slug === "settings" ? query.data?.workspace.orgName : ""}
                />
              </label>
            )}
            {slug === "agent-registry" && (
              <>
                <label>
                  Slug
                  <input
                    className={inputStyle}
                    name="slug"
                    pattern="[a-z0-9-]+"
                    maxLength={80}
                    required
                  />
                </label>
                <label>
                  Description
                  <input className={inputStyle} name="description" maxLength={500} />
                </label>
              </>
            )}
            {slug === "mcp-gateway" && (
              <>
                <label>
                  HTTPS endpoint
                  <input
                    className={inputStyle}
                    name="url"
                    type="url"
                    placeholder="https://example.com/mcp"
                    required
                  />
                </label>
                <label>
                  Server credential
                  <select className={inputStyle} name="authMode" defaultValue="bearer">
                    <option value="bearer">Bearer token (Worker secret)</option>
                    <option value="none">None</option>
                  </select>
                </label>
              </>
            )}
            {slug === "agent-tools" && (
              <>
                <label>
                  Agent
                  <select className={inputStyle} name="agent" required>
                    <option value="">Select an agent</option>
                    {(agents.data?.rows ?? []).map((a: any) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Capability
                  <input
                    className={inputStyle}
                    name="capability"
                    placeholder="documents:read"
                    pattern="[a-z0-9:._-]+"
                    required
                  />
                </label>
                {agents.error && (
                  <p role="alert" className="text-critical">
                    Could not load agents.
                  </p>
                )}
              </>
            )}
            <div>
              <button className={secondaryButton} disabled={pending} type="submit">
                {pending
                  ? "Saving…"
                  : slug === "settings"
                    ? "Save name"
                    : slug === "agent-tools"
                      ? "Grant capability"
                      : "Register"}
              </button>
            </div>
          </form>
        </Panel>
      )}
      {slug === "settings" && (
        <Panel>
          <div className="label-caps">Organization</div>
          <p className="mt-2">{query.data?.workspace.orgName}</p>
          <p className="mt-3 text-sm text-muted-foreground">
            Gateway controls: authenticated membership, request and response inspection, policy
            decisions, approval checks, atomic budget reservation and audit records. Retention
            scheduling and regional routing are not configured.
          </p>
        </Panel>
      )}
      {fields.length > 0 && (
        <ModuleTable
          slug={slug}
          rows={rows}
          extra={
            actions
              ? {
                  label: "Action",
                  render: (r) =>
                    slug === "agent-registry" ? (
                      <div className="flex flex-wrap gap-2">
                        {["draft", "suspended", "archived"]
                          .filter((s) => s !== r.status)
                          .map((status) => (
                            <button
                              key={status}
                              className={secondaryButton}
                              disabled={pending}
                              onClick={() =>
                                mutation.mutate({
                                  action: "agent-status",
                                  id: r.id,
                                  status: status as "draft" | "suspended" | "archived",
                                })
                              }
                            >
                              {status.charAt(0).toUpperCase() + status.slice(1)}
                            </button>
                          ))}
                      </div>
                    ) : slug === "mcp-gateway" ? (
                      r.status === "archived" ? (
                        "Archived"
                      ) : (
                        <div className="flex flex-wrap gap-2">
                          <button
                            className={secondaryButton}
                            disabled={pending || r.readiness !== "READY"}
                            aria-label={`Discover tools on ${r.name}`}
                            onClick={() => {
                              setMessage("");
                              discovery.mutate(r.id);
                            }}
                          >
                            Discover tools
                          </button>
                          <button
                            className={secondaryButton}
                            disabled={pending}
                            aria-label={`Archive ${r.name}`}
                            onClick={() => {
                              if (!window.confirm(`Archive ${r.name}? This cannot be undone.`))
                                return;
                              setMessage("");
                              archive.mutate(r.id);
                            }}
                          >
                            Archive
                          </button>
                        </div>
                      )
                    ) : (
                      <button
                        className={secondaryButton}
                        disabled={pending}
                        onClick={() => mutation.mutate({ action: "revoke-capability", id: r.id })}
                      >
                        Revoke
                      </button>
                    ),
                }
              : undefined
          }
        />
      )}
      {slug === "mcp-gateway" && canAgent && <McpToolsSection servers={rows} />}
      {slug === "latency" && <ErrorsSection />}
    </div>
  );
}

function ModuleTable({
  slug,
  rows,
  extra,
}: {
  slug: string;
  rows: any[];
  extra?: { label: string; render: (row: any) => ReactNode } | undefined;
}) {
  const fields = FIELDS[slug] ?? [];
  return (
    <DataTable
      columns={[...fields.map(([label]) => label), ...(extra ? [extra.label] : [])]}
      empty={EMPTY[slug]}
      rows={rows.map((r) => [
        ...fields.map(([, key, render]) => (render ? render(r) : String(r[key] ?? "—"))),
        ...(extra ? [extra.render(r)] : []),
      ])}
    />
  );
}

// Approve discovered tools and grant them to agents. A tool is callable only when it is
// active, its server is active and the agent holds both the grant and its capability.
function McpToolsSection({ servers }: { servers: any[] }) {
  const client = useQueryClient();
  const load = useServerFn(getAgentWorkbench);
  const manage = useServerFn(manageAgentTools);
  const query = useQuery({ queryKey: ["mcp-tools"], queryFn: () => load(), retry: false });
  const [message, setMessage] = useState("");
  const mutation = useMutation({
    mutationFn: (data: ToolAdminInput) => manage({ data }),
    onSuccess: async () => {
      setMessage("Saved.");
      await client.invalidateQueries();
    },
  });
  const tools: any[] = query.data?.tools ?? [];
  const riskOf = (id: string) => {
    const r = query.data?.riskScores?.find((s) => s.tool_id === id);
    return r ? `${r.band} (${r.score}, ${r.invocations} calls/30d)` : "no history";
  };
  const agents: any[] = query.data?.agents ?? [];
  const grants: any[] = query.data?.grants ?? [];
  const toolName = (id: string) => tools.find((t) => t.id === id)?.remote_name ?? id;
  const agentName = (id: string) => agents.find((a) => a.id === id)?.name ?? id;
  const serverName = (id: string) => servers.find((s) => s.id === id)?.name ?? id;

  function grant(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setMessage("");
    const form = new FormData(event.currentTarget);
    mutation.mutate({
      action: "grant",
      agentId: String(form.get("agent") ?? ""),
      toolId: String(form.get("tool") ?? ""),
      requiresApproval: form.get("requiresApproval") === "on",
    });
  }

  if (query.isLoading) return <LoadingState rows={2} />;
  if (query.error)
    return <ErrorState message={query.error.message} onRetry={() => void query.refetch()} />;
  return (
    <section className="space-y-3">
      <h2 className="font-display text-lg font-semibold">Tools and grants</h2>
      {mutation.error && (
        <p role="alert" className="text-sm text-critical">
          {mutation.error.message}
        </p>
      )}
      {message && (
        <p role="status" className="text-sm text-allow">
          {message}
        </p>
      )}
      <DataTable
        columns={["Server", "Tool", "Tool ID", "Capability", "Observed risk", "Status", "Action"]}
        empty={{
          title: "No discovered tools",
          body: "Discover tools on a ready MCP server above.",
        }}
        rows={tools.map((t) => [
          serverName(t.server_id),
          t.remote_name,
          mono(t.id),
          mono(t.required_capability),
          riskOf(t.id),
          <StatusBadge value={t.status} />,
          <button
            className={secondaryButton}
            disabled={mutation.isPending}
            aria-label={`${t.status === "active" ? "Suspend" : "Approve"} tool ${t.remote_name}`}
            onClick={() =>
              mutation.mutate({
                action: "tool-status",
                toolId: t.id,
                status: t.status === "active" ? "suspended" : "active",
              })
            }
          >
            {t.status === "active" ? "Suspend" : "Approve"}
          </button>,
        ])}
      />
      <Panel>
        <h3 className="mb-3 text-sm font-semibold">Grant a tool to an agent</h3>
        <form onSubmit={grant} className="grid max-w-xl gap-3 text-sm">
          <label>
            Agent
            <select className={inputStyle} name="agent" required>
              <option value="">Select an agent</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Tool
            <select className={inputStyle} name="tool" required>
              <option value="">Select an approved tool</option>
              {tools
                .filter((t) => t.status === "active")
                .map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.remote_name}
                  </option>
                ))}
            </select>
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" name="requiresApproval" defaultChecked />
            Require human approval for each call
          </label>
          <div>
            <button className={secondaryButton} disabled={mutation.isPending} type="submit">
              Grant tool
            </button>
          </div>
        </form>
      </Panel>
      <DataTable
        columns={["Agent", "Tool", "Approval", "Action"]}
        empty={{ title: "No tool grants", body: "Agents cannot call any MCP tool yet." }}
        rows={grants.map((g) => [
          agentName(g.agent_id),
          toolName(g.tool_id),
          g.requires_approval ? "Required" : "Not required",
          <button
            className={secondaryButton}
            disabled={mutation.isPending}
            aria-label={`Revoke ${toolName(g.tool_id)} from ${agentName(g.agent_id)}`}
            onClick={() => mutation.mutate({ action: "revoke", grantId: g.id })}
          >
            Revoke
          </button>,
        ])}
      />
    </section>
  );
}

function ErrorsSection() {
  const query = useModule("errors");
  return (
    <section className="space-y-3">
      <h2 className="font-display text-lg font-semibold">Provider errors and failures</h2>
      <DataTable
        columns={(FIELDS["errors"] ?? []).map(([label]) => label)}
        loading={query.isLoading}
        error={query.error}
        onRetry={() => void query.refetch()}
        empty={EMPTY["errors"]}
        rows={(query.data?.rows ?? []).map((r: any) =>
          (FIELDS["errors"] ?? []).map(([, key, render]) => (render ? render(r) : r[key])),
        )}
      />
    </section>
  );
}

function SuiteSection({
  module,
  title,
}: {
  module: "security-tests" | "attack-simulation";
  title: string;
}) {
  const client = useQueryClient();
  const run = useServerFn(runSecurityTests);
  const query = useModule(module);
  const roles: string[] = query.data?.workspace.roles ?? [];
  const canAdmin = roles.some((r) => ADMIN.includes(r));
  const canTest = canAdmin || roles.some((r) => ["security_admin", "governance_admin"].includes(r));
  const tests = useMutation({
    mutationFn: () => run({ data: { adversarial: module === "attack-simulation" } }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["control-plane", module] });
    },
  });
  const rows: any[] = query.data?.rows ?? [];
  const locked = (query.data as any)?.locked;
  const subtitle =
    module === "attack-simulation"
      ? "Deterministic injection, extraction and exfiltration fixtures. Policy validation, not a live model penetration test."
      : "Request and response fixtures for data protection, secrets and policy actions.";
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="font-display text-lg font-semibold">{title}</h2>
          <p className="mt-1 max-w-2xl text-sm text-muted-foreground">{subtitle}</p>
        </div>
        {!locked && !query.isLoading && !query.error ? (
          canTest ? (
            <button
              className={secondaryButton}
              disabled={tests.isPending}
              onClick={() => tests.mutate()}
            >
              {tests.isPending ? "Running…" : `Run ${title.toLowerCase()}`}
            </button>
          ) : (
            <p className="text-sm text-muted-foreground">
              A governance or security administrator can run these checks.
            </p>
          )
        ) : null}
      </div>
      {query.isLoading ? (
        <LoadingState rows={2} />
      ) : query.error ? (
        <ErrorState message={query.error.message} onRetry={() => void query.refetch()} />
      ) : locked ? (
        <UpgradePrompt feature={locked.label} reason={locked.reason} canManageBilling={canAdmin} />
      ) : (
        <>
          {tests.error && (
            <p role="alert" className="text-sm text-critical">
              {tests.error.message}
            </p>
          )}
          {tests.data && (
            <Panel>
              <p role="status">
                {tests.data.passed} / {tests.data.total} checks passed.
              </p>
              <TestCases cases={tests.data.cases} />
            </Panel>
          )}
          {!rows.length ? (
            <Panel className="text-sm text-muted-foreground">No saved runs yet.</Panel>
          ) : (
            rows.map((r) => (
              <Panel key={r.id}>
                <details>
                  <summary className="flex cursor-pointer flex-wrap items-center gap-2 text-sm">
                    <span>{when(r.created_at)}</span>
                    <StatusBadge value={String(r.result ?? "")} />
                    <span className="tabular-nums text-muted-foreground">
                      {r.metadata?.passed ?? 0}/{r.metadata?.total ?? 0} passed
                    </span>
                  </summary>
                  <TestCases cases={r.metadata?.cases ?? []} />
                </details>
              </Panel>
            ))
          )}
        </>
      )}
    </section>
  );
}

function TestCases({ cases }: { cases: any[] }) {
  return (
    <div className="mt-4">
      <DataTable
        columns={["Case", "Stage", "Expected", "Actual", "Result"]}
        rows={cases.map((c) => [
          c.name,
          c.stage,
          c.expected,
          c.actual,
          <StatusBadge value={c.passed ? "pass" : "fail"} label={c.passed ? "Pass" : "Fail"} />,
        ])}
      />
    </div>
  );
}
