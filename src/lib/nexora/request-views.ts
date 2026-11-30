// Pure helpers shared by console server functions, kept separate so they can be
// unit-tested without a Supabase client.

export type RequestActorFilter = "all" | "agent" | "human";

/** Gateway admission mirror: only these models can actually run. */
export function isExecutableModel(
  modelStatus: string | null | undefined,
  providerStatus: string | null | undefined,
  credentialState: string | null | undefined,
): boolean {
  return (
    modelStatus === "active" && providerStatus === "active" && credentialState === "CONFIGURED"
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
  if (actor === "human") return query.neq("actor_type", "agent");
  return query;
}
