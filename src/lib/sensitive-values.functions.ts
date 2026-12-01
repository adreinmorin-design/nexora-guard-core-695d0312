import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { pickWorkspaceOrg } from "./nexora/request-views";

// Same governance roles that may author policies (nexora.functions.ts).
const GOV_ROLES = ["platform_admin", "org_admin", "governance_admin", "security_admin"];

async function governanceWorkspace(context: any): Promise<string> {
  const { data, error } = await context.supabase
    .from("org_members")
    .select("org_id, role, created_at")
    .eq("user_id", context.userId);
  if (error) throw new Error("Workspace could not be loaded.");
  if (!data?.length) throw new Error("NO_WORKSPACE");
  const orgId = pickWorkspaceOrg(data as any[]) as string;
  const roles = (data as any[]).filter((r) => r.org_id === orgId).map((r) => String(r.role));
  if (!roles.some((r) => GOV_ROLES.includes(r)))
    throw new Error("Forbidden: registering sensitive values requires a governance or admin role.");
  return orgId;
}

/**
 * Registers an exact-data-match value for DLP. The value is fingerprinted
 * with the organization's salt and discarded; only the HMAC and the label
 * are stored, and an audit event (without the value) is written.
 */
export const registerSensitiveValue = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    z
      .object({
        value: z.string().trim().min(3).max(512),
        label: z.string().trim().min(1).max(120),
      })
      .strict(),
  )
  .handler(async ({ data, context }: { data: any; context: any }) => {
    const orgId = await governanceWorkspace(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { registerFingerprint } = await import("./nexora/fingerprints.server");
    const admin = supabaseAdmin as any;
    const result = await registerFingerprint(admin, {
      orgId,
      userId: context.userId,
      value: data.value,
      label: data.label,
    });
    const audit = await admin.from("audit_events").insert({
      org_id: orgId,
      actor_id: context.userId,
      actor_type: "user",
      source: "console",
      action: "dlp.sensitive_value_registered",
      resource: "sensitive_value",
      resource_id: result.id,
      risk: "info",
      result: result.created ? "registered" : "already_registered",
      metadata: { label: data.label },
    });
    if (audit.error) throw new Error("Audit persistence unavailable.");
    return { id: result.id, label: result.label, created: result.created };
  });

/** Labels of the organization's registered values (never the values or fingerprints). */
export const listSensitiveValues = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }: { context: any }) => {
    const orgId = await governanceWorkspace(context);
    const { data, error } = await context.supabase
      .from("sensitive_value_fingerprints")
      .select("id, label, created_at")
      .eq("org_id", orgId)
      .order("created_at", { ascending: false });
    if (error) throw new Error("Sensitive values could not be loaded.");
    return (data ?? []) as Array<{ id: string; label: string; created_at: string }>;
  });
