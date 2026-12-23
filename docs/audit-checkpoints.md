# Signed audit checkpoints and immutable evidence

NEXORA's governance audit is a hash chain per organization (`governance_audit_events`). Two
things make "logged means unalterable" checkable rather than a promise.

## 1. Evidence cannot be edited in the database

Migration `20261203000300` enforces, for `audit_events`, `governance_audit_events`,
`intent_lineage_events`, `decision_labels`, `execution_events`, `audit_checkpoints` and
`proof_runs`:

- a row trigger that rejects every UPDATE and DELETE (it fires for every role, including the
  table owner and service role);
- a statement trigger that rejects TRUNCATE;
- no UPDATE, DELETE or TRUNCATE privilege for `anon`, `authenticated` or `service_role`.

Not made immutable on purpose: `requests`, `approvals`, `governed_executions`, `tool_invocations`
and `governance_audit_heads`. They are lifecycle records that legitimately change state
(pending to settled, approved, finalized). Changes to them are still bound to the chain, because
every decision is also a chain event.

Limit: a database superuser or the platform operator can drop a trigger. Checkpoints below are
the defence for that case.

## 2. Signed checkpoints

Hourly (`.github/workflows/audit-checkpoints.yml`) the Worker, for every organization whose head
moved, verifies the chain since the previous checkpoint and signs
`nexora-checkpoint/v1 \n org \n position \n event_hash \n previous_checkpoint_hash|- \n key_id`
with Ed25519. The signing key is the Worker secret `NEXORA_CHECKPOINT_SIGNING_KEY` and is never
stored in the database. A broken chain or a head that disagrees with its event is **not** signed:
the run returns 409, fails the workflow and posts a security alert.

Verify offline with only the public key and exports:

```bash
curl -s https://<host>/api/checkpoint-key > key.json   # pin this value out of band
# export datasets "checkpoints" and "governance" from the console (NDJSON), then:
node scripts/verify-checkpoints.mjs --key key.json --checkpoints checkpoints.ndjson --governance governance.ndjson
```

Exit 0 means every signature, hash and checkpoint-to-checkpoint link is valid and the signed
event hashes match the exported chain.

## How the scheduled jobs authenticate

There is no shared secret. Each workflow requests GitHub's short-lived OIDC identity token
(audience `nexora-ops`) and the Worker verifies it against GitHub's published keys. A token is
accepted only for this repository, from the `main` branch, for a `schedule` or `workflow_dispatch`
run of a workflow in this repository. Anything else, or an unreachable key set, is refused.
Set `NEXORA_OPS_GITHUB_REPOSITORY` only if the repository is renamed.

## Key provisioning

`.github/workflows/provision-secrets.yml` generates the signing key and the customer-key
encryption key on the runner and stores them as Worker secrets. Nobody sees the values, so
**there is no backup**. Losing the signing key is harmless to old checkpoints (they verify with
the pinned public key); losing the encryption key means customers must re-enter provider keys.
The live key id is `a0b2d3c3888e0d03`, public `x` value
`AuCJIemI5A2q1cCA4oCZYc_d_Z4xsRDrrxVs96vw9G4` (pinned 2026-12-23).

## Limits (stated plainly)

- Anyone who holds the signing key AND the database could re-sign a rewritten history. Keep the
  key only as a deployment secret and pin the public key outside the service.
- Rewriting events after the latest checkpoint is detected only at the next checkpoint (up to
  about an hour; GitHub's cron can be late).
- The public key endpoint is served by the same service, so the first pin must be made
  out of band.
