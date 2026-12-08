import { evaluate, type GovAction, type PolicyRecord } from "./policy-engine";
import type { Detection } from "./dlp";

// Shadow evaluation of a not-yet-active policy against past traffic. Raw prompts are never
// stored, so replay uses only the recorded decision context (detection categories, model,
// provider, cost, actor kind). Read-only: nothing is persisted, nothing reaches a provider.
export const REPLAY_MAX_EVENTS = 1000;

type RecordedContext = {
  detectionCategories?: Array<{ category?: unknown; severity?: unknown }>;
  modelKey?: unknown;
  modelClassification?: unknown;
  provider?: unknown;
  estimatedCostUsd?: unknown;
  monthlySpendUsd?: unknown;
  actorType?: unknown;
  stage?: unknown;
};

export type ReplayResult = {
  policyId: string;
  policyName: string;
  replayed: number;
  skipped: number;
  unchanged: number;
  changed: number;
  transitions: Array<{ from: GovAction; to: GovAction; count: number }>;
  note: string | null;
};

function contextOf(attributes: unknown) {
  const pc = (attributes as { policyContext?: RecordedContext } | null)?.policyContext;
  if (!pc || pc.stage !== "request" || !Array.isArray(pc.detectionCategories)) return null;
  if (typeof pc.modelKey !== "string" || typeof pc.provider !== "string") return null;
  const detections: Detection[] = pc.detectionCategories.map((d) => ({
    category: String(d.category) as Detection["category"],
    severity: String(d.severity) as Detection["severity"],
    label: String(d.category),
    confidence: 1,
    source: "heuristic" as const,
    match: String(d.category),
    start: 0,
    end: 0,
  }));
  return {
    detections,
    modelKey: pc.modelKey,
    modelClassification: String(pc.modelClassification ?? ""),
    provider: pc.provider,
    estimatedCostUsd: Number(pc.estimatedCostUsd) || 0,
    monthlySpendUsd: Number(pc.monthlySpendUsd) || 0,
    actorType: String(pc.actorType ?? "user"),
    stage: "request" as const,
  };
}

/** Compares the live policy set with the same set plus `policyId` switched to active. */
export function replayPolicy(
  policies: PolicyRecord[],
  policyId: string,
  events: Array<{ attributes: unknown }>,
): ReplayResult {
  const target = policies.find((p) => p.id === policyId);
  if (!target) throw new Error("Policy not found.");
  const base: ReplayResult = {
    policyId,
    policyName: target.name,
    replayed: 0,
    skipped: 0,
    unchanged: 0,
    changed: 0,
    transitions: [],
    note: null,
  };
  if (target.status === "active") {
    return {
      ...base,
      note: "This policy is already active; its effect is already in your traffic.",
    };
  }
  const candidate = policies.map((p) => (p.id === policyId ? { ...p, status: "active" } : p));
  const counts = new Map<string, { from: GovAction; to: GovAction; count: number }>();
  for (const event of events.slice(0, REPLAY_MAX_EVENTS)) {
    const ctx = contextOf(event.attributes);
    if (!ctx) {
      base.skipped++;
      continue;
    }
    base.replayed++;
    const before = evaluate(policies, ctx).action;
    const after = evaluate(candidate, ctx).action;
    if (before === after) {
      base.unchanged++;
      continue;
    }
    base.changed++;
    const key = `${before}>${after}`;
    const entry = counts.get(key) ?? { from: before, to: after, count: 0 };
    entry.count++;
    counts.set(key, entry);
  }
  base.transitions = [...counts.values()].sort((a, b) => b.count - a.count);
  return base;
}
