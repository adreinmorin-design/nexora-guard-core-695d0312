-- Read-only verification for migrations 20261201000100..20261201000800.
--
-- Run in the Supabase SQL editor (or via the connector's execute_sql) after
-- applying the migrations. It changes nothing. Every row reports one check:
-- `expected` is what the migration guarantees, `actual` is the live value,
-- and `ok` must be true for every row. See docs/migrations/2026-12-01-runbook.md.
WITH
fn AS (
  SELECT p.proname, n.nspname, pg_get_function_identity_arguments(p.oid) AS args,
         p.proconfig, p.prosrc, p.oid
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname IN ('public', 'private')
),
checks(id, migration, check_name, expected, actual) AS (
  -- Ledger of applied migrations. The connector stores the repo filename stem
  -- as `name` (its `version` is the apply time), so match on name.
  SELECT 1, 'all', 'migrations recorded (000100..000700)', '7',
    (SELECT count(*)::text FROM supabase_migrations.schema_migrations
      WHERE left(name, 14) BETWEEN '20261201000100' AND '20261201000700')
  UNION ALL SELECT 2, '000800', 'migration recorded (owner applies)', '1',
    (SELECT count(*)::text FROM supabase_migrations.schema_migrations
      WHERE left(name, 14) = '20261201000800')

  -- 000100 platform model catalogue, org model writes, trial cap.
  UNION ALL SELECT 10, '000100', 'platform_models has RLS', 'true',
    (SELECT relrowsecurity::text FROM pg_class WHERE oid = 'public.platform_models'::regclass)
  UNION ALL SELECT 11, '000100', 'active platform models', '6',
    (SELECT count(*)::text FROM public.platform_models WHERE status = 'active')
  UNION ALL SELECT 12, '000100', 'authenticated can write platform_models', 'false',
    (SELECT (has_table_privilege('authenticated', 'public.platform_models', 'INSERT')
          OR has_table_privilege('authenticated', 'public.platform_models', 'UPDATE')
          OR has_table_privilege('authenticated', 'public.platform_models', 'DELETE'))::text)
  UNION ALL SELECT 13, '000100', 'authenticated can write models', 'false',
    (SELECT (has_table_privilege('authenticated', 'public.models', 'INSERT')
          OR has_table_privilege('authenticated', 'public.models', 'UPDATE')
          OR has_table_privilege('authenticated', 'public.models', 'DELETE'))::text)
  UNION ALL SELECT 14, '000100', '"govern models" policy present', 'false',
    (SELECT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
      AND tablename = 'models' AND policyname = 'govern models')::text)
  UNION ALL SELECT 15, '000100', 'trial caps solo/team/enterprise', '10.00/25.00/25.00',
    (SELECT string_agg(coalesce(trial_monthly_spend_cap_usd::text, 'null'), '/'
      ORDER BY array_position(ARRAY['solo', 'team', 'enterprise'], plan_key))
      FROM public.billing_plans WHERE plan_key IN ('solo', 'team', 'enterprise'))
  UNION ALL SELECT 16, '000100', 'nexora_reserve enforces trial cap', 'true',
    (SELECT (prosrc LIKE '%Trial spend ceiling reached%')::text FROM fn
      WHERE nspname = 'public' AND proname = 'nexora_reserve')
  UNION ALL SELECT 17, '000100', 'active org models outside the catalogue (gateway blocks them)', '0',
    (SELECT count(*)::text FROM public.models m
      JOIN public.providers p ON p.id = m.provider_id AND p.org_id = m.org_id
      WHERE m.status = 'active' AND p.status = 'active'
        AND m.model_key NOT IN (SELECT model_key FROM public.platform_models WHERE status = 'active')
        AND m.model_key <> 'google/gemini-2.5-flash')

  -- 000200 credential rotation and capability grants.
  UNION ALL SELECT 20, '000200', 'nexora_rotate_agent refuses reactivation', 'true',
    (SELECT (prosrc LIKE '%a.status NOT IN (''draft'',''active'')%')::text FROM fn
      WHERE nspname = 'public' AND proname = 'nexora_rotate_agent')
  UNION ALL SELECT 21, '000200', 'nexora_grant_agent_capability exists', '1',
    (SELECT count(*)::text FROM fn WHERE nspname = 'public' AND proname = 'nexora_grant_agent_capability')
  UNION ALL SELECT 22, '000200', 'role helpers callable by authenticated', 'false',
    (SELECT bool_or(has_function_privilege('authenticated', oid, 'EXECUTE'))::text FROM fn
      WHERE nspname = 'private' AND proname IN ('nexora_capability_grantor_roles', 'nexora_role_dominates'))

  -- 000300 policy writes server-only.
  UNION ALL SELECT 30, '000300', 'authenticated can write policies/policy_versions', 'false',
    (SELECT (has_table_privilege('authenticated', 'public.policies', 'INSERT')
          OR has_table_privilege('authenticated', 'public.policies', 'UPDATE')
          OR has_table_privilege('authenticated', 'public.policies', 'DELETE')
          OR has_table_privilege('authenticated', 'public.policy_versions', 'INSERT')
          OR has_table_privilege('authenticated', 'public.policy_versions', 'UPDATE')
          OR has_table_privilege('authenticated', 'public.policy_versions', 'DELETE'))::text)
  UNION ALL SELECT 31, '000300', 'policies_version_guard trigger enabled', 'O',
    (SELECT tgenabled::text FROM pg_trigger
      WHERE tgrelid = 'public.policies'::regclass AND tgname = 'policies_version_guard')

  -- 000400 reservation release.
  UNION ALL SELECT 40, '000400', 'nexora_release_reservation service-role only', 'false',
    (SELECT (has_function_privilege('authenticated', oid, 'EXECUTE')
          OR has_function_privilege('anon', oid, 'EXECUTE'))::text FROM fn
      WHERE nspname = 'public' AND proname = 'nexora_release_reservation')

  -- 000500 per-source connection rate limit.
  UNION ALL SELECT 50, '000500', 'agent_connections.source_hash column', '1',
    (SELECT count(*)::text FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'agent_connections' AND column_name = 'source_hash')
  UNION ALL SELECT 51, '000500', 'nexora_start_connection overloads (4- and 5-arg)', '2',
    (SELECT count(*)::text FROM fn WHERE nspname = 'public' AND proname = 'nexora_start_connection')

  -- 000600 member insert requires consent.
  UNION ALL SELECT 60, '000600', 'org_members INSERT policies', 'bootstrap own first membership',
    (SELECT string_agg(policyname, ',' ORDER BY policyname) FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'org_members' AND cmd = 'INSERT')

  -- 000700 inventory:write capability.
  UNION ALL SELECT 70, '000700', 'start_connection accepts inventory:write (7 scopes)', 'true',
    (SELECT (prosrc LIKE '%''inventory:write''%' AND prosrc LIKE '%NOT BETWEEN 1 AND 7%')::text FROM fn
      WHERE nspname = 'public' AND proname = 'nexora_start_connection' AND args LIKE '%p_source%')
  UNION ALL SELECT 71, '000700/000800', 'inventory reporters without inventory:write', '0',
    (SELECT count(*)::text FROM (
      SELECT DISTINCT org_id, agent_id FROM public.device_ai_inventory
      UNION
      SELECT DISTINCT org_id, (metadata->>'agentId')::uuid FROM public.audit_events
        WHERE action = 'device.ai_inventory_reported' AND result = 'success'
          AND metadata->>'agentId' ~ '^[0-9a-fA-F-]{36}$'
    ) r WHERE NOT EXISTS (SELECT 1 FROM public.agent_capabilities c
      WHERE c.agent_id = r.agent_id AND c.capability = 'inventory:write'))

  -- Every function these migrations define pins search_path and is not anonymously callable.
  UNION ALL SELECT 90, 'all', 'new functions without search_path=''''', '0',
    (SELECT count(*)::text FROM fn WHERE proname IN ('nexora_reserve', 'nexora_rotate_agent',
      'nexora_grant_agent_capability', 'nexora_release_reservation', 'nexora_start_connection',
      'nexora_consent_connection', 'nexora_capability_grantor_roles', 'nexora_role_dominates',
      'nexora_policy_version_guard')
      AND NOT (coalesce(proconfig, '{}') @> ARRAY['search_path=""']))
  UNION ALL SELECT 91, 'all', 'new functions callable by anon', '0',
    (SELECT count(*)::text FROM fn WHERE proname IN ('nexora_reserve', 'nexora_rotate_agent',
      'nexora_grant_agent_capability', 'nexora_release_reservation', 'nexora_start_connection',
      'nexora_consent_connection')
      AND has_function_privilege('anon', oid, 'EXECUTE'))
)
SELECT id, migration, check_name, expected, actual, (actual IS NOT DISTINCT FROM expected) AS ok
FROM checks ORDER BY id;
