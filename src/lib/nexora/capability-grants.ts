/**
 * Who may grant an agent capability, and who may take over an agent's
 * credential. Pure, so the server functions and tests share one definition;
 * the database functions (nexora_grant_agent_capability,
 * nexora_rotate_agent, nexora_consent_connection) enforce the same rules.
 */

/** Roles allowed to administer agents at all (manageControlPlane). */
export const AGENT_ADMIN_ROLES = ["platform_admin", "org_admin", "security_admin", "agent_admin"];

/**
 * Privileged capabilities and the roles that may grant them. They mirror the
 * owner-role checks in requireCapability (agents.server.ts) and the consent
 * rules of migration 20261129000100. Any other capability needs an agent
 * administration role.
 */
export const CAPABILITY_GRANTOR_ROLES: Record<string, readonly string[]> = {
  "model:invoke": [
    "platform_admin",
    "org_admin",
    "security_admin",
    "governance_admin",
    "agent_admin",
    "developer",
  ],
  "findings:resolve": ["platform_admin", "org_admin", "security_admin"],
  "audit:export": ["platform_admin", "org_admin", "governance_admin", "security_admin"],
  "inventory:write": ["platform_admin", "org_admin", "security_admin", "agent_admin"],
};

export function capabilityGrantorRoles(capability: string): readonly string[] {
  return CAPABILITY_GRANTOR_ROLES[capability] ?? AGENT_ADMIN_ROLES;
}

/** A caller may grant only what their own roles could grant. */
export function canGrantCapability(roles: readonly string[], capability: string): boolean {
  const allowed = capabilityGrantorRoles(capability);
  return roles.some((role) => allowed.includes(role));
}

/**
 * `actor` dominates `target` when it holds platform_admin, or org_admin and
 * the target is not a platform_admin, or every role the target holds.
 */
export function roleDominates(actor: readonly string[], target: readonly string[]): boolean {
  if (actor.includes("platform_admin")) return true;
  if (actor.includes("org_admin") && !target.includes("platform_admin")) return true;
  return target.every((role) => actor.includes(role));
}
