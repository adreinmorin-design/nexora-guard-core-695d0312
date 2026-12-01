/** Provider vendor names shared by the gateway pipeline and the provider adapters. */

/** Maps vendor aliases to the canonical adapter name ("gemini" -> "google"). */
export function canonicalVendor(vendor: string): string {
  const normalized = vendor.trim().toLowerCase();
  if (["gemini", "google-ai", "google_gemini", "google-generative-ai"].includes(normalized))
    return "google";
  return normalized;
}

/**
 * The vendor a model key routes to. executeProviderRequest dispatches on this
 * prefix, so it must agree with the provider row and the platform catalogue.
 * A key without a prefix routes to OpenAI.
 */
export function modelKeyVendor(modelKey: string): string {
  const slash = modelKey.indexOf("/");
  return canonicalVendor(slash < 0 ? "openai" : modelKey.slice(0, slash));
}
