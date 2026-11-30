/**
 * Credentials a workspace gives us at runtime, such as a WhatsApp access token, cannot be Worker secrets, so they are
 * stored in D1 encrypted with `DATA_ENCRYPTION_KEY` (docs/architecture/security.md#secrets, ADR-0026).
 *
 * AES-256-GCM with a random 96-bit IV. The associated data names what the value belongs to, such as the workspace and
 * the row, so a ciphertext copied to another row or workspace does not decrypt. Each row keeps the version of the key
 * that sealed it, and the secret can hold retired keys, so a key can be replaced without losing what it sealed.
 */
import { fromBase64Url, toBase64Url } from './encoding';

const AES_GCM = 'AES-GCM';
const IV_BYTES = 12;
const KEY_BYTES = 32;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Worker secret format: JSON of { active: { version, key }, retired?: [{ version, key }] }, each key 32 bytes in base64url. */
export interface SerializedDataKey {
  version: number;
  key: string;
}

export interface DataKeys {
  active: { version: number; key: CryptoKey };
  byVersion: ReadonlyMap<number, CryptoKey>;
}

export class DataEncryptionError extends Error {
  override name = 'DataEncryptionError';
}

export function generateDataKey(version: number): SerializedDataKey {
  return { version, key: toBase64Url(crypto.getRandomValues(new Uint8Array(KEY_BYTES))) };
}

const importKey = async (serialized: SerializedDataKey): Promise<[number, CryptoKey]> => {
  const raw = fromBase64Url(serialized.key);
  if (!Number.isInteger(serialized.version) || serialized.version < 1 || raw.byteLength !== KEY_BYTES) throw new DataEncryptionError('Invalid data key');
  return [serialized.version, await crypto.subtle.importKey('raw', raw, AES_GCM, false, ['encrypt', 'decrypt'])];
};

/** Null when the installation has no key. Throws when the secret is set but malformed, which is the operator's to fix. */
export async function importDataKeys(secret: string | undefined): Promise<DataKeys | null> {
  if (!secret) return null;
  let parsed: { active?: SerializedDataKey; retired?: SerializedDataKey[] };
  try {
    parsed = JSON.parse(secret) as typeof parsed;
  } catch {
    throw new DataEncryptionError('DATA_ENCRYPTION_KEY is not JSON');
  }
  if (!parsed.active) throw new DataEncryptionError('DATA_ENCRYPTION_KEY has no active key');
  const [version, key] = await importKey(parsed.active);
  const byVersion = new Map(await Promise.all([parsed.active, ...(parsed.retired ?? [])].map(importKey)));
  return { active: { version, key }, byVersion };
}

/** `context` is the associated data: what the value belongs to. The same context must be given to open it. */
export async function seal(keys: DataKeys, plaintext: string, context: string): Promise<{ ciphertext: string; keyVersion: number }> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: AES_GCM, iv, additionalData: encoder.encode(context) }, keys.active.key, encoder.encode(plaintext)));
  const out = new Uint8Array(IV_BYTES + sealed.byteLength);
  out.set(iv);
  out.set(sealed, IV_BYTES);
  return { ciphertext: toBase64Url(out), keyVersion: keys.active.version };
}

export async function open(keys: DataKeys, sealed: { ciphertext: string; keyVersion: number }, context: string): Promise<string> {
  const key = keys.byVersion.get(sealed.keyVersion);
  if (!key) throw new DataEncryptionError(`No data key with version ${sealed.keyVersion}`);
  const bytes = fromBase64Url(sealed.ciphertext);
  try {
    const plain = await crypto.subtle.decrypt({ name: AES_GCM, iv: bytes.subarray(0, IV_BYTES), additionalData: encoder.encode(context) }, key, bytes.subarray(IV_BYTES));
    return decoder.decode(plain);
  } catch {
    // Wrong key, wrong context, or changed bytes: GCM does not say which, and neither do we.
    throw new DataEncryptionError('Could not decrypt');
  }
}
