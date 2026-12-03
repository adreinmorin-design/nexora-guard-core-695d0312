import { createFileRoute } from "@tanstack/react-router";
import { LegalPage } from "@/components/legal-page";

// Mirrors docs/verification-ledger.yaml. "Live-verified" only where a live run is recorded.
const STATUS_AS_OF = "2026-12-02";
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
  ["Bring-your-own provider keys", "Tested, not live-verified", "Migration pending live apply"],
  ["Tool risk scores", "Tested, not live-verified", "Migration pending live apply"],
  [
    "Agent behavior baselines → approvals",
    "Tested, not live-verified",
    "Migration pending live apply",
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
  component: Status,
});

function Status() {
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
    </LegalPage>
  );
}
