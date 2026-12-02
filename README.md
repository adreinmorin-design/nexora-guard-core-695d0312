# NEXORA

**AI security, governance and control plane.**

[![CI](https://github.com/adreinmorin-design/nexora-guard-core-695d0312/actions/workflows/ci.yml/badge.svg)](https://github.com/adreinmorin-design/nexora-guard-core-695d0312/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/adreinmorin-design/nexora-guard-core-695d0312?sort=semver)](https://github.com/adreinmorin-design/nexora-guard-core-695d0312/releases)

NEXORA sits in the execution path between an organization and the models, apps, agents and MCP
tools it uses. Every request is checked for identity, sensitive data, prompt injection, policy,
approvals and budget **before** a provider or tool is called, and every decision is recorded as
audit evidence.

**Live site:** <https://nexora-guard.adreinmorin.workers.dev> · **Status:** design-partner pilot.
Paid checkout stays off until the Paddle sandbox is verified.

## Features

- **Governed gateway**: deterministic, versioned policies (allow, log, redact, block, require
  approval), request and response DLP, secret detection and prompt-injection checks.
- **Providers**: native Google Gemini, Anthropic and OpenAI adapters, plus a bounded
  OpenAI-compatible adapter for other vendors and private gateways.
- **Drop-in API**: OpenAI-compatible `/v1/chat/completions` and `/v1/models`, so existing OpenAI
  SDK apps can route through NEXORA by changing the base URL
  ([guide](docs/openai-compatible.md)).
- **Agents and MCP**: explicit agent consent, scoped and revocable credentials, per-agent tool
  grants, and governed remote MCP calls.
- **Spend control**: atomic budget and plan-quota admission before any billable call.
- **Approvals**: single-use human approvals with separation of duties.
- **Evidence**: request history, findings, usage and cost, and a tenant-scoped CSV/NDJSON audit
  export ([guide](docs/audit-export.md)).
- **Multi-tenant by default**: Supabase authentication, row-level security on every table, one
  account per email address.

## How a request flows

```mermaid
flowchart LR
    A["App or agent"] --> B["Identity and tenant"]
    B --> C["DLP and injection checks"]
    C --> D["Policy and approvals"]
    D --> E["Budget and quota"]
    E --> F["Model provider or MCP tool"]
    F --> G["Response inspection"]
    G --> H["Usage, findings and audit"]
```

A denied request never reaches the provider. Security decisions are made by server code, never
by a model.

## Plans

| Plan       |                     Price |      Seats |     Agents | Requests/month | Audit retention |
| ---------- | ------------------------: | ---------: | ---------: | -------------: | --------------: |
| Solo       |    $49/month or $490/year |          1 |          3 |         25,000 |         30 days |
| Team       | $399/month or $3,990/year |         10 |         25 |        250,000 |        180 days |
| Enterprise |    Custom annual contract | Contracted | Contracted |     Contracted |      Contracted |

New organizations start with a 14-day Team trial. Model-provider charges are separate.

## Getting started

Requirements: Bun 1.4.2, Node.js 24+ (the test runner) and a Supabase project.

```bash
bun install --frozen-lockfile
bun run dev
```

`bun.lock` is the only lockfile: use `bun add` / `bun remove` for dependency changes.

## Configuration

Copy [`.env.example`](.env.example) into your deployment's secret manager. Never commit `.env`,
and never put a server secret in a `VITE_` variable.

| Variable                                              | Purpose                                                     |
| ----------------------------------------------------- | ----------------------------------------------------------- |
| `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`            | Supabase project (public)                                   |
| `SUPABASE_SERVICE_ROLE_KEY`                           | Server-side database access (secret)                        |
| `GOOGLE_AI_API_KEY` or `GEMINI_API_KEY`               | Google Gemini models and advisory failure summaries         |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`                 | Anthropic and OpenAI models                                 |
| `NEXORA_<VENDOR>_API_KEY`, `NEXORA_<VENDOR>_BASE_URL` | An OpenAI-compatible vendor in the platform model catalogue |
| `NEXORA_RATE_LIMIT_SALT`                              | Optional secret key for hashed agent-connect rate limits    |
| `PROVIDER_ALLOWED_ORIGINS`                            | HTTPS allowlist for non-default provider endpoints          |
| `MCP_ALLOWED_ORIGINS`, `MCP_TOKEN_<SERVER_UUID>`      | Remote MCP allowlist and per-server bearer tokens           |
| `SLACK_WEBHOOK_URL`, `NEXORA_ENVIRONMENT`             | Optional operational alerts (metadata only, never prompts)  |
| Paddle variables                                      | Paid checkout; see [`docs/billing.md`](docs/billing.md)     |

Endpoints that are not HTTPS or not allowlisted fail closed. Remote MCP origins with redirects,
IP literals, local hostnames or embedded credentials are rejected.

## Deployment

The app runs on Cloudflare Workers with Supabase.

1. Apply every migration in `supabase/migrations` to the Supabase project.
2. Store the server secrets as GitHub Actions secrets; the deploy workflow syncs them to the
   Worker.
3. Merge to `main`. When CI passes, **Deploy** builds and publishes the Worker.

See [`docs/deploy-cloudflare.md`](docs/deploy-cloudflare.md) for the full setup.

## Testing

```bash
bash scripts/verify-all.sh   # everything CI runs
```

Individual suites run with `bun run test:<name>`, for example `test:gateway`, `test:security`,
`test:database`, `test:openai` or `test:release`; see `package.json` for the full list. Lint,
format and types: `bun run lint`, `bun run format:check`, `bunx tsc --noEmit`.

The database suite runs every migration in PGlite. Live behaviour (authentication, providers,
billing, browser flows) is proven separately by the workflows below and recorded in
[`docs/verification-ledger.yaml`](docs/verification-ledger.yaml).

## GitHub workflows

| Workflow                  | When it runs                | What it does                                                |
| ------------------------- | --------------------------- | ----------------------------------------------------------- |
| CI                        | Every PR and push to `main` | Lint, format, types, build and every test suite             |
| Deploy                    | After CI passes on `main`   | Builds and deploys the Cloudflare Worker                    |
| Release                   | Manual                      | Tags `vX.Y.Z`, publishes the GitHub Release and post drafts |
| UI Audit                  | Manual                      | Signs in and checks every console page (read-only)          |
| Production Smoke          | Manual                      | Probes public and protected endpoints on the live site      |
| Live Tenant Isolation     | Manual                      | Proves one organization cannot read another's data          |
| Live Agent Proof          | Manual                      | Connects an agent, runs governed and blocked requests live  |
| Worker Diagnostics        | Manual                      | Lists Worker secret names and captures logs for one request |
| Configure Main Protection | Manual (admin token)        | Applies the branch-protection rules for `main`              |
| Repository Cleanup        | Manual (dry run by default) | Deletes merged branches; archives then deletes stale ones   |

`main` is protected: changes land through pull requests that pass CI. Branches removed by
Repository Cleanup are kept under `refs/archive/<branch>` and can be restored with
`git fetch origin refs/archive/<branch>:refs/heads/<branch> && git push origin <branch>`.

## Releases

NEXORA follows semantic versioning. Add a line under `[Unreleased]` in
[`CHANGELOG.md`](CHANGELOG.md) with every PR. To ship, merge a PR that sets the version and dates
the changelog, then run **Actions → Release**. Each release includes ready-to-post LinkedIn, X and
newsletter drafts (never posted automatically). See [`docs/releasing.md`](docs/releasing.md).

## Documentation

| Topic                               | Document                                                           |
| ----------------------------------- | ------------------------------------------------------------------ |
| Current status of every capability  | [`docs/current-state.md`](docs/current-state.md)                   |
| Evidence for each claim             | [`docs/verification-ledger.yaml`](docs/verification-ledger.yaml)   |
| Threat model and gateway hardening  | [`docs/gateway-hardening.md`](docs/gateway-hardening.md)           |
| Providers and model setup           | [`docs/providers.md`](docs/providers.md)                           |
| OpenAI-compatible API               | [`docs/openai-compatible.md`](docs/openai-compatible.md)           |
| Audit export                        | [`docs/audit-export.md`](docs/audit-export.md)                     |
| Live execution control and AI admin | [`docs/live-execution-control.md`](docs/live-execution-control.md) |
| Device AI discovery                 | [`docs/device-ai-discovery.md`](docs/device-ai-discovery.md)       |
| Billing and plans                   | [`docs/billing.md`](docs/billing.md)                               |
| Email                               | [`docs/email.md`](docs/email.md)                                   |
| Deployment                          | [`docs/deploy-cloudflare.md`](docs/deploy-cloudflare.md)           |
| UI audit                            | [`docs/ui-audit.md`](docs/ui-audit.md)                             |
| Releasing                           | [`docs/releasing.md`](docs/releasing.md)                           |
| Positioning and launch material     | [`docs/launch-kit.md`](docs/launch-kit.md)                         |

Contributors (human or AI) follow [`AGENTS.md`](AGENTS.md).

## Security boundaries

- Provider and agent credentials stay on the server; raw agent credentials are shown once and
  stored only as SHA-256 digests.
- A failure in the database, policy, budget, audit or provider-readiness checks stops dispatch.
- DLP is heuristic and does not guarantee detection of every sensitive value. It inspects a
  canonical view of the text (Unicode normalization, zero-width and homoglyph folding, digits
  folded to ASCII, separators collapsed), bounded decode layers (base64, hex, percent, JSON/HTML
  escapes, reversed tokens), validators (Luhn and card networks, SSN rules, IBAN mod-97, ABA),
  secret rules for common providers and private keys, scored injection checks, and each
  organization's registered sensitive values (salted HMAC fingerprints). Restricted data (cards,
  SSNs, bank identifiers, secrets, keys, registered values) is blocked unless a policy names the
  class; an unconditional logging policy never forwards it. Paraphrased or novel encodings can
  still pass.
- Timed-out provider calls keep their budget reservation until reconciled, because the provider
  may still have charged them.
- Remote MCP calls need a deployment allowlist, an approved tool definition and a per-agent grant.
- Executable models and their prices come from the platform model catalogue
  (`public.platform_models`); organizations can only enable or disable catalogue models.

## License

Private and proprietary. No license is granted for copying, redistribution or production use
outside the owner's organization.
