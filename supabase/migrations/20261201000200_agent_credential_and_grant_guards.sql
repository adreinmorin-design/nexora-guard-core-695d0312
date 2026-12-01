-- Agent credential rotation and capability grants stay within the caller's roles.
--
-- LIVE APPLY: pending; applied by the session owner via the Supabase connector.
--
-- Problem (security audit 2026-12-01, finding F4):
--   * nexora_rotate_agent let any agent administration role rotate any agent
--     of the organization, so an agent_admin could take over an agent owned
--     by an org_admin and act with the owner's roles (requireCapability
--     checks the OWNER's roles).
--   * Rotation set status='active', reactivating suspended (revoked) agents.
--   * The grant-capability server function let any agent administration role
--     grant any capability, including audit:export and findings:resolve,
--     which the consent flow (20261129000100) restricts to specific roles.
--
-- What it changes (no table, column, RLS or grant changes; no data changes):
--   1. private.nexora_capability_grantor_roles(capability): the roles that
--      may grant a capability (mirrors src/lib/nexora/capability-grants.ts).
--   2. private.nexora_role_dominates(actor, target): platform_admin dominates
--      everyone; org_admin dominates anyone who is not platform_admin;
--      otherwise the actor must hold every role the target holds.
--   3. nexora_rotate_agent (same signature): the caller must hold an agent
--      administration role AND be the agent's owner, or dominate the owner's
--      roles and be able to grant every capability the agent holds. Only a
--      'draft' or 'active' agent can be rotated; suspended and archived
--      agents are refused and are never reactivated by rotation.
--   4. public.nexora_grant_agent_capability(org, agent, actor, capability):
--      service-role only. Checks the caller's roles against the capability,
--      the agent's organization and status, upserts the grant and writes the
--      audit row in the same transaction. The grant-capability server
--      function now calls it.
--
-- Forward-only and idempotent; the migration applier provides the
-- surrounding transaction.

CREATE SCHEMA IF NOT EXISTS private;

CREATE OR REPLACE FUNCTION private.nexora_capability_grantor_roles(p_capability text)
RETURNS public.app_role[]
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE p_capability
    WHEN 'model:invoke' THEN ARRAY['platform_admin','org_admin','security_admin','governance_admin','agent_admin','developer']
    WHEN 'findings:resolve' THEN ARRAY['platform_admin','org_admin','security_admin']
    WHEN 'audit:export' THEN ARRAY['platform_admin','org_admin','governance_admin','security_admin']
    WHEN 'inventory:write' THEN ARRAY['platform_admin','org_admin','security_admin','agent_admin']
    ELSE ARRAY['platform_admin','org_admin','security_admin','agent_admin']
  END::public.app_role[];
$$;

CREATE OR REPLACE FUNCTION private.nexora_role_dominates(p_actor public.app_role[], p_target public.app_role[])
RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE
    WHEN p_actor IS NULL THEN false
    WHEN 'platform_admin' = ANY(p_actor) THEN true
    WHEN 'org_admin' = ANY(p_actor) AND NOT ('platform_admin' = ANY(coalesce(p_target, '{}'))) THEN true
    ELSE coalesce(p_target, '{}') <@ p_actor
  END;
$$;

REVOKE ALL ON FUNCTION private.nexora_capability_grantor_roles(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.nexora_role_dominates(public.app_role[], public.app_role[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.nexora_capability_grantor_roles(text) TO service_role;
GRANT EXECUTE ON FUNCTION private.nexora_role_dominates(public.app_role[], public.app_role[]) TO service_role;

CREATE OR REPLACE FUNCTION public.nexora_rotate_agent(p_org uuid,p_agent uuid,p_actor uuid,p_hash text,p_prefix text)
RETURNS void LANGUAGE plpgsql SET search_path='' AS $$
DECLARE a public.agents; actor_roles public.app_role[]; owner_roles public.app_role[];
BEGIN
  SELECT array_agg(role) INTO actor_roles FROM public.org_members WHERE org_id=p_org AND user_id=p_actor;
  IF actor_roles IS NULL OR NOT (actor_roles && ARRAY['platform_admin','org_admin','agent_admin','security_admin']::public.app_role[]) THEN
    RAISE EXCEPTION 'Forbidden';
  END IF;
  IF p_hash IS NULL OR p_hash !~ '^[a-f0-9]{64}$' OR p_prefix IS NULL THEN RAISE EXCEPTION 'Invalid credential'; END IF;
  SELECT * INTO a FROM public.agents WHERE org_id=p_org AND id=p_agent FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Agent unavailable'; END IF;
  IF a.owner_id IS DISTINCT FROM p_actor THEN
    SELECT array_agg(role) INTO owner_roles FROM public.org_members WHERE org_id=p_org AND user_id=a.owner_id;
    IF NOT private.nexora_role_dominates(actor_roles, owner_roles) THEN RAISE EXCEPTION 'Forbidden'; END IF;
    IF EXISTS (SELECT 1 FROM public.agent_capabilities c WHERE c.org_id=p_org AND c.agent_id=a.id
      AND NOT (private.nexora_capability_grantor_roles(c.capability) && actor_roles)) THEN
      RAISE EXCEPTION 'Forbidden';
    END IF;
  END IF;
  -- Rotation issues a credential; it never reactivates a suspended or archived agent.
  IF a.status NOT IN ('draft','active') THEN RAISE EXCEPTION 'Agent unavailable'; END IF;
  UPDATE public.agents SET token_hash=p_hash,token_prefix=p_prefix,status='active',credential_expires_at=now()+interval '90 days'
    WHERE org_id=p_org AND id=p_agent;
  INSERT INTO public.audit_events(org_id,actor_id,action,resource,resource_id,result)
    VALUES(p_org,p_actor,'agent.credential_rotated','agent',p_agent::text,'active');
END; $$;

CREATE OR REPLACE FUNCTION public.nexora_grant_agent_capability(p_org uuid,p_agent uuid,p_actor uuid,p_capability text)
RETURNS uuid LANGUAGE plpgsql SET search_path='' AS $$
DECLARE actor_roles public.app_role[]; cid uuid;
BEGIN
  SELECT array_agg(role) INTO actor_roles FROM public.org_members WHERE org_id=p_org AND user_id=p_actor;
  IF actor_roles IS NULL OR NOT (actor_roles && ARRAY['platform_admin','org_admin','security_admin','agent_admin']::public.app_role[]) THEN
    RAISE EXCEPTION 'Forbidden';
  END IF;
  IF p_capability IS NULL OR p_capability !~ '^[a-z0-9:._-]{2,100}$' THEN RAISE EXCEPTION 'Invalid capability'; END IF;
  IF NOT (private.nexora_capability_grantor_roles(p_capability) && actor_roles) THEN
    RAISE EXCEPTION 'Role cannot grant this capability';
  END IF;
  PERFORM 1 FROM public.agents WHERE org_id=p_org AND id=p_agent AND status<>'archived' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Agent unavailable'; END IF;
  INSERT INTO public.agent_capabilities(org_id,agent_id,capability,granted_by)
    VALUES(p_org,p_agent,p_capability,p_actor)
    ON CONFLICT (agent_id,capability) DO UPDATE SET granted_by=EXCLUDED.granted_by
    RETURNING id INTO cid;
  INSERT INTO public.audit_events(org_id,actor_id,action,resource,resource_id,result,metadata)
    VALUES(p_org,p_actor,'control.grant-capability','grant-capability',cid::text,'success',
      jsonb_build_object('agentId',p_agent,'capability',p_capability));
  RETURN cid;
END; $$;

REVOKE ALL ON FUNCTION public.nexora_rotate_agent(uuid,uuid,uuid,text,text) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.nexora_grant_agent_capability(uuid,uuid,uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.nexora_rotate_agent(uuid,uuid,uuid,text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.nexora_grant_agent_capability(uuid,uuid,uuid,text) TO service_role;
