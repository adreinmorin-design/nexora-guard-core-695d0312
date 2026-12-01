import test from "node:test";
import assert from "node:assert/strict";
import { PLANS, planByKey } from "../src/lib/nexora/plans.ts";
import { entitlementDenial, planAllowsEntitlement } from "../src/lib/nexora/entitlements.ts";

test("commercial plans have increasing paid value and safe limits", () => {
  const [solo, team, enterprise] = PLANS;
  assert.equal(solo.key, "solo");
  assert.equal(team.key, "team");
  assert.equal(enterprise.key, "enterprise");
  assert.equal(solo.monthlyPriceUsd, 49);
  assert.equal(solo.annualPriceUsd, 490);
  assert.equal(team.monthlyPriceUsd, 399);
  assert.equal(team.annualPriceUsd, 3_990);
  assert.equal(enterprise.monthlyPriceUsd, null);
  assert.equal(enterprise.annualPriceUsd, null);
  assert.ok(team.seats > solo.seats);
  assert.ok(team.agents > solo.agents);
  assert.ok(team.monthlyRequests > solo.monthlyRequests);
  assert.equal(planByKey("unknown").key, "team");
});

test("premium entitlements are denied to Solo and enabled for Team and Enterprise", () => {
  const premium = [
    "human_approvals",
    "mcp_controls",
    "security_tests",
    "attack_simulation",
    "device_ai_discovery",
  ];
  for (const entitlement of premium) {
    assert.equal(planAllowsEntitlement("solo", entitlement), false);
    assert.equal(planAllowsEntitlement("team", entitlement), true);
    assert.equal(planAllowsEntitlement("enterprise", entitlement), true);
  }
});

test("entitlementDenial gives a structured upgrade verdict and the same messages as the gate", () => {
  for (const entitlement of [
    "mcp_controls",
    "security_tests",
    "attack_simulation",
    "device_ai_discovery",
  ]) {
    assert.equal(entitlementDenial({ plan: "team", active: true }, entitlement), null);
    assert.equal(entitlementDenial({ plan: "enterprise", active: true }, entitlement), null);
    const solo = entitlementDenial({ plan: "solo", active: true }, entitlement);
    assert.equal(solo?.reason, "plan");
    assert.match(solo?.message ?? "", /requires the Team or Enterprise tier\.$/);
    const lapsed = entitlementDenial({ plan: "enterprise", active: false }, entitlement);
    assert.equal(lapsed?.reason, "inactive_subscription");
    assert.equal(lapsed?.message, "An active NEXORA subscription is required for this feature.");
  }
});

test("F1: trial spend ceilings in plans.ts match the billing_plans migration", async () => {
  const { readFile } = await import("node:fs/promises");
  const sql = await readFile(
    new URL("../supabase/migrations/20261201000100_platform_model_catalogue.sql", import.meta.url),
    "utf8",
  );
  const [solo, team, enterprise] = PLANS;
  assert.equal(solo.trialMonthlySpendCapUsd, 10);
  assert.equal(team.trialMonthlySpendCapUsd, 25);
  assert.equal(enterprise.trialMonthlySpendCapUsd, 25);
  assert.match(sql, /trial_monthly_spend_cap_usd = 10\s+WHERE plan_key = 'solo'/);
  assert.match(
    sql,
    /trial_monthly_spend_cap_usd = 25\s+WHERE plan_key IN \('team', 'enterprise'\)/,
  );
});
