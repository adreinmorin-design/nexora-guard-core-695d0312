// Governance record export tests (console exportRecords logic and GET /api/export).
//
// The real export module, agent admission (authenticateAgent ->
// nexora_claim_agent -> requireCapability) and route handler run as-is. Only
// the Supabase clients are replaced with an in-memory fake that applies
// eq/gte/lt filters, ordering, range batching and explicit column projection,
// and refuses select("*"), so a missing tenant filter or a leaked column is
// observable.
import test from "node:test";
import assert from "node:assert/strict";
import { installModuleStubs } from "./module-stubs.mjs";

await installModuleStubs();
test.after(() => {
  delete globalThis.__nexoraTestSupabaseAdmin;
});

const exportModule = await import("../src/lib/nexora/audit-export.server.ts");
const {
  EXPORT_DATASETS,
  EXPORT_DATASET_NAMES,
  EXPORT_MAX_ROWS,
  ExportError,
  consoleExport,
  csvCell,
  governanceRowToChainRecord,
  parseExportRequest,
} = exportModule;
const { Route: ExportRoute } = await import("../src/routes/api.export.ts");
const { hashCredential } = await import("../src/lib/nexora/agent-credentials.ts");
const { computeGovernanceEventHash, verifyGovernanceChain } =
  await import("../src/lib/nexora/audit-integrity.ts");

const ORG_A = "00000000-0000-4000-8000-0000000000c1";
const ORG_B = "00000000-0000-4000-8000-0000000000d1";
const USER_A = "00000000-0000-4000-8000-0000000000c2";
const USER_B = "00000000-0000-4000-8000-0000000000d2";
const AGENT_A = "00000000-0000-4000-8000-0000000000c3";
const AGENT_B = "00000000-0000-4000-8000-0000000000d3";
const TOKEN_A = "nxr_" + "1".repeat(64);
const TOKEN_B = "nxr_" + "2".repeat(64);
const FORGED = "nxr_" + "3".repeat(64);
const FROM = "2026-11-01";
const TO = "2026-11-08";
const IN_RANGE = "2026-11-03T10:00:00.000Z";
const SECRET_VALUES = ["SECRET-DECISION-TOKEN", "SECRET-TOKEN-HASH", "SECRET-PROMPT", "SECRET-OUT"];

// ---------------------------------------------------------------------------
// In-memory Supabase fake
// ---------------------------------------------------------------------------

function fakeDb(tables) {
  const reads = [];
  const writes = [];
  const rpcCalls = [];
  const db = {
    tables,
    reads,
    writes,
    rpcCalls,
    failAuditInsert: false,
    from(name) {
      const state = {
        op: "select",
        columns: null,
        filters: [],
        orders: [],
        range: null,
        limit: null,
        mode: "many",
        payload: null,
      };
      const project = (row) => {
        if (!state.columns) return row;
        return Object.fromEntries(state.columns.map((c) => [c, row[c] ?? null]));
      };
      const run = () => {
        if (state.op === "insert") {
          writes.push({ table: name, payload: state.payload });
          if (name === "audit_events" && db.failAuditInsert)
            return { data: null, error: { message: "insert failed" } };
          const rows = [state.payload].flat().map((r) => ({
            id: crypto.randomUUID(),
            created_at: new Date().toISOString(),
            ...r,
          }));
          (tables[name] ??= []).push(...rows);
          return { data: rows, error: null };
        }
        reads.push({ table: name, columns: state.columns, filters: state.filters.length });
        if (state.columns === "*")
          return { data: null, error: { message: "42501 explicit columns required" } };
        let rows = (tables[name] ?? []).filter((r) => state.filters.every((f) => f(r)));
        for (const [column, ascending] of [...state.orders].reverse())
          rows = [...rows].sort((x, y) => {
            const a = x[column];
            const b = y[column];
            const cmp = a < b ? -1 : a > b ? 1 : 0;
            return ascending ? cmp : -cmp;
          });
        if (state.range) rows = rows.slice(state.range[0], state.range[1] + 1);
        if (state.limit !== null) rows = rows.slice(0, state.limit);
        const data = rows.map(project);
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
      const builder = {
        select: (cols = "*") => {
          state.columns = cols === "*" ? "*" : cols.split(",").map((c) => c.trim());
          return builder;
        },
        insert: (p) => ((state.op = "insert"), (state.payload = p), builder),
        eq: (c, v) => (state.filters.push((r) => r[c] === v), builder),
        gte: (c, v) => (state.filters.push((r) => r[c] >= v), builder),
        lt: (c, v) => (state.filters.push((r) => r[c] < v), builder),
        order: (c, o) => (state.orders.push([c, o?.ascending !== false]), builder),
        range: (a, b) => ((state.range = [a, b]), builder),
        limit: (n) => ((state.limit = n), builder),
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
        if (!agent) return { data: null, error: { message: "Invalid agent credential" } };
        return {
          data: { id: agent.id, org_id: agent.org_id, owner_id: agent.owner_id },
          error: null,
        };
      }
      return { data: null, error: { message: "unexpected rpc " + fn } };
    },
  };
  return db;
}

// One row per dataset per org, plus secret-bearing columns that must never
// be exported and formula-injection payloads in free-text fields.
function datasetRow(dataset, org, n, at = IN_RANGE) {
  const tag = `${org}-${dataset}-${n}`;
  const common = { org_id: org, created_at: at };
  switch (dataset) {
    case "requests":
      return {
        ...common,
        id: `req-${tag}`,
        decision: "LOG",
        model: "google/gemini-flash-lite-latest",
        reason: `reason ${tag}`,
        status: "completed",
        cost_usd: 0.000008,
        prompt_preview: "SECRET-PROMPT",
        response_preview: "SECRET-OUT",
        decision_token: "SECRET-DECISION-TOKEN",
        token_hash: "SECRET-TOKEN-HASH",
      };
    case "findings":
      return {
        ...common,
        id: `fnd-${tag}`,
        severity: "high",
        category: "credit_card",
        title: `finding ${tag}`,
        evidence: { offset: 3, stage: "request" },
        status: "open",
      };
    case "audit":
      return {
        ...common,
        id: `aud-${tag}`,
        actor_id: org === ORG_A ? USER_A : USER_B,
        actor_type: "user",
        action: "policy.update",
        resource: "policy",
        risk: "info",
        result: "success",
        source: "console",
        metadata: { note: tag },
      };
    case "governance":
      return {
        ...common,
        event_id: `gov-${tag}`,
        event_timestamp: at,
        chain_position: n,
        previous_event_hash: null,
        event_hash: "e".repeat(64),
        trace_id: "a".repeat(32),
        span_id: "b".repeat(16),
        execution_id: `exe-${tag}`,
        intent_id: `int-${tag}`,
        enforcement_point: "PRE_EXECUTION",
        decision: "ALLOW",
        reason: `gov ${tag}`,
        evaluated_context_hash: "c".repeat(64),
        decision_engine_version: "v1",
        attributes: {},
      };
    case "executions":
      return {
        org_id: org,
        id: `exe-${tag}`,
        started_at: at,
        intent_id: `int-${tag}`,
        trace_id: "a".repeat(32),
        actor_type: "agent",
        workflow_outcome: "COMPLETED",
      };
    case "execution_events":
      return {
        ...common,
        id: n,
        execution_id: `exe-${tag}`,
        actor_type: "agent",
        stage: "identity",
        status: "passed",
        summary: `stage ${tag}`,
        detail: {},
      };
    case "checkpoints":
      return {
        org_id: org,
        id: `chk-${tag}`,
        chain_position: n,
        event_hash: "a".repeat(64),
        previous_checkpoint_hash: null,
        checkpoint_hash: "b".repeat(64),
        key_id: "0123456789abcdef",
        signature: "c2ln",
        signed_at: at,
      };
  }
  throw new Error("unknown dataset " + dataset);
}

const tableOf = (dataset) => EXPORT_DATASETS[dataset].table;

async function seed({ capabilities = ["audit:export"], ownerRole = "org_admin" } = {}) {
  const tables = {
    agents: [
      {
        id: AGENT_A,
        org_id: ORG_A,
        owner_id: USER_A,
        status: "active",
        credential_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        token_hash: await hashCredential(TOKEN_A),
      },
      {
        id: AGENT_B,
        org_id: ORG_B,
        owner_id: USER_B,
        status: "active",
        credential_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        token_hash: await hashCredential(TOKEN_B),
      },
    ],
    org_members: [
      { id: "m-a", org_id: ORG_A, user_id: USER_A, role: ownerRole },
      { id: "m-b", org_id: ORG_B, user_id: USER_B, role: "org_admin" },
    ],
    agent_capabilities: [
      ...capabilities.map((capability, i) => ({
        id: `ca${i}`,
        org_id: ORG_A,
        agent_id: AGENT_A,
        capability,
      })),
      { id: "cb", org_id: ORG_B, agent_id: AGENT_B, capability: "audit:export" },
    ],
    approvals: [{ id: "ap-1", org_id: ORG_A, decision_token: "SECRET-DECISION-TOKEN" }],
  };
  for (const dataset of EXPORT_DATASET_NAMES) {
    const rows = (tables[tableOf(dataset)] ??= []);
    rows.push(
      datasetRow(dataset, ORG_A, 1),
      datasetRow(dataset, ORG_A, 2),
      datasetRow(dataset, ORG_B, 3),
      // Outside the range: must not be exported.
      datasetRow(dataset, ORG_A, 4, "2026-10-15T00:00:00.000Z"),
    );
  }
  return tables;
}

async function withDb(options, fn) {
  const db = fakeDb(await seed(options));
  globalThis.__nexoraTestSupabaseAdmin = db;
  return fn(db);
}

const adminWs = { orgId: ORG_A, roles: ["org_admin"] };
const consoleCtx = (db) => ({ supabase: db, userId: USER_A });
const exportAudits = (db) =>
  db.writes.filter((w) => w.table === "audit_events" && w.payload.action === "audit.export");

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') ((cell += '"'), i++);
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") (row.push(cell), (cell = ""));
    else if (ch === "\r" && text[i + 1] === "\n") {
      (row.push(cell), rows.push(row), (row = []), (cell = ""), i++);
    } else cell += ch;
  }
  if (cell || row.length) (row.push(cell), rows.push(row));
  return rows;
}

const ndjson = (body) =>
  body
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

// ---------------------------------------------------------------------------
// Console export
// ---------------------------------------------------------------------------

for (const dataset of EXPORT_DATASET_NAMES)
  for (const format of ["csv", "json"])
    test(`console: ${dataset} ${format} export contains only the caller org's in-range rows`, () =>
      withDb({}, async (db) => {
        const result = await consoleExport(consoleCtx(db), adminWs, {
          dataset,
          from: FROM,
          to: TO,
          format,
        });
        assert.equal(result.rowCount, 2);
        assert.ok(result.body.includes(`${ORG_A}-${dataset}-1`));
        assert.ok(result.body.includes(`${ORG_A}-${dataset}-2`));
        assert.equal(result.body.includes(ORG_B), false, "no org B value at all");
        assert.equal(result.body.includes(`${ORG_A}-${dataset}-4`), false, "out of range");
        const records =
          format === "json"
            ? ndjson(result.body)
            : parseCsv(result.body)
                .slice(1)
                .map((cells) => ({ org_id: cells[parseCsv(result.body)[0].indexOf("org_id")] }));
        assert.equal(records.length, 2);
        assert.ok(records.every((r) => r.org_id === ORG_A));
        // Every read used explicit columns and was tenant-filtered.
        const read = db.reads.find((r) => r.table === tableOf(dataset));
        assert.deepEqual(read.columns, [...EXPORT_DATASETS[dataset].columns]);
        assert.ok(read.filters >= 3);
      }));

test("console: org B's administrator gets only org B rows from the same store", () =>
  withDb({}, async (db) => {
    const result = await consoleExport(
      { supabase: db, userId: USER_B },
      { orgId: ORG_B, roles: ["security_admin"] },
      { dataset: "audit", from: FROM, to: TO, format: "json" },
    );
    const rows = ndjson(result.body);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].org_id, ORG_B);
    assert.equal(result.body.includes(ORG_A), false);
  }));

for (const roles of [
  ["viewer"],
  ["developer"],
  ["agent_admin"],
  ["auditor"],
  ["security_analyst"],
  [],
])
  test(`console: role [${roles.join(",")}] is denied before any read or audit write`, () =>
    withDb({}, async (db) => {
      await assert.rejects(
        consoleExport(
          consoleCtx(db),
          { orgId: ORG_A, roles },
          {
            dataset: "audit",
            from: FROM,
            to: TO,
            format: "csv",
          },
        ),
        (e) => e instanceof ExportError && e.code === "forbidden",
      );
      assert.equal(db.reads.length, 0);
      assert.equal(db.writes.length, 0);
    }));

for (const role of ["platform_admin", "org_admin", "governance_admin", "security_admin"])
  test(`console: ${role} may export`, () =>
    withDb({}, async (db) => {
      const result = await consoleExport(
        consoleCtx(db),
        { orgId: ORG_A, roles: [role] },
        {
          dataset: "requests",
          from: FROM,
          to: TO,
          format: "csv",
        },
      );
      assert.equal(result.rowCount, 2);
    }));

test("console: input cannot name a tenant and is strictly validated", () =>
  withDb({}, async (db) => {
    for (const input of [
      { dataset: "audit", from: FROM, to: TO, format: "csv", orgId: ORG_B },
      { dataset: "audit", from: FROM, to: TO, format: "csv", org_id: ORG_B },
      { dataset: "approvals", from: FROM, to: TO },
      { dataset: "agents", from: FROM, to: TO },
      { dataset: "audit", from: "yesterday", to: TO },
      { dataset: "audit", from: "2026-11-01T00:00:00", to: TO },
      { dataset: "audit", from: TO, to: FROM },
      { dataset: "audit", from: FROM, to: FROM },
      { dataset: "audit", from: FROM, to: TO, format: "xlsx" },
      { dataset: "audit", from: FROM },
      null,
    ])
      await assert.rejects(
        consoleExport(consoleCtx(db), adminWs, input),
        (e) => e instanceof ExportError && e.code === "invalid_request",
        JSON.stringify(input),
      );
    assert.equal(db.reads.length, 0);
    assert.equal(db.writes.length, 0);
  }));

test("range: more than 31 days is refused; exactly 31 days is accepted", () =>
  withDb({}, async (db) => {
    for (const [from, to] of [
      ["2026-10-01", "2026-11-02"],
      ["2026-01-01", "2026-12-31"],
      ["2026-11-01T00:00:00Z", "2026-12-02T00:00:00.001Z"],
    ])
      await assert.rejects(
        consoleExport(consoleCtx(db), adminWs, { dataset: "audit", from, to }),
        (e) =>
          e instanceof ExportError && e.code === "range_too_large" && /31 days/.test(e.message),
      );
    assert.equal(db.reads.length, 0);
    const ok = parseExportRequest({ dataset: "audit", from: "2026-11-01", to: "2026-12-02" });
    assert.equal(ok.from, "2026-11-01T00:00:00.000Z");
    assert.equal(ok.to, "2026-12-02T00:00:00.000Z");
    assert.equal(ok.format, "csv");
    // Offsets are normalized to UTC.
    assert.equal(
      parseExportRequest({ dataset: "audit", from: "2026-11-01T02:00:00+02:00", to: TO }).from,
      "2026-11-01T00:00:00.000Z",
    );
  }));

function bulkRows(count, org = ORG_A) {
  return Array.from({ length: count }, (_, i) => ({
    id: `bulk-${String(i).padStart(6, "0")}`,
    org_id: org,
    created_at: IN_RANGE,
    actor_type: "user",
    action: "x",
    resource: "y",
    result: "success",
  }));
}

test("row cap: 50,000 rows export in batches; 50,001 rows return the explicit narrow-range error", () =>
  withDb({}, async (db) => {
    assert.equal(EXPORT_MAX_ROWS, 50_000);
    db.tables.audit_events = [...bulkRows(EXPORT_MAX_ROWS), ...bulkRows(5, ORG_B)];
    const result = await consoleExport(consoleCtx(db), adminWs, {
      dataset: "audit",
      from: FROM,
      to: TO,
      format: "json",
    });
    assert.equal(result.rowCount, EXPORT_MAX_ROWS);
    const ids = new Set(ndjson(result.body).map((r) => r.id));
    assert.equal(ids.size, EXPORT_MAX_ROWS, "batches neither drop nor duplicate rows");
    assert.ok(db.reads.filter((r) => r.table === "audit_events").length >= 50);
    assert.equal(exportAudits(db).at(-1).payload.metadata.rowCount, EXPORT_MAX_ROWS);

    db.tables.audit_events = bulkRows(EXPORT_MAX_ROWS + 1);
    const audits = exportAudits(db).length;
    await assert.rejects(
      consoleExport(consoleCtx(db), adminWs, { dataset: "audit", from: FROM, to: TO }),
      (e) =>
        e instanceof ExportError &&
        e.code === "too_many_rows" &&
        /More than 50,000 records match; narrow the date range/.test(e.message),
    );
    assert.equal(exportAudits(db).length, audits, "a refused export is not reported as done");
  }));

test("excluded columns: decision_token, token_hash and prompt/response text never appear", () =>
  withDb({}, async (db) => {
    const forbidden = ["decision_token", "token_hash", "prompt_preview", "response_preview"];
    for (const dataset of EXPORT_DATASET_NAMES) {
      for (const column of forbidden)
        assert.equal(EXPORT_DATASETS[dataset].columns.includes(column), false, dataset + column);
      // Plant the secrets on every row of the dataset.
      for (const row of db.tables[tableOf(dataset)])
        Object.assign(row, {
          decision_token: "SECRET-DECISION-TOKEN",
          token_hash: "SECRET-TOKEN-HASH",
          prompt_preview: "SECRET-PROMPT",
          response_preview: "SECRET-OUT",
        });
      for (const format of ["csv", "json"]) {
        const { body } = await consoleExport(consoleCtx(db), adminWs, {
          dataset,
          from: FROM,
          to: TO,
          format,
        });
        for (const text of [...forbidden, ...SECRET_VALUES])
          assert.equal(body.includes(text), false, `${dataset}/${format} leaked ${text}`);
      }
    }
    // Secret-bearing tables are not exportable at all.
    for (const dataset of ["approvals", "agents", "agent_connections", "agent_capabilities"])
      assert.throws(() => parseExportRequest({ dataset, from: FROM, to: TO }), ExportError);
  }));

test("CSV: formula-injection cells are neutralised and quoting is RFC 4180", () =>
  withDb({}, async (db) => {
    const payloads = [
      '=HYPERLINK("https://evil.example","x")',
      "+cmd|' /C calc'!A0",
      "-2+3",
      "@SUM(A1:A2)",
      "\t=1",
      "\r=1",
      'plain, with "quotes"\nand newline',
    ];
    db.tables.requests = payloads.map((reason, i) => ({
      id: `inj-${i}`,
      org_id: ORG_A,
      created_at: IN_RANGE,
      decision: "LOG",
      reason,
      cost_usd: -1,
    }));
    const { body } = await consoleExport(consoleCtx(db), adminWs, {
      dataset: "requests",
      from: FROM,
      to: TO,
      format: "csv",
    });
    const [header, ...rows] = parseCsv(body);
    const reason = header.indexOf("reason");
    const cost = header.indexOf("cost_usd");
    assert.equal(rows.length, payloads.length);
    for (let i = 0; i < 6; i++) assert.equal(rows[i][reason], "'" + payloads[i]);
    assert.equal(rows[6][reason], payloads[6], "ordinary text round-trips unchanged");
    assert.equal(rows[0][cost], "-1", "numbers are not text cells and stay numeric");
    for (const row of rows)
      assert.doesNotMatch(row[reason], /^[=+\-@\t\r]/, "no cell starts with a formula trigger");
    assert.equal(csvCell({ a: "=1" }), '"{""a"":""=1""}"');
    assert.equal(csvCell(null), "");
    assert.equal(csvCell(" padded"), '" padded"');
  }));

test("audit: each export writes one audit.export event with dataset, range and row count", () =>
  withDb({}, async (db) => {
    const before = db.tables.audit_events.length;
    const result = await consoleExport(consoleCtx(db), adminWs, {
      dataset: "governance",
      from: FROM,
      to: TO,
      format: "json",
    });
    const audits = exportAudits(db);
    assert.equal(audits.length, 1);
    assert.deepEqual(audits[0].payload, {
      org_id: ORG_A,
      actor_id: USER_A,
      actor_type: "user",
      source: "console",
      action: "audit.export",
      resource: "export",
      resource_id: "governance",
      risk: "info",
      result: "success",
      metadata: {
        dataset: "governance",
        from: "2026-11-01T00:00:00.000Z",
        to: "2026-11-08T00:00:00.000Z",
        format: "json",
        rowCount: result.rowCount,
      },
    });
    // Read-only: the only write is that event; exported records are untouched.
    assert.equal(db.writes.length, 1);
    assert.equal(db.tables.audit_events.length, before + 1);
    assert.deepEqual(
      db.tables.governance_audit_events.filter((r) => r.org_id === ORG_A).map((r) => r.reason),
      [`gov ${ORG_A}-governance-1`, `gov ${ORG_A}-governance-2`, `gov ${ORG_A}-governance-4`],
    );
  }));

test("audit: when the audit.export event cannot be written, no export is returned", () =>
  withDb({}, async (db) => {
    db.failAuditInsert = true;
    await assert.rejects(
      consoleExport(consoleCtx(db), adminWs, { dataset: "audit", from: FROM, to: TO }),
      (e) => e instanceof ExportError && e.code === "unavailable",
    );
  }));

test("governance: the exported hash chain verifies offline and detects tampering", () =>
  withDb({}, async (db) => {
    let previous = null;
    const rows = [];
    for (let position = 1; position <= 3; position++) {
      const input = {
        previousEventHash: previous,
        chainPosition: position,
        eventId: crypto.randomUUID(),
        traceId: "f".repeat(32),
        executionId: crypto.randomUUID(),
        intentId: crypto.randomUUID(),
        parentEventId: null,
        actorId: USER_A,
        agentId: null,
        organizationId: ORG_A,
        applicationId: "console",
        policyId: null,
        policyVersion: position === 2 ? 4 : null,
        ruleId: null,
        decision: position === 3 ? "DENY_EXECUTION" : "ALLOW",
        reason: `step ${position}`,
        evaluatedContextHash: "9".repeat(64),
        timestamp: `2026-11-03T10:00:0${position}.123Z`,
        decisionEngineVersion: "nexora-governance-v1",
        enforcementPoint: "PRE_EXECUTION",
        attributes: { z: 1, a: { b: [1, 2] } },
      };
      const eventHash = await computeGovernanceEventHash(input);
      rows.push({
        event_id: input.eventId,
        org_id: ORG_A,
        chain_position: position,
        previous_event_hash: previous,
        event_hash: eventHash,
        // PostgREST renders timestamptz with an offset, not "Z".
        event_timestamp: input.timestamp.replace("Z", "+00:00"),
        trace_id: input.traceId,
        span_id: "1".repeat(16),
        parent_span_id: null,
        execution_id: input.executionId,
        intent_id: input.intentId,
        parent_event_id: null,
        actor_id: USER_A,
        agent_id: null,
        application_id: "console",
        policy_id: null,
        policy_version: input.policyVersion,
        rule_id: null,
        enforcement_point: input.enforcementPoint,
        decision: input.decision,
        reason: input.reason,
        evaluated_context_hash: input.evaluatedContextHash,
        decision_engine_version: input.decisionEngineVersion,
        attributes: { a: { b: [1, 2] }, z: 1 },
        created_at: input.timestamp,
      });
      previous = eventHash;
    }
    db.tables.governance_audit_events = rows.reverse();
    const { body } = await consoleExport(consoleCtx(db), adminWs, {
      dataset: "governance",
      from: FROM,
      to: TO,
      format: "json",
    });
    const exported = ndjson(body);
    assert.deepEqual(
      exported.map((r) => r.chain_position),
      [1, 2, 3],
    );
    const records = exported.map(governanceRowToChainRecord);
    assert.deepEqual(await verifyGovernanceChain(records), {
      valid: true,
      failingIndex: null,
      reason: null,
    });
    records[1].reason = "edited";
    assert.equal((await verifyGovernanceChain(records)).reason, "event_hash_mismatch");
  }));

// ---------------------------------------------------------------------------
// GET /api/export
// ---------------------------------------------------------------------------

const GET = ExportRoute.options.server.handlers.GET;
const url = (params) =>
  "https://nexora.example/api/export?" +
  new URLSearchParams({ dataset: "audit", from: FROM, to: TO, format: "json", ...params });
const call = (authorization, params = {}) =>
  GET({
    request: new Request(url(params), authorization ? { headers: { authorization } } : {}),
  });

for (const [label, header] of [
  ["no credential", null],
  ["non-bearer scheme", "Basic " + btoa("a:b")],
  ["lowercase scheme", "bearer " + TOKEN_A],
  ["non-agent bearer", "Bearer eyJhbGciOiJIUzI1NiJ9.e30.sig"],
  ["short nxr token", "Bearer nxr_abc"],
])
  test(`api: ${label} returns 401 JSON with no database access`, () =>
    withDb({}, async (db) => {
      const res = await call(header);
      assert.equal(res.status, 401);
      assert.match(res.headers.get("content-type"), /application\/json/);
      assert.equal((await res.json()).error.code, "invalid_credential");
      assert.equal(db.reads.length + db.writes.length + db.rpcCalls.length, 0);
    }));

test("api: forged nxr_ credential returns 403 without a claim or a read", () =>
  withDb({}, async (db) => {
    const res = await call("Bearer " + FORGED);
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error.code, "admission_denied");
    assert.equal(db.rpcCalls.length, 0);
    assert.equal(
      db.reads.some((r) => r.table === "audit_events"),
      false,
    );
    assert.equal(db.writes.length, 0);
  }));

test("api: a credential without audit:export returns 403 and exports nothing", () =>
  withDb({ capabilities: ["requests:read", "findings:read", "model:invoke"] }, async (db) => {
    const res = await call("Bearer " + TOKEN_A, { dataset: "requests" });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error.code, "permission_denied");
    assert.equal(db.rpcCalls.filter((c) => c.fn === "nexora_claim_agent").length, 1);
    assert.equal(
      db.reads.some((r) => r.table === "requests"),
      false,
    );
    assert.equal(exportAudits(db).length, 0);
  }));

test("api: audit:export held by an agent whose owner lost the export role returns 403", () =>
  withDb({ ownerRole: "viewer" }, async (db) => {
    const res = await call("Bearer " + TOKEN_A);
    assert.equal(res.status, 403);
    assert.equal(
      db.reads.some((r) => r.table === "audit_events"),
      false,
    );
    assert.equal(exportAudits(db).length, 0);
  }));

for (const [label, params, code] of [
  ["range over 31 days", { from: "2026-10-01", to: "2026-11-15" }, "range_too_large"],
  ["unknown dataset", { dataset: "approvals" }, "invalid_request"],
  ["bad timestamp", { from: "2026-11-01T00:00:00" }, "invalid_request"],
  ["unknown parameter", { org_id: ORG_B }, "invalid_request"],
  ["bad format", { format: "xml" }, "invalid_request"],
])
  test(`api: ${label} returns 400 before admission`, () =>
    withDb({}, async (db) => {
      const res = await call("Bearer " + TOKEN_A, params);
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error.code, code);
      assert.equal(db.rpcCalls.length, 0, "no claim consumed for invalid parameters");
      assert.equal(db.reads.length, 0);
    }));

test("api: missing from/to returns 400", () =>
  withDb({}, async () => {
    const res = await GET({
      request: new Request("https://nexora.example/api/export?dataset=audit", {
        headers: { authorization: "Bearer " + TOKEN_A },
      }),
    });
    assert.equal(res.status, 400);
  }));

test("api: over the row cap returns 400 too_many_rows and no audit.export", () =>
  withDb({}, async (db) => {
    db.tables.audit_events = bulkRows(EXPORT_MAX_ROWS + 1);
    const res = await call("Bearer " + TOKEN_A);
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error.code, "too_many_rows");
    assert.match(body.error.message, /narrow the date range/);
    assert.equal(exportAudits(db).length, 0);
  }));

test("api: 200 returns only the credential org's rows, with download headers and audit", () =>
  withDb({}, async (db) => {
    const res = await call("Bearer " + TOKEN_A, { dataset: "requests", format: "csv" });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/csv; charset=utf-8");
    assert.equal(
      res.headers.get("content-disposition"),
      'attachment; filename="nexora-requests-2026-11-01_2026-11-08.csv"',
    );
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("x-nexora-row-count"), "2");
    const text = await res.text();
    const [header, ...rows] = parseCsv(text);
    assert.deepEqual(header, [...EXPORT_DATASETS.requests.columns]);
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => r[header.indexOf("org_id")] === ORG_A));
    assert.equal(text.includes(ORG_B), false);
    for (const secret of SECRET_VALUES) assert.equal(text.includes(secret), false);
    const audits = exportAudits(db);
    assert.equal(audits.length, 1);
    assert.equal(audits[0].payload.org_id, ORG_A);
    assert.equal(audits[0].payload.actor_type, "agent");
    assert.equal(audits[0].payload.source, "agent-api");
    assert.deepEqual(audits[0].payload.metadata, {
      dataset: "requests",
      from: "2026-11-01T00:00:00.000Z",
      to: "2026-11-08T00:00:00.000Z",
      format: "csv",
      rowCount: 2,
      agentId: AGENT_A,
    });
    assert.equal(db.rpcCalls.filter((c) => c.fn === "nexora_claim_agent").length, 1);
  }));

test("api: org B's credential exports org B rows only (NDJSON)", () =>
  withDb({}, async (db) => {
    const res = await call("Bearer " + TOKEN_B, { dataset: "findings" });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/x-ndjson; charset=utf-8");
    const rows = ndjson(await res.text());
    assert.equal(rows.length, 1);
    assert.equal(rows[0].org_id, ORG_B);
    assert.equal(exportAudits(db)[0].payload.org_id, ORG_B);
  }));
