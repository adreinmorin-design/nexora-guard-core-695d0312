import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { pickWorkspaceOrg } from "./nexora/request-views";

// Decision labels and learning consent (migration 20261202000100). The database
// functions recheck the role and that every referenced record is the organization's;
// these server functions only resolve the caller's organization from membership.
export const LABELS = [
  "approved",
  "rejected",
  "false_positive",
  "confirmed_incident",
  "confirmed_benign",
] as const;
export const LABEL_REASONS = [
  "policy_too_strict",
  "policy_too_loose",
  "test_traffic",
  "data_was_synthetic",
  "other",
] as const;
const LABEL_ROLES = ["org_admin", "governance_admin", "security_admin"];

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
    ...entry,
  });
  if (error) throw new Error("Audit persistence unavailable.");
}

export const labelDecision = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    z
      .object({
        requestId: z.string().uuid(),
        label: z.enum(LABELS),
        reason: z.enum(LABEL_REASONS),
      })
      .strict(),
  )
  .handler(async ({ data, context }: { data: any; context: any }) => {
    const { orgId, roles } = await workspace(context);
    if (!roles.some((r) => LABEL_ROLES.includes(r)))
      throw new Error("Forbidden: labeling requires an org, governance or security admin role.");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const admin = supabaseAdmin as any;
    const { data: id, error } = await admin.rpc("nexora_label_decision", {
      p_org: orgId,
      p_actor: context.userId,
      p_request: data.requestId,
      p_execution: null,
      p_event_hash: null,
      p_label: data.label,
      p_reason: data.reason,
    });
    if (error || !id) throw new Error("Label could not be saved.");
    await audit(admin, orgId, context.userId, {
      action: "decision.labeled",
      resource: "request",
      resource_id: data.requestId,
      result: "success",
      metadata: { labelId: id, label: data.label, reason: data.reason },
    });
    return { id };
  });

/** The latest label per request, and the organization's consent, for the requests page. */
export const getDecisionLabels = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }: { context: any }) => {
    const { orgId, roles } = await workspace(context);
    const [labels, consent] = await Promise.all([
      context.supabase
        .from("decision_labels")
        .select("request_id, label, reason, created_at")
        .eq("org_id", orgId)
        .order("created_at", { ascending: false })
        .limit(500),
      context.supabase
        .from("org_learning_consent")
        .select("share_anonymized, revoked_at")
        .eq("org_id", orgId)
        .maybeSingle(),
    ]);
    if (labels.error || consent.error) throw new Error("Decision labels could not be loaded.");
    const latest: Record<string, { label: string; reason: string }> = {};
    for (const l of labels.data ?? [])
      latest[l.request_id] ??= { label: String(l.label), reason: String(l.reason) };
    return {
      latest,
      canLabel: roles.some((r) => LABEL_ROLES.includes(r)),
      canConsent: roles.includes("org_admin"),
      sharing: Boolean(consent.data?.share_anonymized && !consent.data?.revoked_at),
    };
  });

export const setLearningConsent = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(z.object({ share: z.boolean() }).strict())
  .handler(async ({ data, context }: { data: any; context: any }) => {
    const { orgId, roles } = await workspace(context);
    if (!roles.includes("org_admin"))
      throw new Error("Forbidden: only an organization admin can change learning consent.");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const admin = supabaseAdmin as any;
    const { error } = await admin.rpc("nexora_set_learning_consent", {
      p_org: orgId,
      p_actor: context.userId,
      p_share: data.share,
    });
    if (error) throw new Error("Consent could not be saved.");
    await audit(admin, orgId, context.userId, {
      action: data.share ? "learning.consent_granted" : "learning.consent_revoked",
      resource: "organization",
      resource_id: orgId,
      result: "success",
      metadata: { share: data.share },
    });
    return { sharing: data.share };
  });
