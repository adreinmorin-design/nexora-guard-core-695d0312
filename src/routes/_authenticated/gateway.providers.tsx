import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useState } from "react";
import { listCatalog } from "@/lib/nexora.functions";
import { getProviderKeys, revokeProviderKey, saveProviderKey } from "@/lib/provider-keys.functions";
import {
  DataTable,
  PageHeader,
  Panel,
  StatusBadge,
  secondaryButton,
  primaryButton,
} from "@/components/nexora/primitives";
import { CATALOG_TABS } from "@/components/nexora/sections";

export const Route = createFileRoute("/_authenticated/gateway/providers")({
  head: () => ({
    meta: [
      { title: "Providers — NEXORA AI Gateway" },
      {
        name: "description",
        content:
          "Registered AI providers, their credential posture and lifecycle status. Credentials are held server-side only.",
      },
      { property: "og:title", content: "Providers — NEXORA AI Gateway" },
      { property: "og:description", content: "Provider registry and credential posture." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: Providers,
});

const KEY_VENDORS = ["openai", "anthropic", "google"] as const;

function ProviderKeys() {
  const client = useQueryClient();
  const load = useServerFn(getProviderKeys);
  const save = useServerFn(saveProviderKey);
  const revoke = useServerFn(revokeProviderKey);
  const query = useQuery({ queryKey: ["provider-keys"], queryFn: () => load({}), retry: false });
  const [vendor, setVendor] = useState<(typeof KEY_VENDORS)[number]>("openai");
  const [key, setKey] = useState("");
  const [message, setMessage] = useState("");
  const refresh = async () => {
    await client.invalidateQueries({ queryKey: ["provider-keys"] });
    await client.invalidateQueries({ queryKey: ["catalog"] });
  };
  const saving = useMutation({
    mutationFn: () => save({ data: { vendor, key: key.trim() } }),
    onSuccess: async () => {
      setKey("");
      setMessage("Key saved. It is stored encrypted and cannot be shown again.");
      await refresh();
    },
  });
  const revoking = useMutation({
    mutationFn: (v: (typeof KEY_VENDORS)[number]) => revoke({ data: { vendor: v } }),
    onSuccess: async () => {
      setMessage("Key revoked and deleted.");
      await refresh();
    },
  });
  const info = query.data;
  const error = saving.error || revoking.error || query.error;
  return (
    <Panel className="mt-6">
      <h3 className="mb-1 text-sm font-semibold">Your provider keys</h3>
      <p className="mb-3 text-xs text-muted-foreground">
        Bring your own OpenAI, Anthropic or Google key. Your requests are billed by your provider to
        you. Keys are encrypted before storage, never shown again and removed when revoked.
        {info && !info.platformAccess
          ? " Your organization has no shared platform key, so a key is required to run models."
          : ""}
      </p>
      {info && !info.encryptionConfigured && (
        <p role="alert" className="mb-3 text-sm text-critical">
          Key storage is not available yet: the server encryption key is not configured.
        </p>
      )}
      <DataTable
        columns={["Vendor", "Key", "Added", "Action"]}
        empty={{
          title: "No keys added",
          body: "Add a key below to run models on your own account.",
        }}
        rows={(info?.keys ?? []).map((k) => [
          <span className="font-mono text-xs">{k.vendor}</span>,
          <span className="font-mono text-xs">…{k.key_hint}</span>,
          new Date(k.created_at).toLocaleDateString(),
          info?.canManage ? (
            <button
              className={secondaryButton}
              disabled={revoking.isPending}
              aria-label={`Revoke ${k.vendor} key`}
              onClick={() => {
                if (window.confirm(`Revoke and delete the ${k.vendor} key?`))
                  revoking.mutate(k.vendor as (typeof KEY_VENDORS)[number]);
              }}
            >
              Revoke
            </button>
          ) : (
            "—"
          ),
        ])}
      />
      {info?.canManage && info.encryptionConfigured && (
        <form
          className="mt-4 grid max-w-xl gap-3 text-sm"
          onSubmit={(e) => {
            e.preventDefault();
            setMessage("");
            saving.mutate();
          }}
        >
          <label>
            Vendor
            <select
              className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
              value={vendor}
              onChange={(e) => setVendor(e.target.value as (typeof KEY_VENDORS)[number])}
            >
              {KEY_VENDORS.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <label>
            API key
            <input
              className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-sm"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={key}
              onChange={(e) => setKey(e.target.value)}
              required
              minLength={20}
            />
          </label>
          <button className={primaryButton} disabled={saving.isPending || key.trim().length < 20}>
            Save key
          </button>
          <p className="text-xs text-muted-foreground">
            Saving replaces any existing key for this vendor.
          </p>
        </form>
      )}
      {error && (
        <p role="alert" className="mt-3 text-sm text-critical">
          {(error as Error).message}
        </p>
      )}
      {message && (
        <p role="status" className="mt-3 text-sm text-allow">
          {message}
        </p>
      )}
    </Panel>
  );
}

function Providers() {
  const fn = useServerFn(listCatalog);
  const { data, error, isLoading, refetch } = useQuery({
    queryKey: ["catalog"],
    queryFn: () => fn({}),
  });
  const providers = (data?.providers ?? []) as any[];

  return (
    <div>
      <PageHeader
        title="Models & providers"
        description="OpenAI, Anthropic and Google use native adapters. Other vendors use the OpenAI-compatible adapter when a base URL and server credential are configured."
        tabs={CATALOG_TABS}
      />
      <DataTable
        columns={[
          "Provider",
          "Vendor",
          "Adapter",
          "Server credential",
          "Server variable",
          "Status",
        ]}
        loading={isLoading}
        error={error}
        onRetry={() => void refetch()}
        empty={{ title: "No providers registered" }}
        rows={providers.map((p) => [
          p.name,
          <span className="font-mono text-xs">{p.vendor}</span>,
          p.adapter,
          <StatusBadge
            value={p.credential_state}
            label={p.credential_state === "CONFIGURED" ? "Configured" : "Not configured"}
          />,
          <span className="font-mono text-[10px]">{p.credential_variable}</span>,
          <StatusBadge value={p.status} />,
        ])}
      />
      <p className="mt-4 text-xs text-muted-foreground">
        Configured means the server holds a credential, not that the provider accepted it or that a
        model is entitled. Run a governed request to prove access.
      </p>
      <ProviderKeys />
    </div>
  );
}
