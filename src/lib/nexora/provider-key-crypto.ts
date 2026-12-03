// Per-organization provider keys are stored only as AES-256-GCM ciphertext. The master
// key is a deployment secret (NEXORA_KEY_ENCRYPTION_KEY, 32 random bytes, base64); it is
// never stored in the database. Each ciphertext is bound to its organization and vendor
// through the GCM additional data, so a stored value cannot be replayed for another tenant.
// Sealed format: "v1.<iv base64>.<ciphertext base64>".

const AAD_PREFIX = "nexora-byok:v1:";
const SEALED = /^v1\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$/;

function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function masterBytes(master: string | undefined): Uint8Array | null {
  if (!master) return null;
  try {
    const bytes = fromBase64(master.trim());
    return bytes.length === 32 ? bytes : null;
  } catch {
    return null;
  }
}

export function masterKeyConfigured(master = process.env["NEXORA_KEY_ENCRYPTION_KEY"]): boolean {
  return masterBytes(master) !== null;
}

async function importMaster(master: string | undefined): Promise<CryptoKey> {
  const bytes = masterBytes(master);
  if (!bytes) throw new Error("Provider key encryption is not configured.");
  return crypto.subtle.importKey("raw", bytes as BufferSource, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

function aad(orgId: string, vendor: string): BufferSource {
  return new TextEncoder().encode(`${AAD_PREFIX}${orgId}:${vendor}`) as BufferSource;
}

export function isSealedProviderKey(value: string): boolean {
  return SEALED.test(value);
}

export async function sealProviderKey(
  orgId: string,
  vendor: string,
  plaintext: string,
  master = process.env["NEXORA_KEY_ENCRYPTION_KEY"],
): Promise<string> {
  const key = await importMaster(master);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: iv as BufferSource, additionalData: aad(orgId, vendor) },
      key,
      new TextEncoder().encode(plaintext) as BufferSource,
    ),
  );
  return `v1.${toBase64(iv)}.${toBase64(ciphertext)}`;
}

/** Throws a generic error on any failure: wrong master key, tampering or another tenant. */
export async function openProviderKey(
  orgId: string,
  vendor: string,
  sealed: string,
  master = process.env["NEXORA_KEY_ENCRYPTION_KEY"],
): Promise<string> {
  try {
    if (!SEALED.test(sealed)) throw new Error("format");
    const [, iv = "", ciphertext = ""] = sealed.split(".");
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(iv) as BufferSource, additionalData: aad(orgId, vendor) },
      await importMaster(master),
      fromBase64(ciphertext) as BufferSource,
    );
    return new TextDecoder().decode(plain);
  } catch {
    throw new Error("Provider key could not be decrypted.");
  }
}
