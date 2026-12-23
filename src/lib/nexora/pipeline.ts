/**
 * NEXORA governed request pipeline.
 *
 * Pure with respect to infrastructure: it depends on a `GatewayStore` and an
 * injected provider executor, so every invariant below is directly testable.
 *
 * Order (fixed, server-side only):
 *   tenant-scoped model authorization
 *   -> DLP / secrets / injection inspection
 *   -> tenant policy evaluation (deterministic precedence)
 *   -> budget & quota evaluation
 *   -> ALLOW | LOG | REDACT | REQUIRE_APPROVAL | BLOCK
 *   -> provider execution (only when authorized)
 *   -> response inspection
 *   -> request + findings + audit persistence
 */

import { validateProviderIdentifier } from "./provider-evidence";
import { canonicalVendor, modelKeyVendor } from "./vendors";
import { maskPreview, redactVerified, type Detection } from "./dlp";
import {
  inspectWithFingerprints,
  matchFingerprints,
  type FingerprintSet,
} from "./dlp-fingerprints";
import { evaluate, type Decision, type GovAction, type PolicyRecord } from "./policy-engine";
import { executeUnderDecision } from "./enforcement";
import { MAX_OUTPUT_TOKENS, INPUT_OVERHEAD_TOKENS, MAX_PROMPT_CHARS } from "./limits";
import {
  legacyActionToPolicyOutcome,
  type EnforcementPoint,
  type PolicyOutcome,
} from "./governance-types";

export type ProviderResult = {
  text: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  providerRequestId?: string | null;
  providerResponseId?: string | null;
};

export type ProviderExecutor = (modelKey: string, prompt: string) => Promise<ProviderResult>;

/**
 * The platform-owned catalogue entry for a model key (public.platform_models).
 * Only the platform writes it; it is the allowlist of executable keys and the
 * source of truth for prices. Null when the key is not an active catalogue entry.
 */
export type PlatformModel = {
  vendor: string;
  input_cost_per_1k: number;
  output_cost_per_1k: number;
};

export type ModelRow = {
  model_key: string;
  display_name: string;
  classification: string;
  status: string;
  /** Org-row prices are informational only; the gateway charges platform prices. */
  input_cost_per_1k?: number;
  output_cost_per_1k?: number;
  provider_vendor: string;
  provider_status: string;
  provider_credential_state: string;
  platform: PlatformModel | null;
};

export type BudgetRow = {
  name: string;
  limit_usd: number;
  action_on_exceed: GovAction;
  period: string;
};

export type Principal = {
  /** Agents authenticate with their own credential; they never assert their tenant. */
  kind: "user" | "agent";
  /** auth.users id for users, agents.id for agents. */
  id: string;
  orgId: string;
  source: "console" | "api" | "mcp";
  label?: string;
  ownerId?: string;
};

export type FinalRecord = {
  request: Record<string, unknown>;
  findings: Array<Record<string, unknown>>;
  approval: Record<string, unknown> | null;
  audit: Record<string, unknown>;
  /** What happens to the budget hold; null leaves it (none taken, or ambiguous spend). */
  settlement: "settle" | "release" | null;
};

export type GatewayStore = {
  getModel(orgId: string, modelKey: string): Promise<ModelRow | null>;
  monthlySpend(orgId: string): Promise<number>;
  listPolicies(orgId: string): Promise<PolicyRecord[]>;
  listBudgets(orgId: string): Promise<BudgetRow[]>;
  findRequestByIdempotencyKey(orgId: string, key: string): Promise<{ id: string } | null>;
  /**
   * Writes the request, findings, approval, audit event and settlement in one
   * transaction: all of them or none.
   */
  finalize(
    orgId: string,
    record: FinalRecord,
  ): Promise<{ requestId: string; approvalId: string | null }>;
  insertAudit(row: Record<string, unknown>): Promise<void>;
  reserve(orgId: string, key: string, cost: number): Promise<{ admitted: boolean; reason: string }>;
  /**
   * Releases a reservation at zero cost. Only called when the provider was
   * provably never contacted (adapter refused before fetch, or dispatch
   * stopped before the executor ran).
   */
  release(orgId: string, key: string): Promise<void>;
  /**
   * The tenant's exact-data-match fingerprints (salted HMACs of registered
   * sensitive values). Optional: a store without it inspects with patterns only.
   */
  listFingerprints?(orgId: string): Promise<FingerprintSet | null>;
};

export type PipelineTraceEvent = {
  stage:
    | "pii"
    | "injection"
    | "budget"
    | "provider_selection"
    | "tool_authorization"
    | "execution"
    | "audit";
  status: "running" | "passed" | "blocked" | "redacted" | "not_applicable" | "failed" | "completed";
  summary: string;
  detail?: Record<string, unknown>;
  requestId?: string | null;
};

export type GovernanceDecisionEvent = {
  enforcementPoint: EnforcementPoint;
  decision: PolicyOutcome;
  reason: string;
  policyId: string | null;
  policyVersion: number | null;
  ruleId: string | null;
  evaluatedContext: Record<string, unknown>;
  attributes?: Record<string, unknown>;
};

export type GatewayOutcome = {
  decision: GovAction;
  reason: string;
  policy: { name: string; version: number | null } | null;
  matchedRules: Decision["matchedRules"];
  findings: Array<{
    category: string;
    label: string;
    severity: string;
    confidence: number;
    source: string;
  }>;
  output: string | null;
  status: string;
  approvalId: string | null;
  requestId: string | null;
  usage: { inputTokens: number; outputTokens: number; costUsd: number; latency: number };
  providerRequestId?: string | null;
  providerResponseId?: string | null;
  replayed?: boolean;
  /** Set when budget, quota or subscription admission (not content policy) stopped the request. */
  deniedBy?: "budget";
};

const ORDER: GovAction[] = ["ALLOW", "LOG", "REDACT", "REQUIRE_APPROVAL", "BLOCK"];

// jsonb reorders object keys; compare canonical snapshots, not serialization order.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object")
    return (
      "{" +
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => JSON.stringify(k) + ":" + canonical(v))
        .join(",") +
      "}"
    );
  return JSON.stringify(value) ?? "null";
}

function emptyUsage() {
  return { inputTokens: 0, outputTokens: 0, costUsd: 0, latency: 0 };
}

export async function runGovernedRequest(params: {
  store: GatewayStore;
  principal: Principal;
  prompt: string;
  modelKey: string;
  execute: ProviderExecutor;
  idempotencyKey?: string | null;
  approvedPolicies?: PolicyRecord[];
  maxRequestCostUsd?: number | null;
  trace?: (event: PipelineTraceEvent) => Promise<void>;
  governanceDecision?: (event: GovernanceDecisionEvent) => Promise<void>;
  governedContext?: { intentId: string; executionId: string };
}): Promise<GatewayOutcome> {
  const { store, principal, prompt, modelKey, execute } = params;
  const trace = async (event: PipelineTraceEvent) => {
    try {
      await params.trace?.(event);
    } catch {
      // Execution tracing is operational visibility, not the security audit
      // authority. A trace outage must not weaken policy enforcement.
    }
  };
  const idempotencyKey = params.idempotencyKey ?? crypto.randomUUID();
  const startedAt = Date.now();
  const actorColumns =
    principal.kind === "agent"
      ? { user_id: null, agent_id: principal.id }
      : { user_id: principal.id, agent_id: null };

  const auditRow = (values: Record<string, unknown>) => ({
    org_id: principal.orgId,
    actor_id: principal.kind === "user" ? principal.id : null,
    actor_type: principal.kind,
    source: principal.source,
    ...values,
  });

  const finalize = (
    request: Record<string, unknown>,
    audit: Record<string, unknown>,
    rest: Partial<Pick<FinalRecord, "findings" | "approval" | "settlement">> = {},
  ) =>
    store.finalize(principal.orgId, {
      request: {
        actor_type: principal.kind,
        source: principal.source,
        idempotency_key: idempotencyKey,
        ...actorColumns,
        ...request,
      },
      audit: auditRow(audit),
      findings: [],
      approval: null,
      settlement: null,
      ...rest,
    });

  // Independent reads run together; each check below still happens in order, and any failed
  // read stops the request before anything is reserved or dispatched.
  const [existing, storedFingerprints, model, monthlySpend, policies, budgets] = await Promise.all([
    idempotencyKey ? store.findRequestByIdempotencyKey(principal.orgId, idempotencyKey) : null,
    store.listFingerprints?.(principal.orgId),
    store.getModel(principal.orgId, modelKey),
    store.monthlySpend(principal.orgId),
    store.listPolicies(principal.orgId),
    store.listBudgets(principal.orgId),
  ]);

  // Replay protection: the same idempotency key never produces a second call.
  if (idempotencyKey) {
    if (existing) {
      return {
        decision: "BLOCK",
        reason: "Duplicate request: this idempotency key was already processed.",
        policy: null,
        matchedRules: [],
        findings: [],
        output: null,
        status: "duplicate",
        approvalId: null,
        requestId: existing.id,
        usage: emptyUsage(),
        replayed: true,
      };
    }
  }

  // Deterministic inspection (pure) runs before any persistence so every
  // stored preview, including fail-closed ones, comes from the redacted view.
  // Patterns plus the tenant's registered exact-data-match fingerprints.
  const fingerprints = storedFingerprints ?? null;
  const detections = await inspectWithFingerprints(prompt, fingerprints);

  const failClosed = async (
    reason: string,
    risk: "high" | "medium" = "medium",
    deniedBy?: "budget",
  ) => {
    const { requestId } = await finalize(
      {
        model: modelKey,
        provider: null,
        decision: "BLOCK",
        reason,
        prompt_preview: maskPreview(prompt, detections, 200),
        latency_ms: Date.now() - startedAt,
        status: "blocked",
      },
      {
        action: "gateway.request",
        resource: "model",
        resource_id: modelKey,
        decision: "BLOCK",
        risk,
        result: "blocked",
      },
    );
    return {
      decision: "BLOCK" as GovAction,
      reason,
      policy: null,
      matchedRules: [],
      findings: [],
      output: null,
      status: "blocked",
      approvalId: null,
      requestId,
      usage: emptyUsage(),
      ...(deniedBy ? { deniedBy } : {}),
    };
  };

  // 1. Resolve the model internally. The buyer-facing provider-selection
  // event is emitted after data and budget controls on the successful path.
  if (!model) {
    await trace({
      stage: "provider_selection",
      status: "blocked",
      summary: "Requested model is not registered for this organization.",
      detail: { modelKey },
    });
    return failClosed("Model is not registered in this organization's model registry.", "high");
  }
  if (model.status !== "active" || model.provider_status !== "active") {
    await trace({
      stage: "provider_selection",
      status: "blocked",
      summary: "Model or provider is suspended.",
      detail: { provider: model.provider_vendor, modelKey },
    });
    return failClosed("Model or provider is not in an active state.");
  }
  // Platform catalogue: an org row can enable or disable a model, never add
  // one. The key must be an active platform entry, and the key prefix (which
  // the adapter routes on), the provider row and the catalogue must agree on
  // the vendor, so a row cannot borrow another vendor's credential.
  if (!model.platform) {
    await trace({
      stage: "provider_selection",
      status: "blocked",
      summary: "Requested model is not in the platform model catalogue.",
      detail: { modelKey },
    });
    return failClosed("Model is not in the platform model catalogue.", "high");
  }
  const keyVendor = modelKeyVendor(modelKey);
  if (
    keyVendor !== canonicalVendor(model.platform.vendor) ||
    keyVendor !== canonicalVendor(String(model.provider_vendor ?? ""))
  ) {
    await trace({
      stage: "provider_selection",
      status: "blocked",
      summary: "Model vendor does not match its provider.",
      detail: { modelKey, provider: model.provider_vendor },
    });
    return failClosed("Model vendor does not match its provider.", "high");
  }
  if (model.provider_credential_state !== "CONFIGURED") {
    await trace({
      stage: "provider_selection",
      status: "blocked",
      summary: "Provider credential is not configured.",
      detail: { provider: model.provider_vendor, modelKey },
    });
    return failClosed(`Provider execution for ${model.provider_vendor} is NOT_CONFIGURED.`);
  }
  // 2. Deterministic inspection (computed above).
  // Computed once: the outbound text for a REDACT decision. Redaction tokens
  // can make it longer than the original, so its size is checked before any
  // reservation and it bounds the cost estimate too. It is re-inspected: a
  // REDACT whose output still carries a detectable value fails closed.
  const verifiedRedaction = redactVerified(prompt, detections);
  const redactedPrompt = verifiedRedaction.text;
  const redactionClean =
    verifiedRedaction.clean && (await matchFingerprints(redactedPrompt, fingerprints)).length === 0;
  const injectionCategories = new Set([
    "prompt_injection",
    "system_prompt_extraction",
    "data_exfiltration",
  ]);
  const injectionDetections = detections.filter((d) => injectionCategories.has(d.category));
  const piiDetections = detections.filter((d) => !injectionCategories.has(d.category));
  await trace({
    stage: "pii",
    status: "passed",
    summary: piiDetections.length
      ? `${piiDetections.length} sensitive-data finding(s) detected for policy evaluation.`
      : "No PII or secret pattern detected.",
    detail: {
      detections: piiDetections.map((d) => ({
        category: d.category,
        severity: d.severity,
        confidence: d.confidence,
      })),
    },
  });
  await trace({
    stage: "injection",
    status: "passed",
    summary: injectionDetections.length
      ? `${injectionDetections.length} injection/exfiltration signal(s) detected.`
      : "No prompt-injection signal detected.",
    detail: {
      detections: injectionDetections.map((d) => ({
        category: d.category,
        severity: d.severity,
        confidence: d.confidence,
      })),
    },
  });

  // 3. Server-side cost context.
  // UTF-8 bytes conservatively bound token count; include instructions/framing.
  const encoder = new TextEncoder();
  const estTokens =
    Math.max(encoder.encode(prompt).length, encoder.encode(redactedPrompt).length) +
    INPUT_OVERHEAD_TOKENS;
  // Platform prices only: org-row prices never reach cost or reservation.
  const prices: [number, number] = [
    Number(model.platform.input_cost_per_1k),
    Number(model.platform.output_cost_per_1k),
  ];
  if (prices.some((p) => !Number.isFinite(p) || p <= 0)) {
    return failClosed("Model pricing is missing or invalid.");
  }
  const estimatedCost = (estTokens * prices[0] + MAX_OUTPUT_TOKENS * prices[1]) / 1000;
  if (
    params.maxRequestCostUsd != null &&
    Number.isFinite(params.maxRequestCostUsd) &&
    estimatedCost > params.maxRequestCostUsd
  ) {
    await trace({
      stage: "budget",
      status: "blocked",
      summary: "Estimated request cost exceeds the administrator per-request ceiling.",
      detail: {
        estimatedCostUsd: Number(estimatedCost.toFixed(6)),
        maxRequestCostUsd: params.maxRequestCostUsd,
      },
    });
    return failClosed(
      "Estimated request cost exceeds the administrator per-request ceiling.",
      "medium",
      "budget",
    );
  }

  // 4. Versioned, tenant-scoped policy evaluation.
  const requestPolicies = policies.map((p) =>
    p.action === "REQUIRE_APPROVAL" &&
    params.approvedPolicies?.some(
      (a) => a.id === p.id && a.version === p.version && canonical(a) === canonical(p),
    )
      ? { ...p, action: "LOG" as GovAction }
      : p,
  );
  const decision = evaluate(requestPolicies, {
    detections,
    modelKey,
    modelClassification: model.classification,
    provider: model.provider_vendor,
    estimatedCostUsd: estimatedCost,
    monthlySpendUsd: monthlySpend,
    actorType: principal.kind,
    stage: "request",
  });

  // 5. Budgets and quotas.
  let finalAction = decision.action;
  let finalReason = decision.reason;
  let budgetGate: { action: GovAction; reason: string } | null = null;
  let budgetGoverns = false;
  for (const b of budgets) {
    // Authoritative, period-aware admission happens atomically in reserve().
    if (b.period !== "monthly") continue;
    if (monthlySpend + estimatedCost > Number(b.limit_usd)) {
      const action = b.action_on_exceed;
      const reason = `Budget "${b.name}" exceeded (${monthlySpend.toFixed(4)} of ${Number(b.limit_usd).toFixed(2)}).`;
      if (!budgetGate || ORDER.indexOf(action) > ORDER.indexOf(budgetGate.action)) {
        budgetGate = { action, reason };
      }
      if (ORDER.indexOf(action) > ORDER.indexOf(finalAction)) {
        finalAction = action;
        finalReason = reason;
        budgetGoverns = true;
      }
    }
  }

  // Pre-dispatch validation happens before any reservation: the adapter would
  // refuse an oversized outbound prompt, so it must never reserve budget.
  if (finalAction === "REDACT" && !redactionClean) {
    await trace({
      stage: "pii",
      status: "blocked",
      summary: "Redaction left a detectable value; request blocked before provider egress.",
    });
    return failClosed("Redaction could not remove every sensitive value; request blocked.", "high");
  }
  if (["ALLOW", "LOG", "REDACT"].includes(finalAction)) {
    const outbound = finalAction === "REDACT" ? redactedPrompt : prompt;
    if (outbound.length > MAX_PROMPT_CHARS) {
      await trace({
        stage: "provider_selection",
        status: "blocked",
        summary: "Outbound prompt exceeds the gateway input limit.",
        detail: { outboundChars: outbound.length, limit: MAX_PROMPT_CHARS },
      });
      return failClosed("Prompt exceeds the gateway input limit after redaction.");
    }
  }

  await trace({
    stage: "budget",
    status:
      budgetGate?.action === "BLOCK" || budgetGate?.action === "REQUIRE_APPROVAL"
        ? "blocked"
        : "passed",
    summary: budgetGate
      ? budgetGate.action === "REQUIRE_APPROVAL"
        ? `Budget threshold reached; human approval is required. ${budgetGate.reason}`
        : budgetGate.reason
      : `Budget admitted. Estimated cost $${estimatedCost.toFixed(6)}.`,
    detail: {
      monthlySpendUsd: Number(monthlySpend.toFixed(6)),
      estimatedCostUsd: Number(estimatedCost.toFixed(6)),
      budgetAction: budgetGate?.action ?? "ALLOW",
    },
  });
  await trace({
    stage: "provider_selection",
    status: "passed",
    summary: `${model.provider_vendor} selected for ${model.display_name}.`,
    detail: { provider: model.provider_vendor, modelKey, classification: model.classification },
  });

  // Security evidence is authoritative. Unlike operational trace callbacks,
  // failure to persist the PRE_MODEL_INVOCATION decision stops execution.
  await params.governanceDecision?.({
    enforcementPoint: "PRE_MODEL_INVOCATION",
    decision: legacyActionToPolicyOutcome(finalAction),
    reason: finalReason,
    policyId: decision.policyId,
    policyVersion: decision.policyVersion,
    ruleId: decision.matchedRules[0]?.policyId ?? null,
    evaluatedContext: {
      modelKey,
      provider: model.provider_vendor,
      modelClassification: model.classification,
      detectionCategories: detections.map((d) => d.category),
      estimatedCostUsd: Number(estimatedCost.toFixed(6)),
      monthlySpendUsd: Number(monthlySpend.toFixed(6)),
      actorType: principal.kind,
      budgetAction: budgetGate?.action ?? "ALLOW",
    },
    attributes: {
      modelKey,
      provider: model.provider_vendor,
      transformed: finalAction === "REDACT",
      policyContext: {
        detectionCategories: detections.map((d) => ({
          category: d.category,
          severity: d.severity,
        })),
        modelKey,
        modelClassification: model.classification,
        provider: model.provider_vendor,
        estimatedCostUsd: Number(estimatedCost.toFixed(6)),
        monthlySpendUsd: Number(monthlySpend.toFixed(6)),
        actorType: principal.kind,
        stage: "request",
      },
    },
  });
  await trace({
    stage: "tool_authorization",
    status: "not_applicable",
    summary: "No external tool requested; model execution path only.",
  });

  const findingsToWrite: Array<Record<string, unknown>> = detections.map((d) => ({
    severity: d.severity,
    category: d.category,
    title: `${d.label} detected in prompt`,
    detection_source: d.source,
    confidence: d.confidence,
    evidence: { offset: d.start, stage: "request" },
    affected_resource: modelKey,
    remediation: "Remove or tokenize the sensitive value before sending it to a model.",
  }));

  let output: string | null = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  let latency = 0;
  let providerRequestId: string | null = null;
  let providerResponseId: string | null = null;
  let redactedFlag = false;
  let status = "completed";
  let responseDetections: Detection[] = [];
  let reserved = false;
  // "none": the executor never ran; "refused": the adapter refused before any
  // network request; "attempted": the provider may have been contacted.
  const dispatch: { state: "none" | "refused" | "attempted" } = { state: "none" };
  if (["ALLOW", "LOG", "REDACT"].includes(finalAction)) {
    const admission = await store.reserve(principal.orgId, idempotencyKey, estimatedCost);
    if (!admission.admitted) return failClosed(admission.reason, "medium", "budget");
    reserved = true;
    // An audit outage must prevent dispatch, not just hide it after the fact.
    try {
      await store.insertAudit(
        auditRow({
          action: "gateway.dispatch",
          resource: "model",
          resource_id: modelKey,
          decision: finalAction,
          result: "reserved",
          metadata: { idempotencyKey },
        }),
      );
    } catch (error) {
      // Nothing was dispatched: do not leave the hold behind.
      await store.release(principal.orgId, idempotencyKey).catch(() => {});
      throw error;
    }
  }

  if (finalAction === "BLOCK") status = "blocked";
  else if (finalAction === "REQUIRE_APPROVAL") status = "pending_approval";

  await trace({
    stage: "execution",
    status:
      finalAction === "BLOCK"
        ? "blocked"
        : finalAction === "REQUIRE_APPROVAL"
          ? "blocked"
          : "running",
    summary:
      finalAction === "BLOCK"
        ? "Execution stopped before provider egress."
        : finalAction === "REQUIRE_APPROVAL"
          ? "Execution paused for human approval."
          : `Dispatch authorized with ${finalAction} decision.`,
    detail: { action: finalAction },
  });

  // 6. Execution gate. BLOCK / REQUIRE_APPROVAL structurally cannot reach the
  //    executor; REDACT can only forward the redacted string.
  try {
    const gate = await executeUnderDecision<ProviderResult>({
      action: finalAction,
      originalPrompt: prompt,
      redactedPrompt,
      execute: async (outbound) => {
        dispatch.state = "attempted";
        try {
          return await execute(modelKey, outbound);
        } catch (error) {
          if (
            error instanceof Error &&
            error.name === "ProviderError" &&
            "dispatched" in error &&
            error.dispatched === false
          )
            dispatch.state = "refused";
          throw error;
        }
      },
    });

    if (gate.executed && gate.result) {
      redactedFlag = gate.redacted;
      const result = gate.result;
      inputTokens = result.inputTokens || estTokens;
      outputTokens = result.outputTokens || Math.ceil(result.text.length / 4);
      latency = result.latencyMs;
      providerRequestId = validateProviderIdentifier(result.providerRequestId);
      providerResponseId = validateProviderIdentifier(result.providerResponseId);
      costUsd = (inputTokens / 1000) * prices[0] + (outputTokens / 1000) * prices[1];

      // 7. Responses are governed too.
      // Same canonicalization, decode layers and fingerprints as the request.
      responseDetections = await inspectWithFingerprints(result.text, fingerprints);
      const responseDecision = evaluate(policies, {
        detections: responseDetections,
        modelKey,
        modelClassification: model.classification,
        provider: model.provider_vendor,
        estimatedCostUsd: costUsd,
        monthlySpendUsd: monthlySpend + costUsd,
        actorType: principal.kind,
        stage: "response",
      });

      await params.governanceDecision?.({
        enforcementPoint: "PRE_RESPONSE",
        decision: legacyActionToPolicyOutcome(responseDecision.action),
        reason: responseDecision.reason,
        policyId: responseDecision.policyId,
        policyVersion: responseDecision.policyVersion,
        ruleId: responseDecision.matchedRules[0]?.policyId ?? null,
        evaluatedContext: {
          modelKey,
          provider: model.provider_vendor,
          responseDetectionCategories: responseDetections.map((d) => d.category),
          costUsd: Number(costUsd.toFixed(6)),
          actorType: principal.kind,
        },
        attributes: {
          outputWithheld:
            responseDecision.action === "BLOCK" || responseDecision.action === "REQUIRE_APPROVAL",
          transformed: responseDecision.action === "REDACT",
          policyContext: {
            detectionCategories: responseDetections.map((d) => ({
              category: d.category,
              severity: d.severity,
            })),
            modelKey,
            modelClassification: model.classification,
            provider: model.provider_vendor,
            estimatedCostUsd: Number(costUsd.toFixed(6)),
            monthlySpendUsd: Number((monthlySpend + costUsd).toFixed(6)),
            actorType: principal.kind,
            stage: "response",
          },
        },
      });

      if (responseDecision.action === "BLOCK" || responseDecision.action === "REQUIRE_APPROVAL") {
        output = null;
        status = "response_blocked";
        finalAction = "BLOCK";
        finalReason = `Response withheld — ${responseDecision.reason}`;
      } else if (responseDecision.action === "REDACT" && responseDetections.length === 0) {
        output = null;
        status = "response_blocked";
        finalAction = "BLOCK";
        finalReason = "Response redaction could not be performed; output withheld.";
      } else if (responseDetections.length > 0) {
        const verified = redactVerified(result.text, responseDetections);
        if (!verified.clean || (await matchFingerprints(verified.text, fingerprints)).length > 0) {
          // Fail closed: never return a response whose redaction left residue.
          output = null;
          status = "response_blocked";
          finalAction = "BLOCK";
          finalReason = "Response redaction left a detectable value; output withheld.";
        } else {
          output = verified.text;
          redactedFlag = true;
          if (finalAction === "ALLOW" || finalAction === "LOG") finalAction = "REDACT";
          finalReason = `${finalReason} · response redacted (${responseDetections.length} finding(s))`;
        }
      } else {
        output = result.text;
      }

      await trace({
        stage: "execution",
        status: status === "response_blocked" ? "blocked" : "completed",
        summary:
          status === "response_blocked"
            ? "Provider responded, but response controls withheld the output."
            : "Provider execution completed.",
        detail: {
          latencyMs: latency,
          inputTokens,
          outputTokens,
          costUsd: Number(costUsd.toFixed(6)),
          responseFindings: responseDetections.length,
          providerRequestId,
          providerResponseId,
        },
      });

      for (const d of responseDetections) {
        findingsToWrite.push({
          severity: d.severity,
          category: d.category,
          title: `${d.label} detected in model response`,
          detection_source: d.source,
          confidence: d.confidence,
          evidence: { offset: d.start, stage: "response" },
          affected_resource: modelKey,
          remediation: "Investigate the source of the leaked value and tighten data access.",
        });
      }
    }
  } catch (error) {
    providerRequestId =
      validateProviderIdentifier(
        error instanceof Error && "providerRequestId" in error ? error.providerRequestId : null,
      ) ?? providerRequestId;
    // Only a real ProviderError carries a sanitized, hardcoded message (see
    // mapUpstreamStatus in ai-gateway.server.ts). A generic/unknown thrown
    // error must never be persisted — it could contain arbitrary internal
    // text — so it is duck-typed strictly by name + numeric status.
    const isClassifiedProviderError =
      error instanceof Error &&
      error.name === "ProviderError" &&
      "status" in error &&
      typeof error.status === "number";
    const providerFailureReason = isClassifiedProviderError ? error.message : null;
    const providerStatus = isClassifiedProviderError ? error.status : null;
    status = "provider_error";
    finalReason = providerFailureReason
      ? `${finalReason} · provider request failed: ${providerFailureReason}`
      : `${finalReason} · provider request failed; details withheld`;
    await trace({
      stage: "execution",
      status: "failed",
      summary: providerFailureReason
        ? "Provider execution failed; classified failure reason recorded."
        : "Provider execution failed; upstream details withheld.",
      detail: {
        providerRequestId,
        providerResponseId,
        ...(isClassifiedProviderError ? { providerStatus, providerFailureReason } : {}),
      },
    });
  }

  // 8. Persist request, findings, approval, audit event and settlement together.
  const approval =
    finalAction === "REQUIRE_APPROVAL" && (principal.kind === "user" || principal.ownerId)
      ? {
          requester_id: principal.kind === "agent" ? principal.ownerId : principal.id,
          action: "gateway.execute",
          target: modelKey,
          risk: detections.some((d) => d.severity === "critical") ? "critical" : "high",
          reason: finalReason,
          policy_id: decision.policyId,
          policy_version: decision.policyVersion,
          policy_revalidated_at: new Date().toISOString(),
          idempotency_key: idempotencyKey,
          ...(params.governedContext
            ? {
                intent_id: params.governedContext.intentId,
                original_execution_id: params.governedContext.executionId,
                approval_scope: {
                  operation: "model.invoke",
                  provider: model.provider_vendor,
                  model: modelKey,
                  data_classification: model.classification,
                },
                single_use: true,
              }
            : {}),
          // Sanitized payload only — never the raw prompt.
          payload: {
            promptPreview: maskPreview(prompt, detections, 200),
            prompt: redactedPrompt,
            modelKey,
            policies,
            ...(principal.kind === "agent" ? { agentId: principal.id } : {}),
          },
        }
      : null;

  await trace({
    stage: "audit",
    status: "running",
    summary: "Writing governed request and immutable audit evidence.",
  });
  const { requestId, approvalId } = await finalize(
    {
      model: modelKey,
      provider: model.provider_vendor,
      decision: finalAction,
      reason: finalReason,
      policy_id: decision.policyId,
      policy_version: decision.policyVersion,
      matched_rules: decision.matchedRules,
      redacted: redactedFlag,
      prompt_preview: maskPreview(prompt, detections, 300),
      response_preview: output ? output.slice(0, 300) : null,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cost_usd: Number(costUsd.toFixed(6)),
      latency_ms: latency || Date.now() - startedAt,
      status,
      provider_request_id: providerRequestId,
      provider_response_id: providerResponseId,
    },
    {
      action: "gateway.request",
      resource: "model",
      resource_id: modelKey,
      decision: finalAction,
      policy_id: decision.policyId,
      policy_version: decision.policyVersion,
      risk:
        finalAction === "BLOCK" ? "high" : finalAction === "REQUIRE_APPROVAL" ? "medium" : "info",
      result: status,
      metadata: {
        detections: detections.length,
        cost: costUsd,
        principal: principal.kind,
        providerRequestId,
        providerResponseId,
      },
    },
    {
      findings: findingsToWrite,
      approval,
      // Unknown provider failures retain the reservation: the upstream may have
      // billed the call. Never automatically release ambiguous spend. A failure
      // that provably happened before any provider request releases it at zero.
      settlement: !reserved
        ? null
        : status !== "provider_error"
          ? "settle"
          : dispatch.state !== "attempted"
            ? "release"
            : null,
    },
  );

  await trace({
    stage: "audit",
    status: "completed",
    summary: "Governed request, findings and audit evidence persisted.",
    requestId,
    detail: { decision: finalAction, status },
  });

  return {
    decision: finalAction,
    reason: finalReason,
    policy: decision.policyName
      ? { name: decision.policyName, version: decision.policyVersion }
      : null,
    matchedRules: decision.matchedRules,
    findings: [...detections, ...responseDetections].map((d) => ({
      category: d.category,
      label: d.label,
      severity: d.severity,
      confidence: d.confidence,
      source: d.source,
    })),
    output,
    status,
    approvalId,
    requestId,
    providerRequestId,
    providerResponseId,
    usage: { inputTokens, outputTokens, costUsd, latency },
    ...(budgetGoverns && status === "blocked" ? { deniedBy: "budget" as const } : {}),
  };
}
