# Nexora Current State

## Production verification — 2026-10-01 UTC

This supersedes earlier baselines. Preserve Identity → Intent → Governed Execution → Policy →
Action → Model/Tool Invocation → Result → Evidence. Configuration, rows and CI do not establish
production behavior.

- Latest reported production HEAD: `7b5f01b8b7ba8329454239c13b40d257bad5e1ea` (PR #44 integration).
- Main CI `36794447207`, job `110154537300` (`validate`), passed on that SHA.
- Lovable reports the same latest SHA, published=true, ready. The final publish request
  `4732981b-6289-481c-9229-6565d0666311` was pending in the report; its completion is not separately proved.
  Independent served-build SHA attestation remains NOT_VERIFIED.
- Final report observed at `2026-10-01T00:09:31.934Z`; protected Requests rechecked at
  `2026-10-01T00:09:01.231Z` and outcome display at `2026-10-01T00:08:27.109Z`.
  Evidence: `docs/evidence/2026-10-01-production-attestation.json`.
- Earlier tested implementation `a60c3bfd0b14e67ff088a57f524cab3b787002ea`, main CI
  `36792902422` and PR #43 CI `36792803403`, remain historical evidence.
- PR #42 repaired the brace-expansion security regression with lockfile versions 1.1.21/5.0.12.
  CI `36788107043` passed on `6c96ea31b4a495924bc2269b3d49577c36554bb4`.
- PR #43 fixes a real reporting defect: failed provider execution used to show COMPLETED after
  its audit write succeeded. Active/recent summaries now preserve FAILED/BLOCKED and show audit
  completion separately. Persisted production outcomes verified this after deployment.

This records the latest report and its exact observed production baseline, not a new runtime test.
Resolve this document's later integration commit with
`git rev-parse HEAD` and verify its own CI/Lovable readback; runtime evidence retains its tested SHA.

## Capability evidence

Every RUNTIME_VERIFIED label below has concrete evidence in
`docs/evidence/2026-09-30-runtime-verification.json`, with browser observations in
`docs/evidence/2026-09-30-protected-access.json` and
`docs/evidence/2026-09-30-runtime-outcomes.json`. Final reported-HEAD rechecks are in
`docs/evidence/2026-10-01-production-attestation.json#/final_head_browser_reverification`.

| Capability                                    | Status           | Actual result / remaining proof                                                                                                                                                                                                                                                        |
| --------------------------------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Existing-user authenticated protected access  | RUNTIME_VERIFIED | Manual deployed sign-in produced a valid session; protected Requests returned server-backed tenant history. Evidence `/protected_access`. Signup/email UX is separate.                                                                                                                 |
| Execution outcome display                     | RUNTIME_VERIFIED | Deployed fix preserves FAILED/BLOCKED despite later audit completion. Evidence `/outcome_display`.                                                                                                                                                                                     |
| Signup/email lifecycle                        | NOT_VERIFIED     | Direct disposable Auth creation/administrative confirmation is setup, not public signup/email UX proof.                                                                                                                                                                                |
| Two-user / two-tenant isolation               | NOT_VERIFIED     | Run 36791629265/job 110145611471 authenticated two users and inserted two organizations; founder membership POST returned 403 before the four assertions. Replacement 36793077038/job 110150217165 separates write from protected read and timed out awaiting sessions. RLS unchanged. |
| Governed provider ALLOW                       | FAILED           | Harmless LOG request and separate REDACT request reached dispatch but returned provider_error. No successful provider response/usage/full intent linkage.                                                                                                                              |
| Governed DENY / zero invocation               | NOT_VERIFIED     | Injection request paused for approval; independent downstream zero-call evidence is absent.                                                                                                                                                                                            |
| PII masking                                   | NOT_VERIFIED     | Synthetic numeric timestamp triggered phone REDACT; immediate pre-forward payload was not captured.                                                                                                                                                                                    |
| Injection before privileged action            | NOT_VERIFIED     | Console prompt triggered REQUIRE_APPROVAL/pending_approval and withheld output. No privileged tool was requested.                                                                                                                                                                      |
| Hard budget / zero billable calls             | NOT_VERIFIED     | No complete denied-operation billing proof. Failed requests recording zero usage do not prove zero upstream billing.                                                                                                                                                                   |
| Routing / attribution                         | NOT_VERIFIED     | openai/gpt-4o-mini selected in trace; successful response and tenant/intent/execution usage/cost linkage missing.                                                                                                                                                                      |
| MCP authorization                             | NOT_VERIFIED     | Controlled external fixture and deployed origin/credential configuration unavailable through current connectors.                                                                                                                                                                       |
| Multi-step persistent intent / forensic chain | NOT_VERIFIED     | No successful live multi-step chain reconstructed.                                                                                                                                                                                                                                     |
| Paddle / server entitlements                  | NOT_VERIFIED     | Sandbox lifecycle/secret access unavailable; no live customer charge made.                                                                                                                                                                                                             |

Protected identity: user `b74c83ab-5488-4517-9c6c-a9ff1d4a75cc`, org
`9949362e-405f-4fef-9596-12d47f4239b7`. Historical invalid-login/session evidence stays separate in
`docs/evidence/2026-09-30-live-inspection.json` and run `36364520249`, job `108748168833`
(anonymous agent request and invalid PostgREST bearer each HTTP 401).

Provider failure on implementation `6c96ea31b4a495924bc2269b3d49577c36554bb4`:
request `fde06fa9-c3ef-47d4-84eb-ad86429b1a2a`, execution
`32c9c05b-1d16-490d-8559-f3193a28a8ba`, upstream request
`req_bb13af116fc64e3a892a98b27aa1bc0e`, 2026-09-30T23:37:30Z.
Execution event 93 failed; audit event 95 completed. Response ID absent; recorded tokens/cost zero.
This is failure evidence, not successful ALLOW or zero-call proof. Intent IDs/newer request IDs were
not retrieved because the database connector timed out. Injection execution prefix `644c2742`
appeared BLOCKED at 23:47:08Z; full reconstruction remains incomplete.

## Database and repository controls

Initial 22:42Z inspection found all 36 public tables with RLS and no inspected public function
executable by anon/authenticated. Initial zero counts are historical, not current counts or runtime
proof. Production events 85–95 were later retrieved. Subsequent queries returned HTTP 504
`MCP request timed out`; separate Supabase connector inventory is empty.

Bootstrap migration `20260929000300` is present. History versions `20260920000100`,
`20260925000100`, `20260929000200` remain absent despite related objects existing. Reconcile
definitions/privileges/constraints before recording history; do not blindly replay DDL.

Legacy PRs #19/#20 remain nonmergeable; issue #22 remains open. Main is unprotected. GitHub
administration returns HTTP 403 `Resource not accessible by integration`. A workflow file is not
an enabled rule. The workflow template now requires one review, dismisses stale approvals,
and leaves linear history off. It requires manual dispatch after admin credentials are configured;
this is implementation, not protection verification.

## Exact external actions and continuation

1. Inspect OpenAI request `req_bb13af116fc64e3a892a98b27aa1bc0e` in the provider dashboard.
   Diagnose the rejection and restore deployment credentials/quota/GPT-4o Mini access as needed.
   Do not share secrets in chat. Resume with harmless ALLOW and full response/intent/execution proof.
2. Replacement run expired at 2026-10-01T00:02:42Z before authentication or isolation assertions.
   Use a fresh disposable harness and confirm its verification inbox messages. Previous addresses were `adreinmorin+nxproof-a-36793077038-1@gmail.com` and
   `adreinmorin+nxproof-b-36793077038-1@gmail.com`. Timed-out administrative
   confirmation has unknown outcome; inspect before repeating.
   Do not disable global email confirmation.
3. Owner: GitHub Settings → Branches → main. Require PRs, strict/up-to-date `validate`, resolved
   conversations, admin enforcement, no force pushes/deletions and one independent reviewer.
   Leave linear history off for existing merge commits. The connection lacks Administration.
   Alternatively configure repository-scoped `BRANCH_PROTECTION_TOKEN` with Administration
   read/write through GitHub; then manually dispatch the corrected protection workflow.
4. Restore production database connector access and configure sandbox Paddle plus a controlled
   live MCP fixture through deployment configuration. Complete masking, denied-call, budget,
   tool, persistent-intent and entitlement proofs in the requested order with durable evidence.

Controlled design-partner pilot readiness is NOT ESTABLISHED. Broader production readiness is
NOT ESTABLISHED. Provider execution, tenant assertions, repository protection, migration
reconciliation and remaining runtime proofs prevent release sign-off.

## 2026-10-20 — Fresh live verification session

Repo accessed via Lovable (no GitHub connector available this session). Current HEAD confirmed as
commit `ef9bf7a` (cosmetic favicon change only) — no functional drift from the 2026-10-01 baseline;
the documented baseline remains substantively current.

- FIXED: provider_error failures previously discarded the classified upstream failure reason
  ("details withheld"). `pipeline.ts` now persists error.status/error.message for genuine
  ProviderError instances (sanitized, hardcoded classification strings only) while still never
  persisting arbitrary/unclassified error text — regression test added, 24/24 gateway tests
  passing. This unblocks future diagnosis of provider failures.
- RE-CONFIRMED live, unresolved: the 3 missing migration-history rows (`20260920000100`,
  `20260925000100`, `20260929000200`) — files exist in repo, corresponding schema objects exist
  live, but supabase_migrations.schema_migrations still has no row for any of the three. Needs
  manual reconciliation, not a blind replay.
- NEW FINDING: 8/8 of this organization's real historical provider dispatch attempts (2026-09-20
  through 2026-09-30) failed with provider_error — not an isolated incident. All 8 reservations
  remain correctly unsettled per nexora_settle's intentional "never release ambiguous spend"
  design (not a bug). Root cause of the upstream failures themselves is still unknown (will now
  be diagnosable on the next live attempt thanks to the fix above).
- REVIEWED, no defect found: nexora_reserve/nexora_settle budget admission (atomic, correctly
  accounts for in-flight reservations); dlp.ts detection engine; enforcement.ts (structurally
  guarantees REDACT never forwards unredacted text, fail-closed); tool-policy.ts + mcp.server.ts
  tool authorization (re-verifies capability/grant immediately before dispatch, not just upfront).
- RE-CONFIRMED live, unresolved, re-framed: the org_members founder-bootstrap 403. Direct
  SQL-level simulation with the real org id, real user id, and role=authenticated SUCCEEDS —
  proving the RLS policy and private.nexora_can_bootstrap_org logic are correct. A live decoded
  JWT from a real signup is also completely standard (role=authenticated, aud=authenticated,
  is_anonymous=false — nothing anomalous). Yet the actual REST path still returned 403/42501 in
  the one clean live test this session. Root cause remains open; likely needs server-side request
  logging to resolve further, not more black-box reproduction.
- Public signup requires email confirmation (mailer_autoconfirm=false) in production, confirmed
  both before and after a temporary verification toggle (properly reverted and independently
  re-verified stable via 3 delayed re-checks).
- Still blocked: GitHub branch protection verification (no GitHub access this session). Live
  governed end-to-end request as an authenticated real user not attempted (no browser/session
  path available from this environment).

## 2026-11-10 — Minimal repair and authenticated verification

The request arrived on 2026-11-09 UTC; the sandbox clock at final verification read
2026-11-10T13:23:36Z. These observations concern the local preview with its existing
Cloud backend, not a newly published deployment. No publishing, auth configuration,
schema changes, subscription overrides or backend cutover were performed.

- Repaired invalid dependency declarations: the nonexistent Start override and Switch
  major range prevented installation. Installed Start 1.168.60, Router 1.170.41 and
  router-plugin 1.168.42. The existing Seroval 1.6.3 pin also caused a missing `isStream`
  export; aligned it with the installed plugin's Seroval 1.7.9 dependency. Updated the
  root error-boundary props to the router's exported type without changing behavior.
- Fixed one test-environment defect: provider-readiness tests now clear the existing
  alternate OpenAI credential before asserting NOT_CONFIGURED. Production credential
  resolution was not changed. Test responses remain test fixtures, not live evidence.
- All 11 existing suites passed: gateway 24, security 3, hardening 5, agents 3,
  providers 13, Paddle 5, billing 2, database 2, monitoring 3, email 2, governance 6:
  **68 tests, 68 passed, 0 failed**. Lint passed. Harness build reported `build OK`.
  Full format check still fails on pre-existing formatting in the ledger, generated
  types and pipeline; no unrelated formatting rewrite or generated-file edit was made.
- Completed missing leaf-page metadata with NEXORA titles, descriptions and social
  tags. Existing UI and governance rules were preserved.
- Restored the requesting owner's existing session, opened `/gateway/playground`,
  submitted the real prompt `What is 2+2?`, and opened `/gateway/requests` to read back
  the result. The actual result was **BLOCK / blocked: An active subscription is
  required.** The UI displayed withheld output and zero recorded usage/cost.
- Authenticated REST readback returned HTTP 200 for request
  `1a4d0e5a-091a-47a5-800c-e7c35cc5380f`, organization
  `9949362e-405f-4fef-9596-12d47f4239b7`, model `openai/gpt-4.1`, provider null,
  provider request/response IDs null, and zero input/output tokens and cost.
  The request was created at 2026-11-10T13:22:52.344274Z. Execution-events readback
  returned HTTP 200 for `79e62910-11f3-4e6a-9860-a8c996c2bb92`: identity, permissions,
  PII, injection, preliminary budget and provider-selection events exist, but all
  request links are null and execution/audit completion events are absent.
  No independent downstream no-call proof was collected.
- An attempted projection of `requests.intent_id` returned HTTP 400 / 42703:
  that column does not exist in the live schema. This confirms current schema/code
  drift remains a release blocker; successful full intent/request/audit linkage is
  **NOT_VERIFIED**. Do not blindly replay historical migrations or add history rows.
- Migration-history inspection reports consistent Drizzle history with possible
  pre-Drizzle schema. This does not reconcile the three historical migration gaps.
- Personal-backend migration is **NOT_IMPLEMENTED**: a destination URL was supplied,
  but no authorized destination connection or Cloud database export is available.
  Keep Cloud intact. Owner next step: More → Database → Manage → Settings → Export
  project data → Export data → Database → Export → Start export. The database export
  includes accounts/password hashes, not storage files, secrets or provider settings.
  Preserve storage separately; restore into an isolated empty destination, configure
  secrets/sign-in settings, and verify it before any cutover. Do not remove Cloud.
- Production negative paths (2026-11-25): Production Smoke run `45529283939` on `1f935ed`
  confirmed `/` and `/auth` 200, unauthenticated `/api/agent` 401 and invalid-JWT PostgREST 401; run `45529531071` added
  forged agent credential 403 and unauthenticated `/api/mcp` 401.
  **RUNTIME_VERIFIED** for these rejection paths only.
- Founder bootstrap 403 / 42501 root cause found: `INSERT ... RETURNING` on `org_members`
  fails the SELECT policy because `private.is_org_member` cannot see the same-statement row.
  Migration `20261125000100_org_members_read_own.sql` plus a positive/negative PGlite test fix it;
  **IMPLEMENTED**, not applied live. The app's service-role bootstrap was unaffected.
- `main.yml` workflow repaired and green on `main` (`1f935ed`, run `45528640338`): **RUNTIME_VERIFIED**.
- Dependency advisories (2026-11-25): Zod 4.6.7, Vite 8.3.8, nodemailer 10.6.1,
  postal-mime 4.2.1 and overrides launch-editor 2.14.2 / ip-address 10.7.6 clear all
  `bun audit` findings; 68/68 tests, lint and build pass. **IMPLEMENTED**, not
  deployed; live IMAP/SMTP behavior and Dependabot closure are **NOT_VERIFIED**.
  The former `tsc` (TS4111) and format-check failures are fixed; `verify-all.sh` passes 16/16 locally.
- Successful provider execution requires valid subscription entitlement, then live
  provider verification. MCP allow/deny needs a controlled real fixture and grants;
  Paddle needs sandbox lifecycle configuration; two-tenant proof needs two approved
  confirmed test sessions. None was simulated or marked complete.
- Phase 1 backend foundation (2026-11-26): all 24 migrations applied to the owner's Supabase
  project Nexora Guard (`pivwdmtcfzanrcbpkdqn`); RLS on all 36 public tables, no anonymous
  function access, security advisor shows only intentional INFO findings. **DEPLOYED** (schema
  only); no app points at it yet, so runtime behavior is **NOT_VERIFIED**. README now documents
  Bun 1.4.2 / `bun.lock` as the only toolchain.
- RLS hardening (2026-11-26): migration `20261126000100_rls_hardening.sql` pins tenancy-helper
  `search_path`, blocks `platform_admin` invites by org admins, revokes four unused browser
  grants, drops six dead write policies and fixes the `auth_rls_initplan` advisories. PGlite tests
  prove fail-before/pass-after plus expired-trial, rate-limit, monthly-quota and cross-tenant
  coverage. Applied to Nexora Guard (**DEPLOYED**); live REST behavior **NOT_VERIFIED**.
- Cloudflare Workers deploy path (2026-11-26): strict builds (`NEXORA_STRICT_PUBLIC_CONFIG=1`, used by
  `deploy.yml`) fail without explicit public Supabase config; non-strict Lovable builds keep the
  legacy fallback with a warning; worker pinned to `nexora-guard` / compatibility date
  `2026-11-01` via root `wrangler.jsonc`; `deploy.yml` added; smoke and isolation workflows take
  inputs/vars. See `docs/deploy-cloudflare.md`. **IMPLEMENTED**; no deploy run, **NOT_VERIFIED**.
- Auth/approval/MCP fixes (2026-11-26): unauthenticated server-function calls now return HTTP
  401 (previously the serialized error was returned with HTTP 200); `listApprovals` no longer
  selects `approvals.decision_token`, and migration `20261126000200_hide_approval_decision_token.sql`
  withholds that column from `authenticated` (**not applied live**); MCP origin/credential
  readiness is denied before the `mcp.dispatch` audit with zero remote requests. **IMPLEMENTED**;
  runtime **NOT_VERIFIED**.
- Workflow cleanup (2026-11-26): removed duplicate `main.yml` (its lint/audit/build/test steps are
  covered by `ci.yml` → `verify-all.sh`; `bun test` added to `ci.yml`). Remaining workflows:
  `ci.yml` (required `validate` check), `deploy.yml`, manual-only `production-smoke.yml` and
  `live-tenant-isolation-proof.yml`, and manual `configure-main-protection.yml`.
- Domain `nexoraguard.shop` is no longer owned (owner, 2026-11-26). Legal-page contact addresses
  now use the owner's account email; the Email page no longer pre-fills an address on that domain.
  The planned Cloudflare host is a `workers.dev` address until a new domain is attached; no
  Workers deployment has run, so that host is **NOT_VERIFIED** and smoke defaults still target
  the Lovable host. Paddle live checkout requires an approved domain and stays disabled.
- End-to-end verification (2026-11-26/27):
  - **RUNTIME_VERIFIED on Nexora Guard:** live tenant isolation (run `45903065086`). Real sign-ups
    are email-confirmed; founder bootstrap through PostgREST works; each tenant sees only its own
    organization, and cross-tenant probes return 0 rows. A forged JWT gets 401 from PostgREST
    (run `45903070728`).
  - **Local only:** the built Worker ran in local workerd (`wrangler dev --local`) and Playwright
    loaded every public page. Protected routes redirect to sign-in, and agent/MCP APIs return 401
    without a credential.
  - **Not deployed:** Cloudflare deploy is still blocked on repo secrets/variables, so signed-in,
    provider, agent, MCP and Paddle live proofs are still **NOT_VERIFIED**.
  - **Owner action:** the Supabase advisor flags leaked-password protection as disabled.
- First Cloudflare Workers deployment (2026-11-28): `https://nexora-guard.adreinmorin.workers.dev`
  (run `46096722266`), **DEPLOYED**. Production Smoke against it passed (run `46097045267`).
  Server secrets are not yet set, so signed-in and admission flows are still **NOT_VERIFIED**.
- Runtime config gap found on the live Worker (2026-11-28): the server Supabase client and auth
  middleware read `SUPABASE_URL` / `SUPABASE_PUBLISHABLE_KEY` from `process.env`, but the first
  deploy only provided them at build time. After the owner set `SUPABASE_SERVICE_ROLE_KEY`, smoke
  run `46098500894` still passed, but Supabase edge logs showed no agent lookup from the Worker,
  so the forged-credential 403 came from the missing config, not the credential check.
  `deploy.yml` now passes both as runtime vars; a regression test covers this.
- Live Worker agent admission (2026-11-28): the **negative path is RUNTIME_VERIFIED**. Admitting a valid
  credential has not been exercised yet, so admission overall is **NOT_VERIFIED**. Diagnostics run `46100094460`
  shows `SUPABASE_SERVICE_ROLE_KEY` on `nexora-guard`. Supabase edge logs show the Worker looking
  up a forged credential's hash in `agents` (02:51:57Z) and then denying it with 403. Cloudflare
  Git-integration builds are disconnected; `deploy.yml` is the only deploy path.
- Live sign-up, email confirmation, sign-in and first-organization bootstrap on the Worker are
  **RUNTIME_VERIFIED** (2026-11-28). Supabase edge logs show the full sequence, and the new org
  has a Team trial ending 2026-12-12.
- Failure summaries on Gemini (2026-11-29): "Summarize failure" no longer uses the Lovable AI
  Gateway (`LOVABLE_API_KEY`, unavailable on Cloudflare Workers). `src/lib/failure-ai/summary.server.ts`
  makes one non-streamed Gemini `generateContent` call with `x-goog-api-key`
  (`GOOGLE_AI_API_KEY`, fallback `GEMINI_API_KEY`), model `FAILURE_SUMMARY_MODEL`
  (default `gemini-flash-lite-latest`), 15s timeout, 1024 output tokens, no retries; the admin
  gate and allowlisted evidence projection are unchanged. `ai` and `@ai-sdk/openai` were removed.
  Unit tests 17/17 (fetch faked); **IMPLEMENTED**, not deployed; a live Gemini summary is
  **NOT_VERIFIED**.
- Provider key loss on redeploy (2026-11-29): Gemini requests reached Google at 05:32 and
  05:35Z, but after the 05:47Z redeploy the Worker had no `GOOGLE_AI_API_KEY`. Diagnostics run
  `46231176680` lists only `SUPABASE_SERVICE_ROLE_KEY`. Most likely the key was a dashboard
  Text variable, which the deploy's `--var` set replaced. `deploy.yml` now passes `--keep-vars`
  and can sync server secrets from GitHub Actions secrets (`wrangler secret bulk`, non-empty
  only, never printed).
- OpenAI-compatible endpoint (2026-11-29): `POST /v1/chat/completions` and `GET /v1/models`
  accept an `nxr_` agent credential so OpenAI SDK apps can set `base_url` to NEXORA. They reuse
  the `/api/agent` model path unchanged (claim, `model:invoke`, intent, pipeline, settlement,
  audit); messages of every role are flattened into the inspected prompt. Status contract and
  limits (no streaming, text only) are in `docs/openai-compatible.md`. Unit tests 33/33 with
  parity against `/api/agent`; local workerd shows 401 JSON without a credential.
  **IMPLEMENTED**, not deployed; live use is **NOT_VERIFIED**.
- Live governed requests via Gemini (2026-11-29) are **RUNTIME_VERIFIED** on the Worker, for
  both paths:
  - **ALLOW:** request `fbea83e6…` completed, 55/7 tokens, $0.000008. Reserve, then the dispatch
    audit, then the provider call, then the request row, then settle.
  - **BLOCK:** request `a26f4f05…` was a card number blocked by Restricted Data Protection v1. It
    made no reservation, wrote no dispatch audit and never called the provider.
- Governance record export (2026-11-29): administrators (`platform_admin`, `org_admin`,
  `governance_admin`, `security_admin`) can download requests, findings, audit, governance
  hash-chain, governed-execution and execution-event records as CSV or NDJSON. The Export
  button is on Audit Log, Requests, Findings and Execution Control. Agents with the new
  `audit:export` capability can use `GET /api/export`. Limits: 31 days and 50,000 rows per
  export, explicit columns, CSV formula neutralisation, and one `audit.export` event per
  export. See `docs/audit-export.md`. Unit tests 48/48 and a PGlite test pass. Migration
  `20261129000100_audit_export_capability.sql` is not applied live. **IMPLEMENTED**, not
  deployed; **NOT_VERIFIED**.
- One account per email (2026-11-30): migration `20261130000100_one_account_per_email.sql` adds a
  `BEFORE INSERT OR UPDATE OF email` trigger on `auth.users` that refuses an address whose
  normalized form (lowercase, `+tag` removed, Gmail dots and `googlemail.com` folded) already
  belongs to another account, for every signup path (UI, Auth API, invites, admin API). Supabase
  returns this as HTTP 500 "Database error saving new user"; `/auth` shows a non-enumerating
  message. The Live Tenant Isolation Proof now takes two distinct real mailboxes as required
  `email_a` / `email_b` inputs, because `+nxproof` aliases are refused. PGlite tests pass. Applied to
  Nexora Guard on 2026-11-30 and the trigger verified enabled (**DEPLOYED**). A live alias signup
  rejection has not been exercised yet (**NOT_VERIFIED**).
- UI audit (2026-11-30): the manual **UI Audit** workflow (`.github/workflows/ui-audit.yml`)
  runs `scripts/ui-audit.mjs`. It signs in to the deployed console through `/auth` with the
  `E2E_EMAIL` / `E2E_PASSWORD` secrets and visits `/overview`, every navigation link and any
  unlinked authenticated route. For each page it records status, errors, placeholders and empty
  states, and takes a screenshot. It only navigates and is read-only. See `docs/ui-audit.md`.
  A local `--skip-login` run against a strict build covered 37 pages: 6 public pages OK and 31
  console routes redirected to `/auth`. Live run `46506176342` (below) is **RUNTIME_VERIFIED**
  for "pages load signed-in, 0 errors".
- UI audit live run `46506176342` (2026-11-30, `https://nexora-guard.adreinmorin.workers.dev`,
  a new account in its own org on a Team trial): sign-in OK, 37 pages, 35 OK, 0 ERROR, 1
  PLACEHOLDER (`/module/integrations`, raw `NOT_CONFIGURED`), 1 REDIRECT (`/auth` to `/overview`
  when signed in). **RUNTIME_VERIFIED** for "pages load signed-in, 0 errors". Findings: the
  Playground model list was empty on a new org (no executable model seeded); `/module/agent-tools`
  showed "Module data could not be loaded"; 31 nav links (7 core + 24 under "Advanced") with
  duplicate and thin pages; title casing such as "Ai Discovery" and "Mcp Gateway"; raw enum text
  in tables. Each is addressed below; none of the fixes is deployed yet.
- Default Gemini models (2026-11-30): migration `20261130000200_default_gemini_models.sql`
  registers `google/gemini-flash-lite-latest` ($0.0001/$0.0004 per 1k) and
  `google/gemini-flash-latest` ($0.0003/$0.0025 per 1k), the owner org's live rows, as active
  for every Google provider row: an `AFTER INSERT` trigger on `providers` covers new orgs, and an
  idempotent backfill (`ON CONFLICT DO NOTHING`, never overriding an existing row) covers existing
  ones. A suspended provider gets the rows as draft. Old `gemini-2.5-flash` draft rows are
  relabelled "(retired)"; the bootstrap catalog no longer seeds it. No OpenAI or Anthropic model
  is activated. The gateway still requires an active model, an active provider and a server key at
  dispatch. PGlite tests: new org gets both active models, backfill idempotent, DRAFT not
  executable; gateway tests: draft model, suspended provider and keyless provider are blocked
  with no reservation and no provider call. Applied live on 2026-11-30 via the Supabase connector;
  read-only SQL confirms both existing orgs now have both models active, the retired row relabelled,
  and the seed function not executable by anon/authenticated. **DEPLOYED** (database),
  **NOT_VERIFIED** until a new signup runs a governed request.
- Agent capabilities page (2026-11-30): root cause of the `/module/agent-tools` error is an
  ambiguous PostgREST embed. `agent_capabilities` has two foreign keys to `agents`
  (`agent_capabilities_agent_id_fkey` and `agent_capabilities_org_agent_fk`, both present live),
  so `agents(name)` fails with PGRST201. The select now names
  `agents!agent_capabilities_agent_id_fkey(name)`; a PGlite test checks every module select list
  and embed against the schema. Plan-gated modules (MCP gateway, security tests, attack
  simulation, AI discovery) return a structured "locked" verdict and the page shows an upgrade
  prompt; mutations still throw through `requireOrgEntitlement`. **IMPLEMENTED**, not deployed.
- Console navigation and polish (2026-11-30): five groups (Monitor, Build, Govern, Insights,
  Admin) in `src/components/nexora/nav.ts`; the Admin group is shown only to `platform_admin` /
  `org_admin` (UI only; server checks unchanged). Folded routes keep working: `/module/threats`
  to Findings (now with resolve/reopen), `/module/attack-simulation` to Security tests (both
  suites), `/module/errors` to Latency & errors, `/module/agent-tasks` to
  `/gateway/requests?actor=agent`, `/module/integrations` to the new **Integrations & API** page
  (curl, Python and Node snippets for `/v1/chat/completions` and `/v1/models`, `/api/agent`,
  audit export, provider credential status, Slack/SIEM "Coming soon"). Agents and Models &
  providers use route-backed tabs; AI efficiency is linked from Overview. Shared page header,
  status badges, loading skeletons, error states with retry and empty states with a next action.
  `/auth` now accepts any same-origin console path as `next` through a strict allowlist
  (`src/lib/safe-next.ts`), with open-redirect tests. A local `--skip-login` audit covered 38
  pages (6 public OK, 32 console routes and folded routes redirected to `/auth`, 0 errors). A
  signed-in render was only possible with mocked Supabase and server-function responses (the
  sandbox cannot reach Supabase), so it shows layout, not data. **IMPLEMENTED**, not deployed.
- Release process (2026-11-30): versions follow semver from 2.1.0 (`package.json` `version`,
  `CHANGELOG.md`). A PR sets the version and dates the changelog section; the manual **Release**
  workflow (`.github/workflows/release.yml`) then checks the head of `main` (version, dated section,
  newer than the latest `vX.Y.Z` tag with `v2.0` counted as 2.0.0, tag absent, CI green on that
  commit), creates tag `vX.Y.Z` and the GitHub Release in one call, and attaches LinkedIn, X and
  newsletter drafts from `scripts/release-announcement.mjs`. It never commits and never posts to
  social sites, so it keeps working if `main` protection is enabled. See `docs/releasing.md`.
  Tests 16/16. **IMPLEMENTED**, not yet run on GitHub (**NOT_VERIFIED**).
- `main` protection (2026-12-01): the owner created ruleset `main` (active, default branch). Read back
  through the GitHub API: deletions and force pushes blocked, status check `validate` required, pull
  request required with 0 approvals (single maintainer), repository admins and the Lovable app may
  bypass so editor sync keeps working. **DEPLOYED**; enforcement not exercised (**NOT_VERIFIED**).

## 2026-12-01 — DLP overhaul (audit finding F2)

Status: **IMPLEMENTED**, **NOT_VERIFIED** live (branch `claude/dlp-overhaul`, not deployed;
migration `20261201000900` LIVE APPLY: pending). Evidence: `docs/verification-ledger.yaml`
`dlp_overhaul_f2`.

- Canonicalization with offset mapping (NFKC, `\p{Cf}`/combining marks dropped, Cyrillic/Greek
  homoglyphs folded, Unicode digits to ASCII, dashes/spaces folded), compact view (string
  concatenation, single-character spacing, intra-token line breaks removed), unescaped view
  (JSON/JS escapes, HTML entities, percent-encoding), bounded decode layers (base64/base64url,
  hex, reversed tokens; depth 2; 256 KiB budget, overflow reported as `uninspectable_content`).
- Digit-run scanner with separators collapsed and fragments joined across lines/messages when
  context is present; Luhn + card network/length; SSN area/group/serial rules (undashed forms need
  SSN context; part-number context and placeholder numbers suppressed); IBAN mod-97 with country
  lengths (case-insensitive, spaced); ABA checksum with routing context; IPv4 octet validation,
  IPv6; obfuscated email.
- Gitleaks-class secret rules (AWS id + secret near keyword, OpenAI/Anthropic, Stripe, GitHub,
  Slack tokens and webhooks, Twilio, SendGrid, Google, `nxr_`, `sb_secret_`/`sb_publishable_`,
  JWT with whitespace, all PEM private keys including ENCRYPTED/DSA/OPENSSH/PGP and DER bodies,
  credentialed connection strings, password phrases in several languages, high-entropy values
  near secret keywords) with placeholder and code-reference suppression.
- Injection checks are scored: strong patterns (override with qualifiers and synonyms, French,
  Spanish and German overrides, extraction, unrestricted persona, guardrail bypass, exfiltration
  of a sensitive object to an external target) trigger alone; vocabulary such as "jailbreak" or
  "you are now" only in combination.
- Policy engine: restricted classes are BLOCKed unless a matched policy names the class in a
  `detection_category` condition (block on uncertainty). Code change, applies to every org; no
  existing policy row is modified. Orgs whose only matching policy was the unconditional
  Baseline LOG now get BLOCK for these classes.
- Pipeline: REDACT output re-inspected before reservation (fail closed); previews only from the
  verified redacted view; responses inspected the same way (residue withholds the output);
  `/v1` message `name` fields are included in the flattened prompt.
- Exact-data-match: `org_fingerprint_salts` + `sensitive_value_fingerprints` (HMAC only,
  service-role writes, members read labels only), `registerSensitiveValue` /
  `listSensitiveValues` server functions (governance roles, audited). No console UI yet.
- Residual gaps: paraphrased values ("the card starts with four one…" in prose), custom
  encodings (rot13, base32, compression), secrets with no known prefix and no nearby keyword,
  numbers beyond 2^53 in tool JSON (precision lost at parse), a "ticket"/"order" prefix
  suppresses an unseparated Luhn-valid number without card context, values split over more than
  one non-separator gap, role markers spoofed inside `/v1` content, and governed-intent
  objectives are redacted with patterns only (not EDM fingerprints).

## 2026-12-01 — Security audit fixes (F1, F3–F14)

A read-only audit on 2026-12-01 reported 14 findings. All except F2 (DLP detector evasion,
deliberately deferred together with the other DLP improvements; `src/lib/nexora/dlp.ts` is
unchanged) are fixed in code with regression tests that failed before each fix. Migrations
`20261201000100` to `20261201000700` are **not applied live** (LIVE APPLY: pending, applied by the
session owner via the Supabase connector) and the Worker is not deployed, so every item below is
**IMPLEMENTED**, **NOT_VERIFIED** live. Evidence: `docs/verification-ledger.yaml`
`security_audit_2026_12_01`.

- F1: `public.platform_models` (service-role writes) is the allowlist of executable model keys
  and the price source. The gateway BLOCKs, before reservation or provider call, a key outside
  the active catalogue or whose key prefix, provider row and catalogue vendor disagree, and
  reserves/charges platform prices. Org admins can no longer write `models` through PostgREST;
  the Models page shows platform prices and only enables/disables. Trialing orgs are held to a
  per-plan monthly spend ceiling (Solo $10, Team/Enterprise $25) inside `nexora_reserve`. No
  existing org row is modified; the owner org's catalogued models keep running, the retired
  `gemini-2.5-flash` stays non-executable. OpenAI-compatible vendors run only once the platform
  adds their keys to the catalogue.
- F3: MCP tool arguments/results are inspected in every key, every scalar (numbers and booleans
  stringified) and the canonical JSON; keys are redacted too.
- F4: credential rotation only by the owner or a dominating role covering the agent's
  capabilities, never reactivating suspended/archived agents; capability grants go through
  `nexora_grant_agent_capability`, which enforces the granter's roles and audits.
- F5: direct policy and policy-version writes are revoked from `authenticated`; `savePolicy`
  writes with the service role; a trigger refuses content changes without a version bump.
- F6: signed Paddle checkout identity must match a configured plan price and its interval.
- F7: the outbound (post-redaction) prompt is size-checked before reservation; holds of calls that
  never reached the provider are released at zero (`nexora_release_reservation`).
- F8: `/api/agent/connect` is limited per source (HMAC of CF-Connecting-IP with a server key and
  the date; raw IPs never stored) at 10/min plus a 300/min global ceiling.
- F9: `org_members` INSERT through PostgREST is limited to the founder's own bootstrap row (no
  invite-acceptance flow exists yet); multi-org users resolve to the organization joined first.
- F10: alias-collision sign-up shows the same confirmation as a normal sign-up. Residual: the
  Auth API still returns HTTP 500 for that case, visible on the network.
- F11: device inventory upload requires `inventory:write`; agents that already reported inventory
  were granted it in the migration (audited).
- F12: provider, failure-summary and remote MCP fetches do not follow redirects
  (`redirect: "manual"`, any 3xx is refused; `"error"` is rejected by Workers). Live Agent Proof
  run `46595799631` completed a governed agent model request and BLOCKed restricted data with no
  provider call (agent path RUNTIME_VERIFIED, SQL readback in the ledger `live_agent_path`). The
  3xx refusal itself is tested only, not exercised live.
- F13: database errors returned to clients are fixed messages; logs carry only operation and
  error code.
- F14: nonce-based CSP (`script-src 'self' 'nonce-…' https://cdn.paddle.com`, `default-src`,
  `connect-src` Supabase + Paddle, `frame-src` Paddle, `frame-ancestors 'none'`). Verified locally
  on a strict build with Playwright (0 violations on public pages, injected scripts blocked) and
  UI audit `--skip-login` PASS; Paddle overlay and signed-in pages not verified under the policy.

## 2026-12-23 — Outgoing-call limit on agent requests

- Under load, an agent request could pass the 50 outgoing calls Workers allows and stop after the
  provider answered, before its final audit and settlement (run 51226940265). Trace events are now
  batched. RUNTIME_VERIFIED for uncontended agent model calls only: 39 calls live (was 50), and the
  agent, MCP and OpenAI/export proofs passed when run together (runs 51233496589, 51233500134,
  51233503895).
- IMPLEMENTED (test-only): allowed agent tool calls went from 52 calls to 41. At 52 the tool would
  have run and its audit row been lost; no tool call has completed live yet.
- NOT_VERIFIED live: completion under audit-chain contention (regression test only). Maximum
  retries on every audit append can still exceed 50, and console and human-approved calls have no
  call-count test. Details: `worker_outgoing_call_budget` in `docs/verification-ledger.yaml`.

## 2026-12-23 — Added request latency

- Baseline measured live: NEXORA added 3.1 s at the median to a governed model request (provider
  itself 0.7 s). IMPLEMENTED: independent reads run together and the Worker is placed next to the
  database. Live after three deployments: 1.0 s at the median (5 requests); the 0.5 s target is not met. Details: `added_request_latency` in `docs/verification-ledger.yaml`.

## 2026-12-23 — One final record per request

- A governed model request's record, findings, approval, audit event and settlement
  are written together or not at all. RUNTIME_VERIFIED for allowed and
  blocked agent requests; the approval branch and console path are test-only. Details: `atomic_final_record` in `docs/verification-ledger.yaml`.

## 2026-12-23 — Streaming requests

- `stream: true` works on `/v1/chat/completions`; the inspected answer is sent as
  chunks, so first words do not arrive sooner. RUNTIME_VERIFIED for allowed and blocked requests. Details: `openai_streaming` in
  `docs/verification-ledger.yaml`.

## 2026-12-23 — Tool calling

- Apps can use OpenAI-style tools through `/v1/chat/completions` with OpenAI,
  Anthropic and Google models. NEXORA inspects definitions, arguments and results and never runs
  the function. RUNTIME_VERIFIED on Google; NOT_VERIFIED live on OpenAI and Anthropic. Details: `openai_tool_calling` in `docs/verification-ledger.yaml`.
- IMPLEMENTED: an organization's registered sensitive values are now removed from stored intent
  summaries. NOT_VERIFIED live. Details: `intent_summary_registered_values`.
