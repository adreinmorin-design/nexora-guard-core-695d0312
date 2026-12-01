-- Organization members cannot be added through PostgREST without consent.
--
-- LIVE APPLY: pending; applied by the session owner via the Supabase connector.
--
-- Problem (security audit 2026-12-01, finding F9): the org_members INSERT
-- policy let an org_admin (or platform_admin) insert any user UUID into
-- their organization directly through PostgREST, with no invitation or
-- acceptance by that user. The application never uses this path: workspace
-- bootstrap runs with the service role (ensureWorkspace), and the console has
-- no add-member UI. org_invites exists, but there is no invite-acceptance
-- flow yet (NOT_IMPLEMENTED), so membership changes beyond bootstrap are a
-- service-role operation until one is built.
--
-- What it changes (no data changes; the INSERT grant is kept for bootstrap):
--   "bootstrap or admin add member" is replaced by "bootstrap own first
--   membership": an authenticated user may insert only themselves, only as
--   org_admin, and only while private.nexora_can_bootstrap_org(org) holds
--   (they created the organization and it has no members yet). The org_admin
--   and platform_admin "add anyone" branches are removed.
--
-- Forward-only and idempotent; the migration applier provides the
-- surrounding transaction.

DROP POLICY IF EXISTS "bootstrap or admin add member" ON public.org_members;
DROP POLICY IF EXISTS "bootstrap own first membership" ON public.org_members;
CREATE POLICY "bootstrap own first membership" ON public.org_members FOR INSERT TO authenticated
  WITH CHECK (
    role = 'org_admin'::public.app_role
    AND user_id = (SELECT auth.uid())
    AND private.nexora_can_bootstrap_org(org_id)
  );
