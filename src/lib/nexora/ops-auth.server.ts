// Scheduled operations (checkpoint signing, proof result recording) are triggered by a
// scheduled GitHub workflow with a shared secret, NEXORA_OPS_SECRET. Deny by default: with
// no secret configured, every call is refused; the comparison is constant time on digests.
const MIN_SECRET_LENGTH = 32;

async function digest(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

export type OpsAuth = "ok" | "not_configured" | "denied";

export async function verifyOpsRequest(request: Request): Promise<OpsAuth> {
  const secret = process.env["NEXORA_OPS_SECRET"] ?? "";
  if (secret.length < MIN_SECRET_LENGTH) return "not_configured";
  const header = request.headers.get("authorization") ?? "";
  const presented = header.startsWith("Bearer ") ? header.slice(7) : "";
  const [a, b] = await Promise.all([digest(presented), digest(secret)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0 && presented.length > 0 ? "ok" : "denied";
}

export function opsJson(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

/** Common gate: POST only, then the shared secret. Returns a Response to send, or null. */
export async function gateOpsRequest(request: Request): Promise<Response | null> {
  if (request.method !== "POST") return opsJson(405, { error: "method_not_allowed" });
  const auth = await verifyOpsRequest(request);
  if (auth === "not_configured") return opsJson(503, { error: "not_configured" });
  if (auth === "denied") return opsJson(401, { error: "unauthorized" });
  return null;
}
