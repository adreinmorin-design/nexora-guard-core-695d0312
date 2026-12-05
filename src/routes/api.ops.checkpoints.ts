import { createFileRoute } from "@tanstack/react-router";

// Scheduled: signs audit checkpoints. Shared-secret protected; see docs/audit-checkpoints.md.
export const Route = createFileRoute("/api/ops/checkpoints")({
  server: {
    handlers: {
      POST: async ({ request }) =>
        (await import("@/lib/nexora/ops.server")).handleCheckpointRun(request),
    },
  },
});
