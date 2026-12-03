#!/usr/bin/env node
// Offline verification of NEXORA signed audit checkpoints (see docs/audit-checkpoints.md).
//
//   node scripts/verify-checkpoints.mjs --key key.json --checkpoints checkpoints.ndjson \
//        [--governance governance.ndjson]
//
// key.json is the response of GET /api/checkpoint-key (pin the public key out of band).
// Checks every checkpoint's hash and Ed25519 signature, that consecutive checkpoints link,
// and, when governance events are given, that the event at each checkpoint position has the
// signed hash and that the exported chain between them is linked. Prints counts and
// positions only, never row content. Exit 0 = everything verified, 3 = a finding, 2 = usage.
// Standard library only.
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** Must match src/lib/nexora/checkpoint-signing.server.ts (a test keeps them in step). */
export function checkpointPayload(c) {
  return [
    "nexora-checkpoint/v1",
    c.org_id,
    String(c.chain_position),
    c.event_hash,
    c.previous_checkpoint_hash ?? "-",
    c.key_id,
  ].join("\n");
}

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

export function keyIdOf(jwk) {
  return sha256Bytes(Buffer.from(jwk.x, "base64url")).slice(0, 16);
}
const sha256Bytes = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function readNdjson(path) {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l, i) => {
      try {
        const row = JSON.parse(l);
        if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("not object");
        return row;
      } catch {
        throw new Error(`${path}:${i + 1}: not NDJSON`);
      }
    });
}

/** Returns { verified, findings[], notChecked } without printing anything. */
export function verifyCheckpoints({ key, checkpoints, governance = [] }) {
  const findings = [];
  let verified = 0;
  let notChecked = 0;
  const publicKey = createPublicKey({ key: key.public_key_jwk, format: "jwk" });
  const expectedKeyId = keyIdOf(key.public_key_jwk);
  const events = new Map();
  for (const e of governance) events.set(`${e.org_id}:${e.chain_position}`, e);
  const byOrg = new Map();
  for (const c of checkpoints) {
    const list = byOrg.get(c.org_id) ?? [];
    list.push(c);
    byOrg.set(c.org_id, list);
  }
  for (const [org, list] of byOrg) {
    list.sort((a, b) => Number(a.chain_position) - Number(b.chain_position));
    let previous = null;
    for (const c of list) {
      const where = `org ${org} position ${c.chain_position}`;
      let ok = true;
      const fail = (reason) => {
        findings.push(`${where}: ${reason}`);
        ok = false;
      };
      if (c.key_id !== expectedKeyId) fail("signed by an unknown key");
      const payload = checkpointPayload(c);
      if (sha256(payload) !== c.checkpoint_hash) fail("checkpoint hash does not match its fields");
      let signatureValid = false;
      try {
        signatureValid = verify(
          null,
          Buffer.from(payload),
          publicKey,
          Buffer.from(c.signature, "base64"),
        );
      } catch {
        signatureValid = false;
      }
      if (!signatureValid) fail("signature is invalid");
      if (previous) {
        if (Number(c.chain_position) <= Number(previous.chain_position))
          fail("position does not increase");
        if (c.previous_checkpoint_hash !== previous.checkpoint_hash)
          fail("does not link to the previous checkpoint");
      } else if (c.previous_checkpoint_hash === null) {
        // First checkpoint of the organization: nothing to link to.
      } else {
        notChecked++; // The export starts mid-sequence; the earlier checkpoint is not here.
      }
      if (governance.length) {
        const e = events.get(`${org}:${c.chain_position}`);
        if (!e) notChecked++;
        else if (e.event_hash !== c.event_hash)
          fail("governance event hash differs from the signed one");
      }
      if (ok) verified++;
      previous = c;
    }
  }
  // Chain links inside the exported governance events (consecutive positions only).
  const gov = new Map();
  for (const e of governance) {
    const list = gov.get(e.org_id) ?? [];
    list.push(e);
    gov.set(e.org_id, list);
  }
  for (const [org, list] of gov) {
    list.sort((a, b) => Number(a.chain_position) - Number(b.chain_position));
    for (let i = 1; i < list.length; i++)
      if (
        Number(list[i].chain_position) === Number(list[i - 1].chain_position) + 1 &&
        list[i].previous_event_hash !== list[i - 1].event_hash
      )
        findings.push(
          `org ${org} position ${list[i].chain_position}: governance chain link is broken`,
        );
  }
  return { verified, findings, notChecked, total: checkpoints.length };
}

function main(argv) {
  const args = Object.fromEntries(
    argv.flatMap((a, i) => (a.startsWith("--") ? [[a.slice(2), argv[i + 1]]] : [])),
  );
  if (!args.key || !args.checkpoints) {
    console.error(
      "usage: verify-checkpoints.mjs --key key.json --checkpoints c.ndjson [--governance g.ndjson]",
    );
    return 2;
  }
  const result = verifyCheckpoints({
    key: JSON.parse(readFileSync(args.key, "utf8")),
    checkpoints: readNdjson(args.checkpoints),
    governance: args.governance ? readNdjson(args.governance) : [],
  });
  console.log(
    `${result.verified}/${result.total} checkpoints verified; ${result.notChecked} link(s) not checkable from this export; ${result.findings.length} finding(s).`,
  );
  for (const f of result.findings) console.log(`FINDING ${f}`);
  return result.findings.length === 0 && result.verified === result.total ? 0 : 3;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  process.exit(main(process.argv.slice(2)));
