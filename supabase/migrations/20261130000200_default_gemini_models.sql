-- Default executable Gemini models for every organization.
--
-- LIVE APPLY: the repository owner will apply this migration to the live
-- Nexora Guard database (pivwdmtcfzanrcbpkdqn) themselves. This change does
-- not apply it.
--
-- Problem (signed-in UI audit, 2026-11-30): a brand-new organization had no
-- executable model. The bootstrap catalog (src/lib/nexora/catalog.ts) seeded
-- only OpenAI models (the Worker has no OpenAI key) plus
-- google/gemini-2.5-flash as DRAFT, which is retired upstream (live 404 on
-- 2026-11-29). The Playground model list was empty.
--
-- The owner's organization runs with two Google models registered by hand on
-- 2026-11-29 and verified live (ledger: live_governed_gemini_allow_and_block):
--   google/gemini-flash-lite-latest  "Gemini Flash-Lite (latest)"  standard
--     1,000,000 context, $0.000100 in / $0.000400 out per 1k tokens, active
--   google/gemini-flash-latest       "Gemini Flash (latest)"       standard
--     1,000,000 context, $0.000300 in / $0.002500 out per 1k tokens, active
-- This migration registers exactly those rows, with those values.
--
-- What it changes:
--   1. private.nexora_seed_default_models(p_org, p_provider): inserts the two
--      rows above for one Google provider row of one organization.
--      ON CONFLICT (org_id, model_key) DO NOTHING: a row that already exists
--      (including one an administrator suspended or re-priced) is never
--      changed. The models are inserted 'active' only when the provider row
--      is 'active'; otherwise they are inserted as 'draft'.
--   2. AFTER INSERT trigger nexora_seed_default_models on public.providers,
--      only for vendor = 'google'. New organizations (ensureWorkspace inserts
--      the Google provider row) therefore get both models, with no Worker
--      redeploy needed.
--   3. Backfill: the same insert for every existing Google provider row, so
--      existing organizations that lack the models get them. Idempotent.
--   4. Relabels google/gemini-2.5-flash rows that are still 'draft' with the
--      old seed label "Gemini 2.5 Flash (not configured)" to
--      "Gemini 2.5 Flash (retired)". Status stays 'draft'.
--
-- Governance is unchanged. Registry status is necessary but not sufficient:
-- the gateway (src/lib/nexora/pipeline.ts) still refuses a model unless the
-- model AND its provider are 'active' AND the Worker holds a Google key
-- (providerReadiness = CONFIGURED) at dispatch time, before any reservation
-- or provider call. No OpenAI or Anthropic model is activated here; those
-- vendors have no key on the Worker. Policies, budgets and approvals apply
-- to these models exactly as to any other.
--
-- Forward-only and idempotent; the migration applier provides the
-- surrounding transaction.

CREATE SCHEMA IF NOT EXISTS private;

CREATE OR REPLACE FUNCTION private.nexora_seed_default_models(p_org uuid, p_provider uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_status public.lifecycle_status;
BEGIN
  SELECT CASE WHEN p.status = 'active' THEN 'active' ELSE 'draft' END::public.lifecycle_status
    INTO v_status
    FROM public.providers p
   WHERE p.id = p_provider
     AND p.org_id = p_org
     AND p.vendor = 'google';
  IF NOT FOUND THEN
    RETURN;
  END IF;

  INSERT INTO public.models (
    org_id, provider_id, model_key, display_name, context_window,
    input_cost_per_1k, output_cost_per_1k, classification, status
  )
  VALUES
    (p_org, p_provider, 'google/gemini-flash-lite-latest', 'Gemini Flash-Lite (latest)',
     1000000, 0.000100, 0.000400, 'standard', v_status),
    (p_org, p_provider, 'google/gemini-flash-latest', 'Gemini Flash (latest)',
     1000000, 0.000300, 0.002500, 'standard', v_status)
  ON CONFLICT (org_id, model_key) DO NOTHING;
END;
$$;

REVOKE ALL ON FUNCTION private.nexora_seed_default_models(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.nexora_seed_default_models(uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION private.nexora_seed_default_models_trigger()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM private.nexora_seed_default_models(NEW.org_id, NEW.id);
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION private.nexora_seed_default_models_trigger()
  FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS nexora_seed_default_models ON public.providers;
CREATE TRIGGER nexora_seed_default_models
  AFTER INSERT ON public.providers
  FOR EACH ROW
  WHEN (NEW.vendor = 'google')
  EXECUTE FUNCTION private.nexora_seed_default_models_trigger();

-- Backfill existing organizations.
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT id, org_id FROM public.providers WHERE vendor = 'google' ORDER BY created_at, id LOOP
    PERFORM private.nexora_seed_default_models(r.org_id, r.id);
  END LOOP;
END;
$$;

UPDATE public.models
   SET display_name = 'Gemini 2.5 Flash (retired)'
 WHERE model_key = 'google/gemini-2.5-flash'
   AND status = 'draft'
   AND display_name = 'Gemini 2.5 Flash (not configured)';
