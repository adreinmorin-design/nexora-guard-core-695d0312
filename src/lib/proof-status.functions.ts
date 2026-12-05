import { createServerFn } from "@tanstack/react-start";
import { summarizeProofRuns, type ProofRunRow } from "./nexora/proof-status";

// Public on purpose: proof_runs holds platform-level results only (proof name, GitHub run id,
// conclusion), never tenant data. Reads fail closed to "no_runs".
export const getProofStatus = createServerFn({ method: "GET" }).handler(async () => {
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data } = await (supabaseAdmin as any)
      .from("proof_runs")
      .select("proof, run_id, conclusion, trigger, recorded_at")
      .order("recorded_at", { ascending: false })
      .limit(60);
    return summarizeProofRuns((data ?? []) as ProofRunRow[]);
  } catch {
    return summarizeProofRuns([]);
  }
});
