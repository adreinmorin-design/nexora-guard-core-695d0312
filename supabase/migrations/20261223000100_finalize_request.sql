-- Write a governed request's final record in one transaction.
--
-- LIVE APPLY: pending; applied by the session owner via the Supabase connector.
--
-- Problem (live run 51226940265, 2026-12-23): the gateway wrote the request,
-- findings, approval, audit event and settlement in separate calls. When a
-- later call failed after the provider had answered, the request was left
-- half-recorded.
--
-- What it changes (no table or data changes):
--   public.nexora_finalize_request(org, request, findings, approval, audit,
--   settlement): service-role only. Writes all of them or none. The
--   organization always comes from p_org; an org_id inside a payload is
--   ignored, and an agent, intent or execution of another organization is
--   refused. Settlement goes through nexora_settle / nexora_release_reservation,
--   so their rules are unchanged. The caller must have checked entitlements.
--
-- Deploy order: apply this BEFORE the application code that calls it.
-- Forward-only and idempotent; the migration applier provides the
-- surrounding transaction.

CREATE OR REPLACE FUNCTION public.nexora_finalize_request(
  p_org uuid,
  p_request jsonb,
  p_findings jsonb,
  p_approval jsonb,
  p_audit jsonb,
  p_settlement text
) RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  -- A JSON null argument means the same as SQL NULL: no approval.
  v_payload jsonb := nullif(p_approval, 'null'::jsonb);
  r public.requests := jsonb_populate_record(NULL::public.requests, p_request);
  a public.approvals := jsonb_populate_record(NULL::public.approvals, v_payload);
  e public.audit_events := jsonb_populate_record(NULL::public.audit_events, p_audit);
  v_request uuid;
  v_approval uuid;
BEGIN
  IF p_org IS NULL OR p_request IS NULL OR p_audit IS NULL
    OR coalesce(length(r.idempotency_key), 0) = 0
    OR (p_settlement IS NOT NULL AND p_settlement NOT IN ('settle', 'release')) THEN
    RAISE EXCEPTION 'Invalid finalize request';
  END IF;
  IF r.agent_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.agents WHERE id = r.agent_id AND org_id = p_org) THEN
    RAISE EXCEPTION 'Agent does not belong to this organization';
  END IF;
  IF a.intent_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.intents WHERE id = a.intent_id AND org_id = p_org) THEN
    RAISE EXCEPTION 'Intent does not belong to this organization';
  END IF;
  IF a.original_execution_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.governed_executions
    WHERE id = a.original_execution_id AND org_id = p_org) THEN
    RAISE EXCEPTION 'Execution does not belong to this organization';
  END IF;

  INSERT INTO public.requests (
    org_id, user_id, agent_id, actor_type, source, provider, model, decision, reason,
    policy_id, policy_version, matched_rules, redacted, prompt_preview, response_preview,
    input_tokens, output_tokens, cost_usd, latency_ms, status, idempotency_key,
    provider_request_id, provider_response_id
  ) VALUES (
    p_org, r.user_id, r.agent_id, r.actor_type, r.source, r.provider, r.model, r.decision, r.reason,
    r.policy_id, r.policy_version, coalesce(r.matched_rules, '[]'), coalesce(r.redacted, false),
    r.prompt_preview, r.response_preview, coalesce(r.input_tokens, 0),
    coalesce(r.output_tokens, 0), coalesce(r.cost_usd, 0), coalesce(r.latency_ms, 0), r.status,
    r.idempotency_key, r.provider_request_id, r.provider_response_id
  ) RETURNING id INTO v_request;

  INSERT INTO public.security_findings (
    org_id, request_id, severity, category, title, detection_source, confidence, evidence,
    affected_resource, remediation
  )
  SELECT p_org, v_request, f.severity, f.category, f.title, f.detection_source, f.confidence,
    coalesce(f.evidence, '{}'), f.affected_resource, f.remediation
  FROM jsonb_populate_recordset(NULL::public.security_findings, coalesce(p_findings, '[]')) f;

  IF v_payload IS NOT NULL THEN
    INSERT INTO public.approvals (
      org_id, request_id, requester_id, action, target, risk, reason, policy_id, policy_version,
      policy_revalidated_at, idempotency_key, intent_id, original_execution_id, approval_scope,
      single_use, payload
    ) VALUES (
      p_org, v_request, a.requester_id, a.action, a.target, a.risk, a.reason, a.policy_id,
      a.policy_version, a.policy_revalidated_at, a.idempotency_key, a.intent_id,
      a.original_execution_id, coalesce(a.approval_scope, '{}'), coalesce(a.single_use, true),
      coalesce(a.payload, '{}')
    ) RETURNING id INTO v_approval;
  END IF;

  INSERT INTO public.audit_events (
    org_id, actor_id, actor_type, action, resource, resource_id, decision, policy_id,
    policy_version, request_id, source, risk, result, metadata
  ) VALUES (
    p_org, e.actor_id, e.actor_type, e.action, e.resource, e.resource_id, e.decision, e.policy_id,
    e.policy_version, v_request, e.source, coalesce(e.risk, 'info'), e.result,
    coalesce(e.metadata, '{}')
  );

  IF p_settlement = 'settle' THEN
    PERFORM public.nexora_settle(p_org, r.idempotency_key);
  ELSIF p_settlement = 'release' THEN
    PERFORM public.nexora_release_reservation(p_org, r.idempotency_key);
  END IF;

  RETURN jsonb_build_object('request_id', v_request, 'approval_id', v_approval);
END;
$$;

REVOKE ALL ON FUNCTION public.nexora_finalize_request(uuid,jsonb,jsonb,jsonb,jsonb,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.nexora_finalize_request(uuid,jsonb,jsonb,jsonb,jsonb,text) TO service_role;
