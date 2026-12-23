import { supabaseAdmin } from "@/integrations/supabase/client.server";

export type ExecutionStage =
  | "identity"
  | "permissions"
  | "pii"
  | "injection"
  | "budget"
  | "provider_selection"
  | "tool_authorization"
  | "execution"
  | "audit";

export type ExecutionStageStatus =
  | "pending"
  | "running"
  | "passed"
  | "blocked"
  | "redacted"
  | "not_applicable"
  | "failed"
  | "completed";

export type ExecutionTraceEvent = {
  orgId: string;
  executionId: string;
  requestId?: string | null;
  agentId?: string | null;
  actorType: "agent" | "user";
  stage: ExecutionStage;
  status: ExecutionStageStatus;
  summary: string;
  detail?: Record<string, unknown>;
};

const FORBIDDEN_DETAIL_KEYS = new Set([
  "prompt",
  "rawprompt",
  "response",
  "rawresponse",
  "token",
  "tokens",
  "authorization",
  "credential",
  "credentials",
  "apikey",
  "secret",
  "password",
  "cookie",
]);
const MAX_DETAIL_DEPTH = 4;
const MAX_DETAIL_ENTRIES = 50;

function sanitizeDetailValue(value: unknown, depth: number): unknown {
  if (depth > MAX_DETAIL_DEPTH) return "[TRUNCATED]";
  if (typeof value === "string") return value.slice(0, 500);
  if (value === null || typeof value !== "object") return value;

  if (Array.isArray(value)) {
    return value.slice(0, MAX_DETAIL_ENTRIES).map((item) => sanitizeDetailValue(item, depth + 1));
  }

  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(
    0,
    MAX_DETAIL_ENTRIES,
  )) {
    if (FORBIDDEN_DETAIL_KEYS.has(key.replace(/[^a-z0-9]/gi, "").toLowerCase())) continue;
    output[key] = sanitizeDetailValue(item, depth + 1);
  }
  return output;
}

function toRow(event: ExecutionTraceEvent) {
  return {
    org_id: event.orgId,
    execution_id: event.executionId,
    request_id: event.requestId ?? null,
    agent_id: event.agentId ?? null,
    actor_type: event.actorType,
    stage: event.stage,
    status: event.status,
    summary: event.summary.slice(0, 300),
    detail: event.detail ? safeExecutionDetail(event.detail) : {},
  };
}

export async function writeExecutionEvent(event: ExecutionTraceEvent): Promise<void> {
  const { error } = await (supabaseAdmin as any).from("execution_events").insert(toRow(event));
  if (error) throw new Error("Execution trace persistence unavailable.");
}

/**
 * Batches a request's stage events. Workers cap outgoing calls per request (50 on the
 * free plan); one insert per stage put a normal request exactly at that cap, so an audit
 * write after the provider call could be refused. Events are written together when a stage
 * blocks, just before dispatch ("execution" running), and at the end via flush(). Like the
 * pipeline's own trace wrapper, this is operational visibility: a trace outage never stops
 * a request.
 */
export function createExecutionTracer(
  base: Pick<ExecutionTraceEvent, "orgId" | "executionId" | "actorType" | "agentId">,
) {
  let queue: Array<ReturnType<typeof toRow> & { created_at: string }> = [];
  const flush = async () => {
    if (queue.length === 0) return;
    const rows = queue;
    queue = [];
    try {
      await (supabaseAdmin as any).from("execution_events").insert(rows);
    } catch {
      // Not the audit authority; see above.
    }
  };
  const trace = async (event: Omit<ExecutionTraceEvent, keyof typeof base>) => {
    queue.push({ ...toRow({ ...base, ...event }), created_at: new Date().toISOString() });
    if (event.status === "blocked" || (event.stage === "execution" && event.status === "running"))
      await flush();
  };
  return { trace, flush };
}

export function safeExecutionDetail(input: Record<string, unknown> = {}): Record<string, unknown> {
  return sanitizeDetailValue(input, 0) as Record<string, unknown>;
}
