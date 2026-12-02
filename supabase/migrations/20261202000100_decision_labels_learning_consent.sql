-- Decision labels and per-organization learning consent (roadmap P1 item 7).
--
-- LIVE APPLY: pending; applied by the session owner via the Supabase connector.
--
-- 1. public.org_learning_consent: whether an organization shares anonymized label
--    aggregates. Default is no row (= not sharing). Members read; writes only through
--    nexora_set_learning_consent (org_admin), executable by service_role.
-- 2. public.decision_labels: an administrator's verdict on a governed decision.
--    Enum label and reason only, no free text. Append-only (the existing
--    private.nexora_reject_audit_mutation trigger). Inserts only through
--    nexora_label_decision (org_admin, governance_admin, security_admin), which checks
--    that the request, execution and governance event all belong to the organization.
-- 3. public.learning_aggregate: materialized view over consenting, non-revoked
--    organizations only. No org_id, no ids, no previews; a group is published only
--    when at least 5 distinct organizations contributed. Refreshed by service_role.
--
-- Forward-only and idempotent; reads or changes no existing rows.

DO $$ BEGIN
  CREATE TYPE public.decision_label AS ENUM
    ('approved', 'rejected', 'false_positive', 'confirmed_incident', 'confirmed_benign');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE public.decision_label_reason AS ENUM
    ('policy_too_strict', 'policy_too_loose', 'test_traffic', 'data_was_synthetic', 'other');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS public.org_learning_consent (
  org_id uuid PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE,
  share_anonymized boolean NOT NULL DEFAULT false,
  consented_by uuid,
  consented_at timestamptz,
  revoked_at timestamptz
);

CREATE TABLE IF NOT EXISTS public.decision_labels (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  request_id uuid NOT NULL REFERENCES public.requests(id) ON DELETE CASCADE,
  execution_id uuid,
  governance_event_hash text CHECK (governance_event_hash ~ '^[0-9a-f]{64}$'),
  label public.decision_label NOT NULL,
  reason public.decision_label_reason NOT NULL,
  labeled_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS decision_labels_org_request_idx
  ON public.decision_labels (org_id, request_id, created_at DESC);

ALTER TABLE public.org_learning_consent ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.decision_labels ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.org_learning_consent FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.decision_labels FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.org_learning_consent TO service_role;
GRANT SELECT, INSERT ON public.decision_labels TO service_role;
GRANT SELECT ON public.org_learning_consent TO authenticated;
GRANT SELECT ON public.decision_labels TO authenticated;

DROP POLICY IF EXISTS "members read learning consent" ON public.org_learning_consent;
CREATE POLICY "members read learning consent" ON public.org_learning_consent
  FOR SELECT TO authenticated USING (private.is_org_member(org_id));
DROP POLICY IF EXISTS "members read decision labels" ON public.decision_labels;
CREATE POLICY "members read decision labels" ON public.decision_labels
  FOR SELECT TO authenticated USING (private.is_org_member(org_id));

DROP TRIGGER IF EXISTS decision_labels_immutable ON public.decision_labels;
CREATE TRIGGER decision_labels_immutable
  BEFORE UPDATE OR DELETE ON public.decision_labels
  FOR EACH ROW EXECUTE FUNCTION private.nexora_reject_audit_mutation();

CREATE OR REPLACE FUNCTION public.nexora_label_decision(
  p_org uuid, p_actor uuid, p_request uuid, p_execution uuid, p_event_hash text,
  p_label public.decision_label, p_reason public.decision_label_reason
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE lid uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.org_members WHERE org_id = p_org AND user_id = p_actor
      AND role IN ('org_admin', 'governance_admin', 'security_admin')) THEN
    RAISE EXCEPTION 'Forbidden' USING errcode = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.requests WHERE id = p_request AND org_id = p_org) THEN
    RAISE EXCEPTION 'Request not found' USING errcode = 'P0002';
  END IF;
  IF p_execution IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.governed_executions
      WHERE id = p_execution AND org_id = p_org) THEN
    RAISE EXCEPTION 'Execution not found' USING errcode = 'P0002';
  END IF;
  IF p_event_hash IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.governance_audit_events
      WHERE event_hash = p_event_hash AND org_id = p_org) THEN
    RAISE EXCEPTION 'Governance event not found' USING errcode = 'P0002';
  END IF;
  INSERT INTO public.decision_labels(org_id, request_id, execution_id, governance_event_hash,
    label, reason, labeled_by)
  VALUES (p_org, p_request, p_execution, p_event_hash, p_label, p_reason, p_actor)
  RETURNING id INTO lid;
  RETURN lid;
END $$;

CREATE OR REPLACE FUNCTION public.nexora_set_learning_consent(
  p_org uuid, p_actor uuid, p_share boolean
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.org_members WHERE org_id = p_org AND user_id = p_actor
      AND role = 'org_admin') THEN
    RAISE EXCEPTION 'Forbidden' USING errcode = '42501';
  END IF;
  INSERT INTO public.org_learning_consent AS c(org_id, share_anonymized, consented_by,
    consented_at, revoked_at)
  VALUES (p_org, p_share, p_actor, CASE WHEN p_share THEN now() END,
    CASE WHEN p_share THEN NULL ELSE now() END)
  ON CONFLICT (org_id) DO UPDATE SET
    share_anonymized = p_share,
    consented_by = p_actor,
    consented_at = CASE WHEN p_share THEN now() ELSE c.consented_at END,
    revoked_at = CASE WHEN p_share THEN NULL ELSE now() END;
END $$;

DROP MATERIALIZED VIEW IF EXISTS public.learning_aggregate;
CREATE MATERIALIZED VIEW public.learning_aggregate AS
  SELECT l.label, l.reason, r.decision,
         count(*)::bigint AS labels,
         count(DISTINCT l.org_id)::bigint AS organizations
  FROM public.decision_labels l
  JOIN public.org_learning_consent c
    ON c.org_id = l.org_id AND c.share_anonymized AND c.revoked_at IS NULL
  JOIN public.requests r ON r.id = l.request_id AND r.org_id = l.org_id
  GROUP BY l.label, l.reason, r.decision
  HAVING count(DISTINCT l.org_id) >= 5
WITH NO DATA;

REVOKE ALL ON public.learning_aggregate FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.learning_aggregate TO service_role;

CREATE OR REPLACE FUNCTION public.nexora_refresh_learning_aggregate() RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  REFRESH MATERIALIZED VIEW public.learning_aggregate;
$$;

REVOKE ALL ON FUNCTION public.nexora_label_decision(uuid, uuid, uuid, uuid, text,
  public.decision_label, public.decision_label_reason) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.nexora_set_learning_consent(uuid, uuid, boolean)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.nexora_refresh_learning_aggregate() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.nexora_label_decision(uuid, uuid, uuid, uuid, text,
  public.decision_label, public.decision_label_reason) TO service_role;
GRANT EXECUTE ON FUNCTION public.nexora_set_learning_consent(uuid, uuid, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION public.nexora_refresh_learning_aggregate() TO service_role;
