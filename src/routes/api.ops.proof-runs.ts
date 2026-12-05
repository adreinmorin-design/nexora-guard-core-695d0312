import { createFileRoute } from "@tanstack/react-router";

// Records the result of a live proof workflow run for the public status page.
export const Route = createFileRoute("/api/ops/proof-runs")({
  server: {
    handlers: {
      POST: async ({ request }) =>
        (await import("@/lib/nexora/ops.server")).handleProofRun(request),
    },
  },
});
