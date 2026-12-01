# P0.2: live agent execution path

Proves, on the deployed host, that a valid agent credential reaches `/api/agent`, is admitted
(`nexora_claim_agent`), runs a governed model request, and leaves linked request, execution and
governance-audit evidence. It also proves the deny paths around it.

## Run

GitHub → Actions → **Live Agent Proof** → Run workflow. It targets only the repository variable
`NEXORA_HOST` (no host input, so E2E credentials never go to another origin); model defaults to
`google/gemini-flash-lite-latest`. Needs the `E2E_EMAIL` and
`E2E_PASSWORD` repository secrets. One small provider call is billed to the E2E organization's
trial; the agent it creates is disconnected at the end.

Locally (with Playwright installed): `NEXORA_BASE_URL=https://<host> E2E_EMAIL=… E2E_PASSWORD=…
node scripts/live-agent-proof.mjs --out live-agent-proof.json`.

## Expected evidence (`live-agent-proof.json`)

| Step                                            | Pass condition                                                                                                                               |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| forged credential refused                       | HTTP 401/403                                                                                                                                 |
| connection started                              | HTTP 200 and a 10-character user code                                                                                                        |
| console consent granted                         | E2E user grants `model:invoke` and `requests:read` in `/connect-agent`                                                                       |
| credential issued                               | HTTP 200, `nxr_` + 64 hex (never written to the evidence)                                                                                    |
| credential accepted before revocation           | `read status` returns HTTP 200                                                                                                               |
| governed request completed                      | HTTP 200, `status=completed`, decision `ALLOW`/`LOG`, `requestId`, `intentId`, `executionId`, provider response id present, input tokens > 0 |
| idempotency replay refused                      | HTTP 403 (admission rejects the duplicate key)                                                                                               |
| restricted data blocked before the provider     | decision `BLOCK`, `status=blocked`, no provider response id, 0 tokens, $0                                                                    |
| agent disconnected / revoked credential refused | HTTP 401/403 after disconnect                                                                                                                |

The workflow fails if any step fails.

## SQL readback (read-only, by the ids in the evidence)

Replace `:request`, `:execution` and `:blocked_request` with `allowed.requestId`,
`allowed.executionId` and `blocked.requestId`.

```sql
-- The completed request: agent-attributed, policy-versioned, provider-linked, costed.
select actor_type, agent_id is not null as has_agent, decision, policy_version, status,
       input_tokens > 0 as has_tokens, cost_usd > 0 as costed,
       provider_response_id is not null as provider_linked
from public.requests where id = :'request';

-- The governed execution and its intent.
select g.id, g.intent_id, g.workflow_outcome, g.governance_outcome, i.status as intent_status
from public.governed_executions g join public.intents i on i.id = g.intent_id
where g.id = :'execution';

-- Execution events in order, linked to the request.
select stage, status, request_id = :'request' as linked
from public.execution_events where execution_id = :'execution' order by id;

-- Governance decisions recorded for the execution (policy version on each).
select enforcement_point, decision, rule_id, policy_version
from public.governance_audit_events where execution_id = :'execution' order by chain_position;

-- The blocked request never reached a provider.
select decision, status, provider_response_id is null as no_provider_call,
       coalesce(input_tokens, 0) = 0 as no_tokens, cost_usd = 0 as no_cost
from public.requests where id = :'blocked_request';
```

Record the run id, the evidence file and the readback in `docs/verification-ledger.yaml`
(`live_agent_path`).
