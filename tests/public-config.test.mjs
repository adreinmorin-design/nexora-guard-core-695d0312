import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  requirePublicSupabaseBuildConfig,
  resolvePublicSupabaseConfig,
} from "../src/integrations/supabase/public-config.ts";

const URL_VALUE = "https://example-project.supabase.co";
const KEY_VALUE = "sb_publishable_example_not_a_secret";

test("build config throws when both public Supabase values are missing", () => {
  assert.throws(
    () => requirePublicSupabaseBuildConfig({}),
    /Missing public Supabase build configuration: VITE_SUPABASE_URL \(or SUPABASE_URL\), VITE_SUPABASE_PUBLISHABLE_KEY/,
  );
});

test("build config throws when only the URL is missing", () => {
  assert.throws(
    () => requirePublicSupabaseBuildConfig({ VITE_SUPABASE_PUBLISHABLE_KEY: KEY_VALUE }),
    (error) =>
      error instanceof Error &&
      error.message.includes("VITE_SUPABASE_URL") &&
      !error.message.includes("VITE_SUPABASE_PUBLISHABLE_KEY (or"),
  );
});

test("build config throws when only the publishable key is missing", () => {
  assert.throws(
    () => requirePublicSupabaseBuildConfig({ VITE_SUPABASE_URL: URL_VALUE }),
    /VITE_SUPABASE_PUBLISHABLE_KEY \(or SUPABASE_PUBLISHABLE_KEY\)/,
  );
});

test("build config treats empty strings as missing", () => {
  assert.throws(
    () =>
      requirePublicSupabaseBuildConfig({
        VITE_SUPABASE_URL: "",
        VITE_SUPABASE_PUBLISHABLE_KEY: "",
      }),
    /Missing public Supabase build configuration/,
  );
});

test("build config rejects a non-http(s) URL", () => {
  assert.throws(
    () =>
      requirePublicSupabaseBuildConfig({
        VITE_SUPABASE_URL: "not a url",
        VITE_SUPABASE_PUBLISHABLE_KEY: KEY_VALUE,
      }),
    /not a valid URL/,
  );
  assert.throws(
    () =>
      requirePublicSupabaseBuildConfig({
        VITE_SUPABASE_URL: "javascript:alert(1)",
        VITE_SUPABASE_PUBLISHABLE_KEY: KEY_VALUE,
      }),
    /must use http\(s\)/,
  );
});

test("build config uses present VITE_ values", () => {
  assert.deepEqual(
    requirePublicSupabaseBuildConfig({
      VITE_SUPABASE_URL: URL_VALUE,
      VITE_SUPABASE_PUBLISHABLE_KEY: KEY_VALUE,
      SUPABASE_URL: "https://other.supabase.co",
      SUPABASE_PUBLISHABLE_KEY: "sb_publishable_other",
    }),
    { url: URL_VALUE, publishableKey: KEY_VALUE },
  );
});

test("build config accepts unprefixed SUPABASE_ values", () => {
  assert.deepEqual(
    requirePublicSupabaseBuildConfig({
      SUPABASE_URL: URL_VALUE,
      SUPABASE_PUBLISHABLE_KEY: KEY_VALUE,
    }),
    { url: URL_VALUE, publishableKey: KEY_VALUE },
  );
});

test("runtime resolution reports missing values instead of a fallback project", () => {
  const config = resolvePublicSupabaseConfig(undefined, undefined);
  assert.equal(config.url, undefined);
  assert.equal(config.publishableKey, undefined);
  assert.deepEqual(config.missing, ["SUPABASE_URL", "SUPABASE_PUBLISHABLE_KEY"]);
});

test("source contains no hard-coded Supabase project fallback", () => {
  const source = readFileSync(
    new URL("../src/integrations/supabase/public-config.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(source, /lovable\.cloud/);
  assert.doesNotMatch(source, /sb_publishable_[A-Za-z0-9_-]{10,}/);
});

test("vite config gates production builds on the public Supabase config", () => {
  const source = readFileSync(new URL("../vite.config.ts", import.meta.url), "utf8");
  assert.match(source, /requirePublicSupabaseBuildConfig\(env\)/);
  assert.match(source, /command === "build" && mode !== "development"/);
  assert.doesNotMatch(source, /SERVICE_ROLE_KEY"\]/);
});

test("wrangler.jsonc pins the worker name and compatibility date", () => {
  const raw = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  const json = JSON.parse(
    raw
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"))
      .join("\n")
      .replace(/,(\s*[}\]])/g, "$1"),
  );
  assert.equal(json.name, "nexora-guard");
  assert.match(json.compatibility_date, /^\d{4}-\d{2}-\d{2}$/);
  // Outbound fetch must use the public internet (same-account Workers are reached
  // like any other host, e.g. the live MCP proof fixture).
  assert.ok(json.compatibility_flags?.includes("global_fetch_strictly_public"));
  // The Worker runs next to the Supabase project's region.
  assert.equal(json.placement?.region, "aws:us-east-1");
});

test("strict mode is opt-in and only enabled by NEXORA_STRICT_PUBLIC_CONFIG=1", async () => {
  const { isStrictPublicConfig } =
    await import("../src/integrations/supabase/legacy-build-fallback.ts");
  assert.equal(isStrictPublicConfig({}), false);
  assert.equal(isStrictPublicConfig({ NEXORA_STRICT_PUBLIC_CONFIG: "0" }), false);
  assert.equal(isStrictPublicConfig({ NEXORA_STRICT_PUBLIC_CONFIG: "1" }), true);
});

test("legacy fallback is build-time only and the deploy workflow is strict", () => {
  const vite = readFileSync(new URL("../vite.config.ts", import.meta.url), "utf8");
  assert.match(vite, /!isStrictPublicConfig\(env\)/);
  const deploy = readFileSync(new URL("../.github/workflows/deploy.yml", import.meta.url), "utf8");
  assert.match(deploy, /NEXORA_STRICT_PUBLIC_CONFIG: "1"/);
  for (const file of ["client.ts", "public-config.ts"]) {
    const source = readFileSync(
      new URL(`../src/integrations/supabase/${file}`, import.meta.url),
      "utf8",
    );
    assert.doesNotMatch(source, /legacy-build-fallback/);
  }
});

test("deploy passes the public Supabase config to the Worker runtime", () => {
  // client.server.ts and auth-middleware.ts read process.env at runtime;
  // build-time VITE_* values alone leave the server unable to reach Supabase.
  const deploy = readFileSync(new URL("../.github/workflows/deploy.yml", import.meta.url), "utf8");
  assert.match(deploy, /--var "SUPABASE_URL:\$RUNTIME_SUPABASE_URL"/);
  assert.match(deploy, /--var "SUPABASE_PUBLISHABLE_KEY:\$RUNTIME_SUPABASE_PUBLISHABLE_KEY"/);
  // Server secrets must never be passed as plain Worker vars or build-time VITE_ values.
  for (const line of deploy.split("\n").filter((l) => l.includes("--var"))) {
    assert.doesNotMatch(line, /SERVICE_ROLE|API_KEY|WEBHOOK|SECRET/);
  }
  assert.doesNotMatch(deploy, /VITE_[A-Z_]*(SERVICE_ROLE|API_KEY|SECRET)/);
});

test("deploy syncs server secrets from GitHub without exposing them and keeps dashboard vars", () => {
  const deploy = readFileSync(new URL("../.github/workflows/deploy.yml", import.meta.url), "utf8");
  assert.match(deploy, /--var "NEXORA_ENVIRONMENT:production" \\\n\s+--keep-vars\n/);
  assert.match(deploy, /wrangler@4\.164\.0 secret bulk "\$file" --name nexora-guard/);
  for (const name of ["SUPABASE_SERVICE_ROLE_KEY", "GOOGLE_AI_API_KEY", "ANTHROPIC_API_KEY"]) {
    // Each value comes only from a GitHub secret into a SYNC_ env var.
    assert.match(deploy, new RegExp(`SYNC_${name}: \\$\\{\\{ secrets\\.${name} \\}\\}`));
    assert.doesNotMatch(deploy, new RegExp(`\\$SYNC_${name}`));
  }
  // Only non-empty secrets are sent, the temp file is private and removed, values are not printed.
  assert.match(deploy, /select\(\.value != ""\)/);
  assert.match(deploy, /umask 077/);
  assert.match(deploy, /trap 'rm -f "\$file"' EXIT/);
  assert.doesNotMatch(deploy, /cat "\$file"/);
});

test("P2.12: the public status page never claims more than the verification ledger", async () => {
  const { readFileSync } = await import("node:fs");
  const ledger = readFileSync("docs/verification-ledger.yaml", "utf8");
  const page = readFileSync("src/routes/status.tsx", "utf8")
    .replace(/\[\s+/g, "[")
    .replace(/,\s+/g, ", ");
  const status = (key) =>
    ledger.match(new RegExp(`\\n  ${key}:\\n(?:    .*\\n)*?    verification_status: (\\w+)`))?.[1];
  for (const [row, key] of [
    ["OpenAI-compatible /v1 endpoint", "openai_compatible_endpoint"],
    ["Audit export (/api/export)", "audit_export"],
    ["Tool risk scores", "tool_risk_scores"],
    ["Signed audit checkpoints", "audit_checkpoints_and_immutability"],
    ["Bring-your-own provider keys", "byok_provider_keys"],
    ["Agent behavior baselines → approvals", "agent_behavior_baselines"],
    ["Decision labels and learning consent", "decision_labels_learning_consent"],
    ["Compliance evidence report", "compliance_mapping"],
  ]) {
    const live = page.includes(`["${row}", "Live-verified"`);
    assert.ok(live || page.includes(`["${row}", "Tested, not live-verified"`), row);
    assert.equal(live, status(key) === "RUNTIME_VERIFIED", `${row} vs ledger ${key}`);
  }
});
