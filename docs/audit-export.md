# Governance record export

Organizations can download their governance records from the console or pull
them over HTTP. Both paths are **read-only**: they never update or delete a
record. The only write is one `audit.export` audit event that records the export
itself.

Status: **RUNTIME_VERIFIED** on the deployed host (live proof run 46853696784, P0.3b). See
`docs/verification-ledger.yaml#audit_export`.

## Rules (console and API)

| Rule        | Value                                                                                                                                                                                        |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tenant      | Console: the signed-in user's organization (`resolveWorkspace`). API: the credential's organization. Input can never name a tenant.                                                          |
| Roles       | `platform_admin`, `org_admin`, `governance_admin`, `security_admin` (the same set as policy authoring and approvals, `GOV_ROLES`).                                                           |
| Datasets    | `requests`, `findings`, `audit`, `governance`, `executions`, `execution_events`                                                                                                              |
| Formats     | `csv` (RFC 4180, CRLF, header row) or `json` (NDJSON: one JSON object per line, `application/x-ndjson`)                                                                                      |
| Date range  | `from` and `to` are required. Use a UTC date (`2026-11-01`) or an ISO timestamp with `Z` or an offset. The range is `[from, to)`: `to` is exclusive.                                         |
| Range limit | At most 31 days per export, otherwise `range_too_large`.                                                                                                                                     |
| Row cap     | 50,000 rows per export. Above that the export is refused with `too_many_rows` ("narrow the date range"). It is never truncated silently.                                                     |
| Ordering    | Oldest first. `governance` is ordered by `chain_position`, `execution_events` by `id`.                                                                                                       |
| Audit       | Each successful export writes `audit.export` (resource `export`, `resource_id` = dataset) with `metadata` `{dataset, from, to, format, rowCount}`. If that write fails, no file is returned. |

The auditor role is not included. Add it to `EXPORT_ROLES`, the console UI and the consent
function in a new migration if auditors should be able to export.

Rows are read in batches of 1,000 with explicit column lists. Each query
filters on `org_id`, and any returned row from another organization aborts the
export. The console reads through the user's RLS-bound client, which also
enforces column grants. The API reads with the service role, so the `org_id`
filter does the tenant scoping.

### CSV safety

Text cells starting with `=`, `+`, `-`, `@`, tab or carriage return get a
leading `'`, so spreadsheets do not run them as formulas. JSON objects are
written as JSON text. Numbers are written unchanged, so `-1` stays a number.

## Exported columns

| Dataset            | Table                     | Columns                                                                                                                                                                                                                                                                                                                                               |
| ------------------ | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `requests`         | `requests`                | id, org_id, created_at, user_id, agent_id, actor_type, source, provider, model, decision, reason, policy_id, policy_version, matched_rules, redacted, input_tokens, output_tokens, cost_usd, latency_ms, status, idempotency_key, provider_request_id, provider_response_id                                                                           |
| `findings`         | `security_findings`       | id, org_id, created_at, request_id, severity, category, title, detection_source, confidence, evidence, affected_resource, remediation, status                                                                                                                                                                                                         |
| `audit`            | `audit_events`            | id, org_id, created_at, actor_id, actor_type, action, resource, resource_id, decision, policy_id, policy_version, request_id, source, risk, result, metadata                                                                                                                                                                                          |
| `governance`       | `governance_audit_events` | event_id, org_id, chain_position, previous_event_hash, event_hash, event_timestamp, trace_id, span_id, parent_span_id, execution_id, intent_id, parent_event_id, actor_id, agent_id, application_id, policy_id, policy_version, rule_id, enforcement_point, decision, reason, evaluated_context_hash, decision_engine_version, attributes, created_at |
| `executions`       | `governed_executions`     | id, org_id, intent_id, trace_id, started_at, finalized_at, actor_id, actor_type, agent_id, application_id, workflow_outcome, governance_outcome, violation_count, severity, data_classification, tool_sensitivity, destination_sensitivity, policy_evasion_indicators, accumulated_risk_score                                                         |
| `execution_events` | `execution_events`        | id, org_id, execution_id, request_id, agent_id, actor_type, stage, status, summary, detail, created_at                                                                                                                                                                                                                                                |

The range filter uses `created_at`, except `governance` (`event_timestamp`) and
`executions` (`started_at`).

**Excluded on purpose:** `requests.prompt_preview` and `requests.response_preview`
hold prompt and model-output text, which the console does not show either.
Secret-bearing tables cannot be exported at all, for example `approvals`
(`decision_token`) and `agents` (`token_hash`). `tests/database.test.mjs` fails
if a table gains a column that is neither exported nor explicitly excluded.

## Verifying the governance hash chain offline

`governance` rows include every field that `computeGovernanceEventHash`
(`src/lib/nexora/audit-integrity.ts`) hashes. Map each NDJSON row with
`governanceRowToChainRecord` (`src/lib/nexora/audit-export.server.ts`). It
renames fields and turns `event_timestamp` back into `Date#toISOString()`
form. Then check that:

- `event_hash` = SHA-256 of the canonical JSON of the hash input
- `previous_event_hash` equals the prior row's `event_hash`
- `chain_position` increases by exactly 1

`verifyGovernanceChain` does all three when the export starts at position 1.
For a window that starts later, check the first row's `previous_event_hash`
against the last `event_hash` of the previous export.

## Console

**Audit Log**, **Requests**, **Findings** and **Execution Control** have an
**Export** button. Pick a dataset, a UTC date range and CSV or JSON, then click
**Download**. The "To" date in the dialog is inclusive, and the browser sends
the next day as the exclusive bound. The server function is `exportRecords`
(`src/lib/nexora.functions.ts`). It uses `requireSupabaseAuth`, then
`resolveWorkspace`, then `consoleExport`.

The Audit Log table still shows only the newest 200 rows. "Load older" was not
added; use Export for any 31-day window.

## API: `GET /api/export`

```
GET /api/export?dataset=audit&from=2026-11-01&to=2026-11-08&format=json
Authorization: Bearer nxr_...
```

The credential is an agent credential with the **`audit:export`** capability.
Grant it on **Connect agent**. Only the roles above can grant it, which the
`nexora_consent_connection` database function enforces. Every call also checks
that the agent's owner still holds one of those roles, the same way
`model:invoke` and `findings:resolve` are rechecked.

Admission works like the other agent endpoints:

1. Bearer shape `nxr_` + 64 hex characters. Otherwise **401**.
2. Query parameters. Only `dataset`, `from`, `to` and `format` are accepted.
   Otherwise **400**, and no rate-limit claim is spent.
3. The credential hash lookup and `nexora_claim_agent` (rate limit and agent
   status), with a fresh UUID claim key. Otherwise **403** `admission_denied`.
4. Active, unexpired agent, the `audit:export` capability and the owner's role.
   Otherwise **403** `permission_denied`.

| Status | Body / meaning                                                                                              |
| ------ | ----------------------------------------------------------------------------------------------------------- |
| 200    | File body. `Content-Type` is CSV or NDJSON, plus `Content-Disposition: attachment` and `X-Nexora-Row-Count` |
| 400    | `{"error":{"code":"invalid_request" \| "range_too_large" \| "too_many_rows","message":…}}`                  |
| 401    | `invalid_credential`: no bearer credential, or a malformed one                                              |
| 403    | `admission_denied` (forged, revoked, rate-limited) or `permission_denied` (no `audit:export`)               |
| 503    | `unavailable`: database or audit write failed. Nothing was exported.                                        |

```bash
curl -fsS -H "Authorization: Bearer $NEXORA_AGENT_KEY" \
  "https://nexora-guard.adreinmorin.workers.dev/api/export?dataset=governance&from=2026-11-01&to=2026-11-29&format=json" \
  -o governance.ndjson
```

For more than 31 days or 50,000 rows, make several calls over consecutive
windows. Each call writes its own `audit.export` event, with actor type `agent`,
source `agent-api` and `metadata.agentId`.

## Database change

Migration `20261129000100_audit_export_capability.sql` replaces
`nexora_start_connection` (accepts `audit:export`, up to 6 scopes) and
`nexora_consent_connection` (only the export roles may grant `audit:export`).
It has no table, RLS or grant changes. Until the live database has it, the API
capability cannot be granted, so `/api/export` returns 403 for every
credential. The console export does not depend on it.
