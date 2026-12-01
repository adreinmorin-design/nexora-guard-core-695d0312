-- Extend the inventory:write backfill to connectors whose earlier reports were empty.
--
-- LIVE APPLY: pending; applied by the session owner via the Supabase connector.
--
-- 20261201000700 granted inventory:write only to agents that already had rows
-- in device_ai_inventory. /api/agent/inventory also accepts a report with
-- zero observations: it writes no inventory row but records a successful
-- 'device.ai_inventory_reported' audit event (metadata.agentId). Such a
-- connector would get 403 on its next upload. This grants the scope to every
-- agent with a successful report event, attributed to the agent's owner, with
-- one 'agent.capability_backfilled' audit row per new grant.
--
-- Data change: inserts agent_capabilities rows only for those agents; none
-- existed on the live project when 20261201000700 was applied. Forward-only
-- and idempotent (ON CONFLICT DO NOTHING).

WITH reporters AS (
  SELECT DISTINCT e.org_id, (e.metadata->>'agentId')::uuid AS agent_id
    FROM public.audit_events e
   WHERE e.action = 'device.ai_inventory_reported'
     AND e.result = 'success'
     AND e.metadata->>'agentId' ~ '^[0-9a-fA-F-]{36}$'
), granted AS (
  INSERT INTO public.agent_capabilities(org_id, agent_id, capability, granted_by)
  SELECT r.org_id, r.agent_id, 'inventory:write', a.owner_id
    FROM reporters r
    JOIN public.agents a ON a.id = r.agent_id AND a.org_id = r.org_id
  ON CONFLICT (agent_id, capability) DO NOTHING
  RETURNING id, org_id, agent_id
)
INSERT INTO public.audit_events(org_id, actor_type, action, resource, resource_id, result, metadata)
SELECT org_id, 'service', 'agent.capability_backfilled', 'agent', agent_id::text, 'granted',
       jsonb_build_object('capability', 'inventory:write', 'migration', '20261201000800')
  FROM granted;
