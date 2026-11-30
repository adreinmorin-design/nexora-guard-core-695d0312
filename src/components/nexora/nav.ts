export type NavItem = { label: string; to: string; also?: string[] };
export type NavGroup = { group: string; adminOnly?: boolean; items: NavItem[] };

/**
 * Console navigation. Each item is one route; `also` lists the other routes
 * that belong to the same section (route-backed tabs or legacy redirects), so
 * the item stays highlighted there. scripts/ui-audit.mjs parses this file
 * (label/to pairs per group) and checks that every `to` has a route file.
 */
export const NAV_GROUPS: NavGroup[] = [
  {
    group: "Monitor",
    items: [
      { label: "Overview", to: "/overview", also: ["/ai-efficiency"] },
      { label: "Live execution", to: "/execution-control" },
      { label: "Requests", to: "/gateway/requests", also: ["/module/agent-tasks"] },
      { label: "Approvals", to: "/approvals" },
      { label: "Findings", to: "/security/findings", also: ["/module/threats"] },
    ],
  },
  {
    group: "Build",
    items: [
      { label: "Playground", to: "/gateway/playground" },
      {
        label: "Agents",
        to: "/connect-agent",
        also: ["/module/agent-registry", "/module/agent-tools"],
      },
      { label: "MCP gateway", to: "/module/mcp-gateway" },
      { label: "AI discovery", to: "/module/ai-discovery" },
      { label: "Integrations & API", to: "/integrations", also: ["/module/integrations"] },
    ],
  },
  {
    group: "Govern",
    items: [
      { label: "Policies", to: "/governance/policies" },
      { label: "Data protection", to: "/governance/dlp" },
      { label: "Budgets & quotas", to: "/governance/budgets" },
      { label: "Models & providers", to: "/gateway/models", also: ["/gateway/providers"] },
      {
        label: "Security tests",
        to: "/module/security-tests",
        also: ["/module/attack-simulation"],
      },
    ],
  },
  {
    group: "Insights",
    items: [
      { label: "Usage & cost", to: "/observability/usage" },
      { label: "Latency & errors", to: "/module/latency", also: ["/module/errors"] },
      { label: "Audit log", to: "/audit" },
    ],
  },
  {
    group: "Admin",
    adminOnly: true,
    items: [
      { label: "AI control", to: "/admin/ai-control" },
      { label: "Users & roles", to: "/admin/users" },
      { label: "Plans & billing", to: "/admin/billing" },
      { label: "Email", to: "/email" },
      { label: "Settings", to: "/module/settings" },
    ],
  },
];

/** Roles that see the Admin group. A UI convenience only: every admin page and
 * server function enforces its own role check. */
export const ADMIN_NAV_ROLES = ["platform_admin", "org_admin"];

export function visibleNav(roles: string[] | undefined): NavGroup[] {
  const admin = (roles ?? []).some((r) => ADMIN_NAV_ROLES.includes(r));
  return NAV_GROUPS.filter((g) => !g.adminOnly || admin);
}

export function isNavItemActive(item: NavItem, pathname: string): boolean {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  return path === item.to || (item.also ?? []).includes(path);
}
