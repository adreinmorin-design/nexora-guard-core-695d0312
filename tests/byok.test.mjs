import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { installModuleStubs } from "./module-stubs.mjs";

await installModuleStubs();

const { isSealedProviderKey, masterKeyConfigured, openProviderKey, sealProviderKey } =
  await import("../src/lib/nexora/provider-key-crypto.ts");
const { executeForOrg, orgCredentialResolver, orgCredentialState, credentialSource } =
  await import("../src/lib/nexora/org-provider-keys.server.ts");

const ORG_A = "00000000-0000-4000-8000-0000000b1001";
const ORG_B = "00000000-0000-4000-8000-0000000b1002";
const MASTER = randomBytes(32).toString("base64");
const OTHER_MASTER = randomBytes(32).toString("base64");
const ORG_KEY = "org-own-synthetic-key-0001";
const PLATFORM_KEY = "platform-synthetic-key-0002";
const MODEL = "openai/gpt-4.1-mini";

const saved = { ...process.env };
const originalFetch = globalThis.fetch;
test.afterEach(() => {
  process.env = { ...saved };
  globalThis.fetch = originalFetch;
  delete globalThis.__nexoraTestSupabaseAdmin;
});

function fakeAdmin(tables, { failReads = false } = {}) {
  return {
    from(name) {
      const filters = [];
      let mode = "many";
      const rows = () => (tables[name] ?? []).filter((r) => filters.every((f) => f(r)));
      const run = () => {
        if (failReads) return { data: null, error: { message: "unavailable" } };
        return mode === "maybe"
          ? { data: rows()[0] ?? null, error: null }
          : { data: rows(), error: null };
      };
      const builder = {
        select: () => builder,
        eq: (c, v) => (filters.push((r) => r[c] === v), builder),
        is: (c, v) => (filters.push((r) => (r[c] ?? null) === v), builder),
        maybeSingle: () => ((mode = "maybe"), builder),
        then: (resolve, reject) => Promise.resolve().then(run).then(resolve, reject),
      };
      return builder;
    },
  };
}

function setup(tables, options) {
  process.env.OPENAI_API_KEY = PLATFORM_KEY;
  process.env.NEXORA_KEY_ENCRYPTION_KEY = MASTER;
  delete process.env.OPENAI_BASE_URL;
  delete process.env.PROVIDER_ALLOWED_ORIGINS;
  globalThis.__nexoraTestSupabaseAdmin = fakeAdmin(tables, options);
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), authorization: init?.headers?.Authorization });
    return new Response(
      JSON.stringify({
        id: "resp_1",
        output_text: "hello",
        usage: { input_tokens: 5, output_tokens: 3 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  return calls;
}

async function sealed(org, vendor, key = ORG_KEY, master = MASTER) {
  return sealProviderKey(org, vendor, key, master);
}

const activeKey = async (org, key) => ({
  org_id: org,
  vendor: "openai",
  ciphertext: await sealed(org, "openai", key),
  revoked_at: null,
});

// ---- encryption --------------------------------------------------------------------------

test("crypto: a key round-trips and the stored value never contains it", async () => {
  const value = await sealed(ORG_A, "openai");
  assert.ok(isSealedProviderKey(value));
  assert.ok(!value.includes(ORG_KEY));
  assert.equal(await openProviderKey(ORG_A, "openai", value, MASTER), ORG_KEY);
  // Fresh IV every time.
  assert.notEqual(value, await sealed(ORG_A, "openai"));
});

test("crypto: bound to organization and vendor, tamper and wrong master key fail", async () => {
  const value = await sealed(ORG_A, "openai");
  await assert.rejects(openProviderKey(ORG_B, "openai", value, MASTER), /could not be decrypted/);
  await assert.rejects(
    openProviderKey(ORG_A, "anthropic", value, MASTER),
    /could not be decrypted/,
  );
  await assert.rejects(openProviderKey(ORG_A, "openai", value, OTHER_MASTER), /could not be/);
  const parts = value.split(".");
  parts[2] = (parts[2][0] === "A" ? "B" : "A") + parts[2].slice(1);
  await assert.rejects(openProviderKey(ORG_A, "openai", parts.join("."), MASTER), /could not be/);
  await assert.rejects(openProviderKey(ORG_A, "openai", ORG_KEY, MASTER), /could not be/);
});

test("crypto: a missing or malformed master key refuses to seal and reports not configured", async () => {
  for (const bad of [undefined, "", "not-base64!!", randomBytes(16).toString("base64")]) {
    assert.equal(masterKeyConfigured(bad), false);
    await assert.rejects(sealProviderKey(ORG_A, "openai", ORG_KEY, bad), /not configured/);
  }
  assert.equal(masterKeyConfigured(MASTER), true);
  assert.equal(isSealedProviderKey("sk-raw-key-value"), false);
});

// ---- who may use which credential ---------------------------------------------------------

test("DENY: an organization with no key and no platform access gets nothing, 0 provider calls", async () => {
  const calls = setup({ org_provider_keys: [], org_platform_key_access: [] });
  assert.equal(await credentialSource(ORG_A, "openai"), "none");
  assert.equal(await orgCredentialState(ORG_A, "openai"), "NOT_CONFIGURED");
  await assert.rejects(executeForOrg(ORG_A, MODEL, "hi"), (e) => {
    assert.equal(e.dispatched, false);
    assert.doesNotMatch(String(e.message), new RegExp(PLATFORM_KEY));
    return true;
  });
  assert.equal(calls.length, 0, "no provider request, platform key never used");
});

test("platform access: an allowed organization uses the platform key", async () => {
  const calls = setup({ org_provider_keys: [], org_platform_key_access: [{ org_id: ORG_A }] });
  assert.equal(await credentialSource(ORG_A, "openai"), "platform");
  assert.equal((await executeForOrg(ORG_A, MODEL, "hi")).text, "hello");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].authorization, `Bearer ${PLATFORM_KEY}`);
});

test("BYOK: the organization's own key is used, even when platform access also exists", async () => {
  const calls = setup({
    org_provider_keys: [await activeKey(ORG_A, ORG_KEY)],
    org_platform_key_access: [{ org_id: ORG_A }],
  });
  assert.equal(await credentialSource(ORG_A, "openai"), "org");
  await executeForOrg(ORG_A, MODEL, "hi");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].authorization, `Bearer ${ORG_KEY}`);
  assert.notEqual(calls[0].authorization, `Bearer ${PLATFORM_KEY}`);
});

test("BYOK is per tenant: another organization's key is never used", async () => {
  const calls = setup({
    org_provider_keys: [await activeKey(ORG_B, ORG_KEY)],
    org_platform_key_access: [],
  });
  assert.equal(await credentialSource(ORG_A, "openai"), "none");
  await assert.rejects(executeForOrg(ORG_A, MODEL, "hi"));
  assert.equal(calls.length, 0);
  // The resolver used for model lists agrees.
  assert.equal((await orgCredentialResolver(ORG_A))("openai"), "NOT_CONFIGURED");
  assert.equal((await orgCredentialResolver(ORG_B))("openai"), "CONFIGURED");
});

test("DENY: a revoked key is ignored and does not fall back to the platform key", async () => {
  const calls = setup({
    org_provider_keys: [
      { ...(await activeKey(ORG_A, ORG_KEY)), ciphertext: null, revoked_at: "x" },
    ],
    org_platform_key_access: [],
  });
  assert.equal(await credentialSource(ORG_A, "openai"), "none");
  await assert.rejects(executeForOrg(ORG_A, MODEL, "hi"));
  assert.equal(calls.length, 0);
});

test("DENY: without the server encryption key, stored keys are ignored (fail closed)", async () => {
  const calls = setup({
    org_provider_keys: [await activeKey(ORG_A, ORG_KEY)],
    org_platform_key_access: [],
  });
  delete process.env.NEXORA_KEY_ENCRYPTION_KEY;
  assert.equal(await credentialSource(ORG_A, "openai"), "none");
  await assert.rejects(executeForOrg(ORG_A, MODEL, "hi"));
  assert.equal(calls.length, 0);
});

test("DENY: a ciphertext sealed for another organization cannot be used", async () => {
  const calls = setup({
    org_provider_keys: [
      {
        org_id: ORG_A,
        vendor: "openai",
        ciphertext: await sealed(ORG_B, "openai"),
        revoked_at: null,
      },
    ],
    org_platform_key_access: [],
  });
  await assert.rejects(executeForOrg(ORG_A, MODEL, "hi"), (e) => e.dispatched === false);
  assert.equal(calls.length, 0);
});

test("DENY: a failing lookup resolves to no credential", async () => {
  const calls = setup(
    {
      org_provider_keys: [await activeKey(ORG_A, ORG_KEY)],
      org_platform_key_access: [{ org_id: ORG_A }],
    },
    { failReads: true },
  );
  assert.equal(await credentialSource(ORG_A, "openai"), "none");
  await assert.rejects(executeForOrg(ORG_A, MODEL, "hi"));
  assert.equal(calls.length, 0);
});
