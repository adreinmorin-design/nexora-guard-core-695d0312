// Pure helpers shared by console server functions, kept separate so they can be
// unit-tested without a Supabase client.

export type RequestActorFilter = "all" | "agent" | "user";

/** Gateway admission mirror: only these models can actually run. */
export function isExecutableModel(
  modelStatus: string | null | undefined,
  providerStatus: string | null | undefined,
  credentialState: string | null | undefined,
  /** Active platform catalogue entry whose vendor matches the provider row. */
  platformCatalogued = true,
): boolean {
  return (
    platformCatalogued &&
    modelStatus === "active" &&
    providerStatus === "active" &&
    credentialState === "CONFIGURED"
  );
}

/**
 * Applies the request-source filter to a PostgREST query builder before the
 * caller orders and limits it, so older agent requests are not hidden behind
 * the newest organization-wide rows.
 */
export function applyActorFilter<
  Q extends { eq: (c: string, v: string) => Q; neq: (c: string, v: string) => Q },
>(query: Q, actor: RequestActorFilter | undefined): Q {
  if (actor === "agent") return query.eq("actor_type", "agent");
  if (actor === "user") return query.neq("actor_type", "agent");
  return query;
}

/**
 * Deterministic workspace choice for a user with memberships in several
 * organizations: the organization joined first (earliest membership
 * created_at, then org_id). A single-organization user always gets that
 * organization. Rows of the chosen organization carry its roles.
 */
export function pickWorkspaceOrg<T extends { org_id: string; created_at?: string | null }>(
  rows: readonly T[],
): string | null {
  let best: { orgId: string; at: number } | null = null;
  for (const row of rows) {
    const parsed = row.created_at ? Date.parse(row.created_at) : NaN;
    const at = Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
    if (!best || at < best.at || (at === best.at && String(row.org_id) < best.orgId))
      best = { orgId: String(row.org_id), at };
  }
  return best?.orgId ?? null;
}
