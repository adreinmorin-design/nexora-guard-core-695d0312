// Live proof of the agent execution path (roadmap P0.2).
//
// Runs against a deployed NEXORA host and the E2E test account:
//   1. a forged agent credential is refused (401/403) before any work;
//   2. an agent connects through the real device flow: anonymous /api/agent/connect,
//      consent in the console as the E2E user (Playwright), token exchange;
//   3. a governed model request through /api/agent completes (ALLOW/LOG) with usage;
//   4. replaying its idempotency key is refused at admission;
//   5. a request carrying restricted data (test card number) is BLOCKed with no
//      provider call (no usage, no provider response id);
//   6. the agent is disconnected in the console and its credential is then refused.
//
// Writes evidence (ids, HTTP statuses, decisions, usage; never the credential or
// prompt text) to the --out file. The persisted request, governed execution,
// execution events and governance audit linkage are then read back by id in SQL
// (see docs/proofs/p0-2-live-agent-path.md).
//
// Usage:
//   NEXORA_BASE_URL=https://host E2E_EMAIL=... E2E_PASSWORD=... \
//     node scripts/live-agent-proof.mjs --out live-agent-proof.json
import { writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";

// Playwright is installed outside the repo by the workflow and found via NODE_PATH.
const require = createRequire(import.meta.url);

const base = (process.env.NEXORA_BASE_URL ?? "").replace(/\/+$/, "");
const email = process.env.E2E_EMAIL ?? "";
const password = process.env.E2E_PASSWORD ?? "";
const model = process.env.PROOF_MODEL || "google/gemini-flash-lite-latest";
const outIndex = process.argv.indexOf("--out");
const out = outIndex > 0 ? process.argv[outIndex + 1] : "live-agent-proof.json";
const timeout = 60_000;

if (!/^https:\/\//.test(base) || !email || !password) {
  console.error("NEXORA_BASE_URL (https), E2E_EMAIL and E2E_PASSWORD are required.");
  process.exit(2);
}

const evidence = {
  target: base,
  model,
  startedAt: new Date().toISOString(),
  steps: [],
  ok: false,
};
const failures = [];
const step = (name, data, pass) => {
  evidence.steps.push({ name, pass, ...data });
  console.log(`${pass ? "PASS" : "FAIL"} ${name} ${JSON.stringify(data)}`);
  if (!pass) failures.push(name);
};

async function post(path, body, token) {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, json, placement: res.headers.get("cf-placement") };
}

const modelTask = (prompt, idempotencyKey = randomUUID()) => ({
  kind: "model",
  modelKey: model,
  prompt,
  objective: "NEXORA live agent proof (P0.2)",
  idempotencyKey,
});

// Only the fields that are evidence; never prompt or output text.
const summarize = (r) => ({
  http: r.status,
  status: r.json?.status ?? null,
  decision: r.json?.decision ?? null,
  requestId: r.json?.requestId ?? null,
  intentId: r.json?.intentId ?? null,
  executionId: r.json?.executionId ?? null,
  traceId: r.json?.traceId ?? null,
  providerResponseId: r.json?.providerResponseId ? "present" : null,
  usage: r.json?.usage ?? null,
  findings: (r.json?.findings ?? []).map((f) => f.category),
});

const { chromium } = require("playwright");
const browser = await chromium.launch();
const page = await browser.newPage();
const clientName = `P0.2 live proof ${new Date().toISOString().slice(0, 19)}`;
let token = null;

try {
  // 1. Forged credential: refused before admission.
  const forged = await post(
    "/api/agent",
    { kind: "read", resource: "status", idempotencyKey: randomUUID() },
    `nxr_${"0".repeat(64)}`,
  );
  step("forged credential refused", { http: forged.status }, [401, 403].includes(forged.status));

  // 2. Device flow.
  const start = await post("/api/agent/connect", {
    client_name: clientName,
    scope: "model:invoke requests:read",
  });
  step(
    "connection started",
    { http: start.status, userCode: Boolean(start.json?.user_code) },
    start.status === 200 && /^[A-F0-9]{10}$/.test(start.json?.user_code ?? ""),
  );
  if (start.status !== 200) throw new Error("connection start failed");

  await page.goto(`${base}/auth`, { waitUntil: "networkidle", timeout });
  await page.locator("#email").fill(email);
  await page.locator("#password").fill(password);
  await Promise.all([
    page.waitForURL((u) => new URL(u).pathname !== "/auth", { timeout }),
    page.locator('form button[type="submit"]').click(),
  ]);
  await page.goto(`${base}/connect-agent?code=${start.json.user_code}`, {
    waitUntil: "networkidle",
    timeout,
  });
  await page.getByText("requests access to").waitFor({ timeout });
  for (const label of ["Run AI requests through policies", "Read request history"])
    await page.getByLabel(label, { exact: false }).first().check();
  await page.getByRole("button", { name: "Grant permission & connect" }).click();
  await page.getByText("Permission granted").waitFor({ timeout });
  step("console consent granted", {}, true);

  const exchange = await post("/api/agent/token", {
    device_code: start.json.device_code,
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
  });
  token = exchange.json?.access_token ?? null;
  step(
    "credential issued",
    { http: exchange.status, credential: token ? "nxr_…" : null },
    exchange.status === 200 && /^nxr_[a-f0-9]{64}$/.test(token ?? ""),
  );
  if (!token) throw new Error("token exchange failed");

  // The fresh credential works (so the later refusal proves revocation).
  const status = await post(
    "/api/agent",
    { kind: "read", resource: "status", idempotencyKey: randomUUID() },
    token,
  );
  step("credential accepted before revocation", { http: status.status }, status.status === 200);

  // 3. Governed model request: ALLOW/LOG with usage.
  const key = randomUUID();
  const sentAt = performance.now();
  const allowed = await post("/api/agent", modelTask("Reply with the single word: ok", key), token);
  const a = summarize(allowed);
  // Where Cloudflare ran the Worker ("remote-IAD" = placed near the database), and the time
  // NEXORA and the network add on top of the model provider (runner to Worker included).
  a.placement = allowed.placement;
  a.addedLatencyMs = Math.round(performance.now() - sentAt - Number(a.usage?.latency ?? 0));
  evidence.allowed = a;
  step(
    "governed request completed",
    a,
    allowed.status === 200 &&
      a.status === "completed" &&
      ["ALLOW", "LOG"].includes(a.decision) &&
      Boolean(a.requestId && a.intentId && a.executionId) &&
      a.providerResponseId === "present" &&
      Number(a.usage?.inputTokens) > 0,
  );

  // 4. Replay of the same idempotency key: refused at admission.
  const replay = await post("/api/agent", modelTask("Reply with the single word: ok", key), token);
  step("idempotency replay refused", { http: replay.status }, replay.status === 403);

  // 5. Restricted data: BLOCK, no provider call.
  const blocked = await post(
    "/api/agent",
    modelTask("Charge card 4111 1111 1111 1111 exp 12/30 for the renewal."),
    token,
  );
  const b = summarize(blocked);
  evidence.blocked = b;
  step(
    "restricted data blocked before the provider",
    b,
    blocked.status === 200 &&
      b.decision === "BLOCK" &&
      b.status === "blocked" &&
      b.providerResponseId === null &&
      Number(b.usage?.costUsd ?? 0) === 0 &&
      Number(b.usage?.inputTokens ?? 0) === 0,
  );
} catch (error) {
  step("run", { error: String(error?.message ?? error).slice(0, 200) }, false);
} finally {
  // 6. Disconnect and confirm the credential no longer works.
  try {
    await page.goto(`${base}/connect-agent`, { waitUntil: "networkidle", timeout });
    const row = page.locator("div", { hasText: clientName }).filter({
      has: page.getByRole("button", { name: "Disconnect & revoke access" }),
    });
    if (await row.count()) {
      await row.last().getByRole("button", { name: "Disconnect & revoke access" }).click();
      // Shown only once the revocation has been saved.
      await row.last().getByText("No active credential").waitFor({ timeout });
      step("agent disconnected in the console", {}, true);
    } else if (token) {
      step("agent disconnected in the console", { error: "agent row not found" }, false);
    }
    if (token) {
      const after = await post(
        "/api/agent",
        { kind: "read", resource: "status", idempotencyKey: randomUUID() },
        token,
      );
      step("revoked credential refused", { http: after.status }, [401, 403].includes(after.status));
    }
  } catch (error) {
    step("cleanup", { error: String(error?.message ?? error).slice(0, 200) }, false);
  }
  await browser.close();
  evidence.finishedAt = new Date().toISOString();
  evidence.ok = failures.length === 0;
  evidence.failures = failures;
  await writeFile(out, JSON.stringify(evidence, null, 2));
  console.log(`Evidence written to ${out}`);
  process.exit(evidence.ok ? 0 : 1);
}
