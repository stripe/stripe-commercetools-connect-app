import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { inspect } from 'util';

jest.mock('../../../src/libs/logger', () => ({
  log: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
}));
jest.mock('../../../src/services/commerce-tools/custom-object-client', () => ({
  getCustomObjectsInContainer: jest.fn(),
}));

type Crypto = typeof import('../../../src/services/credentials/credentials-crypto');
type Store = typeof import('../../../src/services/credentials/configuration-store');
type LogFn = jest.Mock<(message: string, meta?: unknown) => void>;

const STORE_PATH = '../../../src/services/credentials/configuration-store';
const CLIENT_PATH = '../../../src/services/commerce-tools/custom-object-client';
const LOGGER_PATH = '../../../src/libs/logger';
const CRYPTO_PATH = '../../../src/services/credentials/credentials-crypto';

// Fake master keys and fake Stripe secrets of real length, built at runtime so no literal looks like a key.
const KEY_V1 = Buffer.alloc(32, 1);
const KEY_V2 = Buffer.alloc(32, 2);
const entry = (kid: string, key: Buffer) => `${kid}:${key.toString('base64')}`;
const SK = ['sk', 'test', 'x'.repeat(99)].join('_');
const WHSEC = ['whsec', 'y'.repeat(32)].join('_');
const PK = ['pk', 'test', 'z'.repeat(99)].join('_');

const C = 'stripe-connector';
const TTL = 5_000;

type StoredObject = {
  id: string;
  version: number;
  container: string;
  key: string;
  value: unknown;
  createdAt: string;
  lastModifiedAt: string;
};
type Payload = Record<string, unknown>;

/** The crypto module as a deployment holding these master keys would load it: what writes the documents. */
const writer = (...keys: string[]): Crypto => {
  process.env.STRIPE_MULTI_ACCOUNT_ENABLED = 'true';
  process.env.STRIPE_CREDENTIALS_MASTER_KEY = keys.join(',');
  let loaded: Crypto | undefined;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    loaded = require(CRYPTO_PATH);
  });
  return loaded as Crypto;
};

const stored = (key: string, value: unknown, id: string, version: number): StoredObject => ({
  id,
  version,
  container: C,
  key,
  value,
  createdAt: '2026-11-20T00:00:00.000Z',
  lastModifiedAt: '2026-11-20T00:00:00.000Z',
});

const signed = (w: Crypto, key: string, payload: Payload, { id = `id-${key}`, version = 1 } = {}): StoredObject =>
  stored(key, w.signDocument({ container: C, key, id, version }, payload), id, version);

const secret = (w: Crypto, key: string, field: string, plaintext: string) =>
  w.encryptField({ container: C, key, field }, plaintext);

const setPayload = (w: Crypto, ref: string, overrides: Payload = {}): Payload => ({
  account: 'acct_1Platform',
  mode: 'platform',
  publishableKey: PK,
  secretKey: secret(w, `set-${ref}`, 'secretKey', SK),
  webhookSigningSecret: secret(w, `set-${ref}`, 'webhookSigningSecret', WHSEC),
  webhookEndpointId: 'we_1Endpoint',
  capabilities: { multiOperations: true },
  ...overrides,
});

// Routed to an account the platform set lists: routing never names a platform set's own account.
const ROUTING = { stores: { 'store-de': { set: 'eu', account: 'acct_1Connected' } } };
const NO_RULES = { stores: {}, countries: {} };
const LISTED = { connectedAccounts: ['acct_1Connected'] };

const valid = (w: Crypto): StoredObject[] => [
  signed(w, 'routing', ROUTING),
  signed(w, 'rules', NO_RULES),
  signed(w, 'set-eu', setPayload(w, 'eu', LISTED)),
];

/** `total: null` is a response that came back without a total. */
const page = (results: StoredObject[], total: number | null) => ({
  limit: 500,
  offset: 0,
  count: results.length,
  ...(total === null ? {} : { total }),
  results,
});

/** Replaces the documents with the same key, keeping the rest. */
const replacing = (objects: StoredObject[], ...replacements: StoredObject[]): StoredObject[] => [
  ...objects.filter((object) => !replacements.some((replacement) => replacement.key === object.key)),
  ...replacements,
];

describe('configuration-store', () => {
  const originalEnv = process.env;
  let now: number;
  let w: Crypto;
  let store: Store;
  let read: jest.Mock<(container: string) => Promise<unknown>>;
  let log: { error: LogFn; warn: LogFn; info: LogFn };

  /** A new process: the module re-required with these master keys, nothing cached and nothing alerted. */
  const start = (...keys: string[]) => {
    process.env.STRIPE_MULTI_ACCOUNT_ENABLED = 'true';
    process.env.STRIPE_CREDENTIALS_MASTER_KEY = (keys.length ? keys : [entry('v1', KEY_V1)]).join(',');
    jest.resetModules();
    /* eslint-disable @typescript-eslint/no-require-imports */
    store = require(STORE_PATH);
    read = require(CLIENT_PATH).getCustomObjectsInContainer;
    log = require(LOGGER_PATH).log;
    /* eslint-enable @typescript-eslint/no-require-imports */
  };

  /** Every later read returns this page; `total` defaults to the number of objects, `null` leaves it out. */
  const serve = (objects: StoredObject[], total: number | null = objects.length) =>
    read.mockResolvedValue(page(objects, total));

  /** Loads after the cache has expired. */
  const reload = () => {
    now += TTL;
    return store.loadConfiguration();
  };

  const errorWith = (meta: Payload) =>
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining('[STRIPE_CONFIG_INVALID]'),
      expect.objectContaining(meta),
    );

  beforeEach(() => {
    process.env = { ...originalEnv };
    now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    w = writer(entry('v1', KEY_V1));
    start();
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
  });

  describe('a valid configuration', () => {
    it('routes the store to its set, with the secrets decrypted behind functions', async () => {
      serve(valid(w));
      const snapshot = await store.loadConfiguration();

      expect(read).toHaveBeenCalledWith('stripe-connector');
      expect(snapshot.refuseAll).toBeUndefined();
      expect(snapshot.stores.get('store-de')).toEqual({ status: 'routed', setRef: 'eu', account: 'acct_1Connected' });
      const set = snapshot.sets.get('eu');
      expect(set).toMatchObject({
        ref: 'eu',
        account: 'acct_1Platform',
        mode: 'platform',
        publishableKey: PK,
        webhookEndpointId: 'we_1Endpoint',
        capabilities: { multiOperations: true },
      });
      expect(set?.secretKey()).toBe(SK);
      expect(set?.webhookSigningSecret?.()).toBe(WHSEC);
      expect(snapshot.rules).toEqual({ stores: {}, countries: {} });
      expect(log.error).not.toHaveBeenCalled();
      expect(log.warn).not.toHaveBeenCalled();
    });

    it('routes a store to a standalone set whose account is the entry account', async () => {
      serve([
        signed(w, 'routing', { stores: { 'store-mx': { set: 'mx', account: 'acct_1Merchant' } } }),
        signed(w, 'rules', NO_RULES),
        signed(w, 'set-mx', setPayload(w, 'mx', { mode: 'standalone', account: 'acct_1Merchant' })),
      ]);
      const snapshot = await store.loadConfiguration();
      expect(snapshot.stores.get('store-mx')).toEqual({ status: 'routed', setRef: 'mx', account: 'acct_1Merchant' });
    });

    it('reads a set with no optional fields', async () => {
      const payload = setPayload(w, 'eu');
      delete payload.webhookSigningSecret;
      delete payload.webhookEndpointId;
      delete payload.capabilities;
      serve(replacing(valid(w), signed(w, 'set-eu', payload)));
      const set = (await store.loadConfiguration()).sets.get('eu');
      expect(set?.webhookSigningSecret).toBeUndefined();
      expect(set?.webhookEndpointId).toBeUndefined();
      expect(set?.capabilities).toEqual({ multiOperations: false });
      expect(log.warn).not.toHaveBeenCalled();
    });
  });

  describe('the ADR-029 spike cases: rejected, last valid version kept, else the stores refused', () => {
    // Each builds the container after the bad change. The first state is valid(w), every document at version 1.
    const flip = (ciphertext: string) => {
      const parts = ciphertext.split(':');
      const bytes = Buffer.from(parts[2], 'base64');
      bytes[0] ^= 1;
      parts[2] = bytes.toString('base64');
      return parts.join(':');
    };
    const cases: [string, (w: Crypto) => StoredObject[], string, string][] = [
      [
        'tampered ciphertext',
        (w) =>
          replacing(
            valid(w),
            signed(w, 'set-eu', setPayload(w, 'eu', { secretKey: flip(secret(w, 'set-eu', 'secretKey', SK)) }), {
              version: 2,
            }),
          ),
        'set-eu',
        'secretKey-unauthenticated',
      ],
      [
        'ciphertext moved from another set, re-signed',
        (w) =>
          replacing(
            valid(w),
            signed(w, 'set-eu', setPayload(w, 'eu', { secretKey: secret(w, 'set-us', 'secretKey', SK) }), {
              version: 2,
            }),
          ),
        'set-eu',
        'secretKey-unauthenticated',
      ],
      [
        'ciphertext moved from another field, re-signed',
        (w) =>
          replacing(
            valid(w),
            signed(w, 'set-eu', setPayload(w, 'eu', { secretKey: secret(w, 'set-eu', 'webhookSigningSecret', SK) }), {
              version: 2,
            }),
          ),
        'set-eu',
        'secretKey-unauthenticated',
      ],
      [
        'a wrong master key under the same kid',
        (w) =>
          replacing(
            valid(w),
            signed(
              w,
              'set-eu',
              setPayload(w, 'eu', {
                secretKey: secret(writer(entry('v1', Buffer.alloc(32, 9))), 'set-eu', 'secretKey', SK),
              }),
              { version: 2 },
            ),
          ),
        'set-eu',
        'secretKey-unauthenticated',
      ],
      [
        'routing repointed by hand, not re-signed',
        (w) => {
          const original = signed(w, 'routing', ROUTING);
          const value = original.value as { signature: unknown };
          const repointed = {
            signature: value.signature,
            payload: { stores: { 'store-de': { set: 'us', account: 'acct_1Platform' } } },
          };
          return replacing(valid(w), stored('routing', repointed, original.id, 2));
        },
        'routing',
        'mismatch',
      ],
      [
        'an old valid copy restored (replayed)',
        (w) => replacing(valid(w), stored('routing', signed(w, 'routing', ROUTING).value, 'id-routing', 2)),
        'routing',
        'mismatch',
      ],
      [
        'deleted and recreated with the version aligned',
        (w) => replacing(valid(w), stored('routing', signed(w, 'routing', ROUTING).value, 'id-routing-recreated', 1)),
        'routing',
        'mismatch',
      ],
      [
        'an unsigned routing document',
        (w) => replacing(valid(w), stored('routing', ROUTING, 'id-routing', 2)),
        'routing',
        'unsigned',
      ],
    ];

    it.each(cases)('%s: the last valid version is kept and one alert is logged', async (_, bad, key, reason) => {
      serve(valid(w));
      const before = await store.loadConfiguration();
      serve(bad(w));
      const after = await reload();

      expect(after.refuseAll).toBeUndefined();
      expect(after.stores.get('store-de')).toEqual(before.stores.get('store-de'));
      expect(after.sets.get('eu')?.secretKey()).toBe(SK);
      expect(log.error).toHaveBeenCalledTimes(1);
      errorWith({ container: C, key, reason, keptLastValid: true });
    });

    it.each(cases)('%s: with no valid version, the affected stores are refused', async (_, bad, key, reason) => {
      serve(bad(w));
      const snapshot = await store.loadConfiguration();

      errorWith({ key, reason, keptLastValid: false });
      if (key === 'routing') {
        expect(snapshot.refuseAll).toBe('no valid routing document');
        expect(snapshot.stores.size).toBe(0);
      } else {
        expect(snapshot.refuseAll).toBeUndefined();
        expect(snapshot.stores.get('store-de')).toEqual({ status: 'refused', reason: 'set-unavailable' });
      }
    });

    it('rotation: read with [v2, v1], refused with [v2] alone', async () => {
      start(entry('v2', KEY_V2), entry('v1', KEY_V1));
      serve(valid(w));
      expect((await store.loadConfiguration()).stores.get('store-de')).toMatchObject({ status: 'routed' });
      expect(log.error).not.toHaveBeenCalled();

      start(entry('v2', KEY_V2));
      serve(valid(w));
      const snapshot = await store.loadConfiguration();
      expect(snapshot.refuseAll).toBe('no valid routing document');
      errorWith({ key: 'routing', reason: 'unknown-key' });
      errorWith({ key: 'set-eu', reason: 'unknown-key' });
    });
  });

  describe('never single-account', () => {
    it('routing missing at the first read refuses every store', async () => {
      serve([signed(w, 'rules', NO_RULES), signed(w, 'set-eu', setPayload(w, 'eu'))]);
      const snapshot = await store.loadConfiguration();
      expect(snapshot.refuseAll).toBe('no valid routing document');
      errorWith({ key: 'routing', reason: 'missing', keptLastValid: false });
    });

    it('routing deleted after a valid read keeps the last valid version', async () => {
      serve(valid(w));
      await store.loadConfiguration();
      serve(valid(w).filter((object) => object.key !== 'routing'));
      const snapshot = await reload();
      expect(snapshot.refuseAll).toBeUndefined();
      expect(snapshot.stores.get('store-de')).toMatchObject({ status: 'routed' });
      errorWith({ key: 'routing', reason: 'missing', keptLastValid: true });
    });

    it('a container read that fails at the first read refuses every store', async () => {
      read.mockRejectedValue(new Error('403 insufficient scope'));
      const snapshot = await store.loadConfiguration();
      expect(snapshot.refuseAll).toBe('the configuration could not be read (read-failed)');
      expect(snapshot.stores.size).toBe(0);
      errorWith({ reason: 'read-failed', keptLastValid: false });
    });

    it('a container read that fails later keeps the whole last snapshot', async () => {
      serve(valid(w));
      const before = await store.loadConfiguration();
      read.mockRejectedValue(new Error('503'));
      expect(await reload()).toBe(before);
      errorWith({ reason: 'read-failed', keptLastValid: true });
    });

    it('a rules document missing at the first read refuses every store', async () => {
      serve(valid(w).filter((object) => object.key !== 'rules'));
      const snapshot = await store.loadConfiguration();
      expect(snapshot.refuseAll).toBe('no valid rules document');
      errorWith({ key: 'rules', reason: 'missing', keptLastValid: false });
    });
  });

  describe('a truncated read is a failed read, never absence', () => {
    it('keeps the last snapshot when the total exceeds the results, and names the two counts', async () => {
      serve(valid(w));
      const before = await store.loadConfiguration();
      serve(valid(w).slice(0, 1), 600);
      expect(await reload()).toBe(before);
      expect(log.error).toHaveBeenCalledTimes(1);
      errorWith({ reason: 'truncated', keptLastValid: true, details: { total: 600, returned: 1 } });
    });

    it('keeps the last snapshot when the total is missing', async () => {
      serve(valid(w));
      const before = await store.loadConfiguration();
      serve(valid(w), null);
      expect(await reload()).toBe(before);
      errorWith({ reason: 'truncated', details: { total: null, returned: 3 } });
    });

    it('refuses every store at the first read', async () => {
      serve(valid(w), 900);
      const snapshot = await store.loadConfiguration();
      expect(snapshot.refuseAll).toBe('the configuration could not be read (truncated)');
      errorWith({ reason: 'truncated', keptLastValid: false });
    });

    it('never reads the documents a truncated page left out as missing', async () => {
      serve(valid(w));
      await store.loadConfiguration();
      serve([], 3);
      await reload();
      serve(valid(w));
      const snapshot = await reload();
      expect(snapshot.stores.get('store-de')).toMatchObject({ status: 'routed' });
      expect(log.error).toHaveBeenCalledTimes(1);
      expect(log.error).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ reason: 'missing' }));
    });
  });

  describe('no document throws the refresh', () => {
    const withSignature = (signature: unknown) => {
      const original = signed(w, 'routing', ROUTING, { version: 2 });
      return stored('routing', { payload: ROUTING, signature }, original.id, 2);
    };

    it.each([
      [
        'a mac shorter than 32 bytes',
        () => withSignature({ kid: 'v1', mac: Buffer.alloc(16).toString('base64') }),
        'mismatch',
      ],
      ['a mac that is not a string', () => withSignature({ kid: 'v1', mac: 7 }), 'unsigned'],
      ['a value that is not an object', () => stored('routing', 'routing', 'id-routing', 2), 'unsigned'],
      [
        'a payload that cannot be serialized',
        () =>
          stored(
            'routing',
            {
              payload: { stores: {}, n: BigInt(1) },
              signature: { kid: 'v1', mac: Buffer.alloc(32).toString('base64') },
            },
            'id-routing',
            2,
          ),
        'invalid',
      ],
    ])('%s rejects that document and the refresh still answers', async (_, bad, reason) => {
      serve(valid(w));
      await store.loadConfiguration();
      serve(replacing(valid(w), bad()));
      const snapshot = await reload();
      expect(snapshot.stores.get('store-de')).toMatchObject({ status: 'routed' });
      errorWith({ key: 'routing', reason, keptLastValid: true });
    });
  });

  describe('the rules document has two namespaces', () => {
    it('a store key equal to a country code stays a store rule', async () => {
      serve(replacing(valid(w), signed(w, 'rules', { stores: { DE: { captureMethod: 'manual' } } })));
      const { rules } = await store.loadConfiguration();
      expect(rules.stores).toEqual({ DE: { captureMethod: 'manual' } });
      expect(rules.countries).toEqual({});
    });

    it('reads country rules apart from store rules', async () => {
      serve(
        replacing(
          valid(w),
          signed(w, 'rules', {
            stores: { 'store-de': { flowType: 'deferred' } },
            countries: { DE: { euBankTransferCountry: 'de' } },
          }),
        ),
      );
      const { rules } = await store.loadConfiguration();
      expect(rules).toEqual({
        stores: { 'store-de': { flowType: 'deferred' } },
        countries: { DE: { euBankTransferCountry: 'DE' } },
      });
    });

    it('a missing map reads as empty', async () => {
      serve(replacing(valid(w), signed(w, 'rules', { countries: { MX: { captureMethod: 'manual' } } })));
      const { rules, refuseAll } = await store.loadConfiguration();
      expect(refuseAll).toBeUndefined();
      expect(rules).toEqual({ stores: {}, countries: { MX: { captureMethod: 'manual' } } });
    });

    it.each([
      ['a stores map that is not an object', { stores: [] }],
      ['a countries map that is null', { countries: null }],
      ['a rule that is not an object', { stores: { 'store-de': 'manual' } }],
    ])('%s rejects the document', async (_, payload) => {
      serve(replacing(valid(w), signed(w, 'rules', payload)));
      const snapshot = await store.loadConfiguration();
      expect(snapshot.refuseAll).toBe('no valid rules document');
      errorWith({ key: 'rules', reason: 'structure', keptLastValid: false });
    });

    it('drops an invalid rule field and reports it through log.warn', async () => {
      serve(
        replacing(
          valid(w),
          signed(w, 'rules', { stores: { 'store-de': { captureMethod: 'Manual', flowType: 'deferred' } } }),
        ),
      );
      const { rules } = await store.loadConfiguration();
      expect(rules.stores).toEqual({ 'store-de': { flowType: 'deferred' } });
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringMatching(
          /^\[STRIPE_CONFIG_INVALID\] stripe-connector\/rules\.stores\["store-de"\]\.captureMethod .*The rest of the document is used\.$/,
        ),
      );
      expect(log.error).not.toHaveBeenCalled();
    });

    it('reports and ignores an unknown top-level field', async () => {
      serve(replacing(valid(w), signed(w, 'rules', { ...NO_RULES, default: {} })));
      const snapshot = await store.loadConfiguration();
      expect(snapshot.refuseAll).toBeUndefined();
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining("stripe-connector/rules has unknown field 'default'"),
        expect.anything(),
      );
    });
  });

  describe('set fields: the required ones reject the document, the optional ones degrade', () => {
    const withSet = (overrides: Payload) =>
      replacing(valid(w), signed(w, 'set-eu', setPayload(w, 'eu', { ...LISTED, ...overrides })));

    it('multiOperations that is not a boolean reads as false and is reported', async () => {
      serve(withSet({ capabilities: { multiOperations: 'yes' } }));
      const set = (await store.loadConfiguration()).sets.get('eu');
      expect(set?.capabilities).toEqual({ multiOperations: false });
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining('set-eu.capabilities.multiOperations'),
        expect.anything(),
      );
    });

    it('an undecryptable webhook signing secret reads as none, is reported, and the set still routes', async () => {
      serve(withSet({ webhookSigningSecret: secret(w, 'set-us', 'webhookSigningSecret', WHSEC) }));
      const snapshot = await store.loadConfiguration();
      expect(snapshot.sets.get('eu')?.webhookSigningSecret).toBeUndefined();
      expect(snapshot.stores.get('store-de')).toMatchObject({ status: 'routed' });
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining('[STRIPE_CONFIG_INVALID] stripe-connector/set-eu.webhookSigningSecret'),
        expect.objectContaining({ key: 'set-eu', field: 'webhookSigningSecret', reason: 'unauthenticated' }),
      );
    });

    it('a webhook signing secret that decrypts to something else reads as none', async () => {
      serve(withSet({ webhookSigningSecret: secret(w, 'set-eu', 'webhookSigningSecret', 'not-a-secret') }));
      expect((await store.loadConfiguration()).sets.get('eu')?.webhookSigningSecret).toBeUndefined();
      expect(log.warn).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ reason: 'format' }));
    });

    it('an invalid webhook endpoint id reads as none', async () => {
      serve(withSet({ webhookEndpointId: 'endpoint' }));
      expect((await store.loadConfiguration()).sets.get('eu')?.webhookEndpointId).toBeUndefined();
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('set-eu.webhookEndpointId'), expect.anything());
    });

    it('capabilities that are not an object read as no capabilities', async () => {
      serve(withSet({ capabilities: 'all' }));
      expect((await store.loadConfiguration()).sets.get('eu')?.capabilities).toEqual({ multiOperations: false });
      expect(log.warn).toHaveBeenCalled();
    });

    it('an unknown top-level field is reported and ignored', async () => {
      serve(withSet({ nickname: 'Europe' }));
      expect((await store.loadConfiguration()).sets.get('eu')).toBeDefined();
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining("stripe-connector/set-eu has unknown field 'nickname'"),
        expect.anything(),
      );
    });

    it.each([
      ['an account that is not acct_', { account: 'merchant' }, 'invalid-account'],
      ['a mode that is not platform or standalone', { mode: 'connected' }, 'invalid-mode'],
      ['a publishable key that is not pk_', { publishableKey: SK }, 'invalid-publishableKey'],
      ['a secret key that does not decrypt', { secretKey: 'v1:garbage' }, 'secretKey-malformed'],
      ['a secret key that decrypts to something else', { secretKey: 'placeholder' }, 'secretKey-format'],
    ])('%s rejects the set', async (_, overrides, reason) => {
      const fields =
        overrides.secretKey === 'placeholder'
          ? { secretKey: secret(w, 'set-eu', 'secretKey', PK) }
          : (overrides as Payload);
      serve(withSet(fields));
      const snapshot = await store.loadConfiguration();
      expect(snapshot.sets.has('eu')).toBe(false);
      expect(snapshot.stores.get('store-de')).toEqual({ status: 'refused', reason: 'set-unavailable' });
      errorWith({ key: 'set-eu', reason, keptLastValid: false });
    });

    it('a set document whose ref is outside the charset is refused, never read', async () => {
      serve([...valid(w), signed(w, 'set-EU', setPayload(w, 'EU'))]);
      const snapshot = await store.loadConfiguration();
      expect(snapshot.sets.has('EU')).toBe(false);
      errorWith({ key: 'set-EU', reason: 'invalid-ref' });
    });
  });

  describe('routing entries that cannot be honoured are refused, never dropped', () => {
    it.each([
      ['a ref outside the charset', { set: 'EU', account: 'acct_1Platform' }, 'invalid-set-ref'],
      ['an account that is not acct_', { set: 'eu', account: 'platform' }, 'invalid-account'],
      ['a set that does not exist', { set: 'us', account: 'acct_1Platform' }, 'set-unavailable'],
      ['a standalone set whose account differs', { set: 'mx', account: 'acct_1Other' }, 'account-mismatch'],
      ['an entry with no set', { account: 'acct_1Platform' }, 'invalid-set-ref'],
    ])('%s', async (_, entryValue, reason) => {
      serve([
        signed(w, 'routing', {
          stores: { 'store-de': { set: 'eu', account: 'acct_1Connected' }, 'store-x': entryValue },
        }),
        signed(w, 'rules', NO_RULES),
        signed(w, 'set-eu', setPayload(w, 'eu', LISTED)),
        signed(w, 'set-mx', setPayload(w, 'mx', { mode: 'standalone', account: 'acct_1Merchant' })),
      ]);
      const snapshot = await store.loadConfiguration();
      expect(snapshot.stores.get('store-x')).toEqual({ status: 'refused', reason });
      expect(snapshot.stores.get('store-de')).toMatchObject({ status: 'routed' });
      errorWith({ key: 'routing', store: 'store-x', reason });
    });

    it.each([
      ['stores that is not an object', { stores: 'all' }],
      ['an entry that is not an object', { stores: { 'store-de': 'eu' } }],
      ['no stores', {}],
    ])('routing with %s is rejected', async (_, payload) => {
      serve(replacing(valid(w), signed(w, 'routing', payload)));
      expect((await store.loadConfiguration()).refuseAll).toBe('no valid routing document');
      errorWith({ key: 'routing', reason: 'structure' });
    });

    it('reports and ignores an unknown top-level routing field', async () => {
      serve(replacing(valid(w), signed(w, 'routing', { ...ROUTING, defaultAccount: 'acct_1Platform' })));
      expect((await store.loadConfiguration()).stores.get('store-de')).toMatchObject({ status: 'routed' });
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining("has unknown field 'defaultAccount'"),
        expect.anything(),
      );
    });

    it('keeps a set that was valid before and is now missing, and still routes to it', async () => {
      serve(valid(w));
      await store.loadConfiguration();
      serve(valid(w).filter((object) => object.key !== 'set-eu'));
      const snapshot = await reload();
      expect(snapshot.stores.get('store-de')).toMatchObject({ status: 'routed' });
      errorWith({ key: 'set-eu', reason: 'missing', keptLastValid: true });
    });
  });

  describe('cache and alerts', () => {
    it('reads once within 5 s and once more after', async () => {
      serve(valid(w));
      await store.loadConfiguration();
      now += TTL - 1;
      await store.loadConfiguration();
      expect(read).toHaveBeenCalledTimes(1);
      now += 1;
      await store.loadConfiguration();
      expect(read).toHaveBeenCalledTimes(2);
    });

    it('concurrent calls share one read', async () => {
      serve(valid(w));
      const [first, second] = await Promise.all([store.loadConfiguration(), store.loadConfiguration()]);
      expect(first).toBe(second);
      expect(read).toHaveBeenCalledTimes(1);
    });

    it('a failed read is retried after the TTL, not on every call', async () => {
      read.mockRejectedValue(new Error('503'));
      await store.loadConfiguration();
      await store.loadConfiguration();
      expect(read).toHaveBeenCalledTimes(1);
    });

    it('an unchanged invalid document alerts once over several refreshes', async () => {
      serve(valid(w));
      await store.loadConfiguration();
      serve(replacing(valid(w), stored('routing', ROUTING, 'id-routing', 2)));
      await reload();
      await reload();
      await reload();
      expect(log.error).toHaveBeenCalledTimes(1);
    });

    it('a document valid again logs once at info, and a later failure alerts again', async () => {
      serve(valid(w));
      await store.loadConfiguration();
      serve(replacing(valid(w), stored('routing', ROUTING, 'id-routing', 2)));
      await reload();
      serve(replacing(valid(w), signed(w, 'routing', ROUTING, { version: 3 })));
      await reload();
      await reload();
      expect(log.info).toHaveBeenCalledTimes(1);
      expect(log.info).toHaveBeenCalledWith(expect.stringContaining('stripe-connector/routing'), expect.anything());
      serve(replacing(valid(w), stored('routing', ROUTING, 'id-routing', 4)));
      await reload();
      expect(log.error).toHaveBeenCalledTimes(2);
    });

    it('three failed reads in a row log one error, and the next successful read logs once at info', async () => {
      serve(valid(w));
      await store.loadConfiguration();
      read.mockRejectedValue(new Error('503'));
      await reload();
      serve(valid(w), 900);
      await reload();
      read.mockRejectedValue(new Error('503'));
      await reload();
      expect(log.error).toHaveBeenCalledTimes(1);
      serve(valid(w));
      await reload();
      await reload();
      expect(log.info).toHaveBeenCalledTimes(1);
    });

    it('a refused routing entry alerts once over several refreshes', async () => {
      serve(
        replacing(valid(w), signed(w, 'routing', { stores: { 'store-x': { set: 'us', account: 'acct_1Platform' } } })),
      );
      await store.loadConfiguration();
      await reload();
      await reload();
      expect(log.error.mock.calls.filter(([, meta]) => (meta as Payload).store === 'store-x')).toHaveLength(1);
    });

    it('a refused store routable again logs once at info, and a later refusal alerts again', async () => {
      const routing = (account: string, version: number) =>
        signed(w, 'routing', { stores: { 'store-x': { set: 'eu', account } } }, { version });
      const storeX = (calls: LogFn['mock']['calls']) =>
        calls.filter(([, meta]) => (meta as Payload).store === 'store-x');
      serve(replacing(valid(w), routing('platform', 1)));
      await store.loadConfiguration();
      serve(replacing(valid(w), routing('acct_1Connected', 2)));
      expect((await reload()).stores.get('store-x')).toMatchObject({ status: 'routed' });
      await reload();
      expect(storeX(log.info.mock.calls)).toEqual([
        [
          "[STRIPE_CONFIG_RECOVERED] stripe-connector/routing store 'store-x' is routable again.",
          { container: C, key: 'routing', store: 'store-x' },
        ],
      ]);
      expect(log.info).toHaveBeenCalledTimes(1);
      serve(replacing(valid(w), routing('platform', 3)));
      await reload();
      expect(storeX(log.error.mock.calls)).toHaveLength(2);
    });

    it('a store routed from the first read logs nothing at info', async () => {
      serve(valid(w));
      await store.loadConfiguration();
      await reload();
      expect(log.info).not.toHaveBeenCalled();
    });

    it('a new process alerts again for a failure the previous one already alerted', async () => {
      // A persistent failure stays visible after a restart: one alert per episode and per process start.
      read.mockRejectedValue(new Error('503'));
      await store.loadConfiguration();
      expect(log.error).toHaveBeenCalledTimes(1);
      start();
      read.mockRejectedValue(new Error('503'));
      await store.loadConfiguration();
      expect(log.error).toHaveBeenCalledTimes(1);
    });
  });

  // Without a valid rules version the snapshot's rules are an empty map by substitution, not the merchant's choice:
  // the flag tells a purchase apart from one whose rules simply match nothing.
  describe('whether the rules document is in force', () => {
    const brokenRules = (version: number) => signed(w, 'rules', { stores: 'not-a-map' }, { version });

    it('a valid rules document is in force', async () => {
      serve(valid(w));
      expect(await store.loadConfiguration()).toHaveProperty('rulesInForce', true);
    });

    it('a rules document missing at the first read is not', async () => {
      serve(valid(w).filter((object) => object.key !== 'rules'));
      expect(await store.loadConfiguration()).toHaveProperty('rulesInForce', false);
    });

    it('a rules document rejected at the first read is not', async () => {
      serve(replacing(valid(w), brokenRules(1)));
      expect(await store.loadConfiguration()).toHaveProperty('rulesInForce', false);
    });

    it('a rules document rejected after a valid one is: the last valid version is used', async () => {
      serve(valid(w));
      await store.loadConfiguration();
      serve(replacing(valid(w), brokenRules(2)));
      expect(await reload()).toHaveProperty('rulesInForce', true);
    });

    it('a failed read with no snapshot yet is not', async () => {
      read.mockRejectedValue(new Error('403 insufficient scope'));
      expect(await store.loadConfiguration()).toHaveProperty('rulesInForce', false);
    });

    it('a failed read after a snapshot with rules in force keeps it', async () => {
      serve(valid(w));
      await store.loadConfiguration();
      read.mockRejectedValue(new Error('503'));
      expect(await reload()).toHaveProperty('rulesInForce', true);
    });
  });

  describe('the routing option for stores with no routing entry', () => {
    const withRouting = (payload: Payload, version = 1) =>
      replacing(valid(w), signed(w, 'routing', payload, { version }));

    it('absent reads as off', async () => {
      serve(valid(w));
      expect((await store.loadConfiguration()).defaultAccountForUnmappedStores).toBe(false);
    });

    it.each([[true], [false]])('%p is read as given', async (value) => {
      serve(withRouting({ ...ROUTING, defaultAccountForUnmappedStores: value }));
      const snapshot = await store.loadConfiguration();
      expect(snapshot.defaultAccountForUnmappedStores).toBe(value);
      expect(log.warn).not.toHaveBeenCalled();
    });

    it('a value that is not a boolean is reported and read as off; the rest of the document is used', async () => {
      serve(withRouting({ ...ROUTING, defaultAccountForUnmappedStores: 'yes' }));
      const snapshot = await store.loadConfiguration();
      expect(snapshot.defaultAccountForUnmappedStores).toBe(false);
      expect(snapshot.stores.get('store-de')).toMatchObject({ status: 'routed' });
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining('stripe-connector/routing.defaultAccountForUnmappedStores'),
        expect.objectContaining({ field: 'defaultAccountForUnmappedStores', reason: 'format' }),
      );
      expect(log.warn).not.toHaveBeenCalledWith(expect.stringContaining('unknown field'), expect.anything());
    });

    it("follows the routing document's last valid version", async () => {
      serve(withRouting({ ...ROUTING, defaultAccountForUnmappedStores: true }));
      await store.loadConfiguration();
      serve(
        replacing(valid(w), stored('routing', { ...ROUTING, defaultAccountForUnmappedStores: false }, 'id-routing', 2)),
      );
      expect((await reload()).defaultAccountForUnmappedStores).toBe(true);
    });

    it('reads as off when no routing has ever been valid', async () => {
      serve(valid(w).filter((object) => object.key !== 'routing'));
      expect((await store.loadConfiguration()).defaultAccountForUnmappedStores).toBe(false);
    });
  });

  describe('a platform set lists its connected accounts', () => {
    const withSet = (ref: string, overrides: Payload, version = 1) =>
      signed(w, `set-${ref}`, setPayload(w, ref, overrides), { version });

    it('absent reads as none', async () => {
      serve(replacing(valid(w), withSet('eu', {})));
      expect((await store.loadConfiguration()).sets.get('eu')?.connectedAccounts).toEqual([]);
      expect(log.warn).not.toHaveBeenCalled();
    });

    it('a valid list is read, duplicates collapsed', async () => {
      serve(replacing(valid(w), withSet('eu', { connectedAccounts: ['acct_1A', 'acct_1B', 'acct_1A'] })));
      expect((await store.loadConfiguration()).sets.get('eu')?.connectedAccounts).toEqual(['acct_1A', 'acct_1B']);
      expect(log.warn).not.toHaveBeenCalled();
    });

    it.each([
      ['a value that is not a list', 'acct_1A'],
      ['an entry that is not acct_', ['acct_1A', 'merchant']],
      ['an entry that is not a string', ['acct_1A', 7]],
    ])('%s rejects the set', async (_, list) => {
      serve(replacing(valid(w), withSet('eu', { connectedAccounts: list })));
      const snapshot = await store.loadConfiguration();
      expect(snapshot.sets.has('eu')).toBe(false);
      errorWith({ key: 'set-eu', reason: 'invalid-connectedAccounts', keptLastValid: false });
    });

    it('a damaged list written later keeps the previous list in force', async () => {
      serve(replacing(valid(w), withSet('eu', { connectedAccounts: ['acct_1A'] })));
      await store.loadConfiguration();
      serve(replacing(valid(w), withSet('eu', { connectedAccounts: ['acct_1A', 'merchant'] }, 2)));
      expect((await reload()).sets.get('eu')?.connectedAccounts).toEqual(['acct_1A']);
      errorWith({ key: 'set-eu', reason: 'invalid-connectedAccounts', keptLastValid: true });
    });

    it('on a standalone set it is reported and read as none; the set still routes', async () => {
      serve([
        signed(w, 'routing', { stores: { 'store-mx': { set: 'mx', account: 'acct_1Merchant' } } }),
        signed(w, 'rules', NO_RULES),
        withSet('mx', { mode: 'standalone', account: 'acct_1Merchant', connectedAccounts: ['acct_1Other'] }),
      ]);
      const snapshot = await store.loadConfiguration();
      expect(snapshot.sets.get('mx')?.connectedAccounts).toEqual([]);
      expect(snapshot.stores.get('store-mx')).toMatchObject({ status: 'routed' });
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining('stripe-connector/set-mx.connectedAccounts'),
        expect.objectContaining({ field: 'connectedAccounts', reason: 'standalone-set' }),
      );
    });
  });

  describe('routing under a platform set may name only a listed account', () => {
    const configuration = (account: string) => [
      signed(w, 'routing', { stores: { 'store-x': { set: 'eu', account } } }),
      signed(w, 'rules', NO_RULES),
      signed(w, 'set-eu', setPayload(w, 'eu', { connectedAccounts: ['acct_1Connected'] })),
    ];

    it('a listed account is routed', async () => {
      serve(configuration('acct_1Connected'));
      expect((await store.loadConfiguration()).stores.get('store-x')).toEqual({
        status: 'routed',
        setRef: 'eu',
        account: 'acct_1Connected',
      });
    });

    it("the platform's own account is refused as platform-own-account-not-routable, and alerted", async () => {
      // The set's only webhook endpoint is a connect endpoint, which never receives the platform's own events.
      serve(configuration('acct_1Platform'));
      expect((await store.loadConfiguration()).stores.get('store-x')).toEqual({
        status: 'refused',
        reason: 'platform-own-account-not-routable',
      });
      errorWith({ key: 'routing', store: 'store-x', reason: 'platform-own-account-not-routable' });
    });

    it('an unlisted account is refused as account-not-in-set, and alerted', async () => {
      serve(configuration('acct_1Unlisted'));
      expect((await store.loadConfiguration()).stores.get('store-x')).toEqual({
        status: 'refused',
        reason: 'account-not-in-set',
      });
      errorWith({ key: 'routing', store: 'store-x', reason: 'account-not-in-set' });
    });
  });

  describe('an account belongs to exactly one set', () => {
    // eu lists mx's own account (a standalone set) and us's own account (another platform set).
    const configuration = (stores: Payload) => [
      signed(w, 'routing', { stores }),
      signed(w, 'rules', NO_RULES),
      signed(
        w,
        'set-eu',
        setPayload(w, 'eu', { connectedAccounts: ['acct_1Connected', 'acct_1Merchant', 'acct_1PlatformUs'] }),
      ),
      signed(w, 'set-mx', setPayload(w, 'mx', { mode: 'standalone', account: 'acct_1Merchant' })),
      signed(w, 'set-us', setPayload(w, 'us', { account: 'acct_1PlatformUs' })),
    ];

    it.each([
      ["a standalone set's own account", 'acct_1Merchant'],
      ["another platform set's own account", 'acct_1PlatformUs'],
    ])(
      'a platform-set entry naming %s, even listed, is refused as account-owned-by-set, and alerted',
      async (_, account) => {
        serve(configuration({ 'store-x': { set: 'eu', account } }));
        expect((await store.loadConfiguration()).stores.get('store-x')).toEqual({
          status: 'refused',
          reason: 'account-owned-by-set',
        });
        errorWith({ key: 'routing', store: 'store-x', reason: 'account-owned-by-set' });
      },
    );

    it('a standalone set still routes its own account, and a listed account no set owns is routed', async () => {
      serve(
        configuration({
          'store-mx': { set: 'mx', account: 'acct_1Merchant' },
          'store-de': { set: 'eu', account: 'acct_1Connected' },
        }),
      );
      const snapshot = await store.loadConfiguration();
      expect(snapshot.stores.get('store-mx')).toEqual({ status: 'routed', setRef: 'mx', account: 'acct_1Merchant' });
      expect(snapshot.stores.get('store-de')).toEqual({ status: 'routed', setRef: 'eu', account: 'acct_1Connected' });
      expect(log.error).not.toHaveBeenCalled();
    });

    it('a platform set routing its own account, listed by another set, is refused as platform-own-account-not-routable', async () => {
      serve(configuration({ 'store-us': { set: 'us', account: 'acct_1PlatformUs' } }));
      expect((await store.loadConfiguration()).stores.get('store-us')).toEqual({
        status: 'refused',
        reason: 'platform-own-account-not-routable',
      });
      errorWith({ key: 'routing', store: 'store-us', reason: 'platform-own-account-not-routable' });
    });

    it('a platform set listing its own account counts once, as owner; another set listing it is refused', async () => {
      serve([
        signed(w, 'routing', {
          stores: {
            'store-eu': { set: 'eu', account: 'acct_1Platform' },
            'store-us': { set: 'us', account: 'acct_1Platform' },
          },
        }),
        signed(w, 'rules', NO_RULES),
        signed(w, 'set-eu', setPayload(w, 'eu', { connectedAccounts: ['acct_1Platform'] })),
        signed(
          w,
          'set-us',
          setPayload(w, 'us', { account: 'acct_1PlatformUs', connectedAccounts: ['acct_1Platform'] }),
        ),
      ]);
      const snapshot = await store.loadConfiguration();
      expect(snapshot.stores.get('store-us')).toEqual({ status: 'refused', reason: 'account-owned-by-set' });
      expect(snapshot.stores.get('store-eu')).toEqual({
        status: 'refused',
        reason: 'platform-own-account-not-routable',
      });
    });

    it("an account two sets own, routed as one platform set's own account, reads account-in-several-sets first", async () => {
      serve([
        signed(w, 'routing', { stores: { 'store-eu': { set: 'eu', account: 'acct_1Platform' } } }),
        signed(w, 'rules', NO_RULES),
        signed(w, 'set-eu', setPayload(w, 'eu')),
        signed(w, 'set-mx', setPayload(w, 'mx', { mode: 'standalone', account: 'acct_1Platform' })),
      ]);
      expect((await store.loadConfiguration()).stores.get('store-eu')).toEqual({
        status: 'refused',
        reason: 'account-in-several-sets',
      });
    });

    it("an entry naming another set's own account it does not list is refused for the same reason", async () => {
      serve(
        replacing(
          configuration({ 'store-x': { set: 'eu', account: 'acct_1Merchant' } }),
          signed(w, 'set-eu', setPayload(w, 'eu', { connectedAccounts: ['acct_1Connected'] })),
        ),
      );
      expect((await store.loadConfiguration()).stores.get('store-x')).toEqual({
        status: 'refused',
        reason: 'account-owned-by-set',
      });
    });

    it('an account listed by two platform sets refuses every entry naming it, under either set, and alerts', async () => {
      serve([
        signed(w, 'routing', {
          stores: {
            'store-eu': { set: 'eu', account: 'acct_1Shared' },
            'store-us': { set: 'us', account: 'acct_1Shared' },
            'store-de': { set: 'eu', account: 'acct_1Connected' },
          },
        }),
        signed(w, 'rules', NO_RULES),
        signed(w, 'set-eu', setPayload(w, 'eu', { connectedAccounts: ['acct_1Connected', 'acct_1Shared'] })),
        signed(w, 'set-us', setPayload(w, 'us', { account: 'acct_1PlatformUs', connectedAccounts: ['acct_1Shared'] })),
      ]);
      const snapshot = await store.loadConfiguration();
      const refused = { status: 'refused', reason: 'account-in-several-sets' };
      expect(snapshot.stores.get('store-eu')).toEqual(refused);
      expect(snapshot.stores.get('store-us')).toEqual(refused);
      expect(snapshot.stores.get('store-de')).toEqual({ status: 'routed', setRef: 'eu', account: 'acct_1Connected' });
      errorWith({ key: 'routing', store: 'store-eu', reason: 'account-in-several-sets' });
      errorWith({ key: 'routing', store: 'store-us', reason: 'account-in-several-sets' });
    });

    it('the own account of two sets refuses every entry naming it, under either set, and alerts', async () => {
      serve([
        signed(w, 'routing', {
          stores: {
            'store-mx': { set: 'mx', account: 'acct_1Merchant' },
            'store-mx2': { set: 'mx2', account: 'acct_1Merchant' },
            'store-de': { set: 'eu', account: 'acct_1Connected' },
          },
        }),
        signed(w, 'rules', NO_RULES),
        signed(w, 'set-eu', setPayload(w, 'eu', LISTED)),
        signed(w, 'set-mx', setPayload(w, 'mx', { mode: 'standalone', account: 'acct_1Merchant' })),
        signed(w, 'set-mx2', setPayload(w, 'mx2', { mode: 'standalone', account: 'acct_1Merchant' })),
      ]);
      const snapshot = await store.loadConfiguration();
      const refused = { status: 'refused', reason: 'account-in-several-sets' };
      expect(snapshot.stores.get('store-mx')).toEqual(refused);
      expect(snapshot.stores.get('store-mx2')).toEqual(refused);
      expect(snapshot.stores.get('store-de')).toEqual({ status: 'routed', setRef: 'eu', account: 'acct_1Connected' });
      errorWith({ key: 'routing', store: 'store-mx', reason: 'account-in-several-sets' });
      errorWith({ key: 'routing', store: 'store-mx2', reason: 'account-in-several-sets' });
    });

    it("only valid sets count: an entry naming an owner's account is routable while the owner has never been valid, and refused once it is", async () => {
      const brokenOwner = signed(w, 'set-mx', setPayload(w, 'mx', { mode: 'bogus', account: 'acct_1Merchant' }));
      const owner = signed(w, 'set-mx', setPayload(w, 'mx', { mode: 'standalone', account: 'acct_1Merchant' }), {
        version: 2,
      });
      const objects = configuration({ 'store-x': { set: 'eu', account: 'acct_1Merchant' } });
      serve(replacing(objects, brokenOwner));
      expect((await store.loadConfiguration()).stores.get('store-x')).toEqual({
        status: 'routed',
        setRef: 'eu',
        account: 'acct_1Merchant',
      });
      serve(replacing(objects, owner));
      expect((await reload()).stores.get('store-x')).toEqual({ status: 'refused', reason: 'account-owned-by-set' });
      errorWith({ key: 'routing', store: 'store-x', reason: 'account-owned-by-set' });
    });
  });

  describe("a store's alert", () => {
    const storeX = (calls: LogFn['mock']['calls']) => calls.filter(([, meta]) => (meta as Payload).store === 'store-x');

    it('is not recovered while every store is refused, and is once that clears', async () => {
      const routing = (account: string, version: number) =>
        signed(w, 'routing', { stores: { 'store-x': { set: 'eu', account } } }, { version });
      const noRules = (objects: StoredObject[]) => objects.filter((object) => object.key !== 'rules');
      serve(noRules(replacing(valid(w), routing('platform', 1))));
      await store.loadConfiguration();
      serve(noRules(replacing(valid(w), routing('acct_1Connected', 2))));
      expect((await reload()).refuseAll).toBe('no valid rules document');
      expect(storeX(log.info.mock.calls)).toHaveLength(0);
      serve(replacing(valid(w), routing('acct_1Connected', 2)));
      await reload();
      await reload();
      expect(storeX(log.info.mock.calls)).toHaveLength(1);
    });

    it('is forgotten when its routing entry is removed, so a returning entry with the same reason alerts again', async () => {
      const withStoreX = (version: number) =>
        signed(
          w,
          'routing',
          { stores: { ...ROUTING.stores, 'store-x': { set: 'us', account: 'acct_1Platform' } } },
          { version },
        );
      serve(replacing(valid(w), withStoreX(1)));
      await store.loadConfiguration();
      serve(replacing(valid(w), signed(w, 'routing', ROUTING, { version: 2 })));
      await reload();
      serve(replacing(valid(w), withStoreX(3)));
      await reload();
      expect(storeX(log.error.mock.calls)).toHaveLength(2);
      expect(storeX(log.info.mock.calls)).toHaveLength(0);
    });
  });

  describe('routingRefusal, exported so the admin writer never writes what the reader refuses', () => {
    const claimant = (account: string, mode: 'platform' | 'standalone', connectedAccounts: string[] = []) => ({
      account,
      mode,
      connectedAccounts,
    });
    const sets = new Map([
      ['eu', claimant('acct_1Platform', 'platform', ['acct_1Connected', 'acct_1Shared', 'acct_1Merchant'])],
      ['us', claimant('acct_1Us', 'platform', ['acct_1Shared'])],
      ['mx', claimant('acct_1Merchant', 'standalone')],
    ]);

    it.each([
      [{ set: 'eu', account: 'acct_1Connected' }, undefined],
      [{ set: 'mx', account: 'acct_1Merchant' }, undefined],
      [{ set: 'EU', account: 'acct_1Connected' }, 'invalid-set-ref'],
      [{ set: 'eu', account: 'connected' }, 'invalid-account'],
      [{ set: 'zz', account: 'acct_1Connected' }, 'set-unavailable'],
      [{ set: 'mx', account: 'acct_1Other' }, 'account-mismatch'],
      [{ set: 'eu', account: 'acct_1Shared' }, 'account-in-several-sets'],
      [{ set: 'eu', account: 'acct_1Merchant' }, 'account-owned-by-set'],
      [{ set: 'eu', account: 'acct_1Unlisted' }, 'account-not-in-set'],
      [{ set: 'eu', account: 'acct_1Platform' }, 'platform-own-account-not-routable'],
    ])('%j → %s', (entry, reason) => {
      expect(store.routingRefusal(entry, sets)).toBe(reason);
    });
  });

  describe('switch off', () => {
    it('never reads the container', async () => {
      process.env.STRIPE_MULTI_ACCOUNT_ENABLED = 'false';
      jest.resetModules();
      /* eslint-disable @typescript-eslint/no-require-imports */
      const offStore: Store = require(STORE_PATH);
      const offRead = require(CLIENT_PATH).getCustomObjectsInContainer;
      /* eslint-enable @typescript-eslint/no-require-imports */
      await expect(offStore.loadConfiguration()).rejects.toThrow('Multi-account mode is off');
      expect(offRead).not.toHaveBeenCalled();
    });
  });

  describe('no secret leaks', () => {
    it('neither the snapshot nor any logged line holds a secret or a key', async () => {
      serve(valid(w));
      const snapshot = await store.loadConfiguration();
      serve([
        signed(
          w,
          'routing',
          {
            stores: {
              'store-de': { set: 'eu', account: 'acct_1Platform' },
              'store-x': { set: 'us', account: 'acct_1Platform' },
            },
          },
          { version: 2 },
        ),
        signed(w, 'rules', { stores: { 'store-de': { captureMethod: 'Manual' } } }, { version: 2 }),
        signed(
          w,
          'set-eu',
          setPayload(w, 'eu', { webhookSigningSecret: secret(w, 'set-us', 'webhookSigningSecret', WHSEC) }),
          { version: 2 },
        ),
        signed(w, 'set-us', setPayload(w, 'us', { secretKey: secret(w, 'set-eu', 'secretKey', SK) })),
      ]);
      const later = await reload();
      read.mockRejectedValue(new Error('503'));
      await reload();

      const logged = [log.error, log.warn, log.info].flatMap((fn) => fn.mock.calls);
      const outputs = [
        JSON.stringify([...snapshot.sets.values()]),
        inspect(snapshot, { depth: null }),
        inspect(later, { depth: null }),
        JSON.stringify(logged),
        inspect(logged, { depth: null }),
      ];
      for (const output of outputs) {
        expect(output).not.toContain(SK);
        expect(output).not.toContain(WHSEC);
        expect(output).not.toContain(KEY_V1.toString('base64'));
      }
    });
  });
});
