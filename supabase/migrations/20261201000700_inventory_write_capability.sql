-- inventory:write agent capability for device AI inventory uploads.
--
-- LIVE APPLY: pending; applied by the session owner via the Supabase connector.
--
-- Problem (security audit 2026-12-01, finding F11): POST /api/agent/inventory
-- accepted any enrolled agent credential, so a token issued for read-only
-- scopes (e.g. requests:read) could write device inventory.
--
-- The route now requires the inventory:write capability. This migration:
--   1. Backfill (touches existing organizations): grants inventory:write to
--      every agent that has already reported inventory, i.e. each distinct
--      (org_id, agent_id) in device_ai_inventory whose agent still exists in
--      that organization, with granted_by = the agent's owner, and writes one
--      audit_events row per grant ('agent.capability_backfilled'). Existing
--      device connectors therefore keep working. ON CONFLICT DO NOTHING;
--      idempotent.
--   2. nexora_start_connection(…, source_hash): also accepts
--      'inventory:write' (up to 7 scopes). Rate limits from 20261201000500
--      are unchanged.
--   3. nexora_consent_connection: only platform_admin, org_admin,
--      security_admin or agent_admin may grant inventory:write (the agent
--      administration roles; mirrors src/lib/nexora/capability-grants.ts).
--      Every other rule is unchanged.
--
-- Forward-only and idempotent; the migration applier provides the
-- surrounding transaction.

WITH granted AS (
  INSERT INTO public.agent_capabilities(org_id, agent_id, capability, granted_by)
  SELECT DISTINCT i.org_id, i.agent_id, 'inventory:write', a.owner_id
    FROM public.device_ai_inventory i
    JOIN public.agents a ON a.id = i.agent_id AND a.org_id = i.org_id
  ON CONFLICT (agent_id, capability) DO NOTHING
  RETURNING id, org_id, agent_id
)
INSERT INTO public.audit_events(org_id, actor_type, action, resource, resource_id, result, metadata)
SELECT org_id, 'service', 'agent.capability_backfilled', 'agent', agent_id::text, 'granted',
       jsonb_build_object('capability', 'inventory:write', 'migration', '20261201000700')
  FROM granted;

CREATE OR REPLACE FUNCTION public.nexora_start_connection(p_hash text,p_code text,p_name text,p_scopes text[],p_source text)
RETURNS void LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
  IF p_source IS NOT NULL AND p_source !~ '^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'Invalid connection'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('nexora-device-connect',0));
  IF p_source IS NOT NULL AND (SELECT count(*) FROM public.agent_connections
      WHERE source_hash=p_source AND created_at>now()-interval '1 minute')>=10 THEN
    RAISE EXCEPTION 'Connection rate limit';
  END IF;
  IF (SELECT count(*) FROM public.agent_connections WHERE created_at>now()-interval '1 minute')>=300 THEN
    RAISE EXCEPTION 'Connection rate limit';
  END IF;
  IF p_hash IS NULL OR p_hash !~ '^[a-f0-9]{64}$' OR p_code !~ '^[A-F0-9]{10}$'
    OR length(p_name) NOT BETWEEN 1 AND 80 OR cardinality(p_scopes) NOT BETWEEN 1 AND 7
    OR NOT p_scopes <@ ARRAY['requests:read','findings:read','policies:read','model:invoke','findings:resolve','audit:export','inventory:write'] THEN RAISE EXCEPTION 'Invalid connection'; END IF;
  DELETE FROM public.agent_connections WHERE expires_at<now()-interval '1 day';
  INSERT INTO public.agent_connections(device_hash,user_code,client_name,scopes,source_hash)
    VALUES(p_hash,p_code,p_name,p_scopes,p_source);
END; $$;

CREATE OR REPLACE FUNCTION public.nexora_consent_connection(p_code text,p_org uuid,p_actor uuid,p_allow boolean,p_scopes text[])
RETURNS uuid LANGUAGE plpgsql SET search_path='' AS $$
DECLARE c public.agent_connections; aid uuid; roles public.app_role[];
BEGIN
  SELECT array_agg(role) INTO roles FROM public.org_members WHERE org_id=p_org AND user_id=p_actor;
  IF roles IS NULL THEN RAISE EXCEPTION 'Forbidden'; END IF;
  SELECT * INTO c FROM public.agent_connections WHERE user_code=p_code FOR UPDATE;
  IF NOT FOUND OR c.status<>'pending' OR c.expires_at<=now() THEN RAISE EXCEPTION 'Connection unavailable'; END IF;
  IF NOT p_allow THEN
    UPDATE public.agent_connections SET status='denied',org_id=p_org,approved_by=p_actor WHERE device_hash=c.device_hash;
    RETURN NULL;
  END IF;
  IF p_scopes IS NULL OR cardinality(p_scopes)<1 OR NOT p_scopes <@ c.scopes THEN RAISE EXCEPTION 'Invalid scope selection'; END IF;
  IF 'model:invoke'=ANY(p_scopes) AND NOT (roles && ARRAY['platform_admin','org_admin','security_admin','governance_admin','agent_admin','developer']::public.app_role[]) THEN RAISE EXCEPTION 'Role cannot grant model execution'; END IF;
  IF 'findings:resolve'=ANY(p_scopes) AND NOT (roles && ARRAY['platform_admin','org_admin','security_admin']::public.app_role[]) THEN RAISE EXCEPTION 'Role cannot grant finding updates'; END IF;
  IF 'audit:export'=ANY(p_scopes) AND NOT (roles && ARRAY['platform_admin','org_admin','governance_admin','security_admin']::public.app_role[]) THEN RAISE EXCEPTION 'Role cannot grant record export'; END IF;
  IF 'inventory:write'=ANY(p_scopes) AND NOT (roles && ARRAY['platform_admin','org_admin','security_admin','agent_admin']::public.app_role[]) THEN RAISE EXCEPTION 'Role cannot grant inventory uploads'; END IF;
  INSERT INTO public.agents(org_id,name,slug,owner_id,status,description) VALUES(p_org,c.client_name,'connected-'||gen_random_uuid()::text,p_actor,'draft','Connected with explicit user consent') RETURNING id INTO aid;
  INSERT INTO public.agent_capabilities(org_id,agent_id,capability,granted_by) SELECT p_org,aid,s,p_actor FROM unnest(p_scopes) s ON CONFLICT DO NOTHING;
  UPDATE public.agent_connections SET status='approved',org_id=p_org,agent_id=aid,approved_by=p_actor,scopes=p_scopes WHERE device_hash=c.device_hash;
  INSERT INTO public.audit_events(org_id,actor_id,action,resource,resource_id,result,metadata)
    VALUES(p_org,p_actor,'agent.connection_approved','agent',aid::text,'approved',jsonb_build_object('scopes',p_scopes));
  RETURN aid;
END; $$;

REVOKE ALL ON FUNCTION public.nexora_start_connection(text,text,text,text[],text) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.nexora_consent_connection(text,uuid,uuid,boolean,text[]) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.nexora_start_connection(text,text,text,text[],text) TO service_role;
GRANT EXECUTE ON FUNCTION public.nexora_consent_connection(text,uuid,uuid,boolean,text[]) TO service_role;
