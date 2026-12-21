import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'crypto';
import { getCredentialsMasterKeys } from '../../config/config';

/*
 * The cryptography of the credential sets (ADR-029): field encryption, the per-document signature and the
 * set-ref charset. Pure functions: no commercetools, no logging. Failures come back as reason codes, never as
 * thrown errors, so nothing a caller logs can carry a ciphertext, a payload or a key.
 */

// Two labels, so the key that encrypts the secrets never signs a document and the reverse.
const ENCRYPTION_INFO = 'stripe-connector/credentials/encryption';
const SIGNING_INFO = 'stripe-connector/credentials/signing';

const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const MAC_BYTES = 32;
const KID = /^v[1-9][0-9]*$/;

const derive = (kid: string, info: string): Buffer | undefined => {
  const master = getCredentialsMasterKeys().find((candidate) => candidate.kid === kid);
  return master ? Buffer.from(hkdfSync('sha256', master.key, Buffer.alloc(0), info, KEY_BYTES)) : undefined;
};

/** The first master key writes. Startup guarantees at least one when the switch is on. */
const writingKey = (info: string): { kid: string; key: Buffer } => {
  const { kid } = getCredentialsMasterKeys()[0];
  return { kid, key: derive(kid, info) as Buffer };
};

/** Base64 that encodes back to itself; Buffer.from alone skips characters that are not base64. */
const decodeBase64 = (text: string): Buffer | undefined => {
  const bytes = Buffer.from(text, 'base64');
  return bytes.toString('base64') === text ? bytes : undefined;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Where a secret lives. Bound into the ciphertext, so it cannot be moved to another set or field. */
export type FieldAddress = { container: string; key: string; field: string };

const associatedData = ({ container, key, field }: FieldAddress, kid: string): Buffer =>
  Buffer.from(`${container}/${key}#${field}#${kid}`, 'utf8');

/** Encrypts with the first master key: `{kid}:{iv}:{ciphertext}:{tag}`, each part base64. */
export const encryptField = (address: FieldAddress, plaintext: string): string => {
  const { kid, key } = writingKey(ENCRYPTION_INFO);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(associatedData(address, kid));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return [kid, iv, ciphertext, cipher.getAuthTag()].map((part) => part.toString('base64')).join(':');
};

export type DecryptResult =
  | { ok: true; value: string }
  | { ok: false; reason: 'malformed' | 'unknown-key' | 'unauthenticated' };

type Ciphertext = { kid: string; iv: Buffer; ciphertext: Buffer; tag: Buffer };

const parseCiphertext = (stored: unknown): Ciphertext | undefined => {
  const parts = typeof stored === 'string' ? stored.split(':') : [];
  if (parts.length !== 4 || !KID.test(parts[0])) return undefined;
  const [iv, ciphertext, tag] = parts.slice(1).map(decodeBase64);
  if (iv?.length !== IV_BYTES || tag?.length !== TAG_BYTES || !ciphertext) return undefined;
  return { kid: parts[0], iv, ciphertext, tag };
};

/** Never throws: a tampered, moved or foreign ciphertext is a reason, not an exception that could carry it. */
export const decryptField = (address: FieldAddress, stored: unknown): DecryptResult => {
  const parsed = parseCiphertext(stored);
  if (!parsed) return { ok: false, reason: 'malformed' };
  const key = derive(parsed.kid, ENCRYPTION_INFO);
  if (!key) return { ok: false, reason: 'unknown-key' };
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, parsed.iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(associatedData(address, parsed.kid));
    decipher.setAuthTag(parsed.tag);
    const plaintext = Buffer.concat([decipher.update(parsed.ciphertext), decipher.final()]);
    return { ok: true, value: plaintext.toString('utf8') };
  } catch {
    return { ok: false, reason: 'unauthenticated' };
  }
};

/** The stored object a signature is bound to: an old copy has an older version, a recreated one a new id. */
export type DocumentAddress = { container: string; key: string; id: string; version: number };

export type SignedValue = { payload: Record<string, unknown>; signature: { kid: string; mac: string } };

const sortKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortKeys(value[key])]),
  );
};

/** JSON with object keys sorted at every level, so a reordered round trip signs the same. */
export const canonicalJson = (value: unknown): string => JSON.stringify(sortKeys(value));

const macOf = (key: Buffer, { container, key: documentKey, id, version }: DocumentAddress, payload: unknown): Buffer =>
  createHmac('sha256', key)
    .update(canonicalJson({ container, key: documentKey, id, version, payload }))
    .digest();

/**
 * Signs with the first master key. `version` is the version the write will produce, and `id` the stored
 * object's: a document that does not exist yet has no id, so it is created first and signed by the update.
 */
export const signDocument = (address: DocumentAddress, payload: Record<string, unknown>): SignedValue => {
  const { kid, key } = writingKey(SIGNING_INFO);
  return { payload, signature: { kid, mac: macOf(key, address, payload).toString('base64') } };
};

export type VerifyResult =
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; reason: 'unsigned' | 'unknown-key' | 'mismatch' };

const asSignedValue = (value: unknown): SignedValue | undefined => {
  if (!isRecord(value) || !isRecord(value.payload) || !isRecord(value.signature)) return undefined;
  const { kid, mac } = value.signature;
  return typeof kid === 'string' && typeof mac === 'string'
    ? { payload: value.payload, signature: { kid, mac } }
    : undefined;
};

/**
 * Never returns ok for a document someone other than the key holder wrote, and never throws on its shape: a
 * value that is not { payload: object, signature: { kid: string, mac: string } } is 'unsigned'; a mac that is
 * not base64 of exactly 32 bytes is 'mismatch'. Lengths are compared before timingSafeEqual, which throws a
 * RangeError on buffers of different length.
 */
export const verifyDocument = (address: DocumentAddress, value: unknown): VerifyResult => {
  const signed = asSignedValue(value);
  if (!signed) return { ok: false, reason: 'unsigned' };
  const key = derive(signed.signature.kid, SIGNING_INFO);
  if (!key) return { ok: false, reason: 'unknown-key' };
  const given = decodeBase64(signed.signature.mac);
  if (given?.length !== MAC_BYTES || !timingSafeEqual(given, macOf(key, address, signed.payload))) {
    return { ok: false, reason: 'mismatch' };
  }
  return { ok: true, payload: signed.payload };
};

// Lowercase letters, digits and inner hyphens: the ref goes into the associated data, the key set-{ref} and the
// webhook URL, where '#' or '/' would make two different refs read the same.
const SET_REF = /^[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?$/;

export const isValidSetRef = (ref: unknown): ref is string => typeof ref === 'string' && SET_REF.test(ref);
