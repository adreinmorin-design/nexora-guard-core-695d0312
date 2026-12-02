-- Archived MCP servers no longer count toward the plan's MCP server limit, matching
-- agents (which already exclude archived). Archiving is final: a trigger refuses any
-- change of an archived server's status, so archive-then-reactivate cannot exceed the
-- limit, and discovery (which sets status 'active') cannot revive an archived server.
-- The gateway already refuses any server whose status is not 'active'.
--
-- LIVE APPLY: pending; applied by the session owner via the Supabase connector.
-- Forward-only and idempotent; changes no existing rows.

CREATE OR REPLACE FUNCTION public.nexora_enforce_plan_resource_limit()
RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
DECLARE limit_value integer; used integer; subscription_status text;
BEGIN
  SELECT s.status,
    CASE TG_TABLE_NAME WHEN 'agents' THEN p.agent_limit WHEN 'mcp_servers' THEN p.mcp_server_limit END
    INTO subscription_status,limit_value
  FROM public.billing_subscriptions s JOIN public.billing_plans p ON p.plan_key=s.plan_key
  WHERE s.org_id=NEW.org_id AND (s.status='active' OR (s.status='trialing' AND s.trial_ends_at>now()));
  IF subscription_status IS NULL THEN RAISE EXCEPTION 'An active subscription is required'; END IF;
  IF limit_value IS NULL THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME='agents' THEN SELECT count(*) INTO used FROM public.agents WHERE org_id=NEW.org_id AND status<>'archived';
  ELSE SELECT count(*) INTO used FROM public.mcp_servers WHERE org_id=NEW.org_id AND status<>'archived'; END IF;
  IF used>=limit_value THEN RAISE EXCEPTION 'Plan resource limit reached'; END IF;
  RETURN NEW;
END; $$;

CREATE OR REPLACE FUNCTION public.nexora_mcp_server_archive_is_final()
RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
  IF OLD.status='archived' AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'Archived MCP servers cannot be reactivated' USING errcode='42501';
  END IF;
  RETURN NEW;
END; $$;

DROP TRIGGER IF EXISTS mcp_servers_archive_final ON public.mcp_servers;
CREATE TRIGGER mcp_servers_archive_final BEFORE UPDATE OF status ON public.mcp_servers
  FOR EACH ROW EXECUTE FUNCTION public.nexora_mcp_server_archive_is_final();

REVOKE ALL ON FUNCTION public.nexora_enforce_plan_resource_limit() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.nexora_mcp_server_archive_is_final() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.nexora_enforce_plan_resource_limit() TO service_role;
GRANT EXECUTE ON FUNCTION public.nexora_mcp_server_archive_is_final() TO service_role;
