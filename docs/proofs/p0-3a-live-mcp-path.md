# P0.3a: live governed MCP tool calls

Proves, on the deployed host, that an agent's remote MCP tool calls are governed: a granted,
approved tool is held for human approval; an ungranted tool, restricted arguments, a
redirecting server and a revoked credential are all stopped. It also proves, from the remote
side, what reached the MCP server. A controlled fixture server counts every request it receives.

## Fixture

`fixtures/mcp-fixture/fixture.mjs` (Worker entry `worker.mjs`) is a minimal MCP server (protocol 2025-03-26, JSON, no
sessions, no credentials) deployed as its own Worker, `nexora-mcp-fixture`:

| Path             | Behaviour                                                                                              |
| ---------------- | ------------------------------------------------------------------------------------------------------ |
| `POST /mcp`      | Tools `echo` (returns its text), `leak` (returns a test card number), `ping` (approved, never granted) |
| `POST /redirect` | 307 to `/mcp`; NEXORA must refuse it and not follow it                                                 |
| `GET /stats`     | Counts of POSTs per path, `tools/call` per tool, and requests carrying a card-like number              |

`tests/mcp-fixture.test.mjs` (`bun run test:mcp`) runs NEXORA's real MCP transport against the
fixture handler. If the transport stops refusing redirects, the redirect test fails (mutation
checked).

## One-time setup (owner)

1. Actions → **Deploy MCP Fixture** → Run workflow on `main`. The job summary prints the
   fixture origin, e.g. `https://nexora-mcp-fixture.<account>.workers.dev`.
2. Repository variable `MCP_FIXTURE_URL` = that origin.
3. Repository secret `MCP_ALLOWED_ORIGINS` = that origin, comma-separated with any existing
   origins. Then run **Deploy (Cloudflare Workers)** so the Worker gets it.
4. The E2E organization must be on the Team or Enterprise plan (`mcp_controls`). The E2E user
   needs an org, security or agent administrator role.

## Run

Actions → **Live MCP Proof** → Run workflow. It needs `E2E_EMAIL`, `E2E_PASSWORD`, `NEXORA_HOST`
and `MCP_FIXTURE_URL`. It makes no provider calls. Each run leaves two registered fixture servers
and three tools in the E2E organization. The agent is disconnected at the end.

Locally: `NEXORA_BASE_URL=https://<host> MCP_FIXTURE_URL=https://<fixture> E2E_EMAIL=…
E2E_PASSWORD=… node scripts/live-mcp-proof.mjs --out live-mcp-proof.json`.

## Expected evidence (`live-mcp-proof.json`)

| Step                                                            | Pass condition                                                                                          |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| fixture reachable                                               | `/stats` answers                                                                                        |
| credential issued                                               | device flow with console consent, `nxr_` + 64 hex (never written to the evidence)                       |
| fixture origin allowlisted                                      | the registered server reads `READY`, not `ORIGIN_NOT_ALLOWED`                                           |
| redirecting server refused, target not followed                 | discovery fails; fixture: 1 request to `/redirect`, 0 to `/mcp`                                         |
| tools discovered / approved                                     | "Discovered 3 tools"; echo, leak and ping approved; 0 tool calls during discovery                       |
| granted tool call held for approval with 0 remote requests      | `status=pending_approval`, `decision=REQUIRE_APPROVAL`, ids present; fixture: 0 requests                |
| ungranted tool denied with 0 remote requests                    | `status=blocked`, `decision=BLOCK`; fixture: 0 requests                                                 |
| restricted arguments blocked or redacted before the remote tool | `BLOCK` (fixture: 0 requests) or `REDACT`; fixture: 0 restricted requests; no card number in the output |
| revoked credential refused with 0 remote requests               | HTTP 401/403 after disconnect; fixture: 0 requests                                                      |

The workflow fails if any step fails.

## SQL readback (read-only, by the ids in the evidence)

Replace `:held`, `:denied` and `:restricted` with `calls.<name>.invocationId`, and
`:execution` with `calls.echo_held.executionId`.

```sql
-- Invocations: who, which tool, outcome.
select id, agent_id is not null as has_agent, status, decision
from public.tool_invocations where id in (:'held', :'denied', :'restricted');

-- Only allowed or redacted invocations were dispatched (an audit row before remote contact).
select metadata->>'invocationId' as invocation, result
from public.audit_events
where action = 'mcp.dispatch'
  and metadata->>'invocationId' in (:'held', :'denied', :'restricted');

-- The allowed call: governed execution, stages and policy-versioned decisions.
select g.workflow_outcome, g.governance_outcome, i.status as intent_status
from public.governed_executions g join public.intents i on i.id = g.intent_id
where g.id = :'execution';
select stage, status from public.execution_events where execution_id = :'execution' order by id;
select enforcement_point, decision, rule_id, policy_version
from public.governance_audit_events where execution_id = :'execution' order by chain_position;
```

Expected: `:denied` has no `mcp.dispatch` row; if `:restricted` was BLOCKed it has none either.

Record the run id, the evidence file and the readback in `docs/verification-ledger.yaml`
(`live_mcp_path`).

## Live result (2026-12-02)

Run 46822866956: every deny path verified live with 0 requests to the fixture (counters and SQL
readback recorded in the ledger, `live_mcp_path`). Granted calls are held for approval because
discovered tools are high risk and self-approval is refused.

Not covered here (later item): an approver approves, the tool runs once, and a restricted tool
result is redacted. It needs a second account with an approver role in the E2E organization.
