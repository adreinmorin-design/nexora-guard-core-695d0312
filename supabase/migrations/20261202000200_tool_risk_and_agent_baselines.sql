-- Tool risk scores from invocation history (roadmap P1.9) and per-agent tool-call
-- sequence baselines (roadmap P1.10).
--
-- LIVE APPLY: pending; applied by the session owner via the Supabase connector.
--
-- No new tables: both read public.tool_invocations, which already has org_id and RLS.
-- Both functions take the organization explicitly, read only that organization's
-- rows, and are executable by service_role only.
--
-- 1. nexora_tool_risk_scores(p_org, p_days): per tool, the share of the last p_days of
--    invocations that were blocked or held for approval, as a 0-100 score and a band.
--    Advisory: it never lowers a tool's declared risk or skips approval.
-- 2. nexora_tool_sequence_anomaly(p_org, p_agent, p_tool, p_exclude): whether calling
--    p_tool right after the agent's previous call is a transition the agent has never
--    made in the last 30 days. Only judged once the agent has 20 prior calls (before
--    that the baseline is "learning" and nothing is flagged). An anomalous call is sent
--    to human approval by the gateway; it never bypasses any other check.
--
-- Forward-only and idempotent; reads or changes no existing rows.

CREATE OR REPLACE FUNCTION public.nexora_tool_risk_scores(p_org uuid, p_days integer DEFAULT 30)
RETURNS TABLE (tool_id uuid, invocations bigint, blocked bigint, held bigint,
  score integer, band text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT tool_id, invocations, blocked, held, score,
         CASE WHEN score >= 50 THEN 'high' WHEN score >= 20 THEN 'medium' ELSE 'low' END
  FROM (
    SELECT tool_id, count(*)::bigint AS invocations, b AS blocked, h AS held,
           round(100.0 * (b + 0.5 * h) / count(*))::integer AS score
    FROM (
      SELECT tool_id,
             count(*) FILTER (WHERE decision = 'BLOCK' AND status <> 'pending_approval')
               OVER w AS b,
             count(*) FILTER (WHERE status = 'pending_approval') OVER w AS h
      FROM public.tool_invocations
      WHERE org_id = p_org
        AND created_at > now() - make_interval(days => greatest(least(p_days, 365), 1))
      WINDOW w AS (PARTITION BY tool_id)
    ) x GROUP BY tool_id, b, h
  ) y;
$$;

CREATE OR REPLACE FUNCTION public.nexora_tool_sequence_anomaly(
  p_org uuid, p_agent uuid, p_tool uuid, p_exclude uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE history bigint; prev uuid; seen bigint;
BEGIN
  SELECT count(*) INTO history FROM public.tool_invocations
    WHERE org_id = p_org AND agent_id = p_agent AND id IS DISTINCT FROM p_exclude
      AND created_at > now() - interval '30 days';
  IF history < 20 THEN
    RETURN jsonb_build_object('anomalous', false, 'baseline', 'learning', 'history', history);
  END IF;
  SELECT tool_id INTO prev FROM public.tool_invocations
    WHERE org_id = p_org AND agent_id = p_agent AND id IS DISTINCT FROM p_exclude
    ORDER BY created_at DESC, id DESC LIMIT 1;
  SELECT count(*) INTO seen FROM (
    SELECT tool_id, lag(tool_id) OVER (ORDER BY created_at, id) AS before
    FROM public.tool_invocations
    WHERE org_id = p_org AND agent_id = p_agent AND id IS DISTINCT FROM p_exclude
      AND created_at > now() - interval '30 days'
  ) t WHERE t.before = prev AND t.tool_id = p_tool;
  RETURN jsonb_build_object('anomalous', seen = 0, 'baseline', 'established',
    'history', history, 'transitionSeen', seen);
END $$;

REVOKE ALL ON FUNCTION public.nexora_tool_risk_scores(uuid, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.nexora_tool_sequence_anomaly(uuid, uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.nexora_tool_risk_scores(uuid, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.nexora_tool_sequence_anomaly(uuid, uuid, uuid, uuid) TO service_role;
