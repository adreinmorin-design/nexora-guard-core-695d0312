// Route and authentication boundary tests.
//
// - requireSupabaseAuth runs inside the real TanStack Start request context
//   (requestHandler / getRequest); only @supabase/supabase-js createClient is
//   replaced so getClaims can be controlled. The middleware signals denial by
//   throwing "Unauthorized: ..." after setting the response status to 401;
//   these tests assert that verdict and that the protected handler (next)
//   never runs. The "over HTTP" tests dispatch a protected server function
//   through Start's real server-function handler and assert HTTP 401.
// - The /api/agent route handler runs as-is; only the Supabase admin client is
//   replaced with an in-memory fake and global fetch with a counting spy, so any
//   pipeline persistence or provider egress would be observed.
import test from "node:test";
import assert from "node:assert/strict";
import { installModuleStubs } from "./module-stubs.mjs";

await installModuleStubs({ authCreateClient: true, serverFnResolver: true });
// Bun shares one process across test files; do not leak the fakes.
test.after(() => {
  delete globalThis.__nexoraTestCreateClient;
  delete globalThis.__nexoraTestSupabaseAdmin;
  delete globalThis.__nexoraTestGetServerFnById;
});

const { requestHandler } = await import("@tanstack/react-start/server");
const { createServerFn } = await import("@tanstack/react-start");
const { runWithStartContext } = await import("@tanstack/start-storage-context");
// Start's server-function HTTP handler, reached the same way createStartHandler
// reaches it for /_serverFn/* requests (it is not a public export).
const { handleServerAction } = await import(
  new URL("./server-functions-handler.js", import.meta.resolve("@tanstack/start-server-core")).href
);
const { requireSupabaseAuth } = await import("../src/integrations/supabase/auth-middleware.ts");
const { Route: AgentRoute } = await import("../src/routes/api.agent.ts");
const { hashCredential } = await import("../src/lib/nexora/agent-credentials.ts");

// ---------------------------------------------------------------------------
// Auth middleware
// ---------------------------------------------------------------------------

const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.signature";

async function runAuth(headers, getClaims) {
  const saved = {
    url: process.env.SUPABASE_URL,
    key: process.env.SUPABASE_PUBLISHABLE_KEY,
  };
  process.env.SUPABASE_URL = "https://project.example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "sb_publishable_test";
  const seen = { createClient: 0, getClaims: [], next: [] };
  globalThis.__nexoraTestCreateClient = () => {
    seen.createClient++;
    return {
      auth: {
        getClaims: async (token) => {
          seen.getClaims.push(token);
          return getClaims(token);
        },
      },
    };
  };
  // Run inside the real Start request context so getRequest() resolves the
  // request exactly as it does for a server-function call.
  let outcome;
  const handler = requestHandler(async () => {
    try {
      outcome = {
        result: await requireSupabaseAuth.options.server({
          context: {},
          next: async (options) => {
            seen.next.push(options);
            return { ok: true };
          },
        }),
      };
    } catch (error) {
      outcome = { error };
    }
    return new Response(null, { status: 204 });
  });
  try {
    await handler(new Request("https://app.example/_serverFn/x", { headers }));
    return { ...outcome, seen };
  } finally {
    for (const [env, value] of [
      ["SUPABASE_URL", saved.url],
      ["SUPABASE_PUBLISHABLE_KEY", saved.key],
    ])
      if (value === undefined) delete process.env[env];
      else process.env[env] = value;
  }
}

const validClaims = async () => ({ data: { claims: { sub: "user-1" } }, error: null });

test("auth middleware: missing bearer is rejected before any token verification", async () => {
  const { error, seen } = await runAuth({}, validClaims);
  assert.match(error?.message, /^Unauthorized: No authorization header provided/);
  assert.equal(seen.createClient, 0);
  assert.equal(seen.next.length, 0, "handler must not run");
});

for (const [label, header, message] of [
  ["non-Bearer scheme", "Basic dXNlcjpwYXNz", /Only Bearer tokens are supported/],
  // Fetch Headers trim the trailing space, leaving a bare "Bearer".
  ["empty bearer token", "Bearer ", /Only Bearer tokens are supported|No token provided/],
  ["non-JWT bearer token", "Bearer not-a-jwt", /Invalid token/],
  ["four-part bearer token", "Bearer a.b.c.d", /Invalid token/],
]) {
  test(`auth middleware: malformed bearer (${label}) is rejected`, async () => {
    const { error, seen } = await runAuth({ authorization: header }, validClaims);
    assert.match(error?.message, /^Unauthorized: /);
    assert.match(error.message, message);
    assert.equal(seen.getClaims.length, 0, "malformed tokens never reach getClaims");
    assert.equal(seen.next.length, 0);
  });
}

for (const [label, getClaims] of [
  ["returns an error", async () => ({ data: null, error: new Error("invalid JWT") })],
  ["returns no claims", async () => ({ data: { claims: null }, error: null })],
  ["returns claims without sub", async () => ({ data: { claims: { role: "x" } }, error: null })],
]) {
  test(`auth middleware: getClaims failure (${label}) is rejected`, async () => {
    const { error, seen } = await runAuth({ authorization: `Bearer ${JWT}` }, getClaims);
    assert.match(error?.message, /^Unauthorized: /);
    assert.deepEqual(seen.getClaims, [JWT]);
    assert.equal(seen.next.length, 0, "handler must not run");
  });
}

test("auth middleware: verified claims pass the user identity to the handler", async () => {
  const { error, result, seen } = await runAuth({ authorization: `Bearer ${JWT}` }, validClaims);
  assert.equal(error, undefined);
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(seen.getClaims, [JWT]);
  assert.equal(seen.next.length, 1);
  assert.equal(seen.next[0].context.userId, "user-1");
});

// End-to-end: a server function protected by requireSupabaseAuth, dispatched
// through Start's real server-function HTTP handler. Only the build-generated
// server-function resolver is replaced (it returns this function, wired the way
// the Start compiler wires it: createServerRpc(...) => fn.__executeServer).
async function callProtectedServerFn(headers, getClaims) {
  const saved = {
    url: process.env.SUPABASE_URL,
    key: process.env.SUPABASE_PUBLISHABLE_KEY,
  };
  process.env.SUPABASE_URL = "https://project.example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "sb_publishable_test";
  const seen = { handler: 0 };
  globalThis.__nexoraTestCreateClient = () => ({ auth: { getClaims } });
  const protectedFn = createServerFn({ method: "POST" })
    .middleware([requireSupabaseAuth])
    .handler(
      (opts) => protectedFn.__executeServer(opts),
      async ({ context }) => {
        seen.handler++;
        return { userId: context.userId };
      },
    );
  globalThis.__nexoraTestGetServerFnById = async () => (opts) => protectedFn.__executeServer(opts);
  const handler = requestHandler((request) =>
    runWithStartContext(
      {
        request,
        startOptions: {},
        contextAfterGlobalMiddlewares: {},
        executedRequestMiddlewares: new Set(),
        handlerType: "serverFn",
      },
      () => handleServerAction({ request, context: {}, serverFnId: "protected" }),
    ),
  );
  const consoleError = console.error;
  console.error = () => {};
  try {
    const response = await handler(
      new Request("https://app.example/_serverFn/protected", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-tsr-serverFn": "true",
          ...headers,
        },
        body: JSON.stringify({ t: { t: 10, i: 0, p: { k: [], v: [] }, o: 0 }, f: 63, m: [] }),
      }),
    );
    return { response, body: await response.text(), seen };
  } finally {
    console.error = consoleError;
    for (const [env, value] of [
      ["SUPABASE_URL", saved.url],
      ["SUPABASE_PUBLISHABLE_KEY", saved.key],
    ])
      if (value === undefined) delete process.env[env];
      else process.env[env] = value;
  }
}

for (const [label, headers, getClaims] of [
  ["missing bearer", {}, validClaims],
  ["malformed bearer", { authorization: "Bearer not-a-jwt" }, validClaims],
  [
    "rejected token",
    { authorization: `Bearer ${JWT}` },
    async () => ({ data: null, error: new Error("invalid JWT") }),
  ],
]) {
  test(`auth middleware over HTTP: ${label} returns 401 and the handler never runs`, async () => {
    const { response, body, seen } = await callProtectedServerFn(headers, getClaims);
    assert.equal(response.status, 401);
    assert.equal(seen.handler, 0, "handler must not run");
    assert.match(body, /Unauthorized/);
    assert.doesNotMatch(body, /stack|auth-middleware|node_modules/i, "no internals leaked");
  });
}

test("auth middleware over HTTP: verified claims reach the handler with 200", async () => {
  const { response, body, seen } = await callProtectedServerFn(
    { authorization: `Bearer ${JWT}` },
    validClaims,
  );
  assert.equal(response.status, 200);
  assert.equal(seen.handler, 1);
  assert.match(body, /user-1/);
});

// ---------------------------------------------------------------------------
// /api/agent route
// ---------------------------------------------------------------------------

const ORG = "00000000-0000-4000-8000-0000000000f1";
const OWNER = "00000000-0000-4000-8000-0000000000f2";
const AGENT = "00000000-0000-4000-8000-0000000000f3";
const REAL_TOKEN = "nxr_" + "a".repeat(64);
const FORGED_TOKEN = "nxr_" + "b".repeat(64);

function fakeDb(tables) {
  const rpcCalls = [];
  const writes = [];
  return {
    tables,
    rpcCalls,
    writes,
    from(name) {
      const state = { op: "select", filters: [], mode: "many", payload: null };
      const rows = () => (tables[name] ?? []).filter((r) => state.filters.every((f) => f(r)));
      const finish = (data) => {
        if (state.mode === "single")
          return data.length === 1
            ? { data: data[0], error: null }
            : { data: null, error: { message: "single row expected" } };
        if (state.mode === "maybe")
          return data.length > 1
            ? { data: null, error: { message: "multiple rows" } }
            : { data: data[0] ?? null, error: null };
        return { data, error: null };
      };
      const run = () => {
        if (state.op !== "select") {
          writes.push({ table: name, op: state.op, payload: state.payload });
          if (state.op === "insert") {
            const inserted = [state.payload].flat().map((r) => ({ id: crypto.randomUUID(), ...r }));
            (tables[name] ??= []).push(...inserted);
            return finish(inserted);
          }
          const matched = rows();
          for (const r of matched) Object.assign(r, state.payload);
          return finish(matched);
        }
        return finish(rows());
      };
      const builder = {
        select: () => builder,
        insert: (p) => ((state.op = "insert"), (state.payload = p), builder),
        update: (p) => ((state.op = "update"), (state.payload = p), builder),
        upsert: (p) => ((state.op = "upsert"), (state.payload = p), builder),
        eq: (c, v) => (state.filters.push((r) => r[c] === v), builder),
        in: (c, vs) => (state.filters.push((r) => vs.includes(r[c])), builder),
        order: () => builder,
        limit: () => builder,
        single: () => ((state.mode = "single"), builder),
        maybeSingle: () => ((state.mode = "maybe"), builder),
        then: (resolve, reject) => Promise.resolve().then(run).then(resolve, reject),
      };
      return builder;
    },
    async rpc(fn, args) {
      rpcCalls.push({ fn, args });
      if (fn === "nexora_claim_agent") {
        const agent = (tables.agents ?? []).find(
          (a) => a.id === args.p_agent && a.token_hash === args.p_hash && a.status === "active",
        );
        return agent
          ? { data: { id: agent.id, org_id: agent.org_id, owner_id: agent.owner_id }, error: null }
          : { data: null, error: { message: "agent unavailable" } };
      }
      if (fn === "nexora_agent_usage") return { data: [], error: null };
      return { data: null, error: { message: "unexpected rpc " + fn } };
    },
  };
}

async function withAgentEnv(fn) {
  const db = fakeDb({
    agents: [
      {
        id: AGENT,
        org_id: ORG,
        owner_id: OWNER,
        name: "agent",
        status: "active",
        credential_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        token_hash: await hashCredential(REAL_TOKEN),
      },
    ],
    org_members: [{ id: "m1", org_id: ORG, user_id: OWNER, role: "org_admin" }],
    org_ai_controls: [],
    billing_subscriptions: [{ org_id: ORG, plan_key: "enterprise", status: "active" }],
    agent_capabilities: [{ id: "c1", org_id: ORG, agent_id: AGENT, capability: "model:invoke" }],
    models: [],
    providers: [],
    policies: [],
  });
  globalThis.__nexoraTestSupabaseAdmin = db;
  const fetchCalls = [];
  const savedFetch = globalThis.fetch;
  const savedKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "synthetic-test-key";
  globalThis.fetch = async (...args) => {
    fetchCalls.push(args);
    return new Response(JSON.stringify({ output_text: "should not happen" }));
  };
  try {
    await fn({ db, fetchCalls });
  } finally {
    globalThis.fetch = savedFetch;
    if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = savedKey;
  }
}

const POST = AgentRoute.options.server.handlers.POST;
const modelTask = () => ({
  kind: "model",
  modelKey: "openai/test",
  prompt: "Hello",
  idempotencyKey: crypto.randomUUID(),
});
async function postAgent(authorization, body = modelTask()) {
  const headers = { "content-type": "application/json" };
  if (authorization !== undefined) headers.authorization = authorization;
  const request = new Request("https://app.example/api/agent", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const res = await POST({ request });
  return { res, body: await res.json() };
}

function assertPipelineNotReached(db, fetchCalls) {
  assert.equal(fetchCalls.length, 0, "provider fetch must not be invoked");
  assert.equal(db.writes.length, 0, "no request, intent, execution or audit rows written");
  for (const table of ["requests", "intents", "governed_executions", "audit_events"])
    assert.equal(db.tables[table], undefined, table);
  assert.equal(
    db.rpcCalls.some((c) => ["nexora_reserve", "nexora_append_governance_event"].includes(c.fn)),
    false,
  );
}

for (const [label, authorization] of [
  ["missing", undefined],
  ["non-agent bearer", `Bearer ${JWT}`],
  ["malformed nxr_ token", "Bearer nxr_short"],
  ["lowercase scheme", `bearer ${REAL_TOKEN}`],
]) {
  test(`api.agent: ${label} credential returns 401 before pipeline and provider`, async () => {
    await withAgentEnv(async ({ db, fetchCalls }) => {
      const { res, body } = await postAgent(authorization);
      assert.equal(res.status, 401);
      assert.equal(body.error, "Valid agent bearer credential required.");
      assert.equal(res.headers.get("cache-control"), "no-store");
      assertPipelineNotReached(db, fetchCalls);
      assert.equal(db.rpcCalls.length, 0);
    });
  });
}

test("api.agent: forged well-formed nxr_ credential returns 403 before pipeline and provider", async () => {
  await withAgentEnv(async ({ db, fetchCalls }) => {
    const { res, body } = await postAgent(`Bearer ${FORGED_TOKEN}`);
    assert.equal(res.status, 403);
    assert.match(body.error, /^Agent admission denied/);
    assertPipelineNotReached(db, fetchCalls);
    assert.equal(
      db.rpcCalls.some((c) => c.fn === "nexora_claim_agent"),
      false,
      "unknown credential hash is never claimed",
    );
  });
});

test("api.agent: genuine credential is admitted (harness control for the 403 above)", async () => {
  await withAgentEnv(async ({ db, fetchCalls }) => {
    const { res, body } = await postAgent(`Bearer ${REAL_TOKEN}`, {
      kind: "read",
      resource: "status",
      idempotencyKey: crypto.randomUUID(),
    });
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(JSON.parse(body.output).agentId, AGENT);
    assert.equal(db.rpcCalls[0].fn, "nexora_claim_agent");
    assert.equal(fetchCalls.length, 0);
  });
});

// ---------------------------------------------------------------------------
// /auth "next" redirect allowlist and console navigation consistency
// ---------------------------------------------------------------------------

const { safeNextPath, CONSOLE_ROUTE_PREFIXES, DEFAULT_NEXT } =
  await import("../src/lib/safe-next.ts");

test("auth next: same-origin console paths are honoured, including plain /connect-agent", () => {
  for (const path of [
    "/overview",
    "/connect-agent",
    "/connect-agent?code=ABCDEF0123",
    "/admin/billing?plan=team",
    "/email",
    "/integrations",
    "/module/agent-tools",
    "/module/security-tests",
    "/gateway/requests?actor=agent",
    "/gateway/models",
    "/governance/policies",
    "/security/findings",
    "/observability/usage",
    "/execution-control",
    "/audit#latest",
  ]) {
    assert.equal(safeNextPath(path), path, path);
  }
  // Dot segments are normalized before the prefix check.
  assert.equal(safeNextPath("/module/../overview"), "/overview");
});

test("auth next: open-redirect and non-console targets fall back to /overview", () => {
  for (const value of [
    undefined,
    null,
    42,
    { next: "/overview" },
    "",
    "overview",
    "//evil.example",
    "//evil.example/overview",
    "/\\evil.example",
    "/\\/evil.example",
    "\\\\evil.example",
    "https://evil.example/overview",
    "http:/overview",
    "javascript:alert(1)",
    "JavaScript:alert(1)//overview",
    "data:text/html,hi",
    "/\t/evil.example",
    "/overview\n",
    " /overview",
    "/overview evil",
    "/%2F%2Fevil.example",
    "/overview/..//evil.example",
    "/module/../../..//evil.example",
    "/",
    "/auth",
    "/auth?next=/overview",
    "/pricing",
    "/api/export",
    "/api/agent",
    "/v1/models",
    "/overviewx",
    "/administrator",
    "/_serverFn/abc",
    `/overview?${"a".repeat(3000)}`,
  ]) {
    assert.equal(safeNextPath(value), DEFAULT_NEXT, JSON.stringify(value));
  }
});

test("auth next: every console prefix is served by an authenticated route file and vice versa", async () => {
  const { readdirSync } = await import("node:fs");
  const files = readdirSync("src/routes/_authenticated").filter(
    (f) => f.endsWith(".tsx") && f !== "route.tsx",
  );
  const tops = new Set(files.map((f) => `/${f.replace(/\.tsx$/, "").split(".")[0]}`));
  assert.deepEqual([...CONSOLE_ROUTE_PREFIXES].sort(), [...tops].sort());
});

test("console nav: grouped, admin group flagged, every link and folded route resolves", async () => {
  const { readFileSync, readdirSync } = await import("node:fs");
  const { parseNav } = await import("../scripts/ui-audit.mjs");
  const { MODULE_REDIRECTS } = await import("../src/components/nexora/sections.ts");
  const source = readFileSync("src/components/nexora/nav.ts", "utf8");
  const shell = readFileSync("src/components/nexora/AppShell.tsx", "utf8");
  const nav = parseNav(source);
  const groups = [...new Set(nav.map((i) => i.group))];
  assert.deepEqual(groups, ["Monitor", "Build", "Govern", "Insights", "Admin"]);
  assert.match(source, /group: "Admin",\s*adminOnly: true,/);
  assert.doesNotMatch(source + shell, /ADVANCED_NAV|Advanced/);
  const files = readdirSync("src/routes/_authenticated").filter(
    (f) => f.endsWith(".tsx") && f !== "route.tsx",
  );
  const statics = files
    .filter((f) => !f.includes("$"))
    .map(
      (f) =>
        `/${f
          .replace(/\.tsx$/, "")
          .split(".")
          .join("/")}`,
    );
  const served = (p) => statics.includes(p) || /^\/module\/[a-z0-9-]+$/.test(p);
  const all = nav.flatMap((i) => [i.to, ...i.also]);
  for (const p of all) assert.ok(served(p), `${p} has a route`);
  assert.equal(new Set(nav.map((i) => i.to)).size, nav.length, "no duplicate nav links");
  // Every redirected legacy module URL is listed as part of a nav section and
  // points at a route that exists.
  for (const [slug, target] of Object.entries(MODULE_REDIRECTS)) {
    assert.ok(all.includes(`/module/${slug}`), `/module/${slug} belongs to a nav section`);
    assert.ok(served(target.to), `${target.to} exists`);
    assert.ok(!Object.hasOwn(MODULE_REDIRECTS, target.to.replace("/module/", "")), "no chains");
  }
  // Every static console page is either linked or folded into a section.
  for (const p of statics) assert.ok(all.includes(p), `${p} is reachable from the nav`);
  // Every console route is a valid post-sign-in target.
  for (const p of all) assert.equal(safeNextPath(p), p);
});

test("console nav: Admin group is shown only to admin roles; section routes keep the item active", async () => {
  const { visibleNav, isNavItemActive, NAV_GROUPS } =
    await import("../src/components/nexora/nav.ts");
  const names = (roles) => visibleNav(roles).map((g) => g.group);
  for (const roles of [[], undefined, ["viewer"], ["developer", "auditor"], ["security_admin"]]) {
    assert.ok(!names(roles).includes("Admin"), JSON.stringify(roles));
  }
  for (const roles of [["org_admin"], ["platform_admin"], ["viewer", "org_admin"]]) {
    assert.deepEqual(names(roles), ["Monitor", "Build", "Govern", "Insights", "Admin"]);
  }
  const item = (label) => NAV_GROUPS.flatMap((g) => g.items).find((i) => i.label === label);
  assert.ok(isNavItemActive(item("Agents"), "/connect-agent"));
  assert.ok(isNavItemActive(item("Agents"), "/module/agent-tools"));
  assert.ok(isNavItemActive(item("Models & providers"), "/gateway/providers/"));
  assert.ok(!isNavItemActive(item("Agents"), "/module/agent-toolsx"));
  assert.ok(!isNavItemActive(item("Overview"), "/"));
});

test("request source filter is applied server-side before the row limit", async () => {
  const { applyActorFilter } = await import("../src/lib/nexora/request-views.ts");
  const fake = () => {
    const calls = [];
    const q = {
      calls,
      eq: (c, v) => (calls.push(["eq", c, v]), q),
      neq: (c, v) => (calls.push(["neq", c, v]), q),
    };
    return q;
  };
  assert.deepEqual(applyActorFilter(fake(), "agent").calls, [["eq", "actor_type", "agent"]]);
  assert.deepEqual(applyActorFilter(fake(), "user").calls, [["neq", "actor_type", "agent"]]);
  assert.deepEqual(applyActorFilter(fake(), "all").calls, []);
  assert.deepEqual(applyActorFilter(fake(), undefined).calls, []);
  const source = await import("node:fs/promises").then((fs) =>
    fs.readFile(new URL("../src/lib/nexora.functions.ts", import.meta.url), "utf8"),
  );
  const handler = source.slice(source.indexOf("export const listRequests"));
  assert.ok(
    handler.indexOf("applyActorFilter(") < handler.indexOf(".limit(100)"),
    "listRequests filters by source before limiting",
  );
});

test("only models the gateway would admit are offered as executable", async () => {
  const { isExecutableModel } = await import("../src/lib/nexora/request-views.ts");
  assert.equal(isExecutableModel("active", "active", "CONFIGURED"), true);
  // Negative paths: suspended provider, missing key, draft or suspended model.
  assert.equal(isExecutableModel("active", "suspended", "CONFIGURED"), false);
  assert.equal(isExecutableModel("active", "active", "NOT_CONFIGURED"), false);
  assert.equal(isExecutableModel("draft", "active", "CONFIGURED"), false);
  assert.equal(isExecutableModel("suspended", "active", "CONFIGURED"), false);
  assert.equal(isExecutableModel("active", undefined, "CONFIGURED"), false);
});

test("every Requests source option is accepted by the listRequests validator", async () => {
  const fs = await import("node:fs/promises");
  const route = await fs.readFile(
    new URL("../src/routes/_authenticated/gateway.requests.tsx", import.meta.url),
    "utf8",
  );
  const server = await fs.readFile(
    new URL("../src/lib/nexora.functions.ts", import.meta.url),
    "utf8",
  );
  const routeValues = [...route.match(/type Actor = ([^;]+);/)[1].matchAll(/"([^"]+)"/g)].map(
    (m) => m[1],
  );
  const serverValues = [
    ...server
      .match(/requestListInput = z\s*\.object\(\{ actor: z\.enum\(\[([^\]]+)\]\)/)[1]
      .matchAll(/"([^"]+)"/g),
  ].map((m) => m[1]);
  assert.deepEqual([...routeValues].sort(), [...serverValues].sort());
  const optionValues = [...route.matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]);
  for (const v of optionValues)
    assert.ok(serverValues.includes(v), `option ${v} accepted by server`);
});

// ---------------------------------------------------------------------------
// Security audit 2026-12-01 F8: /api/agent/connect rate-limit key.
// ---------------------------------------------------------------------------
test("F8: /api/agent/connect sends a salted per-source hash, never the raw IP", async () => {
  const { Route: ConnectRoute } = await import("../src/routes/api.agent.connect.ts");
  const CONNECT = ConnectRoute.options.server.handlers.POST;
  const calls = [];
  globalThis.__nexoraTestSupabaseAdmin = {
    async rpc(fn, args) {
      calls.push({ fn, args });
      return { data: null, error: null };
    },
  };
  const connect = (ip) =>
    CONNECT({
      request: new Request("https://app.example/api/agent/connect", {
        method: "POST",
        headers: { "content-type": "application/json", ...(ip ? { "cf-connecting-ip": ip } : {}) },
        body: JSON.stringify({ client_name: "cli", scope: "requests:read" }),
      }),
    });
  for (const ip of ["198.51.100.7", "198.51.100.7", "203.0.113.9", null]) {
    const res = await connect(ip);
    assert.equal(res.status, 200);
  }
  const sources = calls.map((c) => c.args.p_source);
  assert.ok(calls.every((c) => c.fn === "nexora_start_connection"));
  assert.ok(sources.every((s) => /^[a-f0-9]{64}$/.test(s)));
  assert.equal(sources[0], sources[1], "same source, same bucket");
  assert.notEqual(sources[0], sources[2], "different sources, different buckets");
  assert.notEqual(sources[3], sources[0], "missing header uses a constant bucket");
  assert.equal(JSON.stringify(calls).includes("198.51.100.7"), false, "raw IP never sent");
  const { connectionSourceHash } = await import("../src/lib/nexora/connections.server.ts");
  assert.equal(await connectionSourceHash(null), sources[3]);
  // Daily rotation: the same IP maps to a different key on another day.
  assert.notEqual(
    await connectionSourceHash("198.51.100.7", new Date("2026-01-01T00:00:00Z")),
    await connectionSourceHash("198.51.100.7", new Date("2026-01-02T00:00:00Z")),
  );
});

test("F9: workspace resolution is deterministic for multi-org users", async () => {
  const { pickWorkspaceOrg } = await import("../src/lib/nexora/request-views.ts");
  const a = "00000000-0000-4000-8000-00000000000a";
  const b = "00000000-0000-4000-8000-00000000000b";
  const rows = [
    { org_id: b, role: "viewer", created_at: "2026-11-02T00:00:00Z" },
    { org_id: a, role: "org_admin", created_at: "2026-11-01T00:00:00Z" },
    { org_id: b, role: "developer", created_at: "2026-11-03T00:00:00Z" },
  ];
  assert.equal(pickWorkspaceOrg(rows), a);
  assert.equal(pickWorkspaceOrg([...rows].reverse()), a, "row order does not matter");
  assert.equal(
    pickWorkspaceOrg([
      { org_id: b, created_at: "2026-11-01T00:00:00Z" },
      { org_id: a, created_at: "2026-11-01T00:00:00Z" },
    ]),
    a,
    "ties break on org_id",
  );
  assert.equal(pickWorkspaceOrg([{ org_id: b, created_at: null }]), b, "single org unchanged");
  assert.equal(pickWorkspaceOrg([]), null);
  const source = await (
    await import("node:fs/promises")
  ).readFile(new URL("../src/lib/nexora.functions.ts", import.meta.url), "utf8");
  assert.match(source, /const orgId = pickWorkspaceOrg\(/);
  assert.doesNotMatch(source, /const orgId = data\[0\]\.org_id/);
});

// ---------------------------------------------------------------------------
// Security audit 2026-12-01 F11: inventory upload requires inventory:write.
// ---------------------------------------------------------------------------
test("F11: a read-only agent token cannot upload device inventory; inventory:write can", async () => {
  const { Route: InventoryRoute } = await import("../src/routes/api.agent.inventory.ts");
  const INVENTORY = InventoryRoute.options.server.handlers.POST;
  const report = () =>
    INVENTORY({
      request: new Request("https://app.example/api/agent/inventory", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${REAL_TOKEN}` },
        body: JSON.stringify({
          device_id: "device-0001",
          platform: "linux",
          idempotency_key: crypto.randomUUID(),
          observations: [{ kind: "desktop_app", name: "ChatGPT" }],
        }),
      }),
    });
  for (const [capabilities, status] of [
    [["requests:read"], 403],
    [["requests:read", "inventory:write"], 200],
  ]) {
    await withAgentEnv(async ({ db }) => {
      db.tables.agent_capabilities = capabilities.map((capability, i) => ({
        id: `c${i}`,
        org_id: ORG,
        agent_id: AGENT,
        capability,
      }));
      const res = await report();
      assert.equal(res.status, status, JSON.stringify(await res.clone().json()));
      const inventoryWrites = db.writes.filter((w) => w.table === "device_ai_inventory");
      if (status === 403) {
        assert.equal(inventoryWrites.length, 0, "no inventory row touched");
        assert.equal(db.tables.device_ai_inventory, undefined);
      } else {
        const upserts = inventoryWrites.filter((w) => w.op === "upsert");
        assert.equal(upserts.length, 1);
        assert.equal(upserts[0].payload[0].app_name, "ChatGPT");
      }
    });
  }
});

test("F1: a model outside the platform catalogue is never offered as executable", async () => {
  const { isExecutableModel } = await import("../src/lib/nexora/request-views.ts");
  assert.equal(isExecutableModel("active", "active", "CONFIGURED", true), true);
  assert.equal(isExecutableModel("active", "active", "CONFIGURED", false), false);
});

test("F11 follow-up: server scope validation, the shared scope list and the database agree", async () => {
  const { CONNECTION_SCOPE_KEYS, CONNECTION_SCOPES } =
    await import("../src/lib/nexora/connection-scopes.ts");
  const { readFile } = await import("node:fs/promises");
  assert.deepEqual(CONNECTION_SCOPE_KEYS, Object.keys(CONNECTION_SCOPES));
  assert.ok(CONNECTION_SCOPE_KEYS.includes("inventory:write"));
  const fns = await readFile("src/lib/nexora.functions.ts", "utf8");
  assert.match(fns, /const connectionScope = z\.enum\(CONNECTION_SCOPE_KEYS\);/);
  assert.doesNotMatch(
    fns,
    /z\.array\(connectionScope\)[^\n]*\.max\(\d+\)/,
    "no hard-coded scope count",
  );
  const sql = await readFile(
    "supabase/migrations/20261201000700_inventory_write_capability.sql",
    "utf8",
  );
  const start = sql.slice(sql.indexOf("FUNCTION public.nexora_start_connection"));
  const allowed = start
    .match(/p_scopes <@ ARRAY\[([^\]]+)\]/)[1]
    .match(/'([^']+)'/g)
    .map((s) => s.slice(1, -1));
  assert.deepEqual([...allowed].sort(), [...CONNECTION_SCOPE_KEYS].sort());
  assert.match(
    start,
    new RegExp(`cardinality\\(p_scopes\\) NOT BETWEEN 1 AND ${CONNECTION_SCOPE_KEYS.length}`),
  );
});

test("F8 follow-up: console connection starts are rate-limited per signed-in user", async () => {
  const calls = [];
  globalThis.__nexoraTestSupabaseAdmin = {
    async rpc(fn, args) {
      calls.push({ fn, args });
      return { data: null, error: null };
    },
  };
  try {
    const { startAgentConnection } = await import("../src/lib/nexora/connections.server.ts");
    await startAgentConnection("a", ["requests:read"], "user:00000000-0000-4000-8000-0000000000u1");
    await startAgentConnection("b", ["requests:read"], "user:00000000-0000-4000-8000-0000000000u2");
    await startAgentConnection("c", ["requests:read"], null);
    const [u1, u2, none] = calls.map((c) => c.args.p_source);
    assert.notEqual(u1, u2, "different users, different buckets");
    assert.notEqual(u1, none, "a console start is not in the unattributed bucket");
    const { readFile } = await import("node:fs/promises");
    const fns = await readFile("src/lib/nexora.functions.ts", "utf8");
    assert.match(fns, /startAgentConnection\(data\.name, scopes, `user:\$\{context\.userId\}`\)/);
  } finally {
    delete globalThis.__nexoraTestSupabaseAdmin;
  }
});
