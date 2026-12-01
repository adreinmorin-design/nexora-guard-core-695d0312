-- Platform-owned model catalogue, platform prices and a trial spend ceiling.
--
-- LIVE APPLY: pending; applied by the session owner via the Supabase connector.
--
-- Problem (security audit 2026-12-01, finding F1): org administrators could
-- insert or edit public.models rows through PostgREST with any model_key and
-- any price, attach them to any provider row, and run that upstream model on
-- the platform's provider keys at a self-chosen price.
--
-- What it changes:
--   1. public.platform_models: the allowlist of executable model keys with
--      authoritative prices (USD per 1k tokens). Only service_role writes it;
--      authenticated may read it. The vendor is the model_key prefix (CHECK);
--      an OpenAI-compatible vendor (NEXORA_<VENDOR>_API_KEY) executes only
--      once the platform adds its model keys here.
--      Seeded with the current catalogue: the two Gemini models registered by
--      20261130000200, the three OpenAI models in src/lib/nexora/catalog.ts,
--      anthropic/claude-haiku-5-5 (Anthropic list price $0.10/$0.50 per 1M
--      tokens) and google/gemini-2.5-flash as 'retired' (never executable).
--      ON CONFLICT DO NOTHING: a re-run never changes platform prices.
--   2. public.models is no longer writable by authenticated (INSERT, UPDATE,
--      DELETE revoked; the "govern models" write policy is dropped). Org
--      models stay an org-level enable/disable and classification layer;
--      status changes go through the server function (service role), which
--      refuses to activate a model that is not in the active platform
--      catalogue. Existing org rows are NOT modified: the gateway ignores
--      their price columns and charges platform prices at dispatch.
--   3. billing_plans.trial_monthly_spend_cap_usd: a platform per-org monthly
--      USD ceiling that applies while a subscription is 'trialing'
--      (solo 10, team 25, enterprise 25). Mirrored in src/lib/nexora/plans.ts.
--   4. nexora_reserve: unchanged except that a trialing org is refused when
--      month-to-date spend + every unsettled hold + this request would exceed
--      the plan's trial ceiling. Checked under the same per-org advisory lock
--      as quota and budgets, so concurrent calls cannot race past it.
--
-- Dispatch-time enforcement (src/lib/nexora/pipeline.ts, gateway.server.ts):
-- a model whose key is not in the active platform catalogue, or whose key
-- vendor differs from its provider row's vendor, is BLOCKed before any
-- reservation or provider call, and cost/reservation use platform prices.
--
-- Data backfill: none. No existing organization row is changed; the owner
-- org's gemini-flash-lite-latest, gemini-flash-latest, claude-haiku-5-5 and
-- OpenAI rows keep working because their keys and vendors are catalogued;
-- its retired gemini-2.5-flash row stays non-executable.
--
-- Forward-only and idempotent; the migration applier provides the
-- surrounding transaction.

CREATE TABLE IF NOT EXISTS public.platform_models (
  model_key text PRIMARY KEY CHECK (model_key ~ '^[a-z0-9-]+/[A-Za-z0-9._-]+$'),
  vendor text NOT NULL CHECK (vendor ~ '^[a-z0-9][a-z0-9-]*$'),
  display_name text NOT NULL,
  context_window integer CHECK (context_window IS NULL OR context_window > 0),
  input_cost_per_1k numeric(12,8) NOT NULL CHECK (input_cost_per_1k > 0),
  output_cost_per_1k numeric(12,8) NOT NULL CHECK (output_cost_per_1k > 0),
  classification text NOT NULL DEFAULT 'standard',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT platform_models_vendor_prefix CHECK (split_part(model_key, '/', 1) = vendor)
);

ALTER TABLE public.platform_models ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.platform_models FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.platform_models TO authenticated;
GRANT ALL ON public.platform_models TO service_role;
DROP POLICY IF EXISTS "platform catalogue is readable" ON public.platform_models;
CREATE POLICY "platform catalogue is readable" ON public.platform_models
  FOR SELECT TO authenticated USING (true);

INSERT INTO public.platform_models
  (model_key, vendor, display_name, context_window, input_cost_per_1k, output_cost_per_1k, classification, status)
VALUES
  ('google/gemini-flash-lite-latest', 'google', 'Gemini Flash-Lite (latest)', 1000000, 0.000100, 0.000400, 'standard', 'active'),
  ('google/gemini-flash-latest', 'google', 'Gemini Flash (latest)', 1000000, 0.000300, 0.002500, 'standard', 'active'),
  ('openai/gpt-4.1-mini', 'openai', 'GPT-4.1 Mini', 1047576, 0.000400, 0.001600, 'standard', 'active'),
  ('openai/gpt-4o-mini', 'openai', 'GPT-4o Mini', 128000, 0.000150, 0.000600, 'economy', 'active'),
  ('openai/gpt-4.1', 'openai', 'GPT-4.1', 1047576, 0.002000, 0.008000, 'frontier', 'active'),
  ('anthropic/claude-haiku-5-5', 'anthropic', 'Claude Haiku 5.5', 1000000, 0.000100, 0.000500, 'standard', 'active'),
  ('google/gemini-2.5-flash', 'google', 'Gemini 2.5 Flash (retired)', 1000000, 0.000300, 0.002500, 'standard', 'retired')
ON CONFLICT (model_key) DO NOTHING;

-- Org model rows: service-role writes only.
REVOKE INSERT, UPDATE, DELETE ON public.models FROM authenticated, anon;
DROP POLICY IF EXISTS "govern models" ON public.models;

-- Trial spend ceiling, per plan.
ALTER TABLE public.billing_plans
  ADD COLUMN IF NOT EXISTS trial_monthly_spend_cap_usd numeric(12,2)
  CHECK (trial_monthly_spend_cap_usd IS NULL OR trial_monthly_spend_cap_usd >= 0);
UPDATE public.billing_plans SET trial_monthly_spend_cap_usd = 10
  WHERE plan_key = 'solo' AND trial_monthly_spend_cap_usd IS NULL;
UPDATE public.billing_plans SET trial_monthly_spend_cap_usd = 25
  WHERE plan_key IN ('team', 'enterprise') AND trial_monthly_spend_cap_usd IS NULL;

CREATE OR REPLACE FUNCTION public.nexora_reserve(p_org uuid, p_key text, p_cost numeric)
RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE b record; spent numeric; held numeric; cutoff timestamptz;
  max_requests integer; used_requests bigint; sub_status text; trial_cap numeric;
BEGIN
  IF p_cost IS NULL OR p_cost <= 0 OR p_cost::text IN ('NaN','Infinity','-Infinity')
    OR p_key IS NULL OR length(p_key) = 0 THEN RAISE EXCEPTION 'Invalid admission request'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_org::text, 0));
  IF EXISTS (SELECT 1 FROM public.gateway_reservations WHERE org_id=p_org AND idempotency_key=p_key)
    OR EXISTS (SELECT 1 FROM public.requests WHERE org_id=p_org AND idempotency_key=p_key) THEN
    RETURN jsonb_build_object('admitted',false,'reason','Duplicate or in-flight request.');
  END IF;
  SELECT p.monthly_request_limit, s.status, p.trial_monthly_spend_cap_usd
    INTO max_requests, sub_status, trial_cap
    FROM public.billing_subscriptions s JOIN public.billing_plans p ON p.plan_key=s.plan_key
    WHERE s.org_id=p_org AND (s.status='active' OR (s.status='trialing' AND s.trial_ends_at>now()));
  IF NOT FOUND THEN RETURN jsonb_build_object('admitted',false,'reason','An active subscription is required.'); END IF;
  IF max_requests IS NOT NULL THEN
    cutoff := date_trunc('month',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
    SELECT
      (SELECT count(*) FROM public.requests r WHERE r.org_id=p_org AND r.created_at>=cutoff)
      +
      (SELECT count(*) FROM public.gateway_reservations g WHERE g.org_id=p_org AND g.created_at>=cutoff
        AND NOT EXISTS (SELECT 1 FROM public.requests r WHERE r.org_id=g.org_id AND r.idempotency_key=g.idempotency_key))
      INTO used_requests;
    IF used_requests>=max_requests THEN
      RETURN jsonb_build_object('admitted',false,'reason','Monthly plan request limit reached.');
    END IF;
  END IF;
  IF sub_status='trialing' THEN
    -- A trial without a configured ceiling fails closed.
    IF trial_cap IS NULL THEN
      RETURN jsonb_build_object('admitted',false,'reason','Trial spend ceiling reached.');
    END IF;
    cutoff := date_trunc('month',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
    SELECT coalesce(sum(cost_usd),0) INTO spent FROM public.requests WHERE org_id=p_org AND created_at>=cutoff;
    SELECT coalesce(sum(reserved_usd),0) INTO held FROM public.gateway_reservations WHERE org_id=p_org AND NOT settled;
    IF spent+held+p_cost>trial_cap THEN
      RETURN jsonb_build_object('admitted',false,'reason','Trial spend ceiling reached.');
    END IF;
  END IF;
  FOR b IN SELECT * FROM public.budgets WHERE org_id=p_org AND status='active' LOOP
    IF b.scope<>'organization' OR b.period NOT IN ('daily','weekly','monthly','yearly')
      OR b.limit_usd IS NULL OR b.limit_usd<0 THEN
      RETURN jsonb_build_object('admitted',false,'reason','Unsupported or invalid budget configuration.');
    END IF;
    cutoff := date_trunc(CASE b.period WHEN 'daily' THEN 'day' WHEN 'weekly' THEN 'week'
      WHEN 'yearly' THEN 'year' ELSE 'month' END,now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
    SELECT coalesce(sum(cost_usd),0) INTO spent FROM public.requests WHERE org_id=p_org AND created_at>=cutoff;
    SELECT coalesce(sum(reserved_usd),0) INTO held FROM public.gateway_reservations WHERE org_id=p_org AND NOT settled;
    IF spent+held+p_cost>b.limit_usd THEN
      RETURN jsonb_build_object('admitted',false,'reason','Budget has insufficient unreserved funds.');
    END IF;
  END LOOP;
  INSERT INTO public.gateway_reservations(org_id,idempotency_key,reserved_usd) VALUES(p_org,p_key,p_cost);
  RETURN jsonb_build_object('admitted',true,'reason','Reserved');
END; $$;

REVOKE ALL ON FUNCTION public.nexora_reserve(uuid,text,numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.nexora_reserve(uuid,text,numeric) TO service_role;
