import { createFileRoute } from "@tanstack/react-router";
import { LegalPage } from "@/components/legal-page";
import { getProofStatus } from "@/lib/proof-status.functions";

// Mirrors docs/verification-ledger.yaml. "Live-verified" only where a live run is recorded.
const STATUS_AS_OF = "2026-12-23";
const CONTROLS: Array<[string, "Live-verified" | "Tested, not live-verified", string]> = [
  ["OpenAI-compatible /v1 endpoint", "Live-verified", "Live proof run 46853696784"],
  ["Audit export (/api/export)", "Live-verified", "Live proof run 46853696784"],
  ["MCP gateway deny paths", "Live-verified", "Live MCP proof run 46828925843"],
  ["Hash-chained governance audit", "Live-verified", "53 events, 0 chain breaks (read-only SQL)"],
  ["DLP with sensitive-value fingerprints", "Tested, not live-verified", "200 DLP tests"],
  [
    "Decision labels and learning consent",
    "Tested, not live-verified",
    "Migration applied; UI round trip pending",
  ],
  ["Compliance evidence report", "Tested, not live-verified", "scripts/compliance_report.py"],
  ["Bring-your-own provider keys", "Tested, not live-verified", "Enabled; no live request yet"],
  ["Signed audit checkpoints", "Live-verified", "Audit Checkpoints run 51211669394"],
  ["Tool risk scores", "Tested, not live-verified", "Migration applied; live check pending"],
  [
    "Agent behavior baselines → approvals",
    "Tested, not live-verified",
    "Migration applied; live check pending",
  ],
  ["Paddle billing", "Tested, not live-verified", "Live checkout not run"],
];

export const Route = createFileRoute("/status")({
  head: () => ({
    meta: [
      { title: "Status — NEXORA" },
      { name: "description", content: "Which NEXORA controls are proven on the live service." },
    ],
  }),
  loader: () => getProofStatus(),
  component: Status,
});

function Status() {
  const proofs = Route.useLoaderData();
  return (
    <LegalPage
      eyebrow="Status"
      title="Verification status"
      summary={`What is proven on the live service, and what is tested only. As of ${STATUS_AS_OF}.`}
    >
      <table>
        <thead>
          <tr>
            <th>Control</th>
            <th>Status</th>
            <th>Evidence</th>
          </tr>
        </thead>
        <tbody>
          {CONTROLS.map(([name, status, evidence]) => (
            <tr key={name}>
              <td>{name}</td>
              <td>{status}</td>
              <td>{evidence}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <h2>Latest automated live proofs</h2>
      <p>
        Scheduled runs against the deployed service. A result older than 48 hours is shown as stale,
        and a missing result is shown as no runs; neither is shown as passing.
      </p>
      <table>
        <thead>
          <tr>
            <th>Proof</th>
            <th>Latest result</th>
            <th>Run</th>
          </tr>
        </thead>
        <tbody>
          {proofs.map((p) => (
            <tr key={p.proof}>
              <td>{p.label}</td>
              <td>
                {p.state === "no_runs"
                  ? "No runs recorded"
                  : `${p.state.charAt(0).toUpperCase()}${p.state.slice(1)} · ${p.recorded_at?.slice(0, 16).replace("T", " ")} UTC`}
              </td>
              <td>{p.run_id ?? "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </LegalPage>
  );
}
