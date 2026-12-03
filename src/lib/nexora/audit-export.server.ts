/**
 * Read-only, tenant-scoped export of governance records (console and API).
 *
 * - The organization is always supplied by the caller's authenticated context
 *   (console membership or agent credential), never by request input.
 * - Every query selects an explicit column list and filters on org_id, even
 *   where RLS would also scope rows (the API path uses the service role).
 * - Records are only read; the single write is the audit.export event that
 *   records the export itself.
 */
import { z } from "zod";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { GovernanceChainRecord } from "./audit-integrity";

/** Roles that may export, identical to the console's governance/admin set. */
export const EXPORT_ROLES = ["platform_admin", "org_admin", "governance_admin", "security_admin"];
export const EXPORT_CAPABILITY = "audit:export";
export const EXPORT_MAX_DAYS = 31;
export const EXPORT_MAX_ROWS = 50_000;
const BATCH_SIZE = 1000;
const DAY_MS = 86_400_000;

type DatasetSpec = {
  table: string;
  /** Timestamp column the [from, to) range applies to. */
  timeColumn: string;
  /** Stable total order used for batched reads. */
  order: string[];
  columns: string[];
};

/**
 * Exported columns per dataset. Excluded on purpose:
 * - requests.prompt_preview / response_preview (prompt and model-output text;
 *   the console does not display them either).
 * Secrets such as approvals.decision_token and agents.token_hash live in tables
 * that are not exportable at all.
 */
export const EXPORT_DATASETS = {
  requests: {
    table: "requests",
    timeColumn: "created_at",
    order: ["created_at", "id"],
    columns: [
      "id",
      "org_id",
      "created_at",
      "user_id",
      "agent_id",
      "actor_type",
      "source",
      "provider",
      "model",
      "decision",
      "reason",
      "policy_id",
      "policy_version",
      "matched_rules",
      "redacted",
      "input_tokens",
      "output_tokens",
      "cost_usd",
      "latency_ms",
      "status",
      "idempotency_key",
      "provider_request_id",
      "provider_response_id",
    ],
  },
  findings: {
    table: "security_findings",
    timeColumn: "created_at",
    order: ["created_at", "id"],
    columns: [
      "id",
      "org_id",
      "created_at",
      "request_id",
      "severity",
      "category",
      "title",
      "detection_source",
      "confidence",
      "evidence",
      "affected_resource",
      "remediation",
      "status",
    ],
  },
  audit: {
    table: "audit_events",
    timeColumn: "created_at",
    order: ["created_at", "id"],
    columns: [
      "id",
      "org_id",
      "created_at",
      "actor_id",
      "actor_type",
      "action",
      "resource",
      "resource_id",
      "decision",
      "policy_id",
      "policy_version",
      "request_id",
      "source",
      "risk",
      "result",
      "metadata",
    ],
  },
  governance: {
    table: "governance_audit_events",
    timeColumn: "event_timestamp",
    order: ["chain_position"],
    // Every column, including the hash-chain fields, so the chain can be
    // re-verified offline (see governanceRowToChainRecord).
    columns: [
      "event_id",
      "org_id",
      "chain_position",
      "previous_event_hash",
      "event_hash",
      "event_timestamp",
      "trace_id",
      "span_id",
      "parent_span_id",
      "execution_id",
      "intent_id",
      "parent_event_id",
      "actor_id",
      "agent_id",
      "application_id",
      "policy_id",
      "policy_version",
      "rule_id",
      "enforcement_point",
      "decision",
      "reason",
      "evaluated_context_hash",
      "decision_engine_version",
      "attributes",
      "created_at",
    ],
  },
  executions: {
    table: "governed_executions",
    timeColumn: "started_at",
    order: ["started_at", "id"],
    columns: [
      "id",
      "org_id",
      "intent_id",
      "trace_id",
      "started_at",
      "finalized_at",
      "actor_id",
      "actor_type",
      "agent_id",
      "application_id",
      "workflow_outcome",
      "governance_outcome",
      "violation_count",
      "severity",
      "data_classification",
      "tool_sensitivity",
      "destination_sensitivity",
      "policy_evasion_indicators",
      "accumulated_risk_score",
    ],
  },
  execution_events: {
    table: "execution_events",
    timeColumn: "created_at",
    order: ["id"],
    // detail is sanitized at write time (execution-trace.server.ts) and is
    // already shown on the Execution Control page.
    columns: [
      "id",
      "org_id",
      "execution_id",
      "request_id",
      "agent_id",
      "actor_type",
      "stage",
      "status",
      "summary",
      "detail",
      "created_at",
    ],
  },
  checkpoints: {
    table: "audit_checkpoints",
    timeColumn: "signed_at",
    order: ["chain_position"],
    // Everything needed by scripts/verify-checkpoints.mjs; no secrets (signatures are public).
    columns: [
      "id",
      "org_id",
      "chain_position",
      "event_hash",
      "previous_checkpoint_hash",
      "checkpoint_hash",
      "key_id",
      "signature",
      "signed_at",
    ],
  },
} as const satisfies Record<string, DatasetSpec>;

export type ExportDataset = keyof typeof EXPORT_DATASETS;
export const EXPORT_DATASET_NAMES = Object.keys(EXPORT_DATASETS) as ExportDataset[];
export type ExportFormat = "csv" | "json";

export type ExportErrorCode =
  "invalid_request" | "range_too_large" | "too_many_rows" | "forbidden" | "unavailable";

export class ExportError extends Error {
  readonly code: ExportErrorCode;

  constructor(code: ExportErrorCode, message: string) {
    super(message);
    this.name = "ExportError";
    this.code = code;
  }
}

// Date-only (UTC midnight) or a full timestamp with an explicit zone.
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2}))?$/;

export const exportInput = z
  .object({
    dataset: z.enum(EXPORT_DATASET_NAMES as [ExportDataset, ...ExportDataset[]]),
    from: z.string().regex(TIMESTAMP),
    to: z.string().regex(TIMESTAMP),
    format: z.enum(["csv", "json"]).default("csv"),
  })
  .strict();

export type ExportRequest = {
  dataset: ExportDataset;
  from: string;
  to: string;
  format: ExportFormat;
};

/** Validates input and normalizes the range to UTC ISO strings: [from, to). */
export function parseExportRequest(input: unknown): ExportRequest {
  const parsed = exportInput.safeParse(input);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path.join(".") || "input";
    throw new ExportError(
      "invalid_request",
      `Invalid ${field}: use dataset=${EXPORT_DATASET_NAMES.join("|")}, from/to as UTC dates or ISO timestamps, format=csv|json.`,
    );
  }
  const from = Date.parse(parsed.data.from);
  const to = Date.parse(parsed.data.to);
  if (!Number.isFinite(from) || !Number.isFinite(to))
    throw new ExportError("invalid_request", "from and to must be valid dates.");
  if (to <= from) throw new ExportError("invalid_request", "to must be after from.");
  if (to - from > EXPORT_MAX_DAYS * DAY_MS)
    throw new ExportError(
      "range_too_large",
      `The date range may cover at most ${EXPORT_MAX_DAYS} days per export.`,
    );
  return {
    dataset: parsed.data.dataset,
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    format: parsed.data.format,
  };
}

/**
 * Reads every row of one dataset for one organization in [from, to), in
 * batches, and refuses (rather than truncates) when the cap is exceeded.
 */
export async function readExportRows(
  db: any,
  orgId: string,
  request: Pick<ExportRequest, "dataset" | "from" | "to">,
  maxRows = EXPORT_MAX_ROWS,
): Promise<Record<string, unknown>[]> {
  if (!orgId) throw new ExportError("forbidden", "Organization context is required.");
  const spec: DatasetSpec = EXPORT_DATASETS[request.dataset];
  const rows: Record<string, unknown>[] = [];
  for (let offset = 0; ; offset += BATCH_SIZE) {
    let query = db
      .from(spec.table)
      .select(spec.columns.join(","))
      .eq("org_id", orgId)
      .gte(spec.timeColumn, request.from)
      .lt(spec.timeColumn, request.to);
    for (const column of spec.order) query = query.order(column, { ascending: true });
    const { data, error } = await query.range(offset, offset + BATCH_SIZE - 1);
    if (error) throw new ExportError("unavailable", "Records could not be read for export.");
    const batch = (data ?? []) as Record<string, unknown>[];
    // Defense in depth: never emit another tenant's row even if a filter failed.
    if (batch.some((row) => row["org_id"] !== orgId))
      throw new ExportError("unavailable", "Records could not be read for export.");
    rows.push(...batch);
    if (rows.length > maxRows)
      throw new ExportError(
        "too_many_rows",
        `More than ${maxRows.toLocaleString("en-US")} records match; narrow the date range and export again.`,
      );
    if (batch.length < BATCH_SIZE) return rows;
  }
}

/** Neutralizes spreadsheet formula injection and applies RFC 4180 quoting. */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  let text = typeof value === "object" ? JSON.stringify(value) : String(value);
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(text)) text = "'" + text;
  return /[",\r\n]|^\s|\s$/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function serializeExport(
  dataset: ExportDataset,
  rows: Record<string, unknown>[],
  format: ExportFormat,
): string {
  const columns: readonly string[] = EXPORT_DATASETS[dataset].columns;
  if (format === "json")
    return rows
      .map(
        (row) => JSON.stringify(Object.fromEntries(columns.map((c) => [c, row[c] ?? null]))) + "\n",
      )
      .join("");
  return (
    [columns.join(","), ...rows.map((row) => columns.map((c) => csvCell(row[c])).join(","))].join(
      "\r\n",
    ) + "\r\n"
  );
}

export function exportFileName(request: ExportRequest): string {
  const day = (iso: string) => iso.slice(0, 10);
  return `nexora-${request.dataset}-${day(request.from)}_${day(request.to)}.${
    request.format === "csv" ? "csv" : "ndjson"
  }`;
}

export const exportContentType = (format: ExportFormat) =>
  format === "csv" ? "text/csv; charset=utf-8" : "application/x-ndjson; charset=utf-8";

/** Records the export itself through the server-side (service role) audit write. */
export async function writeExportAudit(
  orgId: string,
  actor: { actorId: string | null; actorType: "user" | "agent"; source: string; agentId?: string },
  request: ExportRequest,
  rowCount: number,
) {
  const { error } = await (supabaseAdmin as any).from("audit_events").insert({
    org_id: orgId,
    actor_id: actor.actorId,
    actor_type: actor.actorType,
    source: actor.source,
    action: "audit.export",
    resource: "export",
    resource_id: request.dataset,
    risk: "info",
    result: "success",
    metadata: {
      dataset: request.dataset,
      from: request.from,
      to: request.to,
      format: request.format,
      rowCount,
      ...(actor.agentId ? { agentId: actor.agentId } : {}),
    },
  });
  if (error) throw new ExportError("unavailable", "Audit persistence unavailable.");
}

export type ExportResult = {
  fileName: string;
  contentType: string;
  rowCount: number;
  body: string;
};

/** Reads, serializes and audits one export for an already-authorized tenant. */
export async function produceExport(
  db: any,
  orgId: string,
  request: ExportRequest,
  actor: Parameters<typeof writeExportAudit>[1],
): Promise<ExportResult> {
  const rows = await readExportRows(db, orgId, request);
  const body = serializeExport(request.dataset, rows, request.format);
  await writeExportAudit(orgId, actor, request, rows.length);
  return {
    fileName: exportFileName(request),
    contentType: exportContentType(request.format),
    rowCount: rows.length,
    body,
  };
}

/**
 * Console export. `workspace` comes from resolveWorkspace (the caller's own
 * membership); `db` is the caller's RLS-bound Supabase client.
 */
export async function consoleExport(
  context: { supabase: any; userId: string },
  workspace: { orgId: string; roles: string[] },
  input: unknown,
): Promise<ExportResult> {
  if (!workspace.roles.some((role) => EXPORT_ROLES.includes(role)))
    throw new ExportError(
      "forbidden",
      "Exporting records requires an organization, security, governance or platform administrator role.",
    );
  const request = parseExportRequest(input);
  return produceExport(context.supabase, workspace.orgId, request, {
    actorId: context.userId,
    actorType: "user",
    source: "console",
  });
}

/** Maps an exported governance row to the input verifyGovernanceChain expects. */
export function governanceRowToChainRecord(row: Record<string, any>): GovernanceChainRecord {
  return {
    previousEventHash: row["previous_event_hash"] ?? null,
    chainPosition: Number(row["chain_position"]),
    eventId: row["event_id"],
    traceId: row["trace_id"],
    executionId: row["execution_id"],
    intentId: row["intent_id"],
    parentEventId: row["parent_event_id"] ?? null,
    actorId: row["actor_id"] ?? null,
    agentId: row["agent_id"] ?? null,
    organizationId: row["org_id"],
    applicationId: row["application_id"] ?? null,
    policyId: row["policy_id"] ?? null,
    policyVersion: row["policy_version"] ?? null,
    ruleId: row["rule_id"] ?? null,
    decision: row["decision"],
    reason: row["reason"],
    evaluatedContextHash: row["evaluated_context_hash"],
    timestamp: new Date(row["event_timestamp"]).toISOString(),
    decisionEngineVersion: row["decision_engine_version"],
    enforcementPoint: row["enforcement_point"],
    attributes: row["attributes"] ?? {},
    eventHash: row["event_hash"],
  };
}

function apiError(status: number, code: string, message: string) {
  return Response.json(
    { error: { code, message } },
    { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } },
  );
}

/**
 * GET /api/export?dataset=&from=&to=&format=csv|json
 *
 * Same admission as other agent endpoints: bearer shape (401), parameters
 * (400), credential lookup plus nexora_claim_agent replay/rate-limit claim
 * (403), active agent and the audit:export capability with an owner who still
 * holds an export role (403). The tenant is the credential's organization.
 */
export async function handleExportApi(request: Request): Promise<Response> {
  const { agentBearer } = await import("./agent-credentials");
  try {
    agentBearer(request.headers.get("authorization"));
  } catch {
    return apiError(
      401,
      "invalid_credential",
      "A valid NEXORA agent credential is required: Authorization: Bearer nxr_...",
    );
  }
  const params = new URL(request.url).searchParams;
  const allowed = new Set(["dataset", "from", "to", "format"]);
  let exportRequest: ExportRequest;
  try {
    if ([...params.keys()].some((key) => !allowed.has(key)))
      throw new ExportError("invalid_request", "Unknown query parameter.");
    exportRequest = parseExportRequest(
      Object.fromEntries([...allowed].flatMap((k) => (params.has(k) ? [[k, params.get(k)]] : []))),
    );
  } catch (error) {
    const e = error instanceof ExportError ? error : new ExportError("invalid_request", "Invalid.");
    return apiError(400, e.code, e.message);
  }

  const { authenticateAgent, requireCapability } = await import("./agents.server");
  let agent: { id: string; org_id: string };
  try {
    agent = await authenticateAgent(request.headers.get("authorization"), crypto.randomUUID());
  } catch {
    return apiError(
      403,
      "admission_denied",
      "Agent admission denied: check credential, status and rate limit.",
    );
  }
  try {
    // Also re-checks agent status/expiry and the owner's current role.
    await requireCapability(agent.org_id, agent.id, EXPORT_CAPABILITY);
  } catch {
    return apiError(
      403,
      "permission_denied",
      `Export requires the ${EXPORT_CAPABILITY} capability granted by an export-role administrator.`,
    );
  }

  let result: ExportResult;
  try {
    result = await produceExport(supabaseAdmin, agent.org_id, exportRequest, {
      actorId: null,
      actorType: "agent",
      source: "agent-api",
      agentId: agent.id,
    });
  } catch (error) {
    if (error instanceof ExportError && error.code === "too_many_rows")
      return apiError(400, error.code, error.message);
    return apiError(503, "unavailable", "Export is temporarily unavailable.");
  }
  return new Response(result.body, {
    status: 200,
    headers: {
      "Content-Type": result.contentType,
      "Content-Disposition": `attachment; filename="${result.fileName}"`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Nexora-Row-Count": String(result.rowCount),
    },
  });
}
