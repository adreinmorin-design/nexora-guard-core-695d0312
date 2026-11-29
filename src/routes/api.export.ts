import { createFileRoute } from "@tanstack/react-router";

// Read-only governance record export for agent credentials with audit:export.
// See docs/audit-export.md.
export const Route = createFileRoute("/api/export")({
  server: {
    handlers: {
      GET: async ({ request }) =>
        (await import("@/lib/nexora/audit-export.server")).handleExportApi(request),
    },
  },
});
