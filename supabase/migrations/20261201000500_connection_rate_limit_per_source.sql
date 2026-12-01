-- Per-source rate limit for anonymous agent connection starts.
--
-- LIVE APPLY: pending; applied by the session owner via the Supabase connector.
--
-- Problem (security audit 2026-12-01, finding F8): /api/agent/connect is
-- anonymous and nexora_start_connection had one global counter (100 starts
-- per minute), so one client could block agent onboarding for everyone.
--
-- What it changes:
--   1. agent_connections.source_hash (text, nullable): a salted HMAC of the
--      caller's CF-Connecting-IP computed in the Worker
--      (src/lib/nexora/connections.server.ts). The key is a server secret and
--      the input includes the UTC date, so the value cannot be reversed to an
--      IP or linked across days. Raw IPs are never sent to or stored in the
--      database. Rows are short-lived: nexora_start_connection already
--      deletes connections one day after they expire. Existing rows keep
--      NULL. Indexed with created_at for the per-minute count.
--   2. public.nexora_start_connection(hash, code, name, scopes, source_hash):
--      at most 10 starts per source per minute and at most 300 starts per
--      minute globally, both under the existing advisory lock. Validation is
--      unchanged. The /api/agent/connect route always passes a source hash (a
--      constant hash when the request has no CF-Connecting-IP), so anonymous
--      traffic is always subject to the per-source limit.
--   3. The existing 4-argument nexora_start_connection (service role only,
--      no longer called by the application) becomes a wrapper for the
--      5-argument function with no source, i.e. the global ceiling only.
--
-- Forward-only and idempotent; the migration applier provides the
-- surrounding transaction.

ALTER TABLE public.agent_connections ADD COLUMN IF NOT EXISTS source_hash text
  CHECK (source_hash IS NULL OR source_hash ~ '^[a-f0-9]{64}$');
CREATE INDEX IF NOT EXISTS agent_connections_source_rate
  ON public.agent_connections(source_hash, created_at);
CREATE INDEX IF NOT EXISTS agent_connections_created_at
  ON public.agent_connections(created_at);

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
    OR length(p_name) NOT BETWEEN 1 AND 80 OR cardinality(p_scopes) NOT BETWEEN 1 AND 6
    OR NOT p_scopes <@ ARRAY['requests:read','findings:read','policies:read','model:invoke','findings:resolve','audit:export'] THEN RAISE EXCEPTION 'Invalid connection'; END IF;
  DELETE FROM public.agent_connections WHERE expires_at<now()-interval '1 day';
  INSERT INTO public.agent_connections(device_hash,user_code,client_name,scopes,source_hash)
    VALUES(p_hash,p_code,p_name,p_scopes,p_source);
END; $$;

REVOKE ALL ON FUNCTION public.nexora_start_connection(text,text,text,text[],text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.nexora_start_connection(text,text,text,text[],text) TO service_role;

CREATE OR REPLACE FUNCTION public.nexora_start_connection(p_hash text,p_code text,p_name text,p_scopes text[])
RETURNS void LANGUAGE sql SET search_path='' AS $$
  SELECT public.nexora_start_connection(p_hash,p_code,p_name,p_scopes,NULL::text);
$$;

REVOKE ALL ON FUNCTION public.nexora_start_connection(text,text,text,text[]) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.nexora_start_connection(text,text,text,text[]) TO service_role;
