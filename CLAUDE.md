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
