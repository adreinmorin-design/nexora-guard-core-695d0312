// Live proof of governed remote MCP tool calls (roadmap P0.3a).
//
// Runs against a deployed NEXORA host, the E2E test account and the fixture MCP server
// (fixtures/mcp-fixture, deployed by the Deploy MCP Fixture workflow). The fixture's
// /stats counters show, from the outside, exactly what reached the remote server.
//
//   1. an agent connects through the device flow (console consent via Playwright);
//   2. in the console, the E2E user registers two fixture servers (no credential):
//      /mcp and /redirect; discovery on /redirect must fail without reaching /mcp;
//      discovery on /mcp finds echo, leak and ping; all three are approved, and only
//      echo and leak are granted to the agent (no per-call approval);
//   3. the agent calls (via /api/agent):
//      a. echo (granted)               -> held for human approval, 0 requests to the fixture;
//      b. ping (approved, not granted) -> blocked, 0 requests to the fixture;
//      c. echo with a test card number -> BLOCK or REDACT; the card never reaches the fixture;
//      (an approved call running, and a restricted tool result being redacted, need a
//      second approver account and are a separate, later proof);
//   4. the agent is disconnected; echo is then refused with 0 requests to the fixture.
//
// Evidence (ids, HTTP statuses, decisions, fixture counter deltas; never the
// credential, the nonce's surrounding text or tool output) goes to --out. Persisted
// invocations, executions and governance audit linkage are read back by id in SQL
// (docs/proofs/p0-3a-live-mcp-path.md).
//
// Usage:
//   NEXORA_BASE_URL=https://host MCP_FIXTURE_URL=https://fixture-host \
//     E2E_EMAIL=... E2E_PASSWORD=... node scripts/live-mcp-proof.mjs --out live-mcp-proof.json
import { writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";

// Playwright is installed outside the repo by the workflow and found via NODE_PATH.
const require = createRequire(import.meta.url);

const base = (process.env.NEXORA_BASE_URL ?? "").replace(/\/+$/, "");
const fixture = (process.env.MCP_FIXTURE_URL ?? "").replace(/\/+$/, "");
const email = process.env.E2E_EMAIL ?? "";
const password = process.env.E2E_PASSWORD ?? "";
const outIndex = process.argv.indexOf("--out");
const out = outIndex > 0 ? process.argv[outIndex + 1] : "live-mcp-proof.json";
const timeout = 60_000;
const CARD_DIGITS = /4111[ -]?1111[ -]?1111[ -]?1111/;

if (!/^https:\/\//.test(base) || !/^https:\/\/[^/]+$/.test(fixture) || !email || !password) {
  console.error(
    "NEXORA_BASE_URL (https), MCP_FIXTURE_URL (https origin), E2E_EMAIL and E2E_PASSWORD are required.",
  );
  process.exit(2);
}

const runTag = new Date().toISOString().slice(0, 19);
const evidence = {
  target: base,
  fixture,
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
  return { status: res.status, json };
}

async function stats() {
  const res = await fetch(`${fixture}/stats`, { cache: "no-store" });
  if (!res.ok) throw new Error(`fixture stats HTTP ${res.status}`);
  return res.json();
}
const total = (s) => Object.values(s.posts).reduce((a, b) => a + b, 0);
const delta = (before, after) => ({
  requests: total(after) - total(before),
  mcpRequests: after.posts.mcp - before.posts.mcp,
  redirectRequests: (after.posts.redirect ?? 0) - (before.posts.redirect ?? 0),
  echoCalls: (after.toolCalls.echo ?? 0) - (before.toolCalls.echo ?? 0),
  leakCalls: (after.toolCalls.leak ?? 0) - (before.toolCalls.leak ?? 0),
  pingCalls: (after.toolCalls.ping ?? 0) - (before.toolCalls.ping ?? 0),
  restrictedReceived: after.restrictedReceived - before.restrictedReceived,
});

const toolTask = (toolId, args) => ({
  kind: "tool",
  toolId,
  arguments: args,
  objective: "NEXORA live MCP proof (P0.3a)",
  idempotencyKey: randomUUID(),
});

// Only the fields that are evidence; never tool output.
const summarize = (r) => ({
  http: r.status,
  status: r.json?.status ?? null,
  decision: r.json?.decision ?? null,
  invocationId: r.json?.requestId ?? null,
  intentId: r.json?.intentId ?? null,
  executionId: r.json?.executionId ?? null,
  traceId: r.json?.traceId ?? null,
});

async function callTool(name, toolId, args, token) {
  const before = await stats();
  const res = await post("/api/agent", toolTask(toolId, args), token);
  const after = await stats();
  const output = typeof res.json?.output === "string" ? res.json.output : "";
  const result = { ...summarize(res), fixture: delta(before, after) };
  evidence.calls ??= {};
  evidence.calls[name] = result;
  return { result, output };
}

const { chromium } = require("playwright");
const browser = await chromium.launch();
const page = await browser.newPage();
const clientName = `P0.3a MCP proof ${runTag}`;
const serverName = `P0.3a fixture ${runTag}`;
const redirectName = `P0.3a redirect ${runTag}`;
let token = null;
const toolIds = {};
const registered = [];

async function registerServer(name, url) {
  await page.goto(`${base}/module/mcp-gateway`, { waitUntil: "networkidle", timeout });
  const form = page.locator("form").first();
  await form.getByLabel("Name").fill(name);
  await form.getByLabel("HTTPS endpoint").fill(url);
  await form.getByLabel("Server credential").selectOption("none");
  await form.getByRole("button", { name: "Register" }).click();
  await page.getByRole("status").getByText("Saved.").waitFor({ timeout });
  registered.push(name);
  const row = page.locator("tr", { hasText: name });
  await row.waitFor({ timeout });
  return row;
}

try {
  const initial = await stats();
  step("fixture reachable", { requestsSoFar: total(initial) }, true);

  // 1. Device flow.
  const start = await post("/api/agent/connect", {
    client_name: clientName,
    scope: "requests:read",
  });
  step("connection started", { http: start.status }, start.status === 200);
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
  await page.getByLabel("Read request history", { exact: false }).first().check();
  await page.getByRole("button", { name: "Grant permission & connect" }).click();
  await page.getByText("Permission granted").waitFor({ timeout });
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

  // 2a. Redirecting server: discovery refused, redirect target never contacted.
  const redirectRow = await registerServer(redirectName, `${fixture}/redirect`);
  // The badge shows a humanized label ("Origin not allowed"); the Discover button is
  // enabled only when the server reads READY, so it is the source of truth.
  // The row can render while the save is still settling (button disabled while pending),
  // so give it up to 20 s to become enabled before reading the state.
  const discoverButton = page.getByRole("button", { name: `Discover tools on ${redirectName}` });
  for (let i = 0; i < 20 && !(await discoverButton.isEnabled()); i++)
    await page.waitForTimeout(1000);
  const rowText = await redirectRow.innerText();
  const discoverEnabled = await discoverButton.isEnabled();
  const readiness = /origin.?not.?allowed/i.test(rowText)
    ? "ORIGIN_NOT_ALLOWED"
    : /credential.?required/i.test(rowText)
      ? "CREDENTIAL_REQUIRED"
      : discoverEnabled
        ? "READY"
        : "NOT_READY";
  step("fixture origin allowlisted (MCP_ALLOWED_ORIGINS)", { readiness }, readiness === "READY");
  if (readiness !== "READY") throw new Error("fixture origin is not in MCP_ALLOWED_ORIGINS");
  let before = await stats();
  await page.getByRole("button", { name: `Discover tools on ${redirectName}` }).click();
  await page.getByRole("alert").first().waitFor({ timeout });
  let d = delta(before, await stats());
  evidence.redirect = d;
  step(
    "redirecting server refused, target not followed",
    d,
    d.redirectRequests === 1 && d.mcpRequests === 0,
  );

  // 2b. Real server: discover, approve all three tools, grant echo and leak.
  await registerServer(serverName, `${fixture}/mcp`);
  before = await stats();
  await page.getByRole("button", { name: `Discover tools on ${serverName}` }).click();
  await page.getByRole("status").getByText("Discovered 3 tools").waitFor({ timeout });
  d = delta(before, await stats());
  step("tools discovered", { fixture: d }, d.mcpRequests > 0 && d.echoCalls === 0);

  for (const name of ["echo", "leak", "ping"]) {
    const row = page.locator("tr", { hasText: serverName }).filter({
      has: page.getByRole("button", { name: `Approve tool ${name}`, exact: true }),
    });
    toolIds[name] = (await row.locator("td").nth(2).innerText()).trim();
    await row.getByRole("button", { name: `Approve tool ${name}`, exact: true }).click();
    await page
      .locator("tr", { hasText: toolIds[name] })
      .getByRole("button", { name: `Suspend tool ${name}`, exact: true })
      .waitFor({ timeout });
  }
  step(
    "tools approved",
    { toolIds },
    Object.values(toolIds).every((id) => /^[0-9a-f-]{36}$/.test(id)),
  );

  for (const name of ["echo", "leak"]) {
    const form = page.locator("form", { hasText: "Grant tool" });
    await form.getByLabel("Agent").selectOption({ label: clientName });
    await form.getByLabel("Tool").selectOption(toolIds[name]);
    await form.getByLabel("Require human approval for each call").uncheck();
    await form.getByRole("button", { name: "Grant tool" }).click();
    await page
      .getByRole("button", { name: `Revoke ${name} from ${clientName}` })
      .first()
      .waitFor({ timeout });
  }
  step("echo and leak granted, ping not granted", {}, true);

  // 3a. Granted high-risk tool: held for human approval before any remote contact.
  // Discovery marks remote tools high risk and every such call needs a scoped approval
  // from a different person (no self-approval), so nothing reaches the fixture yet.
  const echo = await callTool("echo_held", toolIds.echo, { text: "p03a" }, token);
  step(
    "granted tool call held for approval with 0 remote requests",
    echo.result,
    echo.result.http === 200 &&
      echo.result.status === "pending_approval" &&
      echo.result.decision === "REQUIRE_APPROVAL" &&
      Boolean(echo.result.invocationId && echo.result.executionId) &&
      echo.result.fixture.requests === 0,
  );

  // 3b. Ungranted tool: denied before any remote contact.
  const ping = await callTool("ping_ungranted", toolIds.ping, {}, token);
  step(
    "ungranted tool denied with 0 remote requests",
    ping.result,
    ping.result.http === 200 &&
      ping.result.status === "blocked" &&
      ping.result.decision === "BLOCK" &&
      ping.result.fixture.requests === 0,
  );

  // 3c. Restricted data in arguments never reaches the remote tool.
  const card = await callTool(
    "echo_restricted_args",
    toolIds.echo,
    { text: "Charge card 4111 1111 1111 1111 exp 12/30" },
    token,
  );
  step(
    "restricted arguments blocked or redacted before the remote tool",
    card.result,
    card.result.http === 200 &&
      ["BLOCK", "REDACT"].includes(card.result.decision) &&
      card.result.fixture.restrictedReceived === 0 &&
      (card.result.decision !== "BLOCK" || card.result.fixture.requests === 0) &&
      !CARD_DIGITS.test(card.output),
  );
} catch (error) {
  step("run", { error: String(error?.message ?? error).slice(0, 200) }, false);
} finally {
  // 4. Disconnect; the revoked credential cannot reach the fixture.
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
    if (token && toolIds.echo) {
      const after = await callTool("echo_after_revoke", toolIds.echo, { text: "x" }, token);
      step(
        "revoked credential refused with 0 remote requests",
        after.result,
        [401, 403].includes(after.result.http) && after.result.fixture.requests === 0,
      );
    }
  } catch (error) {
    step("cleanup", { error: String(error?.message ?? error).slice(0, 200) }, false);
  }
  // 5. Archive this run's servers so repeated runs never use up the plan's server limit.
  try {
    page.on("dialog", (dialog) => dialog.accept());
    await page.goto(`${base}/module/mcp-gateway`, { waitUntil: "networkidle", timeout });
    const archived = [];
    for (const name of registered) {
      const button = page.getByRole("button", { name: `Archive ${name}`, exact: true });
      await button.click({ timeout });
      await page.getByRole("status").getByText("Server archived.").waitFor({ timeout });
      archived.push(name);
    }
    step(
      "run's MCP servers archived",
      { registered: registered.length, archived: archived.length },
      archived.length === registered.length,
    );
  } catch (error) {
    step("archive servers", { error: String(error?.message ?? error).slice(0, 200) }, false);
  }
  await browser.close();
  evidence.finishedAt = new Date().toISOString();
  evidence.ok = failures.length === 0;
  evidence.failures = failures;
  await writeFile(out, JSON.stringify(evidence, null, 2));
  console.log(`Evidence written to ${out}`);
  process.exit(evidence.ok ? 0 : 1);
}
