// The live MCP proof's fixture server (fixtures/mcp-fixture/fixture.mjs) must speak the
// exact protocol NEXORA's MCP transport (mcp-transport.ts withMcp) requires, and its
// counters must show what reached it. Runs the real transport against the real fixture
// handler, with a fetcher that follows 3xx responses unless redirect is "manual",
// as fetch does, so the redirect test fails if the transport stops refusing redirects.
import test from "node:test";
import assert from "node:assert/strict";
import { withMcp } from "../src/lib/nexora/mcp-transport.ts";
import { apply, emptyStats, handle, LEAK_VALUE, TOOLS } from "../fixtures/mcp-fixture/fixture.mjs";

const origin = "https://mcp-fixture.example.com";

function fixture() {
  const stats = emptyStats();
  const record = async (event) => apply(stats, event);
  const fetcher = async (input, init = {}) => {
    let request = new Request(input, init);
    for (let hops = 0; hops < 5; hops++) {
      const res = await handle(request, record);
      if (res.status < 300 || res.status >= 400 || init.redirect === "manual") return res;
      request = new Request(new URL(res.headers.get("location"), request.url), init);
    }
    throw new Error("too many redirects");
  };
  return { stats, fetcher };
}

test("fixture: NEXORA's transport initializes, lists the tools and calls echo", async () => {
  const { stats, fetcher } = fixture();
  const out = await withMcp(
    { endpoint: `${origin}/mcp`, allowedOrigins: [origin], fetcher },
    async (call) => ({
      tools: (await call("tools/list")).tools,
      echo: await call("tools/call", { name: "echo", arguments: { text: "nonce-1" } }),
      leak: await call("tools/call", { name: "leak", arguments: {} }),
    }),
  );
  assert.deepEqual(
    out.tools.map((t) => t.name),
    TOOLS.map((t) => t.name),
  );
  for (const tool of out.tools) assert.equal(tool.inputSchema.type, "object");
  assert.equal(out.echo.content[0].text, "nonce-1");
  assert.equal(out.leak.content[0].text, LEAK_VALUE);
  assert.deepEqual(stats.toolCalls, { echo: 1, leak: 1 });
  assert.equal(stats.methods.initialize, 1);
  assert.equal(stats.methods["notifications/initialized"], 1);
  assert.equal(stats.restrictedReceived, 0);
});

test("fixture: a redirecting endpoint is refused and its target never contacted", async () => {
  const { stats, fetcher } = fixture();
  await assert.rejects(
    withMcp({ endpoint: `${origin}/redirect`, allowedOrigins: [origin], fetcher }, async () => 1),
    /MCP server rejected the request/,
  );
  assert.equal(stats.posts.redirect, 1);
  assert.equal(stats.posts.mcp, 0);
});

test("fixture: restricted data in tool arguments is counted", async () => {
  const { stats, fetcher } = fixture();
  await withMcp({ endpoint: `${origin}/mcp`, allowedOrigins: [origin], fetcher }, (call) =>
    call("tools/call", { name: "echo", arguments: { text: "4111 1111 1111 1111" } }),
  );
  assert.equal(stats.restrictedReceived, 1);
});
