# Provider configuration

NEXORA keeps provider credentials in deployment secrets. The browser only sees
`CONFIGURED` or `NOT_CONFIGURED`; it never receives a key, key length or
upstream error body.

## Native adapters

| Vendor        | Secret                                         | Optional endpoint    | Protocol                 |
| ------------- | ---------------------------------------------- | -------------------- | ------------------------ |
| OpenAI        | `OPENAI_API_KEY` or `OPEN_AI_PLATFORM_API_KEY` | `OPENAI_BASE_URL`    | Responses API            |
| Anthropic     | `ANTHROPIC_API_KEY`                            | `ANTHROPIC_BASE_URL` | Messages API             |
| Google Gemini | `GOOGLE_AI_API_KEY` or `GEMINI_API_KEY`        | `GOOGLE_AI_BASE_URL` | Gemini `generateContent` |

The default endpoints are the vendors' official public APIs. Keep provider keys
server-side and scope them to the minimum models and environments required.

The advisory "Summarize failure" feature (`src/lib/failure-ai/summary.server.ts`)
reuses the Google key and `GOOGLE_AI_BASE_URL` allowlist resolution, with model
`FAILURE_SUMMARY_MODEL` (default `gemini-flash-lite-latest`). It is called only
for a tenant-matched administrator with the allowlisted evidence projection, makes
one non-streamed `generateContent` call (15s timeout, 1024 output tokens, no
retries) and is not a governed execution. Without a key it reports "not configured".

## OpenAI-compatible vendors

For a vendor or internal gateway exposing the Chat Completions shape, use a
provider row whose `vendor` matches the model-key prefix and configure:

```text
NEXORA_<VENDOR>_API_KEY
NEXORA_<VENDOR>_BASE_URL
```

For example, model key `mistral/mistral-large-latest` reads
`NEXORA_MISTRAL_API_KEY` and `NEXORA_MISTRAL_BASE_URL`. This supports compatible
deployments such as Mistral, Groq, xAI, DeepSeek, Together, OpenRouter and
private gateways without pretending their API semantics are identical.

## Adding a model

Add a model to the organization registry with a vendor-prefixed key, current
context window, classification and pricing. A model remains blocked unless its
provider is active, its credential is configured and the model is active in the
tenant registry. Provider readiness does not prove entitlement; run a governed
non-sensitive request to verify access.

## Operations checklist

- Use separate credentials for development, staging and production.
- Restrict outbound egress to the provider endpoints you approve.
- Keep provider data-retention settings aligned with organizational policy.
- Set provider-side rate limits below the Nexora budget ceiling where possible.
- Reconcile ambiguous timeouts before retrying; the upstream call may have been billed.

## Bring your own key (BYOK)

The keys above are the platform's. They are used only for organizations that have been
granted platform access (`org_platform_key_access`); every other organization, including every
new one, must add its own OpenAI, Anthropic or Google key under **Models & providers → Your
provider keys** (organization admins only). Its requests are then billed by its own provider.

- Keys are sealed with AES-256-GCM using the deployment secret `NEXORA_KEY_ENCRYPTION_KEY`
  before they reach the database, bound to the organization and vendor, and decrypted only at the
  moment of the provider call. They are never returned, logged or audited (only the vendor and the
  last four characters). Revoking or replacing a key deletes the ciphertext.
- An organization's own key is preferred over the platform key. With no own key and no platform
  access the request is refused before any budget is reserved or provider called.
- Without `NEXORA_KEY_ENCRYPTION_KEY`, stored keys are ignored (fail closed) and the console says
  key storage is unavailable.
- Grant or remove platform access (owner only, service role):
  `INSERT INTO org_platform_key_access(org_id) VALUES ('<org id>');` or `DELETE FROM ... WHERE org_id = ...`.
- Only the three native vendors support bring-your-own-key; other OpenAI-compatible vendors still use
  deployment secrets. The advisory "Summarize failure" feature always uses the platform Google key.
