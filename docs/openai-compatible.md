# OpenAI-compatible endpoint

NEXORA exposes a drop-in subset of the OpenAI Chat Completions API. An existing
application that uses an OpenAI SDK can set its `base_url` to NEXORA and every
call goes through the same governed path as the console and `/api/agent`
`kind:"model"` tasks: agent identity, replay and rate-limit admission, intent,
governed execution, DLP, secret and prompt-injection checks, deterministic
policy, approvals, budget reservation, provider dispatch, response inspection,
settlement and audit.

Status: **RUNTIME_VERIFIED** on the deployed host (live proof run 46853696784, P0.3b). See
`docs/verification-ledger.yaml#openai_compatible_endpoint`.

## Base URL

```
https://nexora-guard.adreinmorin.workers.dev/v1
```

| Method | Path                   | Purpose                                           |
| ------ | ---------------------- | ------------------------------------------------- |
| POST   | `/v1/chat/completions` | Governed chat completion, optionally streamed     |
| GET    | `/v1/models`           | Models the credential's organization can call now |

## Getting a key

1. Sign in, open **Connect agent**, name the connection and grant the
   `model:invoke` scope (your role must allow it).
2. Copy the one-time `nxr_...` credential. NEXORA stores only its SHA-256
   digest; it expires after 90 days and can be revoked from the same page.
3. Use it as the API key. The organization always comes from the credential;
   a request can never choose another tenant.

After that, applications send traffic directly; the console is not needed.

`model` is the NEXORA model key from your model registry, for example
`google/gemini-flash-lite-latest`. `GET /v1/models` lists the keys that are
active in your organization and whose provider credential is configured on the
server.

## Examples

Python (`openai` package):

```python
from openai import OpenAI

client = OpenAI(
    base_url="https://nexora-guard.adreinmorin.workers.dev/v1",
    api_key="nxr_...",  # NEXORA agent credential
)
response = client.chat.completions.create(
    model="google/gemini-flash-lite-latest",
    messages=[
        {"role": "system", "content": "Answer in one sentence."},
        {"role": "user", "content": "What does NEXORA do?"},
    ],
    extra_headers={"Idempotency-Key": "8f5e2a64-6a1e-4f0a-9d4b-3b2f1f0c9a10"},
)
print(response.choices[0].message.content)
print(response.model_extra["nexora"])  # request_id, decision, policy, redacted
```

JavaScript / TypeScript (`openai` package):

```ts
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "https://nexora-guard.adreinmorin.workers.dev/v1",
  apiKey: process.env.NEXORA_AGENT_KEY, // nxr_...
  maxRetries: 0, // see "Retries" below
});
const completion = await client.chat.completions.create(
  {
    model: "google/gemini-flash-lite-latest",
    messages: [{ role: "user", content: "What does NEXORA do?" }],
  },
  { headers: { "Idempotency-Key": crypto.randomUUID() } },
);
console.log(completion.choices[0].message.content);
```

curl:

```bash
curl https://nexora-guard.adreinmorin.workers.dev/v1/chat/completions \
  -H "Authorization: Bearer $NEXORA_AGENT_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: $(uuidgen | tr 'A-Z' 'a-z')" \
  -d '{"model":"google/gemini-flash-lite-latest","messages":[{"role":"user","content":"Hello"}]}'

curl https://nexora-guard.adreinmorin.workers.dev/v1/models \
  -H "Authorization: Bearer $NEXORA_AGENT_KEY"
```

## Request

| Field                                                        | Handling                                                                                                                    |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `model`                                                      | Required NEXORA model key (1-200 characters).                                                                               |
| `messages`                                                   | Required, 1-256 items. Roles `system`, `developer`, `user`, `assistant`, `tool`.                                            |
| `messages[].content`                                         | A string, or an array of `{type:"text", text}` parts. Other parts are 400.                                                  |
| `stream`                                                     | `true` returns the finished, inspected answer as stream chunks (see Streaming). `stream_options.include_usage` is honoured. |
| `max_tokens`, `max_completion_tokens`, `temperature`, `user` | Accepted and validated, but not forwarded: NEXORA controls generation (1,024 output-token cap).                             |
| `n`                                                          | Only `1`.                                                                                                                   |
| `tools`, `tool_choice`, `tool_calls`, role `tool`            | Supported for OpenAI, Anthropic and Google models (see Tool calling). Other vendors: 400 `tools_unsupported`.               |
| `parallel_tool_calls`                                        | `false` is rejected with 400 `unsupported_parameter`.                                                                       |
| `functions`, `function_call`                                 | Rejected with 400; use `tools`.                                                                                             |
| `response_format`, `logprobs`, `top_logprobs`                | Rejected with 400 `unsupported_parameter` (not silently ignored).                                                           |

The body is limited to 32 KiB (413 beyond that), the same limit as
`/api/agent`. Messages are flattened deterministically into the pipeline's
single prompt, in order, as `[role]\n<text>` blocks (`[role name=<name>]` when
a message has a `name`) separated by a blank line. DLP, secret and injection
inspection and the policy engine therefore see every role's text, including
system and assistant messages and message names, and inspect all messages as
one text, so a value split across messages or content parts is still
detected. The flattened prompt is limited to 20,000 characters.

`Idempotency-Key` (a UUID) is optional. When present it is the agent-call
claim key, the gateway request key and the budget reservation key; a reused
key is rejected at admission and never reaches the provider. Without it each
call gets a fresh UUID.

## Response

A completed call returns the OpenAI shape plus a `nexora` extension:

```json
{
  "id": "chatcmpl-<request id>",
  "object": "chat.completion",
  "created": 1764400000,
  "model": "google/gemini-flash-lite-latest",
  "choices": [
    {
      "index": 0,
      "message": { "role": "assistant", "content": "..." },
      "finish_reason": "stop"
    }
  ],
  "usage": { "prompt_tokens": 42, "completion_tokens": 7, "total_tokens": 49 },
  "nexora": {
    "request_id": "...",
    "decision": "ALLOW",
    "status": "completed",
    "policy": { "name": "...", "version": 3 },
    "redacted": false,
    "intent_id": "...",
    "execution_id": "..."
  }
}
```

`usage` comes from the provider's reported tokens, as recorded on the
gateway request. Every response for an admitted request also carries
`x-nexora-request-id` (when a request row was written) and `x-nexora-decision`
headers. A REDACT decision returns 200 with `nexora.redacted: true`; the
content is the governed (redacted) output.

## Streaming

`stream: true` makes apps that expect a stream work, but **the first words do not arrive sooner**.
NEXORA runs the whole request and inspects the full answer before sending any of it, because text
already sent cannot be taken back. The answer then arrives in one content chunk, a finish chunk, an
optional usage chunk and `[DONE]`.

Blocked and failed requests return the same status and JSON error as without streaming. A request
held for approval returns 202 with a single error event, so SDKs raise an error instead of showing
an empty answer.

## Tool calling

The model can ask your app to run a function. NEXORA returns that request to your app and **never
runs the function itself**; your app runs it and sends the result back in a `tool` message. (Tools
that NEXORA governs and runs are the separate MCP path.)

- Function definitions, arguments, results and the model's own arguments are inspected value by
  value under the same policies as text. A REDACT policy rewrites values inside the structure.
- The whole conversation, definitions included, counts towards the 20,000 character limit.
- `strict` is forwarded to OpenAI only; Google and Anthropic do not receive it.
- A tool call cut off at the output limit returns 502 `provider_error`, not a partial call.
- If redaction leaves a tool call unusable, the response is withheld with 403.

## Status codes

Errors use the OpenAI shape `{"error":{"message","type","code","param"}}`.
Errors after admission also include the `nexora` object. A pre-execution denial
(missing `model:invoke`, organization AI controls) returns `nexora.decision:
"DENY_EXECUTION"` with `execution_id`, `intent_id` and `rule_id`, and the
`x-nexora-execution-id` header, so it can be traced to the recorded denial.

| Status | `error.type`            | `error.code`                                                               | Meaning                                                                                                                                                                                                |
| ------ | ----------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 200    | -                       | -                                                                          | Completed (ALLOW, LOG or REDACT).                                                                                                                                                                      |
| 202    | `approval_required`     | `REQUIRE_APPROVAL`                                                         | Paused for human approval; the model was not called. `nexora.approval_id` identifies the approval. Approval executes in the console; the client does not receive that result on this call.             |
| 400    | `invalid_request_error` | e.g. `unsupported_content`, `tools_unsupported`, `context_length_exceeded` | Invalid body or header. Checked before admission.                                                                                                                                                      |
| 401    | `invalid_request_error` | `invalid_api_key`                                                          | Missing or malformed `Authorization: Bearer nxr_...`.                                                                                                                                                  |
| 403    | `permission_error`      | `admission_denied`                                                         | Unknown, revoked or expired credential, reused Idempotency-Key, or agent rate limit (60/minute).                                                                                                       |
| 403    | `permission_error`      | `permission_denied`                                                        | Agent lacks `model:invoke`, its owner lost authority, organization AI controls are off, or server persistence is unavailable. The denial is recorded.                                                  |
| 403    | `policy_violation`      | the decision, e.g. `BLOCK`                                                 | Blocked by policy (request or response), unknown/inactive model, quarantined intent. `message` is the recorded reason (no raw sensitive values).                                                       |
| 409    | `invalid_request_error` | `idempotency_key_reused`                                                   | The key was already used for a gateway request outside this agent's claim history.                                                                                                                     |
| 413    | `invalid_request_error` | `request_too_large`                                                        | Body over 32 KiB.                                                                                                                                                                                      |
| 429    | `insufficient_quota`    | `budget_exceeded`                                                          | Budget, per-request cost ceiling, plan request quota or subscription admission denied before dispatch. 429 (not 402) is used for every budget or quota denial, matching OpenAI's own quota convention. |
| 502    | `provider_error`        | `provider_error`                                                           | The provider call failed or timed out. The reservation is retained for reconciliation; do not retry automatically.                                                                                     |

OpenAI SDKs treat any 2xx as success, so a 202 surfaces as a completion object
without `choices`. Check for the `error` (and `nexora`) fields, for example
`response.model_extra.get("error")` in Python, before reading `choices`.

`GET /v1/models` returns 200 `{"object":"list","data":[{"id","object":"model","created","owned_by"}]}`,
401 for a missing or malformed credential and 403 for an unknown or inactive one.
Each listing consumes one agent-call claim (replay key and rate limit).

## Retries

OpenAI SDKs retry 409, 429 and 5xx by default. A 502 here may mean the provider
billed the call, and NEXORA keeps the reservation; set `max_retries=0` (Python)
or `maxRetries: 0` (JS), or send a fixed `Idempotency-Key` so a retry is
rejected at admission instead of dispatching twice.

## Limitations

- Streaming does not make the first words arrive sooner (see Streaming).
- Text and tool calls only: no images, audio, files, JSON mode or multiple choices.
- Generation parameters (`temperature`, `max_tokens`, `top_p`, ...) are not
  forwarded; output is capped at 1,024 tokens.
- Only Chat Completions and model listing; no Responses, Embeddings or legacy
  Completions endpoints.
- Approval-gated requests return 202 and are completed in the console, not
  delivered back to the caller.
