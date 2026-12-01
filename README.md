# NEXORA

AI Security, Governance & Control Plane

NEXORA sits between organizations and the models, applications, agents and MCP
tools they use. It applies deterministic security policy, sensitive-data
controls, budget admission, human approvals and audit logging before traffic is
sent to a model provider or remote tool.

> Release status: private release candidate. OpenAI execution, agent consent,
> MCP controls and Paddle-ready plan entitlements are implemented. Paddle
> checkout is intentionally disabled until a seller account, approved domain,
> products, prices and verified webhook destination are configured.

## What works

- Tenant-scoped Supabase authentication and row-level security.
- Native OpenAI Responses, Anthropic Messages and Google Gemini adapters, plus
  a bounded OpenAI-compatible adapter for additional vendors and private
  gateways.
- Request and response DLP, secret detection and prompt-injection checks.
- Versioned deterministic policies with block, redact, log and approval actions.
- Atomic budget and subscription-quota admission.
- Single-use, separation-of-duties human approvals.
- Explicit agent consent, scoped credentials, revocation and usage/cost totals.
- Native agent HTTP and MCP endpoints plus governed remote MCP invocation.
- OpenAI-compatible `/v1/chat/completions` and `/v1/models` for existing OpenAI
  SDK apps, governed by the same pipeline. See
  [`docs/openai-compatible.md`](docs/openai-compatible.md).
- Security fixtures, findings, request history, cost and audit views.
- Read-only, tenant-scoped CSV/NDJSON export of requests, findings, audit,
  governance hash-chain and execution records from the console or
  `GET /api/export`. See [`docs/audit-export.md`](docs/audit-export.md).
- Solo, Team and Enterprise plan records with server-enforced resource limits.

## Plans

| Plan       |                     Price |      Seats |     Agents | Requests/month | Audit retention |
| ---------- | ------------------------: | ---------: | ---------: | -------------: | --------------: |
| Solo       |    $49/month or $490/year |          1 |          3 |         25,000 |         30 days |
| Team       | $399/month or $3,990/year |         10 |         25 |        250,000 |        180 days |
| Enterprise |    Custom annual contract | Contracted | Contracted |     Contracted |      Contracted |

Model-provider charges and custom implementation work are separate. New
organizations receive a 14-day Team trial.

## Architecture

```mermaid
flowchart TD
    Client["App or agent"] --> Auth["Authentication and tenant resolution"]
    Auth --> Inspect["DLP and injection inspection"]
    Inspect --> Policy["Policy and approval decision"]
    Policy --> Admission["Plan quota and budget reservation"]
    Admission --> Provider["OpenAI or approved MCP tool"]
    Provider --> Response["Response inspection"]
    Response --> Audit["Usage, findings and audit"]
```

Security decisions are deterministic server code. Models never decide the
policies that govern them.

## Requirements

- Bun 1.4.2 (package manager; `bun.lock` is the committed lockfile)
- Node.js 24+ (the test scripts run under Node's built-in test runner)
- A Supabase project
- At least one supported model-provider credential for live model execution
- Paddle account and approved domain for paid checkout (optional until billing is enabled)

## Server configuration

Required for the control plane:

```text
SUPABASE_URL
SUPABASE_PUBLISHABLE_KEY
SUPABASE_SERVICE_ROLE_KEY
```

Configure one or more model providers for live execution:

```text
OPENAI_API_KEY                  # OpenAI Responses API
ANTHROPIC_API_KEY               # Anthropic Messages API
GOOGLE_AI_API_KEY               # Google Gemini
NEXORA_<VENDOR>_API_KEY         # OpenAI-compatible vendor
NEXORA_<VENDOR>_BASE_URL        # required for compatible vendors
```

Optional remote MCP configuration:

```text
MCP_ALLOWED_ORIGINS=https://trusted-mcp.example
MCP_TOKEN_<SERVER_UUID>=server-bearer-secret
```

Paddle activation requires a client token, signed checkout secret, webhook
secret and four recurring price IDs. See [`docs/billing.md`](docs/billing.md).
Never put server secrets in `VITE_` variables.

Optional Slack operational alerts:

```text
NEXORA_ENVIRONMENT=production
SLACK_WEBHOOK_URL=https://hooks.slack.com/services/...
```

`SLACK_WEBHOOK_URL` must be an Incoming Webhook URL for `hooks.slack.com`
(or Slack Gov). It remains server-only. Nexora sends bounded operational
metadata only: severity, category, environment, route, HTTP status, provider
and event type. Prompts, request bodies, credentials, tenant identifiers and
user identifiers are intentionally excluded. Repeated identical runtime alerts
are deduplicated for 60 seconds. CI also uses the same secret to report failed
validation runs.

## Local development

Install exactly what `bun.lock` pins, then start the dev server:

```bash
bun install --frozen-lockfile
bun run dev
```

Use Bun for all dependency changes (`bun add`, `bun remove`) so `bun.lock`
stays the single lock source. Do not commit `package-lock.json`.

## Validation

Run the complete suite (the same checks CI runs):

```bash
bash scripts/verify-all.sh
```

Or run individual checks:

```bash
bun run test:gateway
bun run test:security
bun run test:hardening
bun run test:agents
bun run test:governance
bun run test:routes
bun run test:openai
bun run test:providers
bun run test:paddle
bun run test:billing
bun run test:database
bun run test:monitoring
bun run test:email
bun audit
bun run lint
bun run format:check
bunx tsc --noEmit
bun run build
```

The database test runs every repository migration in PGlite. It does not
replace live authentication, provider, Paddle sandbox, concurrency or browser
end-to-end testing.

## Releases

Live site: <https://nexora-guard.adreinmorin.workers.dev>

NEXORA uses semantic versioning from 2.1.0. The version lives in `package.json`, notable changes
in [`CHANGELOG.md`](CHANGELOG.md), and each release is a `vX.Y.Z` tag with a GitHub Release.
Add a line under `[Unreleased]` in every PR. To ship, merge a PR that sets the version and dates
the changelog section, then run **Actions → Release** with that version. The workflow tags `main`,
publishes the release and attaches LinkedIn, X and newsletter drafts (never posted automatically).
See [`docs/releasing.md`](docs/releasing.md).

## GitHub workflows

| Workflow                  | When it runs                | What it does                                                |
| ------------------------- | --------------------------- | ----------------------------------------------------------- |
| CI                        | Every PR and push to `main` | Lint, format, types, build and every test suite             |
| Deploy                    | After CI passes on `main`   | Builds and deploys the Cloudflare Worker                    |
| Release                   | Manual                      | Tags `vX.Y.Z`, publishes the GitHub Release and post drafts |
| UI Audit                  | Manual                      | Signs in and checks every console page (read-only)          |
| Production Smoke          | Manual                      | Probes public and protected endpoints on the live site      |
| Live Tenant Isolation     | Manual                      | Proves one organization cannot read another's data          |
| Worker Diagnostics        | Manual                      | Lists Worker secret names and captures logs for one request |
| Configure Main Protection | Manual (admin token)        | Applies the branch-protection rules for `main`              |
| Repository Cleanup        | Manual (dry run by default) | Deletes merged branches; archives then deletes stale ones   |

Stale branches removed by Repository Cleanup are kept under the hidden ref `refs/archive/<branch>`
and can be restored with
`git fetch origin refs/archive/<branch>:refs/heads/<branch> && git push origin <branch>`.

## Deployment order

1. Apply every migration in `supabase/migrations`.
2. Configure server secrets.
3. Deploy the application from `main`.
4. Test a blocked request, redacted request and permitted OpenAI request.
5. Test agent consent, one-time credential exchange, usage totals and revocation.
6. Complete Paddle sandbox checkout and webhook lifecycle tests before enabling
   plan purchase buttons.

## Security boundaries

- Provider and agent credentials are server-only; raw agent credentials are
  returned once and stored only as SHA-256 digests.
- Database, policy, budget, audit and provider-readiness failures stop dispatch.
- DLP is heuristic and does not guarantee detection of every sensitive value.
- Timed-out provider calls retain reservations until reconciled because the
  upstream provider may have charged them.
- Remote MCP endpoints require a deployment allowlist, explicit tool approval
  and per-agent grants.
- One account per person: a trigger on `auth.users` refuses an email whose
  normalized form (lowercase, `+tag` removed, Gmail dots and `googlemail.com`
  folded) already belongs to another account, on every signup path.

See [`docs/gateway-hardening.md`](docs/gateway-hardening.md) for detailed threat
boundaries and [`docs/billing.md`](docs/billing.md) for subscription controls.

## License

Private and proprietary. No license is granted for copying, redistribution or
production use outside the owner's organization.

## Security-sensitive deployment configuration

- Keep `SUPABASE_SERVICE_ROLE_KEY`, provider API keys, MCP bearer tokens,
  `PADDLE_WEBHOOK_SECRET`, `PADDLE_CHECKOUT_SIGNING_SECRET`, and
  `SLACK_WEBHOOK_URL` server-only.
- Configure `PROVIDER_ALLOWED_ORIGINS` for every non-default or OpenAI-compatible
  provider endpoint. Endpoints that are not HTTPS or not explicitly allowlisted
  fail closed.
- Configure `MCP_ALLOWED_ORIGINS` with exact trusted HTTPS origins. Redirects,
  IP literals, local hostnames, credentials in URLs, and unapproved origins are rejected.
- Copy `.env.example` into the deployment secret manager; never commit `.env`.
