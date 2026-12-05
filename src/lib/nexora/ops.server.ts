import { z } from "zod";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { gateOpsRequest, opsJson } from "./ops-auth.server";
import { loadSigningKey, runCheckpointing } from "./checkpoint-signing.server";

const admin: any = supabaseAdmin;

/** POST /api/ops/checkpoints: sign checkpoints for chains that grew. */
export async function handleCheckpointRun(
  request: Request,
  auth?: Parameters<typeof gateOpsRequest>[1],
): Promise<Response> {
  const denied = await gateOpsRequest(request, auth);
  if (denied) return denied;
  const result = await runCheckpointing(await loadSigningKey());
  if (result.body.tampered > 0) {
    // Findings go to the owner; the message carries counts only, never tenant data.
    const { notifySlackAlert } = await import("../monitoring.server");
    await notifySlackAlert({
      category: "security",
      severity: "critical",
      summary: `Audit checkpointing found ${result.body.tampered} chain(s) that failed integrity checks.`,
      route: "/api/ops/checkpoints",
      status: result.status,
    }).catch(() => {});
  }
  return opsJson(result.status, result.body);
}

const proofRun = z
  .object({
    proof: z.enum(["agent", "mcp", "openai_export"]),
    run_id: z.string().regex(/^[0-9]{6,20}$/),
    conclusion: z.enum(["success", "failure"]),
    trigger: z.enum(["schedule", "manual"]),
  })
  .strict();

/** POST /api/ops/proof-runs: record the result of a live proof workflow run. */
export async function handleProofRun(
  request: Request,
  auth?: Parameters<typeof gateOpsRequest>[1],
): Promise<Response> {
  const denied = await gateOpsRequest(request, auth);
  if (denied) return denied;
  let parsed;
  try {
    parsed = proofRun.parse(await request.json());
  } catch {
    return opsJson(400, { error: "invalid_request" });
  }
  const { error } = await admin.from("proof_runs").insert(parsed);
  // A repeated report for the same run is fine (idempotent).
  if (error && error.code !== "23505") return opsJson(502, { error: "not_recorded" });
  return opsJson(200, { ok: true });
}

/** GET /api/checkpoint-key: the public key that verifies checkpoint signatures. */
export async function handleCheckpointKey(): Promise<Response> {
  const key = await loadSigningKey();
  if (!key) return opsJson(503, { error: "not_configured" });
  return new Response(
    JSON.stringify({
      algorithm: "Ed25519",
      key_id: key.keyId,
      public_key_jwk: { kty: "OKP", crv: "Ed25519", x: key.publicX },
      payload_format: "nexora-checkpoint/v1",
    }),
    { headers: { "content-type": "application/json", "cache-control": "public, max-age=300" } },
  );
}
