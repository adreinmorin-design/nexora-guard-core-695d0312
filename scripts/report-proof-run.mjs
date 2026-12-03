#!/usr/bin/env node
// Reports a finished live-proof workflow run to /api/ops/proof-runs so the public /status
// page shows the latest result. Sends only {proof, run_id, conclusion, trigger}.
// Env: NEXORA_BASE_URL, NEXORA_OPS_SECRET, PROOF, RUN_ID, CONCLUSION, TRIGGER.
// Never fails the proof itself: it exits 0 unless misconfigured arguments are given.
const { NEXORA_BASE_URL, NEXORA_OPS_SECRET, PROOF, RUN_ID, CONCLUSION, TRIGGER } = process.env;
if (!NEXORA_OPS_SECRET || !NEXORA_BASE_URL) {
  console.log("Proof result not reported: NEXORA_OPS_SECRET or NEXORA_BASE_URL is not set.");
  process.exit(0);
}
if (CONCLUSION !== "success" && CONCLUSION !== "failure") {
  console.log(`Proof result not reported: run ended as "${CONCLUSION}".`);
  process.exit(0);
}
const body = {
  proof: PROOF,
  run_id: RUN_ID,
  conclusion: CONCLUSION,
  trigger: TRIGGER === "schedule" ? "schedule" : "manual",
};
try {
  const res = await fetch(`${NEXORA_BASE_URL.replace(/\/+$/, "")}/api/ops/proof-runs`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${NEXORA_OPS_SECRET}` },
    body: JSON.stringify(body),
    redirect: "error",
  });
  console.log(`Proof result reported: HTTP ${res.status}.`);
} catch {
  console.log("Proof result not reported: request failed.");
}
