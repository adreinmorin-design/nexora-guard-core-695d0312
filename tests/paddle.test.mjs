import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  createCheckoutConfig,
  livePaymentLinkConfig,
  planFromPriceId,
  signCheckoutData,
  resolvePaddleWebhookIdentity,
  verifyCheckoutData,
  verifyPaddleWebhook,
} from "../src/lib/paddle.server.ts";

const saved = { ...process.env };

test.afterEach(() => {
  process.env = { ...saved };
});

test("checkout metadata is signed and tamper resistant", () => {
  process.env.PADDLE_CHECKOUT_SIGNING_SECRET = "checkout-secret";
  const unsigned = {
    org_id: "org-1",
    plan_key: "team",
    interval: "annual",
    user_id: "user-1",
  };
  const signature = signCheckoutData(unsigned);
  assert.ok(signature);
  assert.equal(verifyCheckoutData({ ...unsigned, signature }), true);
  assert.equal(verifyCheckoutData({ ...unsigned, plan_key: "solo", signature }), false);
});

test("checkout remains disabled until all Paddle values exist", () => {
  process.env.PADDLE_CHECKOUT_SIGNING_SECRET = "checkout-secret";
  process.env.PADDLE_CLIENT_TOKEN = "test-client-token";
  process.env.PADDLE_PRICE_TEAM_MONTHLY = "pri_team_monthly";
  assert.equal(createCheckoutConfig("org-1", "user-1", "team", "monthly")?.enabled, true);
  assert.equal(planFromPriceId("pri_team_monthly"), "team");
  delete process.env.PADDLE_CHECKOUT_SIGNING_SECRET;
  assert.equal(createCheckoutConfig("org-1", "user-1", "team", "monthly"), null);
});

test("public payment-link config only exposes a live client token in production", () => {
  process.env.PADDLE_ENVIRONMENT = "sandbox";
  process.env.PADDLE_CLIENT_TOKEN = "test_client_token";
  assert.deepEqual(livePaymentLinkConfig(), {
    enabled: false,
    reason: "LIVE_PADDLE_NOT_CONFIGURED",
  });

  process.env.PADDLE_ENVIRONMENT = "production";
  assert.deepEqual(livePaymentLinkConfig(), {
    enabled: false,
    reason: "LIVE_PADDLE_NOT_CONFIGURED",
  });

  process.env.PADDLE_CLIENT_TOKEN = "live_client_token";
  assert.deepEqual(livePaymentLinkConfig(), {
    enabled: true,
    clientToken: "live_client_token",
  });
});

test("webhook signatures require a fresh timestamp and exact body", () => {
  process.env.PADDLE_WEBHOOK_SECRET = "webhook-secret";
  const body = JSON.stringify({ event_type: "subscription.updated" });
  const timestamp = Math.floor(Date.now() / 1000);
  const digest = createHmac("sha256", "webhook-secret")
    .update(`${timestamp}:${body}`)
    .digest("hex");
  const header = `ts=${timestamp};h1=${digest}`;
  assert.equal(verifyPaddleWebhook(body, header), true);
  assert.equal(verifyPaddleWebhook(`${body} `, header), false);
  assert.equal(
    verifyPaddleWebhook(body, header, "webhook-secret", Date.now() - 6 * 60 * 1000),
    false,
  );
});

test("webhook identity rejects unsigned or price-mismatched tenant metadata", () => {
  process.env.PADDLE_CHECKOUT_SIGNING_SECRET = "checkout-secret";
  process.env.PADDLE_PRICE_TEAM_MONTHLY = "pri_team_monthly";
  const unsigned = {
    org_id: "org-1",
    plan_key: "team",
    interval: "monthly",
    user_id: "user-1",
  };
  const signature = signCheckoutData(unsigned);
  assert.ok(signature);
  assert.deepEqual(
    resolvePaddleWebhookIdentity("pri_team_monthly", {
      ...unsigned,
      signature,
    }),
    { orgId: "org-1", planKey: "team", signedIdentity: true },
  );
  assert.equal(
    resolvePaddleWebhookIdentity("pri_team_monthly", {
      ...unsigned,
      org_id: "attacker-org",
      signature,
    }),
    null,
  );
  process.env.PADDLE_PRICE_SOLO_MONTHLY = "pri_solo_monthly";
  assert.equal(
    resolvePaddleWebhookIdentity("pri_solo_monthly", {
      ...unsigned,
      signature,
    }),
    null,
  );
});

test("F6: a signed Team identity with an unknown or mismatched price is rejected", () => {
  process.env.PADDLE_CHECKOUT_SIGNING_SECRET = "checkout-secret";
  process.env.PADDLE_PRICE_SOLO_MONTHLY = "pri_solo_monthly";
  process.env.PADDLE_PRICE_SOLO_ANNUAL = "pri_solo_annual";
  process.env.PADDLE_PRICE_TEAM_MONTHLY = "pri_team_monthly";
  process.env.PADDLE_PRICE_TEAM_ANNUAL = "pri_team_annual";
  const unsigned = {
    org_id: "00000000-0000-4000-8000-000000000001",
    plan_key: "team",
    interval: "monthly",
    user_id: "00000000-0000-4000-8000-000000000002",
  };
  const custom = { ...unsigned, signature: signCheckoutData(unsigned) };
  // The audit PoC: any other (cheap, legacy, unrelated) price plus signed Team metadata.
  assert.equal(resolvePaddleWebhookIdentity("pri_some_other_cheap_price", custom), null);
  assert.equal(resolvePaddleWebhookIdentity(undefined, custom), null);
  assert.equal(resolvePaddleWebhookIdentity("", custom), null);
  // The interval comes from the price and must match the signed interval.
  assert.equal(resolvePaddleWebhookIdentity("pri_team_annual", custom), null);
  assert.equal(resolvePaddleWebhookIdentity("pri_solo_monthly", custom), null);
  // Positive: the configured Team monthly price.
  assert.deepEqual(resolvePaddleWebhookIdentity("pri_team_monthly", custom), {
    orgId: unsigned.org_id,
    planKey: "team",
    signedIdentity: true,
  });
  // Renewals without checkout metadata still resolve the plan from the price only.
  assert.deepEqual(resolvePaddleWebhookIdentity("pri_team_annual", null), {
    orgId: null,
    planKey: "team",
    signedIdentity: false,
  });
});
