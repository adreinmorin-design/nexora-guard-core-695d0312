import { createFileRoute } from "@tanstack/react-router";

// Public key for verifying audit checkpoint signatures. Pin it out of band as well.
export const Route = createFileRoute("/api/checkpoint-key")({
  server: {
    handlers: {
      GET: async () => (await import("@/lib/nexora/ops.server")).handleCheckpointKey(),
    },
  },
});
