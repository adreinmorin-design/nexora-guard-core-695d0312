export type EntitlementKey =
  | "human_approvals"
  | "mcp_controls"
  | "security_tests"
  | "attack_simulation"
  | "device_ai_discovery";

export type EntitlementPlan = "solo" | "team" | "enterprise";

const TEAM_AND_ABOVE = new Set<EntitlementKey>([
  "human_approvals",
  "mcp_controls",
  "security_tests",
  "attack_simulation",
  "device_ai_discovery",
]);

export function planAllowsEntitlement(plan: EntitlementPlan, entitlement: EntitlementKey): boolean {
  if (plan === "enterprise") return true;
  if (plan === "team") return TEAM_AND_ABOVE.has(entitlement);
  return false;
}

export const ENTITLEMENT_LABELS: Record<EntitlementKey, string> = {
  human_approvals: "Human approval workflows",
  mcp_controls: "MCP discovery and tool controls",
  security_tests: "Security test suite",
  attack_simulation: "Attack simulation",
  device_ai_discovery: "Device AI discovery",
};

export type EntitlementDenial = {
  entitlement: EntitlementKey;
  label: string;
  reason: "inactive_subscription" | "plan";
  plan: EntitlementPlan;
  message: string;
};

/**
 * Pure entitlement verdict: null when allowed, otherwise the reason. The same
 * messages are thrown by requireOrgEntitlement; console pages use the
 * structured form to show an upgrade prompt instead of a raw error.
 */
export function entitlementDenial(
  state: { plan: EntitlementPlan; active: boolean },
  entitlement: EntitlementKey,
): EntitlementDenial | null {
  const label = ENTITLEMENT_LABELS[entitlement];
  if (!state.active) {
    return {
      entitlement,
      label,
      reason: "inactive_subscription",
      plan: state.plan,
      message: "An active NEXORA subscription is required for this feature.",
    };
  }
  if (!planAllowsEntitlement(state.plan, entitlement)) {
    return {
      entitlement,
      label,
      reason: "plan",
      plan: state.plan,
      message: `${label} requires the Team or Enterprise tier.`,
    };
  }
  return null;
}
