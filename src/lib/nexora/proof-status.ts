// Pure helpers for the public proof-run status (platform-level; no tenant data).
export const PROOF_LABELS = {
  agent: "Agent connect, governed request, block",
  mcp: "MCP gateway deny paths",
  openai_export: "OpenAI-compatible endpoint and audit export",
} as const;
export type ProofName = keyof typeof PROOF_LABELS;
export const PROOF_STALE_AFTER_HOURS = 48;

export type ProofRunRow = {
  proof: string;
  run_id: string;
  conclusion: string;
  trigger: string;
  recorded_at: string;
};
export type ProofStatus = {
  proof: ProofName;
  label: string;
  state: "passing" | "failing" | "stale" | "no_runs";
  run_id: string | null;
  recorded_at: string | null;
  trigger: string | null;
};

/** Latest run per proof. A passing run older than the staleness window shows as stale. */
export function summarizeProofRuns(rows: ProofRunRow[], now: Date = new Date()): ProofStatus[] {
  return (Object.keys(PROOF_LABELS) as ProofName[]).map((proof) => {
    const latest = rows
      .filter((r) => r.proof === proof)
      .sort((a, b) => Date.parse(b.recorded_at) - Date.parse(a.recorded_at))[0];
    if (!latest)
      return {
        proof,
        label: PROOF_LABELS[proof],
        state: "no_runs",
        run_id: null,
        recorded_at: null,
        trigger: null,
      };
    const ageHours = (now.getTime() - Date.parse(latest.recorded_at)) / 3_600_000;
    const state =
      latest.conclusion !== "success"
        ? "failing"
        : ageHours > PROOF_STALE_AFTER_HOURS
          ? "stale"
          : "passing";
    return {
      proof,
      label: PROOF_LABELS[proof],
      state,
      run_id: latest.run_id,
      recorded_at: latest.recorded_at,
      trigger: latest.trigger,
    };
  });
}
