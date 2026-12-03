import { supabaseAdmin } from "@/integrations/supabase/client.server";

// Signed audit checkpoints. The Worker signs a commitment to each organization's governance
// chain head with an Ed25519 key that is never stored in the database
// (NEXORA_CHECKPOINT_SIGNING_KEY: PKCS8, base64). Anyone with the public key can later prove
// that the chain, or the head row, was not rewritten. See docs/audit-checkpoints.md.
const admin: any = supabaseAdmin;
const HEX64 = /^[a-f0-9]{64}$/;

export type CheckpointFields = {
  org_id: string;
  chain_position: number | string;
  event_hash: string;
  previous_checkpoint_hash: string | null;
  key_id: string;
};

/** The exact text that is hashed and signed. Stable: changing it invalidates verification. */
export function checkpointPayload(c: CheckpointFields): string {
  return [
    "nexora-checkpoint/v1",
    c.org_id,
    String(c.chain_position),
    c.event_hash,
    c.previous_checkpoint_hash ?? "-",
    c.key_id,
  ].join("\n");
}

function hex(bytes: ArrayBuffer | Uint8Array): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function checkpointHash(payload: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload)));
}

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function fromB64(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export type SigningKey = { privateKey: CryptoKey; keyId: string; publicX: string };

/** Loads the signing key from the secret; null when missing or invalid (fail closed). */
export async function loadSigningKey(
  secret = process.env["NEXORA_CHECKPOINT_SIGNING_KEY"],
): Promise<SigningKey | null> {
  if (!secret) return null;
  try {
    const privateKey = await crypto.subtle.importKey(
      "pkcs8",
      fromB64(secret.trim()) as BufferSource,
      "Ed25519",
      true,
      ["sign"],
    );
    const jwk = (await crypto.subtle.exportKey("jwk", privateKey)) as JsonWebKey;
    if (!jwk.x) return null;
    const keyId = hex(await crypto.subtle.digest("SHA-256", fromB64(jwk.x) as BufferSource)).slice(
      0,
      16,
    );
    return { privateKey, keyId, publicX: jwk.x };
  } catch {
    return null;
  }
}

export async function signCheckpoint(
  key: SigningKey,
  fields: Omit<CheckpointFields, "key_id">,
): Promise<{ checkpointHash: string; signature: string }> {
  const payload = checkpointPayload({ ...fields, key_id: key.keyId });
  const signature = new Uint8Array(
    await crypto.subtle.sign("Ed25519", key.privateKey, new TextEncoder().encode(payload)),
  );
  return { checkpointHash: await checkpointHash(payload), signature: b64(signature) };
}

export type CheckpointRun = {
  status: number;
  body: { ok: boolean; signed: number; tampered: number; failed: number; candidates: number };
};

/** Signs a checkpoint for every organization whose chain grew since its last one. */
export async function runCheckpointing(key: SigningKey | null): Promise<CheckpointRun> {
  const empty = { ok: false, signed: 0, tampered: 0, failed: 0, candidates: 0 };
  if (!key) return { status: 503, body: empty };
  const { data, error } = await admin.rpc("nexora_checkpoint_candidates", { p_limit: 200 });
  if (error || !Array.isArray(data)) return { status: 502, body: empty };
  let signed = 0;
  let tampered = 0;
  let failed = 0;
  for (const c of data as any[]) {
    // The head row disagrees with the stored event: never sign over a tampered chain.
    if (!c.head_matches) {
      tampered++;
      continue;
    }
    if (!HEX64.test(String(c.event_hash))) {
      failed++;
      continue;
    }
    try {
      const { checkpointHash: h, signature } = await signCheckpoint(key, {
        org_id: String(c.org_id),
        chain_position: String(c.chain_position),
        event_hash: String(c.event_hash),
        previous_checkpoint_hash: c.previous_checkpoint_hash ?? null,
      });
      const { error: recordError } = await admin.rpc("nexora_record_checkpoint", {
        p_org: c.org_id,
        p_position: c.chain_position,
        p_event_hash: c.event_hash,
        p_previous_hash: c.previous_checkpoint_hash ?? null,
        p_checkpoint_hash: h,
        p_key_id: key.keyId,
        p_signature: signature,
      });
      // The database refuses a broken chain or an inconsistent checkpoint: a finding.
      if (recordError) tampered++;
      else signed++;
    } catch {
      failed++;
    }
  }
  const ok = tampered === 0 && failed === 0;
  return {
    status: ok ? 200 : 409,
    body: { ok, signed, tampered, failed, candidates: data.length },
  };
}
