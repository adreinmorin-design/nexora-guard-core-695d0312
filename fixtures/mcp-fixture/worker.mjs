// Worker entry for the MCP fixture (logic and documentation in fixture.mjs). The Workers
// runtime allows only handlers and Durable Object classes as exports from this module.
import { DurableObject } from "cloudflare:workers";
import { apply, emptyStats, handle } from "./fixture.mjs";

const json = (body) =>
  new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

export class FixtureCounter extends DurableObject {
  async fetch(request) {
    const stats = (await this.ctx.storage.get("stats")) ?? emptyStats();
    if (request.method === "POST") {
      apply(stats, await request.json());
      await this.ctx.storage.put("stats", stats);
    }
    return json(stats);
  }
}

export default {
  async fetch(request, env) {
    const counter = env.COUNTER.get(env.COUNTER.idFromName("global"));
    const record = (event) =>
      counter.fetch("https://counter/record", { method: "POST", body: JSON.stringify(event) });
    const response = await handle(request, record);
    return response ?? counter.fetch("https://counter/stats");
  },
};
