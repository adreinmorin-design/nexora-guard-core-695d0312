/**
 * Post-sign-in redirect target ("next") validation for /auth.
 *
 * Only same-origin paths under the authenticated console are accepted. The
 * check is a strict allowlist: the value must start with a single "/", contain
 * no backslash, whitespace or control character and no scheme, resolve to the
 * same origin, and its normalized path must equal or sit under one of the
 * console route prefixes below. Anything else falls back to /overview.
 */
export const DEFAULT_NEXT = "/overview";

/** Top-level path segments of the routes under src/routes/_authenticated. */
export const CONSOLE_ROUTE_PREFIXES = [
  "/overview",
  "/execution-control",
  "/approvals",
  "/connect-agent",
  "/integrations",
  "/audit",
  "/ai-efficiency",
  "/email",
  "/gateway",
  "/governance",
  "/security",
  "/observability",
  "/admin",
  "/module",
] as const;

const PROBE_ORIGIN = "https://nexora.invalid";
const MAX_LENGTH = 2048;

export function safeNextPath(value: unknown): string {
  if (typeof value !== "string") return DEFAULT_NEXT;
  if (value.length === 0 || value.length > MAX_LENGTH) return DEFAULT_NEXT;
  // Single leading slash; protocol-relative ("//host") and "/\host" are refused.
  if (value[0] !== "/" || value[1] === "/" || value[1] === "\\") return DEFAULT_NEXT;
  // No backslashes, whitespace or control characters anywhere (browsers strip
  // or reinterpret them, which is how "/\t/evil.com" style bypasses work).
  // eslint-disable-next-line no-control-regex
  if (/[\\\s\x00-\x1f\x7f]/.test(value)) return DEFAULT_NEXT;
  let url: URL;
  try {
    url = new URL(value, PROBE_ORIGIN);
  } catch {
    return DEFAULT_NEXT;
  }
  if (url.origin !== PROBE_ORIGIN) return DEFAULT_NEXT;
  const path = url.pathname;
  if (path.startsWith("//")) return DEFAULT_NEXT;
  const allowed = CONSOLE_ROUTE_PREFIXES.some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`),
  );
  if (!allowed) return DEFAULT_NEXT;
  return `${path}${url.search}${url.hash}`;
}
