#!/usr/bin/env node
// Reports a finished live-proof workflow run to /api/ops/proof-runs so the public /status
// page shows the latest result. Sends only {proof, run_id, conclusion, trigger}.
// Authenticates with the job's GitHub OIDC identity token (permissions: id-token: write);
// no shared secret. Env: NEXORA_BASE_URL, PROOF, RUN_ID, CONCLUSION, TRIGGER.
// Never fails the proof itself: it exits 0 unless misconfigured arguments are given.
const { NEXORA_BASE_URL, PROOF, RUN_ID, CONCLUSION, TRIGGER } = process.env;
const { ACTIONS_ID_TOKEN_REQUEST_URL, ACTIONS_ID_TOKEN_REQUEST_TOKEN } = process.env;
if (!NEXORA_BASE_URL || !ACTIONS_ID_TOKEN_REQUEST_URL || !ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
  console.log("Proof result not reported: base URL or GitHub identity token is unavailable.");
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
  const idRes = await fetch(`${ACTIONS_ID_TOKEN_REQUEST_URL}&audience=nexora-ops`, {
    headers: { authorization: `Bearer ${ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
  });
  const { value: idToken } = await idRes.json();
  const res = await fetch(`${NEXORA_BASE_URL.replace(/\/+$/, "")}/api/ops/proof-runs`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${idToken}` },
    body: JSON.stringify(body),
    redirect: "error",
  });
  console.log(`Proof result reported: HTTP ${res.status}.`);
} catch {
  console.log("Proof result not reported: request failed.");
}
