import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useEffect, useState } from "react";
import { listCatalog, listControlPlane } from "@/lib/nexora.functions";
import {
  DataTable,
  PageHeader,
  Panel,
  StatusBadge,
  primaryButton,
  secondaryButton,
} from "@/components/nexora/primitives";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/_authenticated/integrations")({
  head: () => ({
    meta: [
      { title: "Integrations & API — NEXORA" },
      {
        name: "description",
        content:
          "Call the governed OpenAI-compatible endpoint, the native agent API and the audit export API.",
      },
      { property: "og:title", content: "Integrations & API — NEXORA" },
      {
        property: "og:description",
        content: "Connect applications and agents to the NEXORA governed gateway.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: Integrations,
});

const FALLBACK_MODEL = "google/gemini-flash-lite-latest";

type Lang = "curl" | "python" | "node";

function snippets(origin: string, model: string): Record<Lang, string> {
  return {
    curl: `curl ${origin}/v1/chat/completions \\
  -H "Authorization: Bearer $NEXORA_AGENT_KEY" \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: $(uuidgen | tr 'A-Z' 'a-z')" \\
  -d '{"model":"${model}","messages":[{"role":"user","content":"Hello"}]}'

# Models this key's organization can call right now
curl ${origin}/v1/models \\
  -H "Authorization: Bearer $NEXORA_AGENT_KEY"`,
    python: `import os, uuid
from openai import OpenAI

client = OpenAI(
    base_url="${origin}/v1",
    api_key=os.environ["NEXORA_AGENT_KEY"],  # nxr_... agent key
    max_retries=0,  # a 502 may already be billed; do not retry blindly
)
response = client.chat.completions.create(
    model="${model}",
    messages=[{"role": "user", "content": "Hello"}],
    extra_headers={"Idempotency-Key": str(uuid.uuid4())},
)
print(response.choices[0].message.content)
print(response.model_extra["nexora"])  # request_id, decision, policy`,
    node: `import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "${origin}/v1",
  apiKey: process.env.NEXORA_AGENT_KEY, // nxr_... agent key
  maxRetries: 0, // a 502 may already be billed; do not retry blindly
});
const completion = await client.chat.completions.create(
  { model: "${model}", messages: [{ role: "user", content: "Hello" }] },
  { headers: { "Idempotency-Key": crypto.randomUUID() } },
);
console.log(completion.choices[0].message.content);`,
  };
}

function agentSnippet(origin: string, model: string) {
  return `curl ${origin}/api/agent \\
  -H "Authorization: Bearer $NEXORA_AGENT_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"kind":"model","modelKey":"${model}","prompt":"Hello","idempotencyKey":"'$(uuidgen | tr 'A-Z' 'a-z')'"}'

# Other task kinds: "read" (requests, findings, policies, status),
# "finding" (resolve or reopen) and "tool" (governed MCP tool call).`;
}

function exportSnippet(origin: string) {
  return `curl -fsS -H "Authorization: Bearer $NEXORA_AGENT_KEY" \\
  "${origin}/api/export?dataset=audit&from=2026-11-01&to=2026-11-08&format=json" \\
  -o audit.ndjson`;
}

function CodeBlock({ code, label }: { code: string; label: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <div className="relative">
      <button
        type="button"
        aria-label={`Copy ${label}`}
        onClick={() => {
          void navigator.clipboard?.writeText(code).then(() => setCopied(true));
        }}
        className="absolute top-2 right-2 rounded-md border border-border bg-surface px-2 py-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
      >
        {copied ? "Copied" : "Copy"}
      </button>
      <pre className="overflow-x-auto rounded-md border border-border bg-background p-4 pr-16 font-mono text-xs leading-relaxed">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function Section({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="space-y-3">
      <div>
        <h2 className="font-display text-lg font-semibold">{title}</h2>
        {description ? (
          <p className="mt-1 max-w-3xl text-sm text-muted-foreground">{description}</p>
        ) : null}
      </div>
      {children}
    </section>
  );
}

function Integrations() {
  const list = useServerFn(listControlPlane);
  const catalogFn = useServerFn(listCatalog);
  const providers = useQuery({
    queryKey: ["control-plane", "integrations"],
    queryFn: () => list({ data: { module: "integrations" } }),
    retry: false,
  });
  const catalog = useQuery({ queryKey: ["catalog"], queryFn: () => catalogFn({}) });
  const [lang, setLang] = useState<Lang>("curl");
  const origin =
    typeof window === "undefined" ? "https://<your-nexora-host>" : window.location.origin;
  const executable = ((catalog.data?.models ?? []) as any[]).find(
    (m) => m.status === "active" && m.execution_state === "CONFIGURED",
  );
  const model: string = executable?.model_key ?? FALLBACK_MODEL;
  const code = snippets(origin, model);

  return (
    <div className="space-y-8">
      <PageHeader
        title="Integrations & API"
        description="Send AI traffic through NEXORA from any application. Every call passes identity, policy, data protection, budget and audit checks before a provider is invoked."
        actions={
          <>
            <Link to="/connect-agent" className={primaryButton}>
              Get an agent key
            </Link>
            <Link to="/gateway/playground" className={secondaryButton}>
              Try in Playground
            </Link>
          </>
        }
      />

      <Section
        title="1. Get an agent key"
        description="Open Agents → Connections, name the connection and grant the model:invoke scope. Copy the one-time nxr_… key: NEXORA stores only its hash, it expires after 90 days and you can revoke it at any time. The organization always comes from the key."
      >
        <div className="flex flex-wrap gap-2">
          <Link to="/connect-agent" className={secondaryButton}>
            Connect an agent
          </Link>
          <Link to="/admin/ai-control" className={secondaryButton}>
            AI control (administrators)
          </Link>
        </div>
      </Section>

      <Section
        title="2. Call the OpenAI-compatible endpoint"
        description={`Point any OpenAI SDK at ${origin}/v1 and use the agent key as the API key. Supported: POST /v1/chat/completions (non-streamed, text only) and GET /v1/models (models that are active and have a configured provider). The model is a NEXORA model key such as ${model}.`}
      >
        <div role="tablist" aria-label="Language" className="flex gap-1">
          {(
            [
              ["curl", "curl"],
              ["python", "Python"],
              ["node", "Node.js"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={lang === key}
              onClick={() => setLang(key)}
              className={cn(
                "rounded-md px-3 py-1.5 text-sm transition-colors",
                lang === key
                  ? "bg-primary/10 font-medium text-primary"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
            >
              {label}
            </button>
          ))}
        </div>
        <CodeBlock code={code[lang]} label={`${lang} example`} />
        <Panel className="text-sm text-muted-foreground">
          <ul className="list-disc space-y-1 pl-5">
            <li>
              <span className="text-foreground">200</span> completed (with a{" "}
              <code className="font-mono text-xs">nexora</code> object: request id, decision,
              policy). <span className="text-foreground">202</span> held for approval: the model was
              not called. <span className="text-foreground">403</span> blocked by policy or missing
              scope. <span className="text-foreground">429</span> budget or quota.{" "}
              <span className="text-foreground">502</span> provider error.
            </li>
            <li>
              Not supported yet: streaming, tools or function calling, images and JSON mode. Output
              is capped at 1,024 tokens.
            </li>
            <li>
              Send an <code className="font-mono text-xs">Idempotency-Key</code> (UUID) so a retry
              is refused at admission instead of being dispatched twice.
            </li>
          </ul>
        </Panel>
      </Section>

      <Section
        title="Native agent API"
        description="POST /api/agent accepts one JSON task per call (32 KiB limit) with the same key, replay protection and rate limit (60 calls a minute). Model tasks run through the same governed pipeline as /v1/chat/completions."
      >
        <CodeBlock code={agentSnippet(origin, model)} label="agent API example" />
      </Section>

      <Section
        title="Audit export"
        description="Download requests, findings, audit, governance-chain and execution records as CSV or NDJSON (UTC range of up to 31 days, 50,000 rows). In the console use Export on the Audit log, Requests, Findings or Live execution pages. Over HTTP, GET /api/export needs a key with the audit:export scope."
      >
        <div className="flex flex-wrap gap-2">
          <Link to="/audit" className={secondaryButton}>
            Open Audit log export
          </Link>
        </div>
        <CodeBlock code={exportSnippet(origin)} label="export API example" />
      </Section>

      <Section
        title="Provider credentials"
        description="Whether the server holds a key for each provider. Configured means a key is present; a successful governed request is what proves the provider accepts it. Keys are never sent to the browser."
      >
        <DataTable
          columns={["Provider", "Vendor", "Status", "Server credential"]}
          minWidth={560}
          loading={providers.isLoading}
          error={providers.error}
          onRetry={() => void providers.refetch()}
          empty={{ title: "No providers registered" }}
          rows={((providers.data?.rows ?? []) as any[]).map((p) => [
            p.name,
            <span className="font-mono text-xs">{p.vendor}</span>,
            <StatusBadge value={p.status} />,
            <StatusBadge
              value={p.readiness}
              label={p.readiness === "CONFIGURED" ? "Configured" : "Not configured"}
            />,
          ])}
        />
        <Link to="/gateway/models" className="inline-block text-sm text-primary hover:underline">
          Manage models & providers →
        </Link>
      </Section>

      <Section title="Alerts and SIEM delivery">
        <DataTable
          columns={["Destination", "Status"]}
          minWidth={420}
          rows={[
            ["Slack alerts", <StatusBadge value="coming_soon" label="Coming soon" />],
            [
              "SIEM forwarding (Splunk, Datadog, Sentinel)",
              <StatusBadge value="coming_soon" label="Coming soon" />,
            ],
          ]}
        />
        <p className="text-xs text-muted-foreground">
          Neither is connected today. Until then, pull records with the audit export API.
        </p>
      </Section>
    </div>
  );
}
