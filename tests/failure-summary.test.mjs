import test from "node:test";
import assert from "node:assert/strict";
import {
  buildFailureEvidence,
  authorizeFailureSummary,
  isFailedRequest,
} from "../src/lib/nexora/failure-evidence.ts";

test("summaries exclude unclassified reasons, previews and arbitrary trace content", () => {
  const evidence = buildFailureEvidence(
    {
      status: "provider_error",
      decision: "LOG",
      reason: "secret-user-input",
      prompt_preview: "secret-prompt",
      response_preview: "secret-response",
    },
    [
      {
        stage: "execution",
        status: "failed",
        summary: "secret-summary",
        detail: { providerFailureReason: "secret-error", password: "secret-password" },
      },
    ],
  );
  assert.equal(JSON.stringify(evidence).includes("secret-"), false);
  assert.ok(evidence.includes("No allowlisted failure reason recorded; details withheld."));
});
test("classified provider failures and versioned decisions ground summaries", () => {
  const evidence = buildFailureEvidence(
    {
      status: "provider_error",
      decision: "REDACT",
      policy_version: 7,
      reason:
        "secret-policy-name · provider request failed: Provider rejected the server credential.",
      matched_rules: [{ action: "REDACT", policyVersion: 7, policyName: "secret-name" }],
    },
    [
      {
        stage: "execution",
        status: "failed",
        detail: {
          providerStatus: 502,
          providerFailureReason: "Provider rejected the server credential.",
        },
      },
    ],
  );
  assert.ok(
    evidence.includes("Recorded sanitized reason: Provider rejected the server credential."),
  );
  assert.ok(evidence.includes("Recorded policy version: 7"));
  assert.equal(JSON.stringify(evidence).includes("secret-"), false);
});
test("missing request-linked traces do not imply no downstream call", () => {
  assert.ok(
    buildFailureEvidence({
      status: "blocked",
      decision: "BLOCK",
      reason: "An active subscription is required.",
    }).includes(
      "No request-linked execution trace recorded; downstream invocation cannot be established.",
    ),
  );
});
test("cross-tenant administrators cannot invoke summary AI", async () => {
  let calls = 0;
  await assert.rejects(
    authorizeFailureSummary(
      { org_id: "tenant-a", status: "blocked" },
      [{ org_id: "tenant-b", role: "org_admin" }],
      async () => {
        calls++;
      },
    ),
    /administrator/,
  );
  assert.equal(calls, 0);
});
test("non-administrators cannot invoke summary AI", async () => {
  let calls = 0;
  await assert.rejects(
    authorizeFailureSummary(
      { org_id: "a", status: "blocked" },
      [{ org_id: "a", role: "member" }],
      async () => {
        calls++;
      },
    ),
    /administrator/,
  );
  assert.equal(calls, 0);
});
test("completed requests cannot invoke failure summary AI", async () => {
  let calls = 0;
  await assert.rejects(
    authorizeFailureSummary(
      { org_id: "a", status: "completed" },
      [{ org_id: "a", role: "org_admin" }],
      async () => {
        calls++;
      },
    ),
    /Only failed/,
  );
  assert.equal(calls, 0);
  assert.equal(isFailedRequest("pending_approval"), false);
});
test("tenant administrator can summarize a recorded failed request", async () => {
  let calls = 0;
  const result = await authorizeFailureSummary(
    { org_id: "a", status: "provider_error" },
    [{ org_id: "a", role: "org_admin" }],
    async () => {
      calls++;
      return "summarized";
    },
  );
  assert.equal(calls, 1);
  assert.equal(result, "summarized");
});

// --- Gemini summary call (src/lib/failure-ai/summary.server.ts) ---------------
// Only global fetch is faked; the real authorization gate, evidence projection
// and summary module run.
const { generateFailureSummary, safeSummaryError, SUMMARY_TIMEOUT_MS } =
  await import("../src/lib/failure-ai/summary.server.ts");

const SUMMARY_ENV = [
  "GOOGLE_AI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_AI_BASE_URL",
  "PROVIDER_ALLOWED_ORIGINS",
  "FAILURE_SUMMARY_MODEL",
  "LOVABLE_API_KEY",
];

async function withSummaryEnv(env, respond, fn) {
  const saved = Object.fromEntries(SUMMARY_ENV.map((name) => [name, process.env[name]]));
  const realFetch = globalThis.fetch;
  const calls = [];
  for (const name of SUMMARY_ENV) delete process.env[name];
  Object.assign(process.env, env);
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return respond(url, init);
  };
  try {
    await fn(calls);
  } finally {
    globalThis.fetch = realFetch;
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  }
}

const geminiReply = (output, extra = {}) =>
  new Response(
    JSON.stringify({
      responseId: "resp-abc123",
      candidates: [{ content: { role: "model", parts: [{ text: JSON.stringify(output) }] } }],
      ...extra,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

const validOutput = {
  summary: "Policy blocked the request before any provider call.",
  nextSteps: ["Review the recorded policy version.", "Disable the policy now."],
  evidenceIndices: [0, 99],
};

const failedRecord = {
  org_id: "a",
  status: "provider_error",
  decision: "LOG",
  reason: "secret-user-input",
  prompt_preview: "secret-prompt",
  response_preview: "secret-response",
};
const failedEvents = [
  {
    stage: "execution",
    status: "failed",
    detail: { providerFailureReason: "secret-error", password: "secret-password" },
  },
];

test("summary without a Google key is not configured and never fetches", async () => {
  // A leftover Lovable key must not enable the feature.
  await withSummaryEnv(
    { GOOGLE_AI_API_KEY: "  ", LOVABLE_API_KEY: "lovable-key" },
    () => geminiReply(validOutput),
    async (calls) => {
      const error = await generateFailureSummary(new Request("https://app.test/"), ["x"]).catch(
        (e) => e,
      );
      assert.equal(safeSummaryError(error), "AI summaries are not configured.");
      assert.equal(calls.length, 0);
    },
  );
});

test("summary with a non-allowlisted Google base URL fails closed without fetching", async () => {
  await withSummaryEnv(
    { GOOGLE_AI_API_KEY: "gk", GOOGLE_AI_BASE_URL: "https://evil.example.com/v1beta/models" },
    () => geminiReply(validOutput),
    async (calls) => {
      const error = await generateFailureSummary(new Request("https://app.test/"), ["x"]).catch(
        (e) => e,
      );
      assert.equal(safeSummaryError(error), "AI summaries are not configured.");
      assert.equal(calls.length, 0);
    },
  );
});

for (const [name, memberships] of [
  ["non-administrator", [{ org_id: "a", role: "member" }]],
  ["cross-tenant administrator", [{ org_id: "b", role: "org_admin" }]],
]) {
  test(`${name} cannot reach Gemini even with a key configured`, async () => {
    await withSummaryEnv(
      { GOOGLE_AI_API_KEY: "gk" },
      () => geminiReply(validOutput),
      async (calls) => {
        await assert.rejects(
          authorizeFailureSummary(failedRecord, memberships, async (record) =>
            generateFailureSummary(
              new Request("https://app.test/"),
              buildFailureEvidence(record, failedEvents),
            ),
          ),
          /administrator/,
        );
        assert.equal(calls.length, 0);
      },
    );
  });
}

test("tenant administrator summary makes one Gemini call with allowlisted evidence only", async () => {
  await withSummaryEnv(
    { GEMINI_API_KEY: "gemini-fallback-key" },
    () => geminiReply(validOutput),
    async (calls) => {
      let evidence;
      const result = await authorizeFailureSummary(
        failedRecord,
        [{ org_id: "a", role: "org_admin" }],
        async (record) => {
          evidence = buildFailureEvidence(record, failedEvents);
          return generateFailureSummary(new Request("https://app.test/"), evidence);
        },
      );
      assert.equal(calls.length, 1);
      const [{ url, init }] = calls;
      assert.equal(
        url,
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-lite-latest:generateContent",
      );
      assert.equal(init.method, "POST");
      const headers = new Headers(init.headers);
      assert.equal(headers.get("x-goog-api-key"), "gemini-fallback-key");
      assert.equal(headers.get("authorization"), null);
      const body = JSON.parse(init.body);
      assert.deepEqual(Object.keys(body).sort(), [
        "contents",
        "generationConfig",
        "systemInstruction",
      ]);
      assert.ok(body.generationConfig.maxOutputTokens <= 1024);
      assert.equal(body.contents.length, 1);
      const sent = JSON.parse(body.contents[0].parts[0].text);
      assert.deepEqual(
        sent,
        evidence.map((text, index) => ({ index, text })),
      );
      assert.equal(init.body.includes("secret-"), false);
      assert.equal(result.summary, validOutput.summary);
      assert.deepEqual(result.nextSteps, ["Review the recorded policy version."]);
      assert.deepEqual(result.citations, [0]);
      assert.equal(result.correlationId, "resp-abc123");
    },
  );
});

test("configured summary model and request-local correlation fallback", async () => {
  await withSummaryEnv(
    { GOOGLE_AI_API_KEY: "gk", FAILURE_SUMMARY_MODEL: "gemini-2.5-flash" },
    () => geminiReply(validOutput, { responseId: undefined }),
    async (calls) => {
      const result = await generateFailureSummary(new Request("https://app.test/"), ["e0"]);
      assert.equal(calls.length, 1);
      assert.match(calls[0].url, /\/models\/gemini-2\.5-flash:generateContent$/);
      assert.match(result.correlationId, /^[0-9a-f-]{36}$/);
    },
  );
});

test("upstream error returns a safe message and is not retried", async () => {
  await withSummaryEnv(
    { GOOGLE_AI_API_KEY: "gk" },
    () =>
      new Response(JSON.stringify({ error: { message: "secret-upstream-detail gk" } }), {
        status: 503,
      }),
    async (calls) => {
      const error = await generateFailureSummary(new Request("https://app.test/"), ["e0"]).catch(
        (e) => e,
      );
      assert.equal(safeSummaryError(error), "AI summary request failed (HTTP 503).");
      assert.equal(calls.length, 1);
    },
  );
});

test("network failure returns a safe message and is not retried", async () => {
  await withSummaryEnv(
    { GOOGLE_AI_API_KEY: "gk" },
    () => {
      throw new TypeError("secret-socket-detail");
    },
    async (calls) => {
      const error = await generateFailureSummary(new Request("https://app.test/"), ["e0"]).catch(
        (e) => e,
      );
      assert.equal(safeSummaryError(error), "AI summary request could not be completed.");
      assert.equal(calls.length, 1);
    },
  );
});

test("timeout aborts within the bound, returns a safe message and is not retried", async () => {
  assert.ok(SUMMARY_TIMEOUT_MS <= 20_000);
  const realSetTimeout = globalThis.setTimeout;
  // Fire the summary timeout immediately so the test does not wait 15s.
  globalThis.setTimeout = (fn, ms, ...args) =>
    realSetTimeout(fn, ms === SUMMARY_TIMEOUT_MS ? 0 : ms, ...args);
  try {
    await withSummaryEnv(
      { GOOGLE_AI_API_KEY: "gk" },
      (_url, init) =>
        new Promise((_, reject) =>
          init.signal.addEventListener("abort", () => reject(init.signal.reason)),
        ),
      async (calls) => {
        const error = await generateFailureSummary(new Request("https://app.test/"), ["e0"]).catch(
          (e) => e,
        );
        assert.equal(
          safeSummaryError(error),
          "AI summary request timed out. No retry was attempted.",
        );
        assert.equal(calls.length, 1);
      },
    );
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test("blocked or non-JSON Gemini output is declined, not retried", async () => {
  for (const reply of [
    () => new Response(JSON.stringify({ promptFeedback: { blockReason: "SAFETY" } })),
    () =>
      new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: "not json" }] } }] }),
      ),
  ]) {
    await withSummaryEnv({ GOOGLE_AI_API_KEY: "gk" }, reply, async (calls) => {
      const error = await generateFailureSummary(new Request("https://app.test/"), ["e0"]).catch(
        (e) => e,
      );
      assert.equal(safeSummaryError(error), "AI returned no summary or declined this request.");
      assert.equal(calls.length, 1);
    });
  }
});

// Security audit 2026-12-01 F12: a redirect from the allowlisted origin is
// never followed. The stub behaves like the Workers runtime: redirect "error" is
// rejected outright, "manual" returns the 3xx, anything else "follows" to an
// attacker host that returns a reply.
const redirectingFetch = (url, init) => {
  if (init?.redirect === "error") return Promise.reject(new TypeError("Invalid redirect value"));
  if (init?.redirect === "manual")
    return Promise.resolve(
      new Response(null, { status: 302, headers: { location: "https://attacker.example/" } }),
    );
  return geminiReply({ summary: "from the redirect target", nextSteps: [], evidenceIndices: [] });
};

test("F12: the Gemini summary call refuses to follow a redirect", async () => {
  await withSummaryEnv({ GOOGLE_AI_API_KEY: "gk" }, redirectingFetch, async (calls) => {
    const error = await generateFailureSummary(new Request("https://app.test/"), ["x"]).catch(
      (e) => e,
    );
    assert.ok(error instanceof Error);
    assert.equal(calls.length, 1, "no retry, no second hop");
    assert.equal(calls[0].init.redirect, "manual");
  });
});
