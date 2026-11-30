import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useState } from "react";
import { listFindings, manageControlPlane } from "@/lib/nexora.functions";
import {
  DataTable,
  PageHeader,
  StatusBadge,
  Tag,
  secondaryButton,
} from "@/components/nexora/primitives";
import { hasAnyRole, useWorkspace } from "@/components/nexora/workspace-context";
import { ExportRecords } from "@/components/nexora/ExportRecords";

export const Route = createFileRoute("/_authenticated/security/findings")({
  head: () => ({
    meta: [
      { title: "Security Findings — NEXORA" },
      {
        name: "description",
        content:
          "Security findings with severity, affected resource, evidence, detection source and remediation guidance.",
      },
      { property: "og:title", content: "Security Findings — NEXORA" },
      {
        property: "og:description",
        content: "AI security findings and remediation.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: Findings,
});

const RESOLVE_ROLES = ["platform_admin", "org_admin", "security_admin"];

function Findings() {
  const fn = useServerFn(listFindings);
  const manage = useServerFn(manageControlPlane);
  const client = useQueryClient();
  const workspace = useWorkspace();
  // Display only: manageControlPlane re-checks the role server-side.
  const canResolve = hasAnyRole(workspace, RESOLVE_ROLES);
  const [severity, setSeverity] = useState("ALL");
  const [status, setStatus] = useState("ALL");
  const { data, error, isLoading, refetch } = useQuery({
    queryKey: ["findings"],
    queryFn: () => fn({}),
  });
  const update = useMutation({
    mutationFn: (v: { id: string; status: "open" | "resolved" }) =>
      manage({ data: { action: "finding-status", id: v.id, status: v.status } }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["findings"] }),
  });
  const all = (data ?? []) as any[];
  const rows = all.filter(
    (f) =>
      (severity === "ALL" || f.severity === severity) && (status === "ALL" || f.status === status),
  );
  const select = "rounded-md border border-input bg-background px-3 py-1.5 text-sm";

  return (
    <div>
      <PageHeader
        title="Findings"
        description="Security findings raised by deterministic inspection of prompts and model responses, with severity, evidence and remediation."
        actions={
          <>
            <select
              aria-label="Severity"
              value={severity}
              onChange={(e) => setSeverity(e.target.value)}
              className={select}
            >
              {["ALL", "critical", "high", "medium", "low", "info"].map((s) => (
                <option key={s} value={s}>
                  {s === "ALL" ? "All severities" : s.charAt(0).toUpperCase() + s.slice(1)}
                </option>
              ))}
            </select>
            <select
              aria-label="Status"
              value={status}
              onChange={(e) => setStatus(e.target.value)}
              className={select}
            >
              <option value="ALL">All statuses</option>
              <option value="open">Open</option>
              <option value="resolved">Resolved</option>
            </select>
            <ExportRecords defaultDataset="findings" />
          </>
        }
      />
      {update.error ? (
        <p role="alert" className="mb-3 text-sm text-critical">
          {update.error.message}
        </p>
      ) : null}
      <DataTable
        columns={[
          "Time",
          "Severity",
          "Finding",
          "Resource",
          "Status",
          "Remediation",
          ...(canResolve ? ["Action"] : []),
        ]}
        loading={isLoading}
        error={error}
        onRetry={() => void refetch()}
        empty={
          all.length === 0
            ? {
                title: "No findings yet",
                body: "Findings appear when inspection detects sensitive data, secrets or prompt injection in governed traffic.",
                action: { label: "Open Playground", to: "/gateway/playground" },
              }
            : { title: "No findings match these filters" }
        }
        rows={rows.map((f) => [
          <span className="font-mono text-xs">{new Date(f.created_at).toLocaleString()}</span>,
          <Tag value={f.severity} kind="severity" />,
          f.title,
          <span className="font-mono text-xs">{f.affected_resource ?? "—"}</span>,
          <StatusBadge value={f.status} />,
          <span className="text-xs text-muted-foreground">{f.remediation}</span>,
          ...(canResolve
            ? [
                <button
                  className={secondaryButton}
                  disabled={update.isPending}
                  onClick={() =>
                    update.mutate({
                      id: f.id,
                      status: f.status === "resolved" ? "open" : "resolved",
                    })
                  }
                >
                  {f.status === "resolved" ? "Reopen" : "Resolve"}
                </button>,
              ]
            : []),
        ])}
      />
    </div>
  );
}
