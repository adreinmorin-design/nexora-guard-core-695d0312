const BASE_HEADERS: Record<string, string> = {
  "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
  "Permissions-Policy":
    'camera=(), microphone=(), geolocation=(), payment=(self "https://*.paddle.com")',
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

/** Paddle Billing overlay checkout: paddle.js from the CDN, checkout frame and API on *.paddle.com. */
const PADDLE_SCRIPT = "https://cdn.paddle.com";
const PADDLE_ANY = "https://*.paddle.com";

/** A fresh, unguessable nonce for one HTML response. */
export function createCspNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

/** https and wss origins of the public Supabase project the browser talks to. */
export function supabaseConnectSources(urls: Array<string | undefined | null>): string[] {
  const sources = new Set<string>();
  for (const raw of urls) {
    if (!raw) continue;
    try {
      const url = new URL(raw);
      if (url.protocol !== "https:" && url.protocol !== "http:") continue;
      sources.add(url.origin);
      sources.add(`${url.protocol === "https:" ? "wss:" : "ws:"}//${url.host}`);
    } catch {
      /* ignore malformed configuration */
    }
  }
  return [...sources];
}

function publicSupabaseUrls(): Array<string | undefined> {
  let buildUrl: string | undefined;
  try {
    buildUrl = import.meta.env?.["VITE_SUPABASE_URL"];
  } catch {
    buildUrl = undefined;
  }
  const runtime = typeof process !== "undefined" ? process.env?.["SUPABASE_URL"] : undefined;
  return [buildUrl, runtime];
}

/**
 * Content Security Policy. Scripts run only from this origin, the Paddle CDN
 * and inline scripts carrying this response's nonce (TanStack Start's
 * hydration scripts get it through the router's ssr.nonce). Inline styles stay
 * allowed: React style attributes and the chart theme use them, and styles
 * cannot execute code. Without a nonce (API and error responses) no inline
 * script is allowed at all.
 */
export function contentSecurityPolicy(
  nonce: string | null,
  connectSources: string[] = supabaseConnectSources(publicSupabaseUrls()),
): string {
  const script = ["'self'", ...(nonce ? [`'nonce-${nonce}'`] : []), PADDLE_SCRIPT];
  return [
    "default-src 'self'",
    `script-src ${script.join(" ")}`,
    "script-src-attr 'none'",
    `style-src 'self' 'unsafe-inline' ${PADDLE_SCRIPT}`,
    `img-src 'self' data: blob: ${PADDLE_ANY}`,
    "font-src 'self' data:",
    `connect-src ${["'self'", ...connectSources, PADDLE_ANY].join(" ")}`,
    `frame-src ${PADDLE_ANY}`,
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "form-action 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

export function applySecurityHeaders(
  request: Request,
  response: Response,
  nonce: string | null = null,
): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(BASE_HEADERS)) headers.set(name, value);
  headers.set("Content-Security-Policy", contentSecurityPolicy(nonce));
  if (new URL(request.url).protocol === "https:")
    headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  if (new URL(request.url).pathname.startsWith("/api/")) headers.set("Cache-Control", "no-store");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
