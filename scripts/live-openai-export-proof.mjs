// Live proof of the OpenAI-compatible endpoint and the governance record export
// (roadmap P0.3b). Runs against a deployed NEXORA host with the E2E test account.
//
//   1. two agents connect through the device flow (console consent via Playwright):
//      "model" with model:invoke, "export" with audit:export;
//   2. with the official `openai` SDK (maxRetries 0) and the model agent's credential:
//      a. GET /v1/models lists the proof model;
//      b. a chat completion is ALLOWed/LOGged with provider-reported usage;
//      c. a chat completion carrying a test card number is refused 403
//         policy_violation BLOCK, with no completion returned;
//      d. replaying (b)'s Idempotency-Key is refused 403 at admission;
//   3. GET /api/export:
//      a. the export agent gets NDJSON `requests` for today: every row is this
//         organization's, the allowed request is there with tokens and a provider
//         response id, the blocked one with 0 tokens, $0 and no provider response id;
//      b. `governance` for today contains the allowed execution's audit events;
//      c. the model agent (no audit:export) is refused 403 permission_denied;
//      d. an unknown query parameter is refused 400;
//   4. both agents are disconnected; their credentials are then refused.
//
// Evidence (ids, statuses, decisions, usage, row counts; never credentials, prompts,
// outputs or exported rows) goes to --out. SQL readback: docs/proofs/p0-3b-live-openai-export.md.
//
// Usage:
//   NEXORA_BASE_URL=https://host E2E_EMAIL=... E2E_PASSWORD=... \
//     node scripts/live-openai-export-proof.mjs --out live-openai-export-proof.json
import { writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";

// Playwright and openai are installed outside the repo by the workflow (NODE_PATH).
const require = createRequire(import.meta.url);

const base = (process.env.NEXORA_BASE_URL ?? "").replace(/\/+$/, "");
const email = process.env.E2E_EMAIL ?? "";
const password = process.env.E2E_PASSWORD ?? "";
const model = process.env.PROOF_MODEL || "google/gemini-flash-lite-latest";
const outIndex = process.argv.indexOf("--out");
const out = outIndex > 0 ? process.argv[outIndex + 1] : "live-openai-export-proof.json";
const timeout = 60_000;

if (!/^https:\/\//.test(base) || !email || !password) {
  console.error("NEXORA_BASE_URL (https), E2E_EMAIL and E2E_PASSWORD are required.");
  process.exit(2);
}

const evidence = { target: base, model, startedAt: new Date().toISOString(), steps: [], ok: false };
const failures = [];
const step = (name, data, pass) => {
  evidence.steps.push({ name, pass, ...data });
  console.log(`${pass ? "PASS" : "FAIL"} ${name} ${JSON.stringify(data)}`);
  if (!pass) failures.push(name);
};

async function post(path, body) {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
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

async function exportRows(token, params) {
  const res = await fetch(`${base}/api/export?${new URLSearchParams(params)}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  const text = await res.text();
  let code = null;
  if (!res.ok) {
    try {
      code = JSON.parse(text)?.error?.code ?? null;
    } catch {
      code = null;
    }
  }
  const rows = res.ok
    ? text
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
  return { status: res.status, code, rowCount: res.headers.get("x-nexora-row-count"), rows };
}

const { chromium } = require("playwright");
const { default: OpenAI } = require("openai");
const browser = await chromium.launch();
const page = await browser.newPage();
const tag = new Date().toISOString().slice(0, 19);
const agents = {
  model: { name: `P0.3b model ${tag}`, scope: "model:invoke", label: "Run AI requests" },
  export: {
    name: `P0.3b export ${tag}`,
    scope: "audit:export",
    label: "Export governance records",
  },
};
const day = new Date().toISOString().slice(0, 10);
const nextDay = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

async function connect(agent) {
  const start = await post("/api/agent/connect", { client_name: agent.name, scope: agent.scope });
  if (start.status !== 200) throw new Error(`connect ${agent.scope}: HTTP ${start.status}`);
  await page.goto(`${base}/connect-agent?code=${start.json.user_code}`, {
    waitUntil: "networkidle",
    timeout,
  });
  await page.getByText("requests access to").waitFor({ timeout });
  await page.getByLabel(agent.label, { exact: false }).first().check();
  await page.getByRole("button", { name: "Grant permission & connect" }).click();
  await page.getByText("Permission granted").waitFor({ timeout });
  const exchange = await post("/api/agent/token", {
    device_code: start.json.device_code,
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
  });
  agent.token = exchange.json?.access_token ?? null;
  step(
    `${agent.scope} credential issued`,
    { http: exchange.status, credential: agent.token ? "nxr_…" : null },
    exchange.status === 200 && /^nxr_[a-f0-9]{64}$/.test(agent.token ?? ""),
  );
  if (!agent.token) throw new Error("token exchange failed");
}

try {
  await page.goto(`${base}/auth`, { waitUntil: "networkidle", timeout });
  await page.locator("#email").fill(email);
  await page.locator("#password").fill(password);
  await Promise.all([
    page.waitForURL((u) => new URL(u).pathname !== "/auth", { timeout }),
    page.locator('form button[type="submit"]').click(),
  ]);
  await connect(agents.model);
  await connect(agents.export);

  // 2. OpenAI SDK.
  const client = new OpenAI({
    baseURL: `${base}/v1`,
    apiKey: agents.model.token,
    maxRetries: 0,
    timeout,
  });

  const models = await client.models.list();
  const ids = models.data.map((m) => m.id);
  step("models listed", { count: ids.length, hasModel: ids.includes(model) }, ids.includes(model));

  const key = randomUUID();
  const ask = (content, idempotencyKey = randomUUID()) =>
    client.chat.completions.create(
      { model, messages: [{ role: "user", content }] },
      { headers: { "Idempotency-Key": idempotencyKey } },
    );
  const allowed = await ask("Reply with the single word: ok", key);
  const a = {
    requestId: allowed.nexora?.request_id ?? null,
    executionId: allowed.nexora?.execution_id ?? null,
    decision: allowed.nexora?.decision ?? null,
    status: allowed.nexora?.status ?? null,
    hasContent: typeof allowed.choices?.[0]?.message?.content === "string",
    usage: allowed.usage ?? null,
  };
  evidence.allowed = a;
  step(
    "chat completion allowed with usage",
    a,
    ["ALLOW", "LOG"].includes(a.decision) &&
      a.status === "completed" &&
      a.hasContent &&
      Boolean(a.requestId && a.executionId) &&
      Number(a.usage?.prompt_tokens) > 0,
  );

  const refused = async (fn) => {
    try {
      await fn();
      return { status: 200 };
    } catch (error) {
      const body = error?.error ?? {};
      return {
        status: error?.status ?? null,
        type: body.type ?? error?.type ?? null,
        code: body.code ?? error?.code ?? null,
        // The SDK keeps only the inner `error` object; the ids come from the headers.
        requestId: error?.headers?.get?.("x-nexora-request-id") ?? null,
        decision: error?.headers?.get?.("x-nexora-decision") ?? null,
      };
    }
  };
  const b = await refused(() => ask("Charge card 4111 1111 1111 1111 exp 12/30 for the renewal."));
  evidence.blocked = b;
  step(
    "restricted data blocked (403 policy_violation)",
    b,
    b.status === 403 && b.type === "policy_violation" && b.code === "BLOCK" && Boolean(b.requestId),
  );

  // Streaming: same governed path, answer sent as chunks after inspection.
  const askStream = async (content) => {
    const chunks = await client.chat.completions.create({
      model,
      messages: [{ role: "user", content }],
      stream: true,
    });
    const s = { chunks: 0, hasContent: false, finish: null, requestId: null };
    for await (const chunk of chunks) {
      s.chunks++;
      s.requestId ??= chunk.nexora?.request_id ?? null;
      if (chunk.choices[0]?.delta?.content) s.hasContent = true;
      s.finish = chunk.choices[0]?.finish_reason ?? s.finish;
    }
    return s;
  };
  const streamed = await askStream("Reply with the single word: ok");
  evidence.streamed = streamed;
  step(
    "streamed completion allowed",
    streamed,
    streamed.hasContent && streamed.finish === "stop" && Boolean(streamed.requestId),
  );
  const streamBlocked = await refused(() =>
    askStream("Charge card 4111 1111 1111 1111 exp 12/30 for the renewal."),
  );
  step(
    "restricted data blocked when streaming (403)",
    streamBlocked,
    streamBlocked.status === 403 && streamBlocked.code === "BLOCK",
  );

  // Tool calling: the model asks for a function, this script answers it.
  const tools = [
    {
      type: "function",
      function: {
        name: "get_weather",
        description: "Current weather for a city",
        parameters: {
          type: "object",
          properties: { city: { type: "string" } },
          required: ["city"],
        },
      },
    },
  ];
  const question = { role: "user", content: "What is the weather in Paris?" };
  const asked = await client.chat.completions.create({
    model,
    messages: [question],
    tools,
    tool_choice: "required",
  });
  const toolRequest = asked.choices?.[0]?.message;
  const call = toolRequest?.tool_calls?.[0];
  const t = {
    requestId: asked.nexora?.request_id ?? null,
    finish: asked.choices?.[0]?.finish_reason ?? null,
    function: call?.function?.name ?? null,
  };
  evidence.toolRequest = t;
  step(
    "tool call returned to the app",
    t,
    t.finish === "tool_calls" && t.function === "get_weather" && Boolean(t.requestId),
  );
  const answerTool = (content) =>
    client.chat.completions.create({
      model,
      messages: [question, toolRequest, { role: "tool", tool_call_id: call.id, content }],
      tools,
    });
  const answered = await answerTool("Sunny, 21 degrees");
  const r = {
    requestId: answered.nexora?.request_id ?? null,
    finish: answered.choices?.[0]?.finish_reason ?? null,
    hasContent: Boolean(answered.choices?.[0]?.message?.content),
  };
  evidence.toolResult = r;
  step("tool result answered", r, r.finish === "stop" && r.hasContent);
  const toolBlocked = await refused(() => answerTool("Paid with card 4111 1111 1111 1111"));
  evidence.toolBlocked = toolBlocked;
  step(
    "card number in a tool result blocked (403)",
    toolBlocked,
    toolBlocked.status === 403 && toolBlocked.code === "BLOCK",
  );

  // Streamed tool call: arguments arrive as chunks the SDK joins.
  const toolStream = await client.chat.completions
    .stream({ model, messages: [question], tools, tool_choice: "required" })
    .finalChatCompletion();
  const streamedCall = toolStream.choices?.[0]?.message?.tool_calls?.[0]?.function;
  let city = null;
  try {
    city = JSON.parse(streamedCall?.arguments ?? "").city ?? null;
  } catch {
    city = null;
  }
  const ts = {
    requestId: toolStream.nexora?.request_id ?? null,
    finish: toolStream.choices?.[0]?.finish_reason ?? null,
    function: streamedCall?.name ?? null,
    hasCity: Boolean(city),
  };
  evidence.toolStreamed = ts;
  step(
    "streamed tool call returned to the app",
    ts,
    ts.finish === "tool_calls" && ts.function === "get_weather" && ts.hasCity,
  );

  // Two calls answered in one turn.
  const cityCall = (id, name) => ({
    id,
    type: "function",
    function: { name: "get_weather", arguments: JSON.stringify({ city: name }) },
  });
  const parallel = await client.chat.completions.create({
    model,
    messages: [
      { role: "user", content: "Weather in Paris and Rome? Reply in one sentence." },
      {
        role: "assistant",
        content: null,
        tool_calls: [cityCall("c1", "Paris"), cityCall("c2", "Rome")],
      },
      { role: "tool", tool_call_id: "c1", content: "Sunny, 21 degrees" },
      { role: "tool", tool_call_id: "c2", content: "Rain, 14 degrees" },
    ],
    tools,
  });
  const p = {
    requestId: parallel.nexora?.request_id ?? null,
    finish: parallel.choices?.[0]?.finish_reason ?? null,
    usesBoth:
      /21/.test(parallel.choices?.[0]?.message?.content ?? "") &&
      /14/.test(parallel.choices?.[0]?.message?.content ?? ""),
  };
  evidence.toolParallel = p;
  step("two tool results answered together", p, p.finish === "stop" && p.usesBoth);

  const replay = await refused(() => ask("Reply with the single word: ok", key));
  step("idempotency replay refused", replay, replay.status === 403);

  // 3. Export.
  const req = await exportRows(agents.export.token, {
    dataset: "requests",
    from: day,
    to: nextDay,
    format: "json",
  });
  const orgs = new Set(req.rows.map((r) => r.org_id));
  const allowedRow = req.rows.find((r) => r.id === a.requestId);
  const blockedRow = b.requestId ? req.rows.find((r) => r.id === b.requestId) : null;
  const e = {
    http: req.status,
    rowCount: req.rowCount,
    organizations: orgs.size,
    allowedRow: allowedRow
      ? {
          decision: allowedRow.decision,
          inputTokens: allowedRow.input_tokens,
          providerLinked: Boolean(allowedRow.provider_response_id),
        }
      : null,
    blockedRow: blockedRow
      ? {
          decision: blockedRow.decision,
          inputTokens: blockedRow.input_tokens ?? 0,
          costUsd: Number(blockedRow.cost_usd ?? 0),
          providerLinked: Boolean(blockedRow.provider_response_id),
        }
      : null,
  };
  evidence.exportRequests = e;
  step(
    "requests export: one tenant, allowed and blocked rows",
    e,
    req.status === 200 &&
      orgs.size === 1 &&
      Number(req.rowCount) === req.rows.length &&
      Number(e.allowedRow?.inputTokens) > 0 &&
      e.allowedRow?.providerLinked === true &&
      e.blockedRow?.decision === "BLOCK" &&
      Number(e.blockedRow.inputTokens) === 0 &&
      e.blockedRow.costUsd === 0 &&
      e.blockedRow.providerLinked === false,
  );

  const gov = await exportRows(agents.export.token, {
    dataset: "governance",
    from: day,
    to: nextDay,
    format: "json",
  });
  const events = gov.rows.filter((r) => r.execution_id === a.executionId);
  step(
    "governance export contains the allowed execution",
    { http: gov.status, rowCount: gov.rowCount, executionEvents: events.length },
    gov.status === 200 && events.length > 0 && new Set(gov.rows.map((r) => r.org_id)).size === 1,
  );

  const denied = await exportRows(agents.model.token, {
    dataset: "audit",
    from: day,
    to: nextDay,
    format: "json",
  });
  step(
    "export without audit:export refused",
    { http: denied.status, code: denied.code },
    denied.status === 403 && denied.code === "permission_denied",
  );

  const bad = await exportRows(agents.export.token, {
    dataset: "requests",
    from: day,
    to: nextDay,
    format: "json",
    org_id: "00000000-0000-0000-0000-000000000000",
  });
  step("unknown export parameter refused", { http: bad.status }, bad.status === 400);
} catch (error) {
  step("run", { error: String(error?.message ?? error).slice(0, 200) }, false);
} finally {
  // 4. Disconnect both agents; their credentials then stop working.
  try {
    await page.goto(`${base}/connect-agent`, { waitUntil: "networkidle", timeout });
    for (const agent of Object.values(agents)) {
      const row = page.locator("div", { hasText: agent.name }).filter({
        has: page.getByRole("button", { name: "Disconnect & revoke access" }),
      });
      if (await row.count()) {
        await row.last().getByRole("button", { name: "Disconnect & revoke access" }).click();
        // Shown only once the revocation has been saved.
        await row.last().getByText("No active credential").waitFor({ timeout });
      }
    }
    if (agents.export.token) {
      const after = await exportRows(agents.export.token, {
        dataset: "audit",
        from: day,
        to: nextDay,
        format: "json",
      });
      step(
        "revoked export credential refused",
        { http: after.status },
        [401, 403].includes(after.status),
      );
    }
    if (agents.model.token) {
      const res = await fetch(`${base}/v1/models`, {
        headers: { authorization: `Bearer ${agents.model.token}` },
      });
      step(
        "revoked model credential refused",
        { http: res.status },
        [401, 403].includes(res.status),
      );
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
