-- Tenant-scoped exact-data-match (EDM) fingerprints for DLP.
--
-- LIVE APPLY: pending; applied by the session owner via the Supabase connector.
--
-- Context (security audit 2026-12-01, finding F2, P1 item): pattern DLP
-- cannot know an organization's own sensitive values (project code names,
-- account or customer identifiers). Organizations can now register such
-- values; the gateway blocks any prompt or response that contains one.
--
-- What it changes (schema only; no existing rows are read or modified):
--   1. public.org_fingerprint_salts: one secret salt per organization,
--      created on first registration by the server. Service role only.
--   2. public.sensitive_value_fingerprints: HMAC-SHA256(org salt, canonical
--      value) per registered value plus an operator label. The value itself
--      is never stored. Writes are service role only (the registration server
--      function checks the governance role and writes an audit event).
--      Members of the organization may read id, label and created_at
--      (column grant + RLS); the fingerprint column is not readable by
--      authenticated users, and the salt table not at all.
--
-- Forward-only and idempotent; the migration applier provides the
-- surrounding transaction.

CREATE TABLE IF NOT EXISTS public.org_fingerprint_salts (
  org_id uuid PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE,
  salt text NOT NULL
    DEFAULT replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')
    CHECK (salt ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.sensitive_value_fingerprints (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 120),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, fingerprint)
);

ALTER TABLE public.org_fingerprint_salts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sensitive_value_fingerprints ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.org_fingerprint_salts FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.sensitive_value_fingerprints FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.org_fingerprint_salts TO service_role;
GRANT ALL ON public.sensitive_value_fingerprints TO service_role;
GRANT SELECT (id, org_id, label, created_at) ON public.sensitive_value_fingerprints TO authenticated;

DROP POLICY IF EXISTS "members read fingerprint labels" ON public.sensitive_value_fingerprints;
CREATE POLICY "members read fingerprint labels" ON public.sensitive_value_fingerprints
  FOR SELECT TO authenticated USING (private.is_org_member(org_id));
