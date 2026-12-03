-- Bring your own provider key (BYOK) and per-organization access to the platform keys.
--
-- LIVE APPLY: pending; applied by the session owner via the Supabase connector.
-- The server also needs the deployment secret NEXORA_KEY_ENCRYPTION_KEY (32 random bytes,
-- base64) before any key can be stored; without it BYOK keys are ignored (fail closed).
--
-- 1. public.org_provider_keys: an organization's own provider key, stored only as
--    AES-GCM ciphertext (sealed by the server; the database never sees the key or the
--    master key). One active key per organization and vendor; revoking destroys the
--    ciphertext. No access for anon or authenticated: members see only metadata through
--    server functions. Writes only through nexora_set_org_provider_key and
--    nexora_revoke_org_provider_key (org_admin), executable by service_role only. The
--    set function refuses anything that is not a sealed "v1.<iv>.<ciphertext>" value,
--    so a raw key can never be persisted by mistake.
-- 2. public.org_platform_key_access: organizations allowed to use the platform's own
--    provider keys. Default is no row = deny, so a new organization must bring its own
--    key. Organizations that exist when this runs are granted access, so nothing that
--    works today stops working. Only service_role can change it.
--
-- Forward-only and idempotent.

CREATE TABLE IF NOT EXISTS public.org_provider_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  vendor text NOT NULL CHECK (vendor IN ('openai', 'anthropic', 'google')),
  ciphertext text,
  key_hint text NOT NULL CHECK (key_hint ~ '^[A-Za-z0-9_.-]{4}$'),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  CHECK ((revoked_at IS NULL AND ciphertext IS NOT NULL)
      OR (revoked_at IS NOT NULL AND ciphertext IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS org_provider_keys_active_idx
  ON public.org_provider_keys (org_id, vendor) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS public.org_platform_key_access (
  org_id uuid PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE,
  granted_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.org_provider_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.org_platform_key_access ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.org_provider_keys FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.org_platform_key_access FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.org_provider_keys TO service_role;
GRANT SELECT, INSERT, DELETE ON public.org_platform_key_access TO service_role;

INSERT INTO public.org_platform_key_access (org_id)
  SELECT id FROM public.organizations ON CONFLICT (org_id) DO NOTHING;

CREATE OR REPLACE FUNCTION public.nexora_set_org_provider_key(
  p_org uuid, p_actor uuid, p_vendor text, p_ciphertext text, p_hint text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE kid uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.org_members
      WHERE org_id = p_org AND user_id = p_actor AND role = 'org_admin') THEN
    RAISE EXCEPTION 'Forbidden' USING errcode = '42501';
  END IF;
  IF p_vendor NOT IN ('openai', 'anthropic', 'google') THEN
    RAISE EXCEPTION 'Unsupported vendor';
  END IF;
  IF p_ciphertext IS NULL OR p_ciphertext !~ '^v1\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$' THEN
    RAISE EXCEPTION 'Provider key must be sealed before storage';
  END IF;
  UPDATE public.org_provider_keys SET revoked_at = now(), ciphertext = NULL
    WHERE org_id = p_org AND vendor = p_vendor AND revoked_at IS NULL;
  INSERT INTO public.org_provider_keys (org_id, vendor, ciphertext, key_hint, created_by)
    VALUES (p_org, p_vendor, p_ciphertext, p_hint, p_actor)
    RETURNING id INTO kid;
  RETURN kid;
END $$;

CREATE OR REPLACE FUNCTION public.nexora_revoke_org_provider_key(
  p_org uuid, p_actor uuid, p_vendor text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE n integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.org_members
      WHERE org_id = p_org AND user_id = p_actor AND role = 'org_admin') THEN
    RAISE EXCEPTION 'Forbidden' USING errcode = '42501';
  END IF;
  UPDATE public.org_provider_keys SET revoked_at = now(), ciphertext = NULL
    WHERE org_id = p_org AND vendor = p_vendor AND revoked_at IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n > 0;
END $$;

REVOKE ALL ON FUNCTION public.nexora_set_org_provider_key(uuid, uuid, text, text, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.nexora_revoke_org_provider_key(uuid, uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.nexora_set_org_provider_key(uuid, uuid, text, text, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.nexora_revoke_org_provider_key(uuid, uuid, text) TO service_role;
