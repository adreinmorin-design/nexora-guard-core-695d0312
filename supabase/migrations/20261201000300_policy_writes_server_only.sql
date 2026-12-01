-- Policy edits only through the versioned, audited server path.
--
-- LIVE APPLY: pending; applied by the session owner via the Supabase connector.
--
-- Problem (security audit 2026-12-01, finding F5): governance roles could
-- PATCH /rest/v1/policies directly (RLS "govern policies"), changing a live
-- policy's action or conditions with no version bump, no policy_versions row
-- and no audit event, so decisions kept citing a version whose content had
-- changed (invariant 6).
--
-- What it changes (no data changes):
--   1. REVOKE INSERT, UPDATE, DELETE on public.policies and INSERT on
--      public.policy_versions from authenticated (and anon); drops the
--      "govern policies" and "govern policy versions" write policies. Reads
--      are unchanged. The savePolicy server function performs the role check
--      and writes with the service role, bumping the version and writing the
--      policy_versions snapshot and audit event.
--   2. BEFORE UPDATE trigger policies_version_guard: any change to name,
--      description, priority, action, scope, status or conditions must raise
--      the version, for every role (including service_role), so content can
--      never change under an already-recorded version.
--
-- Forward-only and idempotent; the migration applier provides the
-- surrounding transaction.

REVOKE INSERT, UPDATE, DELETE ON public.policies FROM authenticated, anon;
REVOKE INSERT, UPDATE, DELETE ON public.policy_versions FROM authenticated, anon;
DROP POLICY IF EXISTS "govern policies" ON public.policies;
DROP POLICY IF EXISTS "govern policy versions" ON public.policy_versions;

CREATE SCHEMA IF NOT EXISTS private;

CREATE OR REPLACE FUNCTION private.nexora_policy_version_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF (NEW.name, NEW.description, NEW.priority, NEW.action, NEW.scope, NEW.status, NEW.conditions)
     IS DISTINCT FROM
     (OLD.name, OLD.description, OLD.priority, OLD.action, OLD.scope, OLD.status, OLD.conditions)
     AND NEW.version <= OLD.version THEN
    RAISE EXCEPTION 'Policy content changes require a new policy version';
  END IF;
  IF NEW.version < OLD.version THEN
    RAISE EXCEPTION 'Policy versions cannot decrease';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.nexora_policy_version_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS policies_version_guard ON public.policies;
CREATE TRIGGER policies_version_guard
  BEFORE UPDATE ON public.policies
  FOR EACH ROW EXECUTE FUNCTION private.nexora_policy_version_guard();
