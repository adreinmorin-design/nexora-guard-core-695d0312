// Scheduled operations (checkpoint signing, proof result recording) are triggered by this
// repository's GitHub Actions workflows. They authenticate with GitHub's short-lived OIDC
// identity token (RS256, signed by GitHub), so there is no shared secret to create or leak.
// Deny by default: the token must be signed by GitHub's current key, be unexpired, be issued
// for this audience, and come from this repository's default branch. A JWKS fetch failure
// is "unavailable" (503), never an allow.
export const OPS_AUDIENCE = "nexora-ops";
export const OPS_DEFAULT_REPOSITORY = "adreinmorin-design/nexora-guard-core-695d0312";
const ISSUER = "https://token.actions.githubusercontent.com";
const JWKS_URL = `${ISSUER}/.well-known/jwks`;
const ALLOWED_EVENTS = new Set(["schedule", "workflow_dispatch"]);
const CLOCK_SKEW_SECONDS = 60;
const JWKS_TTL_MS = 10 * 60_000;

type Jwk = JsonWebKey & { kid?: string };
export type FetchJwks = () => Promise<Jwk[]>;

let jwksCache: { at: number; keys: Jwk[] } | null = null;

const defaultFetchJwks: FetchJwks = async () => {
  if (jwksCache && Date.now() - jwksCache.at < JWKS_TTL_MS) return jwksCache.keys;
  const res = await fetch(JWKS_URL, { redirect: "manual" });
  if (!res.ok) throw new Error("jwks");
  const body = (await res.json()) as { keys?: Jwk[] };
  if (!Array.isArray(body.keys)) throw new Error("jwks");
  jwksCache = { at: Date.now(), keys: body.keys };
  return body.keys;
};

function b64urlBytes(value: string): Uint8Array<ArrayBuffer> {
  const pad = "=".repeat((4 - (value.length % 4)) % 4);
  const bin = atob(value.replace(/-/g, "+").replace(/_/g, "/") + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
function b64urlJson(value: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(b64urlBytes(value)));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export type OpsAuth = "ok" | "unavailable" | "denied";

export async function verifyOpsRequest(
  request: Request,
  options: { fetchJwks?: FetchJwks; now?: () => number; repository?: string } = {},
): Promise<OpsAuth> {
  const header = request.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((p) => !p)) return "denied";
  const head = b64urlJson(parts[0]!);
  const claims = b64urlJson(parts[1]!);
  if (!head || !claims || head["alg"] !== "RS256" || typeof head["kid"] !== "string")
    return "denied";

  let keys: Jwk[];
  try {
    keys = await (options.fetchJwks ?? defaultFetchJwks)();
  } catch {
    return "unavailable";
  }
  const jwk = keys.find((k) => k.kid === head["kid"] && k.kty === "RSA");
  if (!jwk) return "denied";
  let valid = false;
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true } as JsonWebKey,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      b64urlBytes(parts[2]!),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
  } catch {
    valid = false;
  }
  if (!valid) return "denied";

  const repository =
    options.repository ?? process.env["NEXORA_OPS_GITHUB_REPOSITORY"] ?? OPS_DEFAULT_REPOSITORY;
  const nowSeconds = Math.floor((options.now ?? Date.now)() / 1000);
  const exp = claims["exp"];
  const nbf = claims["nbf"];
  const workflowRef = claims["job_workflow_ref"];
  const ok =
    claims["iss"] === ISSUER &&
    claims["aud"] === OPS_AUDIENCE &&
    typeof exp === "number" &&
    exp + CLOCK_SKEW_SECONDS > nowSeconds &&
    (typeof nbf !== "number" || nbf - CLOCK_SKEW_SECONDS <= nowSeconds) &&
    claims["repository"] === repository &&
    claims["ref"] === "refs/heads/main" &&
    typeof claims["event_name"] === "string" &&
    ALLOWED_EVENTS.has(claims["event_name"]) &&
    typeof workflowRef === "string" &&
    workflowRef.startsWith(`${repository}/.github/workflows/`) &&
    workflowRef.endsWith("@refs/heads/main");
  return ok ? "ok" : "denied";
}

export function opsJson(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

/** Common gate: POST only, then the GitHub identity token. Returns a Response or null. */
export async function gateOpsRequest(
  request: Request,
  options?: Parameters<typeof verifyOpsRequest>[1],
): Promise<Response | null> {
  if (request.method !== "POST") return opsJson(405, { error: "method_not_allowed" });
  const auth = await verifyOpsRequest(request, options);
  if (auth === "unavailable") return opsJson(503, { error: "unavailable" });
  if (auth === "denied") return opsJson(401, { error: "unauthorized" });
  return null;
}
