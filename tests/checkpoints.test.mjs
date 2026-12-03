import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { installModuleStubs } from "./module-stubs.mjs";

await installModuleStubs();

const signing = await import("../src/lib/nexora/checkpoint-signing.server.ts");
const ops = await import("../src/lib/nexora/ops.server.ts");
const opsAuth = await import("../src/lib/nexora/ops-auth.server.ts");
const verifier = await import("../scripts/verify-checkpoints.mjs");

const ORG = "00000000-0000-4000-8000-0000000c1001";
const H = (c) => c.repeat(64);
const SECRET = "o".repeat(40);

function newKey() {
  const { privateKey } = generateKeyPairSync("ed25519");
  return privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
}
const saved = { ...process.env };
test.afterEach(() => {
  process.env = { ...saved };
  delete globalThis.__nexoraTestSupabaseAdmin;
});

async function signedChain(key, count = 3) {
  const rows = [];
  let previous = null;
  for (let i = 1; i <= count; i++) {
    const fields = {
      org_id: ORG,
      chain_position: String(i * 10),
      event_hash: H(String(i)),
      previous_checkpoint_hash: previous,
    };
    const { checkpointHash, signature } = await signing.signCheckpoint(key, fields);
    rows.push({ ...fields, checkpoint_hash: checkpointHash, key_id: key.keyId, signature });
    previous = checkpointHash;
  }
  return rows;
}
const publicDoc = (key) => ({
  key_id: key.keyId,
  public_key_jwk: { kty: "OKP", crv: "Ed25519", x: key.publicX },
});

// ---- signing and offline verification ----------------------------------------------------

test("checkpoints signed by the Worker verify offline with only the public key", async () => {
  const key = await signing.loadSigningKey(newKey());
  const rows = await signedChain(key);
  const out = verifier.verifyCheckpoints({ key: publicDoc(key), checkpoints: rows });
  assert.deepEqual(out.findings, []);
  assert.equal(out.verified, 3);
  // The standalone script and the Worker agree on the signed text and the key id.
  const fields = { ...rows[1], key_id: key.keyId };
  assert.equal(verifier.checkpointPayload(fields), signing.checkpointPayload(fields));
  assert.equal(verifier.keyIdOf({ x: key.publicX }), key.keyId);
});

test("tampering is detected: fields, signature, links, key and governance evidence", async () => {
  const key = await signing.loadSigningKey(newKey());
  const other = await signing.loadSigningKey(newKey());
  const check = (mutate, expected, governance = []) => {
    const rows = structuredClone(signedChain.cache);
    mutate(rows);
    const { findings } = verifier.verifyCheckpoints({
      key: publicDoc(key),
      checkpoints: rows,
      governance,
    });
    assert.ok(
      findings.some((f) => expected.test(f)),
      `${expected}: ${findings.join("|")}`,
    );
  };
  signedChain.cache = await signedChain(key);
  check((r) => (r[1].event_hash = H("f")), /hash does not match|invalid/);
  check((r) => (r[1].chain_position = "11"), /hash does not match|invalid/);
  check((r) => (r[1].signature = r[0].signature), /signature is invalid/);
  check((r) => (r[2].previous_checkpoint_hash = H("e")), /does not link|hash does not match/);
  check((r) => r.splice(1, 1), /does not link/); // a removed checkpoint breaks the link
  check((r) => (r[0].key_id = other.keyId), /unknown key/);
  // Governance evidence that disagrees with a signed hash, or a broken exported chain.
  const events = signedChain.cache.map((c) => ({
    org_id: ORG,
    chain_position: c.chain_position,
    event_hash: c.event_hash,
    previous_event_hash: null,
  }));
  check(
    (r) => r,
    /differs from the signed one/,
    events.map((e, i) => (i === 1 ? { ...e, event_hash: H("9") } : e)),
  );
  const linked = [
    { org_id: ORG, chain_position: 1, event_hash: H("a"), previous_event_hash: null },
    { org_id: ORG, chain_position: 2, event_hash: H("b"), previous_event_hash: H("0") },
  ];
  check((r) => r, /chain link is broken/, linked);
});

test("a signature by a different key does not verify against the pinned public key", async () => {
  const key = await signing.loadSigningKey(newKey());
  const attacker = await signing.loadSigningKey(newKey());
  const forged = await signedChain(attacker, 1);
  const { findings } = verifier.verifyCheckpoints({ key: publicDoc(key), checkpoints: forged });
  assert.ok(findings.length > 0);
});

// ---- the signing run ----------------------------------------------------------------------

function fakeRpc(candidates, { recordError = null } = {}) {
  const calls = [];
  globalThis.__nexoraTestSupabaseAdmin = {
    async rpc(fn, args) {
      calls.push({ fn, args });
      if (fn === "nexora_checkpoint_candidates") return { data: candidates, error: null };
      if (fn === "nexora_record_checkpoint") return { data: "id", error: recordError };
      return { data: null, error: { message: "unknown" } };
    },
    from() {
      throw new Error("unexpected table access");
    },
  };
  return calls;
}
const candidate = (over = {}) => ({
  org_id: ORG,
  chain_position: 7,
  event_hash: H("7"),
  previous_checkpoint_hash: null,
  head_matches: true,
  ...over,
});

test("DENY: without a signing key nothing is signed or recorded", async () => {
  for (const secret of [undefined, "", "not-a-key", Buffer.from("short").toString("base64")]) {
    const calls = fakeRpc([candidate()]);
    const key = await signing.loadSigningKey(secret);
    assert.equal(key, null);
    const run = await signing.runCheckpointing(key);
    assert.equal(run.status, 503);
    assert.equal(calls.length, 0, "no database call without a key");
  }
});

test("a valid candidate is signed and recorded with a signature that verifies", async () => {
  const key = await signing.loadSigningKey(newKey());
  const calls = fakeRpc([candidate()]);
  const run = await signing.runCheckpointing(key);
  assert.deepEqual(run, {
    status: 200,
    body: { ok: true, signed: 1, tampered: 0, failed: 0, candidates: 1 },
  });
  const record = calls.find((c) => c.fn === "nexora_record_checkpoint").args;
  const row = {
    org_id: record.p_org,
    chain_position: String(record.p_position),
    event_hash: record.p_event_hash,
    previous_checkpoint_hash: record.p_previous_hash,
    checkpoint_hash: record.p_checkpoint_hash,
    key_id: record.p_key_id,
    signature: record.p_signature,
  };
  assert.deepEqual(
    verifier.verifyCheckpoints({ key: publicDoc(key), checkpoints: [row] }).findings,
    [],
  );
});

test("DENY: a head that disagrees with its event is never signed and is reported", async () => {
  const key = await signing.loadSigningKey(newKey());
  const calls = fakeRpc([candidate({ head_matches: false })]);
  const run = await signing.runCheckpointing(key);
  assert.equal(run.status, 409);
  assert.equal(run.body.tampered, 1);
  assert.equal(calls.filter((c) => c.fn === "nexora_record_checkpoint").length, 0);
});

test("a database refusal (broken chain or inconsistent checkpoint) is a finding, not a success", async () => {
  const key = await signing.loadSigningKey(newKey());
  fakeRpc([candidate()], { recordError: { message: "Governance chain is broken" } });
  const run = await signing.runCheckpointing(key);
  assert.equal(run.status, 409);
  assert.equal(run.body.tampered, 1);
  assert.equal(run.body.signed, 0);
});

// ---- the ops endpoints --------------------------------------------------------------------

const post = (path, body, token = SECRET, method = "POST") =>
  new Request(`https://app.example${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
  });

test("DENY: ops endpoints refuse when unconfigured, unauthenticated, wrong, or the wrong method", async () => {
  const key = newKey();
  process.env.NEXORA_CHECKPOINT_SIGNING_KEY = key;
  const calls = fakeRpc([candidate()]);
  delete process.env.NEXORA_OPS_SECRET;
  assert.equal((await ops.handleCheckpointRun(post("/api/ops/checkpoints"))).status, 503);
  process.env.NEXORA_OPS_SECRET = "short";
  assert.equal((await ops.handleCheckpointRun(post("/api/ops/checkpoints"))).status, 503);
  process.env.NEXORA_OPS_SECRET = SECRET;
  assert.equal((await ops.handleCheckpointRun(post("/api/ops/checkpoints", {}, null))).status, 401);
  assert.equal(
    (await ops.handleCheckpointRun(post("/api/ops/checkpoints", {}, "x".repeat(40)))).status,
    401,
  );
  assert.equal(
    (await ops.handleCheckpointRun(post("/api/ops/checkpoints", {}, SECRET, "GET"))).status,
    405,
  );
  assert.equal(calls.length, 0, "no database call before authorization");
  assert.equal((await ops.handleCheckpointRun(post("/api/ops/checkpoints"))).status, 200);
  assert.equal(calls.filter((c) => c.fn === "nexora_record_checkpoint").length, 1);
});

test("proof runs: strict validation, idempotent, and only after authorization", async () => {
  process.env.NEXORA_OPS_SECRET = SECRET;
  const inserts = [];
  let failWith = null;
  globalThis.__nexoraTestSupabaseAdmin = {
    from: (table) => ({
      insert: async (row) => {
        inserts.push({ table, row });
        return { error: failWith };
      },
    }),
  };
  const good = { proof: "mcp", run_id: "46997366682", conclusion: "success", trigger: "schedule" };
  assert.equal(
    (await ops.handleProofRun(post("/api/ops/proof-runs", good, "x".repeat(40)))).status,
    401,
  );
  assert.equal(inserts.length, 0);
  for (const bad of [
    { ...good, proof: "tenant" },
    { ...good, conclusion: "maybe" },
    { ...good, run_id: "abc" },
    { ...good, extra: "x" },
    {},
  ])
    assert.equal((await ops.handleProofRun(post("/api/ops/proof-runs", bad))).status, 400);
  assert.equal(inserts.length, 0, "invalid reports are never stored");
  assert.equal((await ops.handleProofRun(post("/api/ops/proof-runs", good))).status, 200);
  assert.equal(inserts.length, 1);
  failWith = { code: "23505" };
  assert.equal((await ops.handleProofRun(post("/api/ops/proof-runs", good))).status, 200);
  failWith = { code: "XX000" };
  assert.equal((await ops.handleProofRun(post("/api/ops/proof-runs", good))).status, 502);
});

test("the public key endpoint never exposes private key material", async () => {
  delete process.env.NEXORA_CHECKPOINT_SIGNING_KEY;
  assert.equal((await ops.handleCheckpointKey()).status, 503);
  process.env.NEXORA_CHECKPOINT_SIGNING_KEY = newKey();
  const res = await ops.handleCheckpointKey();
  assert.equal(res.status, 200);
  const doc = await res.json();
  assert.equal(doc.algorithm, "Ed25519");
  assert.deepEqual(Object.keys(doc.public_key_jwk).sort(), ["crv", "kty", "x"]);
  assert.match(doc.key_id, /^[a-f0-9]{16}$/);
  assert.equal(opsAuth.opsJson(200, {}).headers.get("cache-control"), "no-store");
});

// ---- public proof status ------------------------------------------------------------------

test("proof status: latest per proof; stale, failing and missing are never shown as passing", async () => {
  const { summarizeProofRuns } = await import("../src/lib/nexora/proof-status.ts");
  const now = new Date("2026-12-03T12:00:00Z");
  const run = (proof, conclusion, at, id = "1000000") => ({
    proof,
    run_id: id,
    conclusion,
    trigger: "schedule",
    recorded_at: at,
  });
  const out = Object.fromEntries(
    summarizeProofRuns(
      [
        run("agent", "success", "2026-12-03T03:00:00Z", "2000000"),
        run("agent", "failure", "2026-12-01T03:00:00Z"),
        run("mcp", "success", "2026-12-03T04:00:00Z"),
        run("mcp", "failure", "2026-12-03T10:00:00Z", "3000000"),
        run("openai_export", "success", "2026-11-28T03:00:00Z"),
      ],
      now,
    ).map((p) => [p.proof, p]),
  );
  assert.equal(out.agent.state, "passing");
  assert.equal(out.agent.run_id, "2000000");
  assert.equal(out.mcp.state, "failing");
  assert.equal(out.openai_export.state, "stale");
  assert.equal(
    summarizeProofRuns([], now).every((p) => p.state === "no_runs"),
    true,
  );
});

// ---- evidence is never edited by application code -----------------------------------------

test("no application code updates or deletes append-only evidence tables", async () => {
  const { readdirSync, readFileSync, statSync } = await import("node:fs");
  const { join } = await import("node:path");
  const tables = [
    "audit_events",
    "governance_audit_events",
    "intent_lineage_events",
    "decision_labels",
    "execution_events",
    "audit_checkpoints",
    "proof_runs",
  ];
  const walk = (dir) =>
    readdirSync(dir).flatMap((n) => {
      const p = join(dir, n);
      return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(n) ? [p] : [];
    });
  const offenders = [];
  for (const file of walk("src")) {
    if (file.endsWith("types.ts") || file.endsWith("routeTree.gen.ts")) continue;
    const text = readFileSync(file, "utf8");
    for (const t of tables)
      if (
        new RegExp(`from\\(\\s*["'\`]${t}["'\`]\\s*\\)\\s*\\.\\s*(update|delete|upsert)\\(`).test(
          text,
        )
      )
        offenders.push(`${file}: ${t}`);
  }
  assert.deepEqual(offenders, []);
});
