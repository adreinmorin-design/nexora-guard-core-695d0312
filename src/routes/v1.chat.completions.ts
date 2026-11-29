import { createFileRoute } from "@tanstack/react-router";

// OpenAI-compatible chat completions, governed by the /api/agent model path.
export const Route = createFileRoute("/v1/chat/completions")({
  server: {
    handlers: {
      POST: async ({ request }) =>
        (await import("@/lib/nexora/openai-compat.server")).handleChatCompletions(request),
      GET: () =>
        Response.json(
          {
            error: {
              message: "Method not allowed.",
              type: "invalid_request_error",
              code: "method_not_allowed",
              param: null,
            },
          },
          { status: 405, headers: { Allow: "POST", "Cache-Control": "no-store" } },
        ),
    },
  },
});
