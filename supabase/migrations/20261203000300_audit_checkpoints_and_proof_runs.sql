-- Signed audit checkpoints, stronger "never edited once logged" guarantees, and scheduled
-- proof results for the public status page.
--
-- LIVE APPLY: pending; applied by the session owner via the Supabase connector.
-- The Worker also needs NEXORA_CHECKPOINT_SIGNING_KEY (Ed25519, PKCS8 base64) and
-- a GitHub identity token from this repository's workflows before checkpoints can be signed or proof runs recorded.
--
-- 1. Evidence immutability. execution_events joins audit_events, governance_audit_events,
--    intent_lineage_events and decision_labels as an append-only table (row UPDATE/DELETE
--    refused), and every evidence table also refuses TRUNCATE, even if grants change later.
-- 2. public.audit_checkpoints: per-organization, append-only, signed commitments to the
--    governance chain head. The signature is made by the Worker with a key that is never
--    in the database, so rewriting or replacing the chain, or the head row, is detectable
--    by anyone holding the public key. The database checks what it can: the event exists
--    at that position with that hash, the chain is linked up to it, and the checkpoint
--    links to the previous one.
-- 3. public.proof_runs: platform-level (no tenant data) results of the scheduled live
--    proofs, shown on the public status page. Append-only, service role only.
-- 4. nexora_revoke_connection archives the agent (it was suspended): a revoked connection
--    has no credential and can never be reactivated, so it must not use a plan slot.
--
-- Forward-only and idempotent; reads or changes no existing rows (4 changes future revokes).

-- 1. Immutability ------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.nexora_reject_audit_truncate()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'audit evidence tables cannot be truncated' USING errcode = '42501';
END; $$;
REVOKE ALL ON FUNCTION private.nexora_reject_audit_truncate() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS execution_events_immutable ON public.execution_events;
CREATE TRIGGER execution_events_immutable
  BEFORE UPDATE OR DELETE ON public.execution_events
  FOR EACH ROW EXECUTE FUNCTION private.nexora_reject_audit_mutation();
REVOKE UPDATE, DELETE, TRUNCATE ON public.execution_events FROM anon, authenticated, service_role;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['audit_events', 'governance_audit_events', 'intent_lineage_events',
    'decision_labels', 'execution_events'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', t || '_no_truncate', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON public.%I FOR EACH STATEMENT '
      || 'EXECUTE FUNCTION private.nexora_reject_audit_truncate()', t || '_no_truncate', t);
  END LOOP;
END $$;

-- 2. Signed checkpoints ------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.audit_checkpoints (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  chain_position bigint NOT NULL CHECK (chain_position > 0),
  event_hash text NOT NULL CHECK (event_hash ~ '^[a-f0-9]{64}$'),
  previous_checkpoint_hash text CHECK (previous_checkpoint_hash ~ '^[a-f0-9]{64}$'),
  checkpoint_hash text NOT NULL CHECK (checkpoint_hash ~ '^[a-f0-9]{64}$'),
  key_id text NOT NULL CHECK (key_id ~ '^[a-f0-9]{16}$'),
  signature text NOT NULL CHECK (signature ~ '^[A-Za-z0-9+/]+=*$' AND length(signature) BETWEEN 80 AND 100),
  signed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, chain_position),
  UNIQUE (org_id, checkpoint_hash)
);
ALTER TABLE public.audit_checkpoints ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.audit_checkpoints FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.audit_checkpoints TO authenticated;
GRANT SELECT, INSERT ON public.audit_checkpoints TO service_role;
DROP POLICY IF EXISTS "members read audit checkpoints" ON public.audit_checkpoints;
CREATE POLICY "members read audit checkpoints" ON public.audit_checkpoints
  FOR SELECT TO authenticated USING (private.is_org_member(org_id));
DROP TRIGGER IF EXISTS audit_checkpoints_immutable ON public.audit_checkpoints;
CREATE TRIGGER audit_checkpoints_immutable
  BEFORE UPDATE OR DELETE ON public.audit_checkpoints
  FOR EACH ROW EXECUTE FUNCTION private.nexora_reject_audit_mutation();
DROP TRIGGER IF EXISTS audit_checkpoints_no_truncate ON public.audit_checkpoints;
CREATE TRIGGER audit_checkpoints_no_truncate
  BEFORE TRUNCATE ON public.audit_checkpoints
  FOR EACH STATEMENT EXECUTE FUNCTION private.nexora_reject_audit_truncate();

-- Organizations whose chain has grown since their last checkpoint. head_matches is false
-- when the head row disagrees with the event stored at that position (tampering): the
-- Worker must not sign those.
CREATE OR REPLACE FUNCTION public.nexora_checkpoint_candidates(p_limit integer DEFAULT 200)
RETURNS TABLE (org_id uuid, chain_position bigint, event_hash text,
  previous_checkpoint_hash text, head_matches boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT h.org_id, h.chain_position, h.event_hash,
         (SELECT c.checkpoint_hash FROM public.audit_checkpoints c WHERE c.org_id = h.org_id
            ORDER BY c.chain_position DESC LIMIT 1),
         EXISTS (SELECT 1 FROM public.governance_audit_events e WHERE e.org_id = h.org_id
            AND e.chain_position = h.chain_position AND e.event_hash = h.event_hash)
  FROM public.governance_audit_heads h
  WHERE h.chain_position > 0
    AND h.chain_position > COALESCE((SELECT max(c.chain_position) FROM public.audit_checkpoints c
          WHERE c.org_id = h.org_id), 0)
  ORDER BY h.updated_at
  LIMIT greatest(least(p_limit, 500), 1);
$$;

CREATE OR REPLACE FUNCTION public.nexora_record_checkpoint(
  p_org uuid, p_position bigint, p_event_hash text, p_previous_hash text,
  p_checkpoint_hash text, p_key_id text, p_signature text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE last_position bigint; last_hash text; breaks bigint; cid uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.governance_audit_events
      WHERE org_id = p_org AND chain_position = p_position AND event_hash = p_event_hash) THEN
    RAISE EXCEPTION 'Checkpoint does not match the governance chain' USING errcode = 'P0002';
  END IF;
  SELECT chain_position, checkpoint_hash INTO last_position, last_hash
    FROM public.audit_checkpoints WHERE org_id = p_org ORDER BY chain_position DESC LIMIT 1;
  IF last_position IS NOT NULL AND p_position <= last_position THEN
    RAISE EXCEPTION 'Checkpoint is not newer than the last one';
  END IF;
  IF p_previous_hash IS DISTINCT FROM last_hash THEN
    RAISE EXCEPTION 'Checkpoint does not link to the previous checkpoint';
  END IF;
  -- Every event between the last checkpoint and this one must link to its predecessor.
  SELECT count(*) INTO breaks FROM (
    SELECT e.chain_position, e.previous_event_hash,
           lag(e.event_hash) OVER (ORDER BY e.chain_position) AS prior
    FROM public.governance_audit_events e
    WHERE e.org_id = p_org AND e.chain_position BETWEEN COALESCE(last_position, 1) AND p_position
  ) t WHERE t.chain_position > COALESCE(last_position, 1)
        AND t.previous_event_hash IS DISTINCT FROM t.prior;
  IF breaks > 0 THEN RAISE EXCEPTION 'Governance chain is broken' USING errcode = 'XX001'; END IF;
  INSERT INTO public.audit_checkpoints (org_id, chain_position, event_hash,
    previous_checkpoint_hash, checkpoint_hash, key_id, signature)
  VALUES (p_org, p_position, p_event_hash, p_previous_hash, p_checkpoint_hash, p_key_id, p_signature)
  RETURNING id INTO cid;
  RETURN cid;
END $$;

-- 3. Scheduled proof results -------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.proof_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  proof text NOT NULL CHECK (proof IN ('agent', 'mcp', 'openai_export')),
  run_id text NOT NULL CHECK (run_id ~ '^[0-9]{6,20}$'),
  conclusion text NOT NULL CHECK (conclusion IN ('success', 'failure')),
  trigger text NOT NULL CHECK (trigger IN ('schedule', 'manual')),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (proof, run_id)
);
ALTER TABLE public.proof_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.proof_runs FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.proof_runs TO service_role;
DROP TRIGGER IF EXISTS proof_runs_immutable ON public.proof_runs;
CREATE TRIGGER proof_runs_immutable
  BEFORE UPDATE OR DELETE ON public.proof_runs
  FOR EACH ROW EXECUTE FUNCTION private.nexora_reject_audit_mutation();
DROP TRIGGER IF EXISTS proof_runs_no_truncate ON public.proof_runs;
CREATE TRIGGER proof_runs_no_truncate
  BEFORE TRUNCATE ON public.proof_runs
  FOR EACH STATEMENT EXECUTE FUNCTION private.nexora_reject_audit_truncate();

-- 4. A revoked connection is terminal ----------------------------------------------------

CREATE OR REPLACE FUNCTION public.nexora_revoke_connection(p_org uuid,p_agent uuid,p_actor uuid)
RETURNS void LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.org_members m JOIN public.agents a ON a.org_id=m.org_id
    WHERE m.org_id=p_org AND a.id=p_agent AND m.user_id=p_actor AND (a.owner_id=p_actor OR m.role IN ('platform_admin','org_admin','security_admin','agent_admin'))) THEN RAISE EXCEPTION 'Forbidden'; END IF;
  UPDATE public.agents SET status='archived',token_hash=NULL,token_prefix=NULL,credential_expires_at=NULL WHERE org_id=p_org AND id=p_agent;
  UPDATE public.agent_connections SET status='denied' WHERE org_id=p_org AND agent_id=p_agent AND status IN ('approved','pending');
  INSERT INTO public.audit_events(org_id,actor_id,action,resource,resource_id,result) VALUES(p_org,p_actor,'agent.disconnected','agent',p_agent::text,'revoked');
END; $$;

-- Grants ---------------------------------------------------------------------------------

REVOKE ALL ON FUNCTION public.nexora_checkpoint_candidates(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.nexora_record_checkpoint(uuid, bigint, text, text, text, text, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.nexora_revoke_connection(uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.nexora_checkpoint_candidates(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.nexora_record_checkpoint(uuid, bigint, text, text, text, text, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.nexora_revoke_connection(uuid, uuid, uuid) TO service_role;
