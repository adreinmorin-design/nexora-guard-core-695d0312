# P0.3b: live OpenAI-compatible endpoint and governance export

Proves, on the deployed host, that the official `openai` SDK works against `/v1` with
governance applied, and that `/api/export` returns only the caller's organization's
records, including the requests that SDK call just made.

## Run

Actions → **Live OpenAI and Export Proof** → Run workflow. It needs `E2E_EMAIL`, `E2E_PASSWORD`
and `NEXORA_HOST` (the same as P0.2). It makes a few small provider calls on the E2E trial. Both
agents it creates are disconnected at the end.

Locally (with `playwright` and `openai` installed): `NEXORA_BASE_URL=https://<host> E2E_EMAIL=…
E2E_PASSWORD=… node scripts/live-openai-export-proof.mjs --out live-openai-export-proof.json`.

## Expected evidence (`live-openai-export-proof.json`)

| Step                                              | Pass condition                                                                                                                                |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| credentials issued                                | one `model:invoke` agent, one `audit:export` agent, device flow with console consent                                                          |
| models listed                                     | `client.models.list()` includes the proof model                                                                                               |
| chat completion allowed with usage                | `nexora.decision` ALLOW/LOG, `status=completed`, content present, ids present, `prompt_tokens > 0`                                            |
| restricted data blocked (403 policy_violation)    | SDK raises 403, `type=policy_violation`, `code=BLOCK`, `x-nexora-request-id` present                                                          |
| tool call returned to the app, plain and streamed | `finish_reason=tool_calls`, function `get_weather`                                                                                            |
| tool results answered, one and two in a turn      | `finish_reason=stop`, content present                                                                                                         |
| card number in a tool result blocked              | 403 `BLOCK`                                                                                                                                   |
| idempotency replay refused                        | 403                                                                                                                                           |
| requests export: one tenant, allowed and blocked  | 200 NDJSON, one `org_id`, row count header matches; allowed row has tokens and a provider id; blocked row BLOCK, 0 tokens, $0, no provider id |
| governance export contains the allowed execution  | 200, the allowed `execution_id` has events, one `org_id`                                                                                      |
| export without audit:export refused               | 403 `permission_denied`                                                                                                                       |
| unknown export parameter refused                  | 400 (an `org_id` parameter cannot choose a tenant)                                                                                            |
| revoked credentials refused                       | 401/403 for both after disconnect                                                                                                             |

## SQL readback (read-only)

Replace `:allowed` and `:blocked` with `allowed.requestId` and the blocked request id.

```sql
select id, actor_type, decision, status, input_tokens, cost_usd,
       provider_response_id is not null as provider_linked
from public.requests where id in (:'allowed', :'blocked');

-- Each export wrote exactly one audit.export event (dataset, range, format, row count).
select resource_id as dataset, metadata->>'rowCount' as rows, created_at
from public.audit_events where action = 'audit.export' order by created_at desc limit 5;
```

Record the run id, the evidence and the readback in `docs/verification-ledger.yaml`
(`openai_compatible_endpoint`, `audit_export`).
