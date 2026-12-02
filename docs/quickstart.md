# 5-minute quickstart

Goal: point an existing OpenAI SDK app at NEXORA and see a request blocked in the console.

1. **Get a key (1 min).** Sign in → **Connect agent** → name it, grant `model:invoke` → copy the one-time `nxr_...` credential.
2. **Swap the base URL (1 min).** Nothing else changes in your code:

   ```python
   from openai import OpenAI
   client = OpenAI(base_url="https://nexora-guard.adreinmorin.workers.dev/v1", api_key="nxr_...")
   ```

   ```js
   import OpenAI from "openai";
   const client = new OpenAI({
     baseURL: "https://nexora-guard.adreinmorin.workers.dev/v1",
     apiKey: "nxr_...",
   });
   ```

3. **Pick a model (30 s).** `GET /v1/models` lists the keys your organization can call.
4. **Send an allowed call, then a blocked one (1 min).** The second contains a test card number, so DLP and policy block it before any provider call (HTTP 403, `code: "BLOCK"`, no tokens, no cost):

   ```python
   client.chat.completions.create(model=MODEL, messages=[{"role": "user", "content": "Say hello"}])
   client.chat.completions.create(model=MODEL, messages=[{"role": "user", "content": "Charge card 4111 1111 1111 1111"}])
   ```

5. **See it (1 min).** Console → **Requests**: the second row shows `BLOCK`, the matched rule and `$0`. The `x-nexora-request-id` response header is the row id.

Details and error shapes: `docs/openai-compatible.md`. Live proof: run 46853696784 (`docs/verification-ledger.yaml#openai_compatible_endpoint`).
