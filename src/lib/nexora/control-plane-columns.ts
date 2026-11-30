/**
 * PostgREST select lists for the console's control-plane module pages.
 *
 * An embedded resource must name its foreign key when the two tables are
 * linked by more than one relationship. agent_capabilities references agents
 * twice (agent_capabilities_agent_id_fkey on agent_id, and the tenant-safe
 * composite agent_capabilities_org_agent_fk on (org_id, agent_id)), so an
 * unqualified "agents(name)" embed is ambiguous and PostgREST rejects the
 * whole request (PGRST201). tests/database.test.mjs checks every embed here
 * against the migrated schema.
 */
export const CONTROL_PLANE_SELECT = {
  "agent-registry": {
    table: "agents",
    columns: "id,name,slug,description,status,credential_expires_at,created_at",
  },
  "agent-tools": {
    table: "agent_capabilities",
    columns: "id,agent_id,capability,created_at,agents!agent_capabilities_agent_id_fkey(name)",
  },
  "mcp-gateway": {
    table: "mcp_servers",
    columns: "id,name,url,transport,auth_mode,status,created_at",
  },
  threats: {
    table: "security_findings",
    columns: "id,title,category,severity,status,created_at,request_id",
  },
  "security-tests": { table: "audit_events", columns: "id,action,result,metadata,created_at" },
  "attack-simulation": { table: "audit_events", columns: "id,action,result,metadata,created_at" },
  latency: { table: "requests", columns: "id,model,decision,status,latency_ms,created_at" },
  errors: { table: "requests", columns: "id,model,decision,status,latency_ms,created_at" },
  "agent-tasks": { table: "requests", columns: "id,agent_id,model,decision,status,created_at" },
  "ai-discovery": {
    table: "device_ai_inventory",
    columns:
      "id,device_label,platform,app_name,vendor,observation_type,version,active,last_seen,created_at",
  },
  integrations: { table: "providers", columns: "id,name,vendor,status" },
} as const;

export type ControlPlaneModule = keyof typeof CONTROL_PLANE_SELECT;
