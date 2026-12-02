import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useState } from "react";
import { listRequests } from "@/lib/nexora.functions";
import {
  LABELS,
  LABEL_REASONS,
  getDecisionLabels,
  labelDecision,
  setLearningConsent,
} from "@/lib/decision-labels.functions";
import { DataTable, PageHeader, Tag } from "@/components/nexora/primitives";
import { ExportRecords } from "@/components/nexora/ExportRecords";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { FailureSummary } from "@/components/nexora/FailureSummary";
import { isFailedRequest } from "@/lib/nexora/failure-evidence";

type Actor = "all" | "agent" | "user";

export const Route = createFileRoute("/_authenticated/gateway/requests")({
  // ?actor=agent replaces the former Agent tasks page (/module/agent-tasks redirects here).
  validateSearch: (search: Record<string, unknown>): { actor?: Actor } =>
    search["actor"] === "agent" || search["actor"] === "user"
      ? { actor: search["actor"] as Actor }
      : {},
  head: () => ({
    meta: [
      { title: "Requests — NEXORA AI Gateway" },
      {
        name: "description",
        content:
          "Every governed AI request with its decision, matched policy, tokens, cost, latency and status.",
      },
      { property: "og:title", content: "Requests — NEXORA AI Gateway" },
      { property: "og:description", content: "Governed AI traffic log." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: Requests,
});

function Requests() {
  const fn = useServerFn(listRequests);
  const { actor = "all" } = Route.useSearch();
  const navigate = useNavigate({ from: "/gateway/requests" });
  const [filter, setFilter] = useState("ALL");
  const [selected, setSelected] = useState<any>(null);
  const { data, error, isLoading, refetch } = useQuery({
    queryKey: ["requests", actor],
    queryFn: () => fn({ data: actor === "all" ? {} : { actor } }),
  });

  const loadLabels = useServerFn(getDecisionLabels);
  const labels = useQuery({ queryKey: ["decision-labels"], queryFn: () => loadLabels() });
  const canLabel = Boolean(labels.data?.canLabel);
  const all = (data ?? []) as any[];
  const rows = all.filter(
    (r) =>
      (filter === "ALL" || r.decision === filter) &&
      (actor === "all" ||
        (actor === "agent" ? r.actor_type === "agent" : r.actor_type !== "agent")),
  );

  return (
    <div>
      <PageHeader
        title="Requests"
        description="Every governed request with its decision, policy, tokens, cost and latency. Records are append-only and scoped to your organization."
        actions={
          <>
            <select
              aria-label="Source"
              value={actor}
              onChange={(e) =>
                void navigate({
                  search: e.target.value === "all" ? {} : { actor: e.target.value as Actor },
                  replace: true,
                })
              }
              className="rounded-md border border-input bg-background px-3 py-1.5 text-sm"
            >
              <option value="all">All sources</option>
              <option value="agent">Agents</option>
              <option value="user">Console users</option>
            </select>
            <select
              aria-label="Decision"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              className="rounded-md border border-input bg-background px-3 py-1.5 text-sm"
            >
              {["ALL", "ALLOW", "LOG", "REDACT", "REQUIRE_APPROVAL", "BLOCK"].map((d) => (
                <option key={d} value={d}>
                  {d === "ALL" ? "All decisions" : d.replace(/_/g, " ")}
                </option>
              ))}
            </select>
            {labels.data?.canConsent && <ConsentToggle sharing={labels.data.sharing} />}
            <ExportRecords defaultDataset="requests" />
          </>
        }
      />

      <DataTable
        columns={[
          "Time",
          "Decision",
          "Model",
          "Provider",
          "Tokens",
          "Cost",
          "Latency",
          "Reason",
          ...(canLabel ? ["Label"] : []),
        ]}
        loading={isLoading}
        error={error}
        onRetry={() => void refetch()}
        empty={
          all.length === 0
            ? {
                title: "No requests yet",
                body: "Send a prompt from the Playground or connect an agent to see governed traffic here.",
                action: { label: "Open Playground", to: "/gateway/playground" },
              }
            : { title: "No requests match these filters" }
        }
        rows={rows.map((r) => [
          <span className="font-mono text-xs">{new Date(r.created_at).toLocaleString()}</span>,
          <Tag value={r.decision} kind="decision" />,
          <span className="font-mono text-xs">{r.model}</span>,
          r.provider ?? "—",
          <span className="tabular-nums">
            {r.input_tokens}/{r.output_tokens}
          </span>,
          <span className="tabular-nums">${Number(r.cost_usd).toFixed(6)}</span>,
          <span className="tabular-nums">{r.latency_ms} ms</span>,
          <div className="space-y-2">
            <span className="text-xs text-muted-foreground">{r.reason}</span>
            {isFailedRequest(r.status) && (
              <Button variant="ghost" size="sm" onClick={() => setSelected(r)}>
                View failure
              </Button>
            )}
          </div>,
          ...(canLabel ? [<LabelCell requestId={r.id} current={labels.data?.latest[r.id]} />] : []),
        ])}
      />
      <Dialog
        open={Boolean(selected)}
        onOpenChange={(open) => {
          if (!open) setSelected(null);
        }}
      >
        <DialogContent className="max-h-[85dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Request details</DialogTitle>
            <DialogDescription>
              {selected ? new Date(selected.created_at).toLocaleString() : ""}
            </DialogDescription>
          </DialogHeader>
          {selected && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-2">
                <Tag value={selected.decision} kind="decision" />
                <Tag value={selected.status} />
              </div>
              <p className="break-words text-sm">{selected.reason}</p>
              <FailureSummary key={selected.id} requestId={selected.id} />
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

const humanize = (v: string) => v.charAt(0).toUpperCase() + v.slice(1).replace(/_/g, " ");

// Append-only: saving again adds a newer label; the latest one is shown.
function LabelCell({
  requestId,
  current,
}: {
  requestId: string;
  current?: { label: string; reason: string } | undefined;
}) {
  const client = useQueryClient();
  const save = useServerFn(labelDecision);
  const [label, setLabel] = useState(current?.label ?? "");
  const [reason, setReason] = useState(current?.reason ?? "");
  const mutation = useMutation({
    mutationFn: () => save({ data: { requestId, label: label as any, reason: reason as any } }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["decision-labels"] }),
  });
  const select = "rounded-md border border-input bg-background px-2 py-1 text-xs";
  return (
    <div className="flex min-w-44 flex-col gap-1">
      <select
        aria-label="Decision label"
        className={select}
        value={label}
        onChange={(e) => setLabel(e.target.value)}
      >
        <option value="">Label…</option>
        {LABELS.map((l) => (
          <option key={l} value={l}>
            {humanize(l)}
          </option>
        ))}
      </select>
      <select
        aria-label="Label reason"
        className={select}
        value={reason}
        onChange={(e) => setReason(e.target.value)}
      >
        <option value="">Reason…</option>
        {LABEL_REASONS.map((l) => (
          <option key={l} value={l}>
            {humanize(l)}
          </option>
        ))}
      </select>
      <Button
        variant="ghost"
        size="sm"
        disabled={!label || !reason || mutation.isPending}
        onClick={() => mutation.mutate()}
      >
        {mutation.isPending ? "Saving…" : mutation.isSuccess ? "Saved" : "Save label"}
      </Button>
      {mutation.error && (
        <span role="alert" className="text-xs text-critical">
          {mutation.error.message}
        </span>
      )}
    </div>
  );
}

function ConsentToggle({ sharing }: { sharing: boolean }) {
  const client = useQueryClient();
  const save = useServerFn(setLearningConsent);
  const mutation = useMutation({
    mutationFn: (share: boolean) => save({ data: { share } }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["decision-labels"] }),
  });
  return (
    <label
      className="flex items-center gap-2 text-sm"
      title="Counts only (label, reason, decision), never ids or content; published only when at least 5 organizations contribute."
    >
      <input
        type="checkbox"
        checked={sharing}
        disabled={mutation.isPending}
        onChange={(e) => mutation.mutate(e.target.checked)}
      />
      Share anonymized label statistics
    </label>
  );
}
