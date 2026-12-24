# Changelog

All notable changes to NEXORA are recorded here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions from 2.1.0 onwards follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). See [`docs/releasing.md`](docs/releasing.md)
for how releases are cut.

Each entry starts with a bold, customer-facing headline. The release announcement script uses
those headlines as highlights, in the order Added, Security, Changed, Fixed. End an entry with
`<!-- not-for-announcement -->` to keep it out of the social drafts.

## [Unreleased]

### Added

- **Registered sensitive values stay out of stored intent summaries.** They were already detected and
  blocked, but could be kept in plain text in the summary.
- **Tool calling.** Apps can use OpenAI-style tools through NEXORA with OpenAI, Anthropic and Google
  models. Function definitions, arguments and results are all inspected; your app still runs the
  function, never NEXORA.
- **Apps that stream now work.** `stream: true` is accepted on the OpenAI-compatible endpoint. The
  full answer is still inspected before any of it is sent, so first words do not arrive sooner.
- **Signed audit checkpoints.** Every hour NEXORA signs the head of each organization's audit chain
  with a key kept outside the database; the checkpoints export with the audit data and an offline
  script verifies them, so any later rewrite of history is detectable.
- **Audit evidence can no longer be edited.** Once logged, audit, governance, lineage, decision-label
  and execution-trace rows reject every update, delete and truncate, for every role.
- **Live proofs run nightly.** The agent, MCP and OpenAI/export proofs run on a schedule and their
  latest results appear on the public status page; a stale or missing result is never shown as passing.
- **Dry-run a policy on past traffic.** Before you switch a draft policy on, see how many of your
  recent requests it would have blocked, sent to approval or redacted; nothing is changed and no
  prompts are stored or read.
- **Five-minute quickstart.** Point an existing OpenAI SDK app at NEXORA by changing its base URL
  and see a request with a card number blocked in the console before it reaches a provider.
- **Public status page.** See which controls are proven on the live service and which are tested
  only; the page never claims more than the verification record.
- **Tool calls outside an agent's normal pattern need a human.** NEXORA learns the order in which
  each agent calls its tools and sends a call it has never made in that order to approval before
  the tool is contacted.
- **Observed risk for every MCP tool.** Each tool shows a risk score from your own organization's
  recent blocks and approvals.
- **Label governed decisions.** Administrators can mark a decision as a false positive, a confirmed
  incident and more, using fixed reasons; organizations can opt in to sharing anonymized label
  totals, published only when at least five organizations contribute.
- **Compliance evidence report.** An offline tool maps your audit export to SOC 2, ISO/IEC 42001
  and EU AI Act controls and checks the audit hash chain; it is evidence support, not a
  certification.
- **Archive MCP servers.** Archived servers free a slot in your plan; archiving is final.
- **Bring your own AI provider key.** Organization admins add their own OpenAI, Anthropic or
  Google key, stored encrypted and never shown again, so model usage is billed by their own
  provider. New organizations must add a key to run models.

### Security

- **Much harder to slip sensitive data past inspection.** Card numbers, SSNs, bank details,
  credentials and keys are now found when spaced, dotted, split across lines or messages, written
  in full-width or other scripts, hidden with zero-width characters or lookalike letters, or
  encoded (base64, hex, URL or JSON escapes). Redaction removes the whole value.
- **Restricted data is blocked unless you allow it.** Cards, SSNs, bank identifiers, secrets and
  keys are no longer forwarded by the baseline logging policy; a policy that names the data class
  is needed to allow or redact it.
- **Register your own sensitive values.** Administrators can register values such as project
  code names or account numbers; NEXORA stores only a salted fingerprint and blocks prompts and
  responses that contain them.
- **Fewer false alarms.** Order numbers, timestamps, part numbers, code that reads passwords from
  a vault and conversations about jailbreak research no longer trigger blocks or approvals.

- **Models and prices come from the platform catalogue.** Only models in NEXORA's platform
  catalogue can run, always at platform prices and through the matching provider; organizations
  choose which catalogue models are enabled. Trial workspaces have a monthly spend ceiling.
- **Agent credentials and permissions stay within your role.** Rotating an agent's credential
  needs the agent's owner or a more senior administrator and never reactivates a suspended
  agent; administrators can only grant agent permissions their own role allows.
- **Agent model lists match what can run.** The OpenAI-compatible `/v1/models` endpoint lists
  only models that the gateway will execute.
- **Every policy change is versioned and audited.** Policies can be changed only through the
  console, which records a new version and an audit event each time.
- **Stricter checkout verification.** Subscription updates are accepted only for the plan and
  billing interval that were actually purchased.
- **No budget held by requests that never left NEXORA.** Oversized prompts are refused before any
  budget is reserved, and a request stopped before reaching the provider releases its hold.
- **Deeper inspection of tool data.** Tool arguments and results are inspected in every field
  name and value, including numbers, and redacted before they are sent.
- **Fairer agent onboarding limits.** Connection requests are rate-limited per source as well as
  overall, using anonymous hashed keys; IP addresses are not stored.
- **Members join only with consent.** Organization membership can no longer be added directly
  through the database API, and users in several organizations always open the same workspace.
- **Sign-up does not reveal existing accounts.** Sign-up shows the same confirmation message
  whether or not an address is already in use.
- **Device inventory needs explicit permission.** Device inventory uploads require the
  `inventory:write` permission; existing device connectors keep working.
- **Provider requests never follow redirects**, so data and credentials only go to approved
  provider addresses.
- **Fewer internal details in error messages.** Database errors are shown as plain messages.
- **Content Security Policy.** Pages may only run NEXORA's own scripts and the payment provider's
  checkout script.

### Changed

- **A request's final record is all or nothing.** The request, its findings, any approval, the audit
  event and the budget settlement are now saved in one database transaction, so an answered request
  can no longer be left half-recorded.
- **Less waiting on every governed request.** NEXORA now reads its policy inputs together and runs
  next to its database, instead of making one distant round trip after another.
- **Tidier repository.** A Repository Cleanup workflow removes merged branches and archives stale
  ones (restorable at any time); outdated top-level notes and the generated test summary were
  removed. The README was rewritten: clearer feature list, configuration table, Cloudflare
  deployment steps, workflow list and a documentation index.

### Fixed

- **Busy organizations no longer lose the end of a request.** When several agents ran at once, a
  request could be stopped after the model answered, before its final audit entry and cost
  settlement were written. Model and tool requests now make fewer outgoing calls, leaving room
  for both.
- **The agent and console-user views of Requests show older activity.** Filtering requests by source now
  happens before the newest-100 limit, so agent requests are not hidden behind newer human traffic.
- **Examples and defaults only use models that can run.** The Integrations & API examples and the
  Playground default skip models whose provider is suspended.
- **The Playground default weighs both prices.** It ranks ready models by combined input and
  output price.

## [2.1.0] - 2026-11-30

A simpler console and an easier start: clearer navigation, a single page for connecting your apps,
and current Google Gemini models for new organizations.

### Added

- **Connect your apps from one Integrations & API page.** Copy-paste curl, Python and Node examples
  for the governed OpenAI-compatible `/v1` endpoint (`/v1/chat/completions` and `/v1/models`), the
  agent API and audit export, alongside the status of your provider credentials. Slack and SIEM
  integrations are listed as coming soon.
- **New organizations start with current Google Gemini models.** Gemini Flash-Lite (latest) and
  Gemini Flash (latest) are registered automatically for every organization with Google enabled.
  Existing organizations were backfilled without changing any model you had already configured.
  Every request is still checked for an active model, an active provider and a configured key
  before it is sent.
- **Read-only signed-in UI audit.** A manual workflow signs in to the console, opens every page and
  reports errors, placeholders and screenshots without changing any data. Its first run against
  the live console loaded all 37 signed-in pages with no errors. <!-- not-for-announcement -->

### Security

- **One account per email address, on every sign-up path.** An address is refused when it matches
  an existing account after normalization: letter case, `+tag` aliases and Gmail address variants
  are treated as the same mailbox. The sign-up page shows a neutral message that
  does not reveal whether an account exists.
- **Deep links now survive sign-in, safely.** After signing in you return to the console page you
  originally opened. Only same-site console paths are accepted; external sites, API paths and
  encoded redirect tricks fall back to Overview.

### Changed

- **Simpler navigation in five clear groups.** Console pages are grouped into Monitor, Build,
  Govern, Insights and Admin, replacing a long list of links. The Admin group is shown only to
  administrators; server-side permission checks are unchanged. Duplicate pages were merged and
  their old addresses redirect, so existing bookmarks keep working.
- **Clear upgrade prompts on plan-gated pages.** Pages that are not included in your plan now show
  an upgrade prompt instead of an error.
- **A more consistent console.** Shared page headers, status badges, sentence-case titles, and
  loading, error and empty states that point to a next step.

### Fixed

- **The Agent capabilities page loads again.** Administrators no longer see "Module data could not
  be loaded" on the agent tools page.
- **The Playground starts on the fastest model.** It now preselects the lowest-cost ready model
  (Gemini Flash-Lite on a new organization) instead of the first one alphabetically.
- **Retired Gemini model no longer offered.** `gemini-2.5-flash` is no longer added to new
  organizations, and existing entries are labelled "(retired)".

## [2.0.0] - 2026-11-29

Published as the hand-made release tag `v2.0` ("Patch and feature buff"). Recorded here as 2.0.0,
the baseline for semantic versioning.

### Added

- **Governed OpenAI-compatible endpoint.** `POST /v1/chat/completions` and `GET /v1/models` let
  existing OpenAI SDK apps point their base URL at NEXORA and pass through the same policy, data
  protection, budget and audit pipeline as the native agent API.
- **Governance record export.** Administrators can export requests, findings, audit, governance
  hash-chain and execution records as CSV or NDJSON from the console, and agents with the
  `audit:export` capability can use `GET /api/export`. Every export is tenant-scoped and audited.
- **AI failure summaries powered by Google Gemini.** Administrators can ask for a plain-language
  summary of a failed request. It sees only a limited view of the evidence, and its advice cannot
  change any governance decision.
- **Cloudflare Workers deployment** from `main` after CI passes, with server secrets kept
  server-side.
- **Operational alerts and email.** Critical Slack alerts and private IMAP/SMTP mail integration.
- **Billing groundwork.** Updated Solo, Team and Enterprise pricing and the legal policies needed
  for paid plans.

### Security

- **Row-level security hardening** with database, MCP, pipeline, provider and route enforcement
  tests.
- **Invalid sessions fail closed**, unauthenticated API calls return 401, and approval tokens are
  hidden.
- **Dependency advisories resolved** and CI restored to green.

### Fixed

- **Organization bootstrap** no longer deadlocks or fails on first sign-in.
- **Failed provider calls** no longer appear as completed.
- **Provider request evidence** is recorded across failure paths.

## [1.0.0] - 2026-09-20

Published as the hand-made release tag `Nexora-Guard` ("V.1.0.0.0"). Initial release of the NEXORA
AI governance and execution-control platform.

[Unreleased]: https://github.com/adreinmorin-design/nexora-guard-core-695d0312/compare/v2.1.0...HEAD
[2.1.0]: https://github.com/adreinmorin-design/nexora-guard-core-695d0312/compare/v2.0...v2.1.0
[2.0.0]: https://github.com/adreinmorin-design/nexora-guard-core-695d0312/compare/Nexora-Guard...v2.0
[1.0.0]: https://github.com/adreinmorin-design/nexora-guard-core-695d0312/releases/tag/Nexora-Guard
