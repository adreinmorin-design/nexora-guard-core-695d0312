import { createFileRoute, Link } from "@tanstack/react-router";
import { LegalPage } from "@/components/legal-page";

const BASE = "https://nexora-guard.adreinmorin.workers.dev/v1";

export const Route = createFileRoute("/docs")({
  head: () => ({
    meta: [
      { title: "Quickstart — NEXORA" },
      {
        name: "description",
        content: "Govern an OpenAI SDK app in five minutes by swapping its base URL.",
      },
    ],
  }),
  component: Docs,
});

function Docs() {
  return (
    <LegalPage
      eyebrow="Docs"
      title="5-minute quickstart"
      summary="Point an existing OpenAI SDK app at NEXORA and see a request blocked before it reaches a provider."
    >
      <section>
        <h2>1. Get a key</h2>
        <p>
          Sign in, open <strong>Connect agent</strong>, grant <code>model:invoke</code> and copy the
          one-time <code>nxr_…</code> credential. Only its SHA-256 digest is stored.
        </p>
      </section>
      <section>
        <h2>2. Swap the base URL</h2>
        <pre>{`from openai import OpenAI
client = OpenAI(base_url="${BASE}", api_key="nxr_...")`}</pre>
        <p>
          <code>GET /v1/models</code> lists the model keys your organization can call.
        </p>
      </section>
      <section>
        <h2>3. Send an allowed call, then a blocked one</h2>
        <pre>{`client.chat.completions.create(model=MODEL,
  messages=[{"role": "user", "content": "Say hello"}])
client.chat.completions.create(model=MODEL,
  messages=[{"role": "user", "content": "Charge card 4111 1111 1111 1111"}])`}</pre>
        <p>
          The second call returns HTTP 403 with <code>code: "BLOCK"</code>. No provider call is
          made, so it uses no tokens and costs nothing.
        </p>
      </section>
      <section>
        <h2>4. See it in the console</h2>
        <p>
          Open <strong>Requests</strong>: the blocked row shows the decision, the matched rule and
          $0. The <code>x-nexora-request-id</code> response header is the row id.
        </p>
      </section>
      <section>
        <h2>More</h2>
        <ul>
          <li>
            <Link to="/status">Verification status</Link> of each control.
          </li>
          <li>
            <Link to="/pricing">Pricing</Link>.
          </li>
        </ul>
      </section>
    </LegalPage>
  );
}
