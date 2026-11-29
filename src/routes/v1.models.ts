import { createFileRoute } from "@tanstack/react-router";

// OpenAI-compatible model listing, scoped to the agent credential's organization.
export const Route = createFileRoute("/v1/models")({
  server: {
    handlers: {
      GET: async ({ request }) =>
        (await import("@/lib/nexora/openai-compat.server")).handleListModels(request),
      POST: () =>
        Response.json(
          {
            error: {
              message: "Method not allowed.",
              type: "invalid_request_error",
              code: "method_not_allowed",
              param: null,
            },
          },
          { status: 405, headers: { Allow: "GET", "Cache-Control": "no-store" } },
        ),
    },
  },
});
