import type { SectionTab } from "./primitives";

/**
 * Module slugs that were folded into another page. The old URLs keep working
 * as redirects so no bookmark or deep link breaks.
 */
export const MODULE_REDIRECTS: Record<string, { to: string; search?: Record<string, string> }> = {
  threats: { to: "/security/findings" },
  "attack-simulation": { to: "/module/security-tests" },
  errors: { to: "/module/latency" },
  "agent-tasks": { to: "/gateway/requests", search: { actor: "agent" } },
  integrations: { to: "/integrations" },
};

/** Page titles in sentence case with correct acronyms. */
export const MODULE_TITLES: Record<string, string> = {
  "agent-registry": "Agents",
  "agent-tools": "Agents",
  "mcp-gateway": "MCP gateway",
  "ai-discovery": "AI discovery",
  "security-tests": "Security tests",
  latency: "Latency & errors",
  settings: "Settings",
};

export function moduleTitle(slug: string): string {
  if (MODULE_TITLES[slug]) return MODULE_TITLES[slug];
  const words = slug.split("-").join(" ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export const AGENT_TABS: SectionTab[] = [
  { label: "Connections", to: "/connect-agent" },
  { label: "Registry", to: "/module/agent-registry" },
  { label: "Capabilities", to: "/module/agent-tools" },
];

/** Route-backed tabs for the merged Models & providers section. */
export const CATALOG_TABS: SectionTab[] = [
  { label: "Models", to: "/gateway/models" },
  { label: "Providers", to: "/gateway/providers" },
];
