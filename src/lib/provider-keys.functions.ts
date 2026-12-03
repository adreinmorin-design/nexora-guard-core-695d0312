import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { pickWorkspaceOrg } from "./nexora/request-views";

// Bring your own provider key (migration 20261203000200). The database functions recheck the
// org_admin role; the key is sealed here with the deployment's encryption key before it reaches
// the database, and is never returned, logged or written to audit metadata (only the vendor
// and the last four characters).
const VENDORS = ["openai", "anthropic", "google"] as const;

async function workspace(context: any) {
  const { data, error } = await context.supabase
    .from("org_members")
    .select("org_id, role, created_at")
    .eq("user_id", context.userId);
  if (error) throw new Error("Workspace could not be loaded.");
  if (!data?.length) throw new Error("NO_WORKSPACE");
  const orgId = pickWorkspaceOrg(data as any[]) as string;
  const roles = (data as any[]).filter((r) => r.org_id === orgId).map((r) => String(r.role));
  return { orgId, roles };
}

async function audit(admin: any, orgId: string, userId: string, entry: Record<string, unknown>) {
  const { error } = await admin.from("audit_events").insert({
    org_id: orgId,
    actor_id: userId,
    actor_type: "user",
    source: "console",
    risk: "info",
    resource: "provider_key",
    result: "success",
    ...entry,
  });
  if (error) throw new Error("Audit persistence unavailable.");
}

export const getProviderKeys = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }: { context: any }) => {
    const { orgId, roles } = await workspace(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const admin = supabaseAdmin as any;
    const { masterKeyConfigured } = await import("./nexora/provider-key-crypto");
    const [keys, access] = await Promise.all([
      admin
        .from("org_provider_keys")
        .select("vendor, key_hint, created_at")
        .eq("org_id", orgId)
        .is("revoked_at", null),
      admin.from("org_platform_key_access").select("org_id").eq("org_id", orgId).maybeSingle(),
    ]);
    if (keys.error || access.error) throw new Error("Provider keys could not be loaded.");
    return {
      keys: (keys.data ?? []) as Array<{ vendor: string; key_hint: string; created_at: string }>,
      platformAccess: Boolean(access.data),
      canManage: roles.includes("org_admin"),
      encryptionConfigured: masterKeyConfigured(),
    };
  });

export const saveProviderKey = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    z
      .object({
        vendor: z.enum(VENDORS),
        key: z
          .string()
          .min(20)
          .max(400)
          .regex(/^[A-Za-z0-9_.-]+$/),
      })
      .strict(),
  )
  .handler(async ({ data, context }: { data: any; context: any }) => {
    const { orgId, roles } = await workspace(context);
    if (!roles.includes("org_admin"))
      throw new Error("Forbidden: only an organization admin can manage provider keys.");
    const { masterKeyConfigured, sealProviderKey } = await import("./nexora/provider-key-crypto");
    if (!masterKeyConfigured())
      throw new Error("Provider keys cannot be stored until the server encryption key is set.");
    const sealed = await sealProviderKey(orgId, data.vendor, data.key);
    const hint = String(data.key).slice(-4);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const admin = supabaseAdmin as any;
    const { data: id, error } = await admin.rpc("nexora_set_org_provider_key", {
      p_org: orgId,
      p_actor: context.userId,
      p_vendor: data.vendor,
      p_ciphertext: sealed,
      p_hint: hint,
    });
    if (error || !id) throw new Error("Provider key could not be saved.");
    await audit(admin, orgId, context.userId, {
      action: "provider_key.saved",
      resource_id: String(id),
      metadata: { vendor: data.vendor, hint },
    });
    return { vendor: data.vendor as string, hint };
  });

export const revokeProviderKey = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(z.object({ vendor: z.enum(VENDORS) }).strict())
  .handler(async ({ data, context }: { data: any; context: any }) => {
    const { orgId, roles } = await workspace(context);
    if (!roles.includes("org_admin"))
      throw new Error("Forbidden: only an organization admin can manage provider keys.");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const admin = supabaseAdmin as any;
    const { data: revoked, error } = await admin.rpc("nexora_revoke_org_provider_key", {
      p_org: orgId,
      p_actor: context.userId,
      p_vendor: data.vendor,
    });
    if (error) throw new Error("Provider key could not be revoked.");
    if (revoked)
      await audit(admin, orgId, context.userId, {
        action: "provider_key.revoked",
        resource_id: orgId,
        metadata: { vendor: data.vendor },
      });
    return { revoked: Boolean(revoked) };
  });
