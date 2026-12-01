// Per-request CSP nonce, readable from code shared by server and browser.
// src/server.ts installs the reader on the server for the lifetime of each
// request; in the browser (or outside a request) it returns undefined.

declare global {
  var __nexoraCspNonce: (() => string | undefined) | undefined;
}

export function currentCspNonce(): string | undefined {
  if (typeof window !== "undefined") return undefined;
  return globalThis.__nexoraCspNonce?.();
}
