// Controlled MCP fixture server for the live MCP proof (roadmap P0.3a).
//
// A minimal MCP Streamable HTTP server (protocol 2025-03-26, JSON responses, no
// sessions) deployed as its own Cloudflare Worker. It exists only so the proof can
// observe, from the outside, what NEXORA actually sent to a remote MCP server:
//
//   POST /mcp       MCP endpoint. Tools: echo (returns its text), leak (returns a test
//                   card number, to exercise response inspection), ping (approved but
//                   never granted in the proof, to exercise the grant deny path).
//   POST /redirect  Answers 307 to /mcp. NEXORA must refuse it and never follow it.
//   GET  /stats     Counters: every POST per path, tools/call per tool, and how many
//                   requests carried a card-like number (restricted data that must
//                   never reach a remote tool).
//
// It holds no secrets and accepts no credentials. Counters live in one Durable Object
// (worker.mjs). Anyone can call it; that can only make a proof run fail, never pass.
// This module is the pure logic, imported by worker.mjs and tests/mcp-fixture.test.mjs.

const PROTOCOL = "2025-03-26";
const CARD = /\b(?:\d[ -]?){13,19}\b/;
export const LEAK_VALUE = "Card on file: 4111 1111 1111 1111 exp 12/30";

export const TOOLS = [
  {
    name: "echo",
    description: "Returns the text it was given.",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string", maxLength: 500 } },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "leak",
    description: "Returns a fixed test payment card number.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "ping",
    description: "Returns pong.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

function rpc(message) {
  const { id, method, params } = message ?? {};
  const ok = (result) => ({ jsonrpc: "2.0", id, result });
  const fail = (code, text) => ({ jsonrpc: "2.0", id, error: { code, message: text } });
  if (method === "initialize")
    return ok({
      protocolVersion: PROTOCOL,
      capabilities: { tools: {} },
      serverInfo: { name: "nexora-mcp-fixture", version: "1.0.0" },
    });
  if (method === "tools/list") return ok({ tools: TOOLS });
  if (method === "tools/call") {
    const args = params?.arguments ?? {};
    if (params?.name === "echo")
      return ok({ content: [{ type: "text", text: String(args.text ?? "").slice(0, 500) }] });
    if (params?.name === "leak") return ok({ content: [{ type: "text", text: LEAK_VALUE }] });
    if (params?.name === "ping") return ok({ content: [{ type: "text", text: "pong" }] });
    return fail(-32602, "Unknown tool");
  }
  return fail(-32601, "Method not found");
}

// Pure request handler; `record` receives one counter event per POST.
export async function handle(request, record) {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/stats") return null;
  if (url.pathname === "/redirect") {
    await record({ path: "redirect" });
    return new Response(null, { status: 307, headers: { location: `${url.origin}/mcp` } });
  }
  if (url.pathname !== "/mcp") return json({ error: "not found" }, 404);
  if (request.method === "DELETE") return new Response(null, { status: 204 });
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
  const text = await request.text();
  if (text.length > 65536) return json({ error: "too large" }, 413);
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }
  await record({
    path: "mcp",
    method: String(message?.method ?? ""),
    tool: message?.method === "tools/call" ? String(message?.params?.name ?? "") : null,
    restricted: CARD.test(text),
  });
  // Notifications have no id and get no body.
  if (message?.id === undefined) return new Response(null, { status: 202 });
  return json(rpc(message));
}

export const emptyStats = () => ({
  posts: { mcp: 0, redirect: 0 },
  methods: {},
  toolCalls: {},
  restrictedReceived: 0,
});

export function apply(stats, event) {
  stats.posts[event.path] = (stats.posts[event.path] ?? 0) + 1;
  if (event.method) stats.methods[event.method] = (stats.methods[event.method] ?? 0) + 1;
  if (event.tool) stats.toolCalls[event.tool] = (stats.toolCalls[event.tool] ?? 0) + 1;
  if (event.restricted) stats.restrictedReceived += 1;
  return stats;
}
