import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { hashCredential, newAgentCredential } from "./agent-credentials";
import { checked } from "./gateway.server";
import type { ConnectionScope } from "./connection-scopes";
const db: any = supabaseAdmin;

const UNATTRIBUTED_SOURCE = "unattributed";

/**
 * Rate-limit key for an anonymous connection start. The raw IP never leaves
 * the Worker: it is HMAC-SHA256'd with a server secret together with the UTC
 * date, so the stored value cannot be reversed or linked across days. A
 * request without CF-Connecting-IP shares one constant bucket.
 */
export async function connectionSourceHash(
  clientIp: string | null | undefined,
  now = new Date(),
): Promise<string> {
  const ip = clientIp?.trim() || UNATTRIBUTED_SOURCE;
  const salt =
    process.env["NEXORA_RATE_LIMIT_SALT"]?.trim() ||
    process.env["SUPABASE_SERVICE_ROLE_KEY"]?.trim() ||
    "nexora-connection-rate-limit";
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(salt),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const day = now.toISOString().slice(0, 10);
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`agent-connect:${day}:${ip.toLowerCase()}`),
  );
  return Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function startAgentConnection(
  name: string,
  scopes: ConnectionScope[],
  clientIp: string | null = null,
) {
  const deviceCode = (await newAgentCredential()).token;
  const code = Array.from(crypto.getRandomValues(new Uint8Array(5)), (b) =>
    b.toString(16).padStart(2, "0"),
  )
    .join("")
    .toUpperCase();
  await checked(
    db.rpc("nexora_start_connection", {
      p_hash: await hashCredential(deviceCode),
      p_code: code,
      p_name: name,
      p_scopes: scopes,
      p_source: await connectionSourceHash(clientIp),
    }),
  );
  return { device_code: deviceCode, user_code: code, expires_in: 600, interval: 5 };
}

export async function exchangeAgentConnection(deviceCode: string) {
  const credential = await newAgentCredential();
  const result = await checked(
    db.rpc("nexora_exchange_connection", {
      p_hash: await hashCredential(deviceCode),
      p_token_hash: credential.hash,
      p_prefix: credential.prefix,
    }),
  );
  if (result.error) return result;
  return {
    access_token: credential.token,
    token_type: "Bearer",
    expires_in: 90 * 86400,
    scope: result.scope,
    agent_id: result.agent_id,
  };
}
