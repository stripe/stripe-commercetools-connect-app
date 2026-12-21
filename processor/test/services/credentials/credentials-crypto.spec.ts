import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createDecipheriv, createHmac, hkdfSync } from 'crypto';
import { inspect } from 'util';

type Crypto = typeof import('../../../src/services/credentials/credentials-crypto');

// Fake master keys: fixed bytes, never a real deployment's.
const KEY_V1 = Buffer.alloc(32, 1);
const KEY_V2 = Buffer.alloc(32, 2);
const entry = (kid: string, key: Buffer) => `${kid}:${key.toString('base64')}`;

// Built at runtime, so no literal that looks like a Stripe key sits in the source.
const SECRET = ['sk', 'test', 'x'.repeat(99)].join('_');

const CONTAINER = 'stripe-connector';
const ADDRESS = { container: CONTAINER, key: 'set-eu', field: 'secretKey' };
const DOCUMENT = { container: CONTAINER, key: 'routing', id: 'b6a1c3e2-0000-4000-8000-000000000001', version: 7 };
const PAYLOAD = { stores: { 'store-de': { set: 'eu', account: 'acct_1Merchant' } } };

/** The crypto module as a deployment with these master keys (first encrypts) would load it. */
const withKeys = (...keys: string[]): Crypto => {
  process.env.STRIPE_MULTI_ACCOUNT_ENABLED = 'true';
  process.env.STRIPE_CREDENTIALS_MASTER_KEY = keys.join(',');
  let loaded: Crypto | undefined;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    loaded = require('../../../src/services/credentials/credentials-crypto');
  });
  return loaded as Crypto;
};

const derived = (master: Buffer, info: string): Buffer =>
  Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), info, 32));

describe('credentials-crypto', () => {
  const originalEnv = process.env;
  let v1: Crypto;

  beforeEach(() => {
    process.env = { ...originalEnv };
    v1 = withKeys(entry('v1', KEY_V1));
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe('field encryption', () => {
    it('round-trips a secret and prefixes the ciphertext with the key version', () => {
      const stored = v1.encryptField(ADDRESS, SECRET);
      expect(stored.split(':')).toHaveLength(4);
      expect(stored.startsWith('v1:')).toBe(true);
      expect(v1.decryptField(ADDRESS, stored)).toEqual({ ok: true, value: SECRET });
    });

    it('never encrypts one value the same way twice (random IV)', () => {
      expect(v1.encryptField(ADDRESS, SECRET)).not.toBe(v1.encryptField(ADDRESS, SECRET));
    });

    it('encrypts with a key derived for encryption and signs with a different one', () => {
      const encryptionKey = derived(KEY_V1, 'stripe-connector/credentials/encryption');
      const signingKey = derived(KEY_V1, 'stripe-connector/credentials/signing');
      expect(encryptionKey.equals(signingKey)).toBe(false);
      expect(encryptionKey.equals(KEY_V1)).toBe(false);

      const [, iv, ciphertext, tag] = v1.encryptField(ADDRESS, SECRET).split(':');
      const decipher = createDecipheriv('aes-256-gcm', encryptionKey, Buffer.from(iv, 'base64'));
      decipher.setAAD(Buffer.from('stripe-connector/set-eu#secretKey#v1'));
      decipher.setAuthTag(Buffer.from(tag, 'base64'));
      const plaintext = Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64')), decipher.final()]);
      expect(plaintext.toString('utf8')).toBe(SECRET);

      const signed = v1.signDocument(DOCUMENT, PAYLOAD);
      const expected = createHmac('sha256', signingKey)
        .update(v1.canonicalJson({ ...DOCUMENT, payload: PAYLOAD }))
        .digest('base64');
      expect(signed.signature).toEqual({ kid: 'v1', mac: expected });
    });

    it.each([
      ['container', { ...ADDRESS, container: 'other' }],
      ['key (another set)', { ...ADDRESS, key: 'set-us' }],
      ['field', { ...ADDRESS, field: 'webhookSigningSecret' }],
    ])('refuses a ciphertext moved to another %s', (_, address) => {
      const stored = v1.encryptField(ADDRESS, SECRET);
      expect(v1.decryptField(address, stored)).toEqual({ ok: false, reason: 'unauthenticated' });
    });

    it('refuses a ciphertext whose kid was rewritten, even to a key that exists', () => {
      const both = withKeys(entry('v2', KEY_V2), entry('v1', KEY_V1));
      const stored = both.encryptField(ADDRESS, SECRET);
      expect(both.decryptField(ADDRESS, stored.replace(/^v2:/, 'v1:'))).toEqual({
        ok: false,
        reason: 'unauthenticated',
      });
    });

    it('refuses a flipped tag byte and a flipped ciphertext byte', () => {
      const [kid, iv, ciphertext, tag] = v1.encryptField(ADDRESS, SECRET).split(':');
      const flip = (part: string) => {
        const bytes = Buffer.from(part, 'base64');
        bytes[0] ^= 1;
        return bytes.toString('base64');
      };
      expect(v1.decryptField(ADDRESS, [kid, iv, ciphertext, flip(tag)].join(':'))).toEqual({
        ok: false,
        reason: 'unauthenticated',
      });
      expect(v1.decryptField(ADDRESS, [kid, iv, flip(ciphertext), tag].join(':'))).toEqual({
        ok: false,
        reason: 'unauthenticated',
      });
    });

    it('refuses a wrong master key under the same kid', () => {
      const stored = withKeys(entry('v1', Buffer.alloc(32, 9))).encryptField(ADDRESS, SECRET);
      expect(v1.decryptField(ADDRESS, stored)).toEqual({ ok: false, reason: 'unauthenticated' });
    });

    it('names an unknown key version', () => {
      const stored = withKeys(entry('v3', Buffer.alloc(32, 3))).encryptField(ADDRESS, SECRET);
      expect(v1.decryptField(ADDRESS, stored)).toEqual({ ok: false, reason: 'unknown-key' });
    });

    it.each([
      ['not a string', 42],
      ['undefined', undefined],
      ['three parts', 'v1:AAAA:AAAA'],
      ['a kid not of the form v<n>', 'k1:AAAAAAAAAAAAAAAA:AAAA:AAAAAAAAAAAAAAAAAAAAAA=='],
      ['an IV of the wrong length', 'v1:AAAA:AAAA:AAAAAAAAAAAAAAAAAAAAAA=='],
      ['a tag of the wrong length', 'v1:AAAAAAAAAAAAAAAA:AAAA:AAAA'],
      ['characters outside base64', 'v1:AAAAAAAAAAAAAAAA:!!!!:AAAAAAAAAAAAAAAAAAAAAA=='],
    ])('calls %s malformed, without throwing', (_, stored) => {
      expect(v1.decryptField(ADDRESS, stored)).toEqual({ ok: false, reason: 'malformed' });
    });
  });

  describe('rotation', () => {
    it('reads what v1 wrote while v2 encrypts, and stops when v1 is removed', () => {
      const stored = v1.encryptField(ADDRESS, SECRET);
      const signed = v1.signDocument(DOCUMENT, PAYLOAD);

      const rotating = withKeys(entry('v2', KEY_V2), entry('v1', KEY_V1));
      expect(rotating.decryptField(ADDRESS, stored)).toEqual({ ok: true, value: SECRET });
      expect(rotating.verifyDocument(DOCUMENT, signed)).toEqual({ ok: true, payload: PAYLOAD });
      expect(rotating.encryptField(ADDRESS, SECRET).startsWith('v2:')).toBe(true);
      expect(rotating.signDocument(DOCUMENT, PAYLOAD).signature.kid).toBe('v2');

      const rotated = withKeys(entry('v2', KEY_V2));
      expect(rotated.decryptField(ADDRESS, stored)).toEqual({ ok: false, reason: 'unknown-key' });
      expect(rotated.verifyDocument(DOCUMENT, signed)).toEqual({ ok: false, reason: 'unknown-key' });
    });
  });

  describe('document signature', () => {
    it('verifies the document it signed', () => {
      expect(v1.verifyDocument(DOCUMENT, v1.signDocument(DOCUMENT, PAYLOAD))).toEqual({ ok: true, payload: PAYLOAD });
    });

    it.each([
      ['another object id (deleted and recreated)', { ...DOCUMENT, id: 'b6a1c3e2-0000-4000-8000-000000000002' }],
      ['another version (an old copy restored)', { ...DOCUMENT, version: 8 }],
      ['another key', { ...DOCUMENT, key: 'rules' }],
      ['another container', { ...DOCUMENT, container: 'other' }],
    ])('does not verify under %s', (_, address) => {
      expect(v1.verifyDocument(address, v1.signDocument(DOCUMENT, PAYLOAD))).toEqual({ ok: false, reason: 'mismatch' });
    });

    it('does not verify a changed payload', () => {
      const signed = v1.signDocument(DOCUMENT, PAYLOAD);
      const repointed = { ...signed, payload: { stores: { 'store-de': { set: 'us', account: 'acct_1Merchant' } } } };
      expect(v1.verifyDocument(DOCUMENT, repointed)).toEqual({ ok: false, reason: 'mismatch' });
    });

    it('verifies a payload whose keys come back in another order', () => {
      const signed = v1.signDocument(DOCUMENT, { b: 1, a: { d: [{ y: 1, x: 2 }], c: 3 } });
      const reordered = { signature: signed.signature, payload: { a: { c: 3, d: [{ x: 2, y: 1 }] }, b: 1 } };
      expect(v1.verifyDocument(DOCUMENT, reordered)).toEqual({ ok: true, payload: reordered.payload });
    });

    it.each([
      ['no signature', { payload: PAYLOAD }],
      ['a value that is not an object', 'routing'],
      ['null', null],
      ['a payload that is not an object', { payload: [1], signature: { kid: 'v1', mac: 'AAAA' } }],
      ['a mac that is not a string', { payload: PAYLOAD, signature: { kid: 'v1', mac: 12 } }],
      ['a kid that is not a string', { payload: PAYLOAD, signature: { kid: 1, mac: 'AAAA' } }],
    ])('calls %s unsigned, without throwing', (_, value) => {
      expect(v1.verifyDocument(DOCUMENT, value)).toEqual({ ok: false, reason: 'unsigned' });
    });

    it.each([
      ['shorter than 32 bytes', Buffer.alloc(16).toString('base64')],
      ['longer than 32 bytes', Buffer.alloc(48).toString('base64')],
      ['not base64', '!'.repeat(44)],
    ])('calls a mac %s a mismatch, without throwing', (_, mac) => {
      expect(v1.verifyDocument(DOCUMENT, { payload: PAYLOAD, signature: { kid: 'v1', mac } })).toEqual({
        ok: false,
        reason: 'mismatch',
      });
    });
  });

  describe('set ref', () => {
    it.each(['eu', 'a', 'eu-west-2', '0', 'a'.repeat(50)])('accepts %j', (ref) => {
      expect(v1.isValidSetRef(ref)).toBe(true);
    });

    it.each(['', 'eu#1', 'eu/1', 'EU', 'eu_1', '-eu', 'eu-', 'a'.repeat(51), 42, undefined])('refuses %j', (ref) => {
      expect(v1.isValidSetRef(ref)).toBe(false);
    });
  });

  describe('no secret leaves', () => {
    it('no result and no failure carries the plaintext or a key', () => {
      const stored = v1.encryptField(ADDRESS, SECRET);
      const outputs = [
        v1.decryptField({ ...ADDRESS, field: 'other' }, stored),
        v1.decryptField(ADDRESS, stored.slice(0, -4)),
        v1.decryptField(ADDRESS, 'garbage'),
        v1.verifyDocument(DOCUMENT, { payload: PAYLOAD }),
        v1.verifyDocument({ ...DOCUMENT, version: 1 }, v1.signDocument(DOCUMENT, PAYLOAD)),
      ].map((result) => `${JSON.stringify(result)} ${inspect(result)}`);
      for (const output of [...outputs, stored]) {
        expect(output).not.toContain(SECRET);
        expect(output).not.toContain(KEY_V1.toString('base64'));
        expect(output).not.toContain(derived(KEY_V1, 'stripe-connector/credentials/encryption').toString('base64'));
      }
    });
  });
});
