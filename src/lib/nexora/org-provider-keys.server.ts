import { supabaseAdmin } from "@/integrations/supabase/client.server";
import {
  executeProviderRequest,
  providerBaseUrl,
  providerReadiness,
  ProviderError,
  type ProviderResult,
  type ReadinessState,
} from "../ai-gateway.server";
import { canonicalVendor, modelKeyVendor } from "./vendors";
import { masterKeyConfigured, openProviderKey } from "./provider-key-crypto";

// Which credential may serve a model call for an organization:
//   "org"      the organization's own encrypted key (bring your own),
//   "platform" the deployment's key, only for organizations explicitly granted access,
//   "none"     nothing: the call is refused before any reservation or provider request.
// Any lookup failure resolves to "none" (fail closed).
export const BYOK_VENDORS = ["openai", "anthropic", "google"] as const;
export type CredentialSource = "org" | "platform" | "none";

const admin: any = supabaseAdmin;

async function loadSources(orgId: string): Promise<{ keys: Set<string>; platform: boolean }> {
  try {
    const [keys, access] = await Promise.all([
      admin.from("org_provider_keys").select("vendor").eq("org_id", orgId).is("revoked_at", null),
      admin.from("org_platform_key_access").select("org_id").eq("org_id", orgId).maybeSingle(),
    ]);
    if (keys.error || access.error) return { keys: new Set(), platform: false };
    return {
      keys: new Set(((keys.data ?? []) as any[]).map((k) => String(k.vendor))),
      platform: Boolean(access.data),
    };
  } catch {
    return { keys: new Set(), platform: false };
  }
}

function sourceFor(
  sources: { keys: Set<string>; platform: boolean },
  vendor: string,
): CredentialSource {
  const v = canonicalVendor(vendor);
  if (sources.keys.has(v) && masterKeyConfigured()) return "org";
  return sources.platform ? "platform" : "none";
}

function stateFor(source: CredentialSource, vendor: string): ReadinessState {
  if (source === "platform") return providerReadiness(vendor);
  if (source === "org") {
    try {
      return providerBaseUrl(vendor) ? "CONFIGURED" : "NOT_CONFIGURED";
    } catch {
      return "NOT_CONFIGURED";
    }
  }
  return "NOT_CONFIGURED";
}

export async function credentialSource(orgId: string, vendor: string): Promise<CredentialSource> {
  return sourceFor(await loadSources(orgId), vendor);
}

/** Readiness of one vendor for one organization (replaces the platform-wide check). */
export async function orgCredentialState(orgId: string, vendor: string): Promise<ReadinessState> {
  return stateFor(await credentialSource(orgId, vendor), vendor);
}

/** One lookup, then a synchronous readiness function for listing many models. */
export async function orgCredentialResolver(
  orgId: string,
): Promise<(vendor: string) => ReadinessState> {
  const sources = await loadSources(orgId);
  return (vendor) => stateFor(sourceFor(sources, vendor), vendor);
}

/** The pipeline's executor for an organization. The key is decrypted only here, at dispatch. */
export async function executeForOrg(
  orgId: string,
  modelKey: string,
  prompt: string,
): Promise<ProviderResult> {
  const vendor = modelKeyVendor(modelKey);
  const source = await credentialSource(orgId, vendor);
  if (source === "platform") return executeProviderRequest(modelKey, prompt);
  if (source !== "org")
    throw ProviderError.beforeDispatch(503, "No provider credential is available.");
  let key: string;
  try {
    const { data, error } = await admin
      .from("org_provider_keys")
      .select("ciphertext")
      .eq("org_id", orgId)
      .eq("vendor", vendor)
      .is("revoked_at", null)
      .maybeSingle();
    if (error || !data?.ciphertext) throw new Error("missing");
    key = await openProviderKey(orgId, vendor, String(data.ciphertext));
  } catch {
    throw ProviderError.beforeDispatch(503, "Provider credential is unavailable.");
  }
  return executeProviderRequest(modelKey, prompt, key);
}
