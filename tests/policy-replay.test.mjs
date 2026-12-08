import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { installModuleStubs } from "./module-stubs.mjs";

await installModuleStubs();
const { replayPolicy, REPLAY_MAX_EVENTS } = await import("../src/lib/nexora/policy-replay.ts");

const policy = (over) => ({
  id: "00000000-0000-4000-8000-000000000001",
  name: "p",
  description: null,
  priority: 10,
  action: "BLOCK",
  version: 1,
  status: "draft",
  scope: "organization",
  conditions: [{ field: "detection_category", op: "in", value: ["email"] }],
  ...over,
});
const baseline = policy({
  id: "00000000-0000-4000-8000-000000000002",
  name: "log all",
  action: "LOG",
  status: "active",
  conditions: [],
});
const event = (categories, over = {}) => ({
  attributes: {
    policyContext: {
      detectionCategories: categories.map((category) => ({ category, severity: "medium" })),
      modelKey: "google/gemini-flash-lite-latest",
      modelClassification: "standard",
      provider: "google",
      estimatedCostUsd: 0.001,
      monthlySpendUsd: 1,
      actorType: "user",
      stage: "request",
      ...over,
    },
  },
});
const draft = policy({});

test("a draft policy is replayed against recorded context and the change is counted", () => {
  const r = replayPolicy([baseline, draft], draft.id, [
    event(["email"]),
    event(["email"]),
    event([]),
    event(["phone"]),
  ]);
  assert.equal(r.replayed, 4);
  assert.equal(r.changed, 2);
  assert.equal(r.unchanged, 2);
  assert.deepEqual(r.transitions, [{ from: "LOG", to: "BLOCK", count: 2 }]);
});

test("events without usable stored context are skipped, never guessed", () => {
  const r = replayPolicy([baseline, draft], draft.id, [
    { attributes: {} },
    { attributes: null },
    event(["email"], { stage: "response" }),
    event(["email"], { modelKey: 5 }),
    event(["email"]),
  ]);
  assert.equal(r.skipped, 4);
  assert.equal(r.replayed, 1);
});

test("an already-active policy reports no difference and replays nothing", () => {
  const active = policy({ status: "active" });
  const r = replayPolicy([baseline, active], active.id, [event(["email"])]);
  assert.equal(r.replayed, 0);
  assert.match(r.note, /already active/);
});

test("only the newest REPLAY_MAX_EVENTS events are replayed; unknown policy is an error", () => {
  const many = Array.from({ length: REPLAY_MAX_EVENTS + 50 }, () => event(["email"]));
  assert.equal(replayPolicy([baseline, draft], draft.id, many).replayed, REPLAY_MAX_EVENTS);
  assert.throws(() => replayPolicy([baseline], "00000000-0000-4000-8000-0000000000ff", []));
});

test("replay does not mutate the policy set it is given", () => {
  const set = [baseline, draft];
  const before = JSON.stringify(set);
  replayPolicy(set, draft.id, [event(["email"])]);
  assert.equal(JSON.stringify(set), before);
  assert.equal(draft.status, "draft");
});

test("DENY: the server function checks the governance role before reading, and reads as the caller", () => {
  const src = readFileSync("src/lib/nexora.functions.ts", "utf8");
  const fn = src.slice(
    src.indexOf("export const replayPolicyOnHistory"),
    src.indexOf("export const savePolicy"),
  );
  assert.ok(fn.indexOf("GOV_ROLES.includes") > 0);
  assert.ok(fn.indexOf("GOV_ROLES.includes") < fn.indexOf("context.supabase"));
  assert.ok(!/supabaseAdmin/.test(fn), "reads through the caller's session so RLS applies");
  assert.ok(/\.eq\("org_id", ws\.orgId\)/.test(fn));
  assert.ok(!/\.(insert|update|upsert|delete|rpc)\(/.test(fn), "replay is read-only");
});
