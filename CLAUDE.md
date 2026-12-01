# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

# Nexora Guard: standing rules
- Mission: the most provably trustworthy AI runtime governance layer. Proof beats features.
- Status discipline: never set RUNTIME_VERIFIED without live evidence (run id, log, SQL readback). CI/test-only = IMPLEMENTED. Update the ledger in the same PR as the change.
- Every control ships with: a regression test that fails before the fix, a mutation check (remove the control, test must fail), and a deny-path test asserting 0 provider calls, 0 reservations, 0 remote MCP fetches.
- Fail closed. Deny by default. Never persist raw prompts, secrets, or arbitrary error text.
- Migrations: never replay DDL blindly. Write idempotent forward migrations. The owner applies them to live; you prepare and verify them.
- Never ask for, print, or commit secrets. Worker/provider keys go in deployment secrets only.
- Changes via PR with CI green. Smallest diff. No unrequested refactors.
- Run scripts/verify-all.sh before declaring done. Report: what changed, evidence, what remains NOT_VERIFIED. ≤8 lines.
- Tenant isolation is non-negotiable: any new table needs org_id, RLS, and a cross-tenant test.

## Efficiency
- Act, don't narrate. No recap of steps taken.
- Never read docs/ledger or CHANGELOG whole. grep for the section key you need, then read only that range.
- Use grep/glob before opening files. Read line ranges, not whole files.
- Run the narrowest check first (e.g. bun run test:gateway), and scripts/verify-all.sh only once before declaring done.
- Run independent tool calls in parallel.
- Use subagents (Explore) for broad searches so file dumps stay out of the main context.
- One roadmap item per session. Finish, update the ledger, stop.
- Don't re-read files you just edited.
- Commands: test `bun run test:<suite>` (suites: gateway, security, hardening, agents, providers, paddle, billing, database, monitoring, email, governance, mcp, routes, openai, export, failure-summary, config, release; one test: `node --import ./tests/resolve-ts.mjs --test --test-name-pattern "<name>" tests/<file>.test.mjs`), lint `bun run lint`, typecheck `bunx tsc --noEmit`, format `bun run format:check`, full gate scripts/verify-all.sh.
- Generated or noisy, never read: bun.lock, .output/, node_modules/, ui-audit/, src/routeTree.gen.ts.

## Architecture
- Stack: TanStack Start (React, file routes in `src/routes/`) built by Vite with the Nitro `cloudflare-module` preset; deployed as a Cloudflare Worker (`src/server.ts` sets the per-request CSP nonce). Supabase is the database and auth. Bun 1.4.2 manages deps; tests run on Node 24's test runner.
- Server boundary: `src/lib/*.functions.ts` hold TanStack server functions (`createServerFn` + `requireSupabaseAuth` from `src/integrations/supabase/auth-middleware.ts`); `*.server.ts` modules are server-only. `supabaseAdmin` (`client.server.ts`, service role) is used only server-side, always scoped by an `org_id` resolved from the caller's membership (`resolveWorkspace`), never from client input.
- HTTP APIs: `/v1/chat/completions`, `/v1/models` (OpenAI-compatible, `nexora/openai-compat.server.ts`), `/api/agent*` (agent bearer credentials `nxr_…`, device-flow connect/token, inventory), `/api/mcp`, `/api/export`, `/api/paddle/webhook`. Agent credentials are stored only as SHA-256 hashes; admission is `nexora_claim_agent`.
- Governed request path, `nexora/pipeline.ts` `runGovernedRequest`: DLP and injection inspection (`dlp.ts`) → deterministic policy evaluation (`policy-engine.ts` `evaluate`, highest-severity action wins: ALLOW < LOG < REDACT < REQUIRE_APPROVAL < BLOCK) → platform catalogue/vendor check → budget/quota/trial admission (`nexora_reserve`) → provider dispatch (`ai-gateway.server.ts` adapters, allowlisted HTTPS, no redirects) → response inspection → settle (`nexora_settle`) or release (`nexora_release_reservation`). Persistence goes through `makeStore` in `gateway.server.ts`. A deny never reaches the provider.
- Governance evidence: `governance-runtime.server.ts` creates an intent and a governed execution per call and appends hash-chained `governance_audit_events` (each with policy version); `execution-trace.server.ts` writes per-stage `execution_events`. Agents (`agents.server.ts`) and MCP tools (`mcp.server.ts`, `tool-policy.ts`) use the same pipeline plus capability and tool-grant checks.
- Database: `supabase/migrations/` is the schema source of truth (RLS on every table; privileged logic in `nexora_*` SQL functions with `search_path=''`, executable by `service_role` only). `src/integrations/supabase/types.ts` is generated.
- Tests: `tests/*.test.mjs`. TS is loaded via `tests/resolve-ts.mjs`; `tests/module-stubs.mjs` replaces the Supabase admin client with a fake set on `globalThis.__nexoraTestSupabaseAdmin`. `tests/database.test.mjs` replays every migration in PGlite. Live behaviour is proven only by the manual workflows in `.github/workflows/` and recorded in `docs/verification-ledger.yaml`.
