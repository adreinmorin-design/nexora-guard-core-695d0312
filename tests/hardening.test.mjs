import test from "node:test";
import assert from "node:assert/strict";
import { applySecurityHeaders } from "../src/lib/security-headers.ts";

test("security headers are enforced and API responses are never cached", () => {
  const request = new Request("https://nexora.example/api/agent");
  const response = applySecurityHeaders(request, Response.json({ ok: true }));
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.match(response.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(response.headers.get("strict-transport-security") ?? "", /max-age=31536000/);
});

test("HSTS is not emitted over plaintext development requests", () => {
  const response = applySecurityHeaders(
    new Request("http://localhost/api/test"),
    new Response("ok"),
  );
  assert.equal(response.headers.get("strict-transport-security"), null);
});

test("F14: CSP restricts scripts to self, the response nonce and the Paddle CDN", async () => {
  const { contentSecurityPolicy, createCspNonce, supabaseConnectSources } =
    await import("../src/lib/security-headers.ts");
  const nonce = createCspNonce();
  assert.notEqual(nonce, createCspNonce(), "fresh per response");
  const csp = contentSecurityPolicy(
    nonce,
    supabaseConnectSources(["https://project.supabase.co", undefined, "not a url"]),
  );
  const directive = (name) =>
    csp
      .split("; ")
      .find((d) => d.startsWith(name + " "))
      ?.slice(name.length + 1);
  assert.equal(directive("default-src"), "'self'");
  assert.equal(directive("script-src"), `'self' 'nonce-${nonce}' https://cdn.paddle.com`);
  assert.doesNotMatch(directive("script-src"), /unsafe-inline|unsafe-eval|\*/);
  assert.equal(directive("script-src-attr"), "'none'");
  assert.equal(
    directive("connect-src"),
    "'self' https://project.supabase.co wss://project.supabase.co https://*.paddle.com",
  );
  assert.equal(directive("frame-src"), "https://*.paddle.com");
  assert.equal(directive("frame-ancestors"), "'none'");
  assert.equal(directive("object-src"), "'none'");
  assert.equal(directive("base-uri"), "'self'");
  // Without a nonce (API, error pages) no inline script is allowed.
  const api = applySecurityHeaders(new Request("https://nexora.example/api/x"), new Response("ok"));
  assert.match(
    api.headers.get("content-security-policy"),
    /script-src 'self' https:\/\/cdn\.paddle\.com;/,
  );
  const html = applySecurityHeaders(
    new Request("https://nexora.example/"),
    new Response("ok"),
    nonce,
  );
  assert.match(
    html.headers.get("content-security-policy"),
    new RegExp(`'nonce-${nonce.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}'`),
  );
  // The static error page needs no inline script or handler.
  const { renderErrorPage } = await import("../src/lib/error-page.ts");
  assert.doesNotMatch(renderErrorPage(), /<script|\son[a-z]+=/i);
  // The router hands the nonce to TanStack Start's inline hydration scripts.
  const { readFile } = await import("node:fs/promises");
  assert.match(
    await readFile(new URL("../src/router.tsx", import.meta.url), "utf8"),
    /ssr: \{ nonce \}/,
  );
  assert.match(
    await readFile(new URL("../src/server.ts", import.meta.url), "utf8"),
    /cspNonceStore\.run\(nonce/,
  );
});
