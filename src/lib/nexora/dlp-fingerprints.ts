/**
 * Tenant-scoped exact-data-match (EDM) fingerprints.
 *
 * An organization registers sensitive values (project code names, account
 * numbers, customer identifiers). Only HMAC-SHA256(per-org salt, canonical
 * value) is stored (public.sensitive_value_fingerprints, service-role only),
 * never the value. At inspection time every canonical token and every run of
 * up to MAX_NGRAM tokens is fingerprinted with the same salt and compared,
 * so obfuscation that canonicalization removes (case, full-width forms,
 * zero-width characters, homoglyphs, digit separators) does not evade a
 * registered value. Pure apart from Web Crypto; server-side only.
 */
import { canonicalize, inspect, type Detection, type View } from "./dlp";

export type FingerprintSet = {
  /** Per-organization secret salt (hex). */
  salt: string;
  /** Hex HMAC-SHA256 digests of registered values. */
  fingerprints: Iterable<string>;
};

/** Longest registered value, in tokens, that is matched. */
export const MAX_NGRAM = 4;
const MAX_CANDIDATES = 50_000;

/** Canonical form that is fingerprinted: registration and inspection agree on it. */
export function fingerprintKey(value: string): string {
  const canonical = canonicalize(value.trim()).text.toLowerCase().replace(/\s+/g, " ").trim();
  // Identifiers made only of digits and separators match whatever the separators.
  if (/^[\d .\-/_]+$/.test(canonical) && /\d/.test(canonical)) return canonical.replace(/\D/g, "");
  return canonical;
}

const keyCache = new Map<string, Promise<CryptoKey>>();
function hmacKey(salt: string): Promise<CryptoKey> {
  let key = keyCache.get(salt);
  if (!key) {
    key = crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(salt),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    if (keyCache.size > 256) keyCache.clear();
    keyCache.set(salt, key);
  }
  return key;
}

async function hmacHex(key: CryptoKey, message: string): Promise<string> {
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The stored fingerprint of a registered value. */
export async function fingerprintValue(salt: string, value: string): Promise<string> {
  const key = fingerprintKey(value);
  if (!key) throw new Error("Sensitive value is empty after normalization.");
  return hmacHex(await hmacKey(salt), key);
}

type Candidate = { key: string; s: number; e: number };

function candidates(view: View): Candidate[] {
  const tokens: Array<{ s: number; e: number }> = [];
  for (const m of view.text.matchAll(/[\p{L}\p{N}](?:[\p{L}\p{N}@._+\-/]*[\p{L}\p{N}])?/gu))
    tokens.push({ s: m.index, e: m.index + m[0].length });
  const out: Candidate[] = [];
  for (let i = 0; i < tokens.length && out.length < MAX_CANDIDATES; i++) {
    for (let n = 1; n <= MAX_NGRAM && i + n <= tokens.length; n++) {
      const s = tokens[i]!.s;
      const e = tokens[i + n - 1]!.e;
      // An n-gram never spans a line break or more than a few separators.
      if (n > 1 && /\n|\s{4,}/.test(view.text.slice(tokens[i + n - 2]!.e, tokens[i + n - 1]!.s)))
        break;
      const key = fingerprintKey(view.text.slice(s, e));
      if (key.length >= 3) out.push({ key, s, e });
    }
  }
  return out;
}

/** Findings for every registered value present in `text`. */
export async function matchFingerprints(
  text: string,
  set: FingerprintSet | null | undefined,
): Promise<Detection[]> {
  if (!set) return [];
  const registered = new Set(set.fingerprints);
  if (!registered.size || !set.salt) return [];
  const view = canonicalize(text);
  const key = await hmacKey(set.salt);
  const digests = new Map<string, string>();
  const out: Detection[] = [];
  for (const c of candidates(view)) {
    let digest = digests.get(c.key);
    if (digest === undefined) {
      digest = await hmacHex(key, c.key);
      digests.set(c.key, digest);
    }
    if (!registered.has(digest)) continue;
    const start = view.start[c.s]!;
    const end = view.end[c.e - 1]!;
    if (out.some((d) => start < d.end && d.start < end)) continue;
    out.push({
      category: "exact_data_match",
      label: "Registered sensitive value",
      match: "",
      start,
      end,
      confidence: 0.99,
      source: "fingerprint",
      severity: "critical",
      layer: "fingerprint",
    });
  }
  return out;
}

/** Pattern inspection plus the tenant's exact-data-match fingerprints. */
export async function inspectWithFingerprints(
  text: string,
  set: FingerprintSet | null | undefined,
): Promise<Detection[]> {
  const found = inspect(text);
  const matches = await matchFingerprints(text, set);
  return matches.length ? [...found, ...matches].sort((a, b) => a.start - b.start) : found;
}
