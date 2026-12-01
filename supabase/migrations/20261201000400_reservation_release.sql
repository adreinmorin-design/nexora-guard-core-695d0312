-- Release a budget reservation when the provider was never contacted.
--
-- LIVE APPLY: pending; applied by the session owner via the Supabase connector.
--
-- Problem (security audit 2026-12-01, finding F7): a REDACT decision could
-- grow a prompt past the adapter's 20,000-character limit; the adapter
-- refused before any network request, but the pipeline recorded
-- provider_error and kept the reservation forever (nexora_settle refuses
-- provider_error rows by design, because an ambiguous upstream failure may
-- have been billed). Repeating it burned the organization's budget.
--
-- The pipeline now checks the outbound (post-redaction) prompt length before
-- reserving, and calls this function only when it can prove no provider
-- request was made (the adapter refused before fetch, or dispatch stopped
-- before the executor ran). Ambiguous failures keep their reservation.
--
-- What it changes (no table or data changes):
--   public.nexora_release_reservation(org, key): service-role only. Under the
--   same per-org advisory lock as nexora_reserve, marks the reservation
--   settled with reserved_usd = 0. The row is kept, so the idempotency key
--   still cannot be replayed. Refused when the persisted request for that
--   key recorded any cost. Idempotent: an already settled hold is unchanged.
--
-- Forward-only and idempotent; the migration applier provides the
-- surrounding transaction.

CREATE OR REPLACE FUNCTION public.nexora_release_reservation(p_org uuid, p_key text)
RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF p_org IS NULL OR p_key IS NULL OR length(p_key) = 0 THEN
    RAISE EXCEPTION 'Invalid release request';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_org::text, 0));
  IF EXISTS (SELECT 1 FROM public.requests WHERE org_id=p_org AND idempotency_key=p_key
    AND coalesce(cost_usd,0) > 0) THEN
    RAISE EXCEPTION 'A request with recorded cost cannot be released';
  END IF;
  UPDATE public.gateway_reservations SET settled=true, reserved_usd=0
    WHERE org_id=p_org AND idempotency_key=p_key AND NOT settled;
END;
$$;

REVOKE ALL ON FUNCTION public.nexora_release_reservation(uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.nexora_release_reservation(uuid,text) TO service_role;
