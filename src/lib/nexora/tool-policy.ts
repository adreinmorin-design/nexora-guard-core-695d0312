import { inspect, redact } from "./dlp";
import { evaluate, type PolicyRecord } from "./policy-engine";

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value && typeof value === "object")
    return (
      "{" +
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => JSON.stringify(k) + ":" + canonicalJson(v))
        .join(",") +
      "}"
    );
  return JSON.stringify(value) ?? "null";
}

const sensitiveKey = /^(?:password|passwd|secret|api[_-]?key|access[_-]?token|authorization)$/i;

/** Scalars are inspected as text: a card number sent as a JSON number is still a card number. */
function scalarText(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint")
    return String(value);
  return null;
}

/**
 * Every text that leaves the gateway in tool data: each object key, each
 * scalar (numbers and booleans stringified) and, separately, the canonical
 * JSON as a whole so values split across keys and values are seen too.
 */
function leafTexts(value: unknown, key = "", depth = 0): string[] {
  if (depth > 32) throw new Error("Tool arguments are nested too deeply.");
  const text = scalarText(value);
  if (text !== null) return [sensitiveKey.test(key) ? `password=${text}` : text];
  if (Array.isArray(value)) return value.flatMap((v) => leafTexts(v, key, depth + 1));
  if (value && typeof value === "object")
    return Object.entries(value).flatMap(([k, v]) => [k, ...leafTexts(v, k, depth + 1)]);
  return [];
}

export function toolTexts(value: unknown): string[] {
  return [...leafTexts(value), canonicalJson(value)];
}

function redactText(text: string): string {
  return redact(text, inspect(text));
}

export function redactToolData(value: unknown, key = "", depth = 0): any {
  if (depth > 32) throw new Error("Tool data is nested too deeply.");
  if (sensitiveKey.test(key) && value !== null) return "[REDACTED:CREDENTIAL]";
  if (typeof value === "string") return redactText(value);
  if (typeof value === "number" || typeof value === "bigint") {
    // A number that matches a detector is replaced by its redacted text.
    const text = String(value);
    const redacted = redactText(text);
    return redacted === text ? value : redacted;
  }
  if (Array.isArray(value)) return value.map((v) => redactToolData(v, key, depth + 1));
  if (value && typeof value === "object") {
    // Keys are redacted too; a collision after redaction keeps both entries.
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      let safeKey = redactText(k);
      for (let n = 2; Object.prototype.hasOwnProperty.call(out, safeKey); n++)
        safeKey = `${redactText(k)}#${n}`;
      // defineProperty keeps keys such as "__proto__" as own data properties.
      Object.defineProperty(out, safeKey, {
        value: redactToolData(v, k, depth + 1),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}

export function toolDecision(
  policies: PolicyRecord[],
  value: unknown,
  toolKey: string,
  stage: "request" | "response",
  approvedPolicies?: PolicyRecord[],
) {
  const detections = toolTexts(value).flatMap(inspect);
  const current =
    stage === "request"
      ? policies.map((p) =>
          p.action === "REQUIRE_APPROVAL" &&
          approvedPolicies?.some((a) => canonicalJson(a) === canonicalJson(p))
            ? { ...p, action: "LOG" as const }
            : p,
        )
      : policies;
  const decision = evaluate(current, {
    detections,
    modelKey: toolKey,
    modelClassification: "tool",
    provider: "mcp",
    estimatedCostUsd: 0,
    monthlySpendUsd: 0,
    actorType: "agent",
    stage,
  });
  const sanitized = redactToolData(value);
  // Fail closed: a REDACT must change the data and leave nothing detectable
  // in any key, scalar or the canonical JSON of what is forwarded.
  if (
    decision.action === "REDACT" &&
    (canonicalJson(value) === canonicalJson(sanitized) ||
      toolTexts(sanitized).some((text) => inspect(text).length > 0))
  )
    throw new Error("Tool redaction cannot be performed.");
  return { decision, sanitized };
}
