import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { inspect } from 'util';

/*
 * The storage side of the admin endpoint: a fresh read, a signed write with optimistic concurrency, the ownership
 * checks of one account, one set, and the re-check after a write that adds a claim. Real crypto, real reader, and
 * an in-memory commercetools that behaves like the Custom Objects endpoint: version 0 creates only, any other version
 * must match the stored one, and a mismatch is a 409.
 */

type StoredObject = {
  id: string;
  version: number;
  container: string;
  key: string;
  value: unknown;
  createdAt: string;
  lastModifiedAt: string;
};
type Draft = { container: string; key: string; value: unknown; version?: number };
type Payload = Record<string, unknown>;

const mockDb = new Map<string, StoredObject>();
const mockCommercetools = {
  ids: 0,
  /** Runs once, between a write and the next read: what another admin does meanwhile. */
  beforeNextRead: undefined as (() => void) | undefined,
  /** The version a create comes back at; 1 unless a test says otherwise. */
  createdAt: 1,
  readFails: false,
  total: undefined as number | undefined,
  read: jest.fn(async (container: string) => {
    if (mockCommercetools.readFails) throw new Error('503 Service Unavailable');
    const hook = mockCommercetools.beforeNextRead;
    mockCommercetools.beforeNextRead = undefined;
    hook?.();
    const results = [...mockDb.values()].filter((object) => object.container === container);
    return { limit: 500, offset: 0, count: results.length, total: mockCommercetools.total ?? results.length, results };
  }),
  write: jest.fn(async (draft: Draft) => {
    const existing = mockDb.get(draft.key);
    const conflict = () =>
      Object.assign(new Error('Object has a different version than expected.'), {
        statusCode: 409,
        code: 'ConcurrentModification',
      });
    if (!existing && draft.version !== 0) throw conflict();
    if (existing && draft.version !== existing.version) throw conflict();
    const object: StoredObject = {
      id: existing?.id ?? `id-${(mockCommercetools.ids += 1)}`,
      version: existing ? existing.version + 1 : mockCommercetools.createdAt,
      container: draft.container,
      key: draft.key,
      value: JSON.parse(JSON.stringify(draft.value)),
      createdAt: '2026-11-20T00:00:00.000Z',
      lastModifiedAt: '2026-11-20T00:00:00.000Z',
    };
    mockDb.set(draft.key, object);
    return { ...object };
  }),
};

jest.mock('../../../src/libs/logger', () => ({
  log: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/services/commerce-tools/custom-object-client', () => ({
  getCustomObjectsInContainer: (container: string) => mockCommercetools.read(container),
  writeCustomObject: (draft: Draft) => mockCommercetools.write(draft),
}));

type Writer = typeof import('../../../src/services/credentials/configuration-writer');
type Store = typeof import('../../../src/services/credentials/configuration-store');
type Crypto = typeof import('../../../src/services/credentials/credentials-crypto');
type LogFn = jest.Mock<(message: string, meta?: unknown) => void>;

const WRITER_PATH = '../../../src/services/credentials/configuration-writer';
const STORE_PATH = '../../../src/services/credentials/configuration-store';
const CRYPTO_PATH = '../../../src/services/credentials/credentials-crypto';
const LOGGER_PATH = '../../../src/libs/logger';

const KEY_V1 = Buffer.alloc(32, 1);
const SK = ['sk', 'test', 'x'.repeat(99)].join('_');
const PK = ['pk', 'test', 'z'.repeat(99)].join('_');
const C = 'stripe-connector';

describe('configuration-writer', () => {
  const originalEnv = process.env;
  let now: number;
  let writer: Writer;
  let store: Store;
  let crypto: Crypto;
  let log: { error: LogFn; warn: LogFn; info: LogFn };

  const start = (enabled = 'true') => {
    process.env.STRIPE_MULTI_ACCOUNT_ENABLED = enabled;
    process.env.STRIPE_CREDENTIALS_MASTER_KEY = `v1:${KEY_V1.toString('base64')}`;
    jest.resetModules();
    /* eslint-disable @typescript-eslint/no-require-imports */
    writer = require(WRITER_PATH);
    store = require(STORE_PATH);
    crypto = enabled === 'true' ? require(CRYPTO_PATH) : (undefined as unknown as Crypto);
    log = require(LOGGER_PATH).log;
    /* eslint-enable @typescript-eslint/no-require-imports */
  };

  /** Puts a document in commercetools as the endpoint would have signed it. */
  const put = (key: string, payload: Payload, version = 1, id = `id-${key}`) => {
    mockDb.set(key, {
      id,
      version,
      container: C,
      key,
      value: crypto.signDocument({ container: C, key, id, version }, payload),
      createdAt: '',
      lastModifiedAt: '',
    });
  };
  const putRaw = (key: string, value: unknown, version = 1, id = `id-${key}`) =>
    mockDb.set(key, { id, version, container: C, key, value, createdAt: '', lastModifiedAt: '' });

  const setPayload = (overrides: Payload = {}, key = 'set-eu'): Payload => ({
    account: 'acct_1Platform',
    mode: 'platform',
    publishableKey: PK,
    secretKey: crypto.encryptField({ container: C, key, field: 'secretKey' }, SK),
    ...overrides,
  });

  beforeEach(() => {
    process.env = { ...originalEnv };
    now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => (now += 6_000));
    mockDb.clear();
    mockCommercetools.ids = 0;
    mockCommercetools.beforeNextRead = undefined;
    mockCommercetools.createdAt = 1;
    mockCommercetools.readFails = false;
    mockCommercetools.total = undefined;
    mockCommercetools.read.mockClear();
    mockCommercetools.write.mockClear();
    start();
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
  });

  describe('readStoredConfiguration', () => {
    it('reads the container fresh and keeps each document with its id, version and verified payload', async () => {
      put('routing', { stores: {} }, 3);
      const configuration = await writer.readStoredConfiguration();
      expect(mockCommercetools.read).toHaveBeenCalledWith(C);
      expect(configuration.get('routing')).toEqual({
        key: 'routing',
        id: 'id-routing',
        version: 3,
        payload: { stores: {} },
      });
    });

    it.each([
      ['unsigned', () => putRaw('routing', { stores: {} })],
      [
        'mismatch',
        () =>
          putRaw('routing', { ...crypto.signDocument({ container: C, key: 'routing', id: 'other', version: 1 }, {}) }),
      ],
    ])('a document that does not verify (%s) comes back without a payload, with its reason', async (reason, setup) => {
      setup();
      const document = (await writer.readStoredConfiguration()).get('routing');
      expect(document).toEqual({ key: 'routing', id: 'id-routing', version: 1, reason });
      expect(document).not.toHaveProperty('payload');
    });

    it.each([
      ['a truncated page', () => (mockCommercetools.total = 900), 'truncated'],
      ['a failed read', () => (mockCommercetools.readFails = true), 'read-failed'],
    ])('%s refuses the write with 503 ConfigurationUnreadable', async (_, setup, reason) => {
      put('routing', { stores: {} });
      setup();
      await expect(writer.readStoredConfiguration()).rejects.toMatchObject({
        code: 'ConfigurationUnreadable',
        httpErrorStatus: 503,
        fields: { reason },
      });
      expect(mockCommercetools.write).not.toHaveBeenCalled();
    });

    it('a page with no total is a failed read', async () => {
      mockCommercetools.read.mockResolvedValueOnce({ limit: 500, offset: 0, count: 0, results: [] } as never);
      await expect(writer.readStoredConfiguration()).rejects.toMatchObject({ code: 'ConfigurationUnreadable' });
    });

    it('throws with the switch off, before any read', async () => {
      start('false');
      await expect(writer.readStoredConfiguration()).rejects.toThrow('Multi-account mode is off');
      expect(mockCommercetools.read).not.toHaveBeenCalled();
    });
  });

  describe('writeDocument', () => {
    it('creates a new document with version 0, signs it by its first update, and the reader verifies it', async () => {
      put('rules', { stores: {}, countries: {} });
      await writer.writeDocument('routing', undefined, { stores: { 'store-de': { set: 'eu', account: 'acct_1X' } } });

      expect(mockCommercetools.write.mock.calls.map(([draft]) => draft.version)).toEqual([0, 1]);
      expect(mockCommercetools.write.mock.calls[0][0].value).toEqual({});
      expect(mockDb.get('routing')?.version).toBe(2);
      // Round trip: what the writer writes, the reader accepts.
      const snapshot = await store.loadConfiguration();
      expect(snapshot.refuseAll).toBeUndefined();
      expect(snapshot.stores.get('store-de')).toEqual({ status: 'refused', reason: 'set-unavailable' });
      expect(log.error).not.toHaveBeenCalledWith(
        expect.stringContaining('stripe-connector/routing was rejected'),
        expect.anything(),
      );
    });

    it('updates a stored document at its version and signs it for the next one', async () => {
      put('routing', { stores: {} }, 4);
      const current = (await writer.readStoredConfiguration()).get('routing');
      const written = await writer.writeDocument('routing', current, {
        stores: {},
        defaultAccountForUnmappedStores: true,
      });
      expect(mockCommercetools.write).toHaveBeenCalledTimes(1);
      expect(mockCommercetools.write.mock.calls[0][0]).toMatchObject({ container: C, key: 'routing', version: 4 });
      expect(written).toMatchObject({ key: 'routing', id: 'id-routing', version: 5 });
      const reread = (await writer.readStoredConfiguration()).get('routing');
      expect(reread?.payload).toEqual({ stores: {}, defaultAccountForUnmappedStores: true });
    });

    it('a stale version is a 409 ConfigurationConflict and nothing else is written', async () => {
      put('routing', { stores: {} }, 4);
      const current = (await writer.readStoredConfiguration()).get('routing');
      put('routing', { stores: { other: {} } }, 5);
      await expect(writer.writeDocument('routing', current, { stores: {} })).rejects.toMatchObject({
        code: 'ConfigurationConflict',
        httpErrorStatus: 409,
        fields: { key: 'routing' },
      });
      expect(mockDb.get('routing')?.version).toBe(5);
    });

    it('a create of a document someone else created meanwhile is a 409, never signed over', async () => {
      put('routing', { stores: {} });
      await expect(writer.writeDocument('routing', undefined, { stores: {} })).rejects.toMatchObject({
        code: 'ConfigurationConflict',
      });
      expect(mockCommercetools.write).toHaveBeenCalledTimes(1);
    });

    it('a create that comes back at a version other than 1 replaced something: 409, no signing write', async () => {
      mockCommercetools.createdAt = 2;
      await expect(writer.writeDocument('routing', undefined, { stores: {} })).rejects.toMatchObject({
        code: 'ConfigurationConflict',
      });
      expect(mockCommercetools.write).toHaveBeenCalledTimes(1);
    });

    it('any other failure of the write is a 503, with the cause redacted', async () => {
      mockCommercetools.write.mockRejectedValueOnce(new Error('500 Internal'));
      await expect(writer.writeDocument('routing', undefined, { stores: {} })).rejects.toMatchObject({
        code: 'ConfigurationUnreadable',
        httpErrorStatus: 503,
        fields: { reason: 'write-failed' },
      });
    });

    it('keeps a key named constructor or __proto__ as a key', async () => {
      const stores = Object.fromEntries([
        ['constructor', { set: 'eu', account: 'acct_1A' }],
        ['__proto__', { set: 'eu', account: 'acct_1B' }],
      ]);
      await writer.writeDocument('routing', undefined, { stores });
      const reread = (await writer.readStoredConfiguration()).get('routing');
      expect(Object.keys((reread?.payload as { stores: Payload }).stores)).toEqual(['constructor', '__proto__']);
    });
  });

  describe('unverified', () => {
    it('answers 409 DocumentUnverified with the key and reason, naming replaceUnverified', () => {
      const error = writer.unverified({ key: 'set-eu', id: 'x', version: 1, reason: 'mismatch' });
      expect(error).toMatchObject({
        code: 'DocumentUnverified',
        httpErrorStatus: 409,
        fields: { key: 'set-eu', reason: 'mismatch' },
      });
      expect(error.message).toContain('replaceUnverified');
    });

    it('for an unsigned document, says it may be an interrupted write of this endpoint', () => {
      const error = writer.unverified({ key: 'set-eu', id: 'x', version: 1, reason: 'unsigned' });
      expect(error.message).toContain('interrupted');
      expect(error.message).toContain('replaceUnverified');
    });
  });

  describe('audit', () => {
    it('logs who changed which document and fields, never a value', () => {
      writer.audit(
        'client-1',
        'rotate-secret-key',
        { key: 'set-eu', id: 'id', version: 3, payload: setPayload() },
        {
          fields: ['secretKey'],
        },
      );
      expect(log.info).toHaveBeenCalledWith(expect.stringContaining('[STRIPE_CONFIG_CHANGED]'), {
        actor: 'client-1',
        operation: 'rotate-secret-key',
        container: C,
        key: 'set-eu',
        version: 3,
        fields: ['secretKey'],
      });
      const logged = inspect(log.info.mock.calls, { depth: null });
      expect(logged).not.toContain('acct_1Platform');
      expect(logged).not.toContain(SK);
      expect(logged).not.toContain(PK);
    });

    it('logs the same line at warn when the write changes where money settles, and only there', () => {
      writer.audit('client-1', 'load-set', { key: 'set-eu', id: 'id', version: 3 }, { fields: ['secretKey'] }, 'warn');
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('[STRIPE_CONFIG_CHANGED]'), {
        actor: 'client-1',
        operation: 'load-set',
        container: C,
        key: 'set-eu',
        version: 3,
        fields: ['secretKey'],
      });
      expect(log.info).not.toHaveBeenCalledWith(expect.stringContaining('[STRIPE_CONFIG_CHANGED]'), expect.anything());
    });

    it('marks a write made under replaceUnverified, with the number of removed accounts', () => {
      writer.audit(
        'client-1',
        'load-set',
        { key: 'set-eu', id: 'id', version: 3 },
        { replaceUnverified: true, removedFromList: 2 },
      );
      expect(log.info).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ replaceUnverified: true, removedFromList: 2 }),
      );
    });
  });

  describe('setClaims', () => {
    const lastValid = new Map([
      ['mx', { ref: 'mx', account: 'acct_1Merchant', mode: 'standalone', connectedAccounts: [] }],
    ]);

    it('counts verified sets as stored, an unverified one as its last valid version, and excludes the ref', async () => {
      put('set-eu', setPayload({ connectedAccounts: ['acct_1A'] }));
      put('set-us', setPayload({ account: 'acct_1Us' }, 'set-us'), 1);
      putRaw('set-mx', { payload: { account: 'acct_1Tampered' } });
      putRaw('set-zz', { payload: {} });
      const claims = writer.setClaims(await writer.readStoredConfiguration(), lastValid, 'us');
      expect(claims).toEqual(
        expect.arrayContaining([
          { ref: 'eu', account: 'acct_1Platform', mode: 'platform', connectedAccounts: ['acct_1A'] },
          { ref: 'mx', account: 'acct_1Merchant', mode: 'standalone', connectedAccounts: [] },
        ]),
      );
      expect(claims).toHaveLength(2);
    });

    it('a set the reader still holds as last valid but no longer stored is counted', async () => {
      const claims = writer.setClaims(await writer.readStoredConfiguration(), lastValid);
      expect(claims).toEqual([{ ref: 'mx', account: 'acct_1Merchant', mode: 'standalone', connectedAccounts: [] }]);
    });

    it('a standalone set with a list claims none of it, as the reader reads it', async () => {
      put(
        'set-mx',
        setPayload({ mode: 'standalone', account: 'acct_1Merchant', connectedAccounts: ['acct_1A'] }, 'set-mx'),
      );
      const claims = writer.setClaims(await writer.readStoredConfiguration(), new Map());
      expect(claims).toEqual([{ ref: 'mx', account: 'acct_1Merchant', mode: 'standalone', connectedAccounts: [] }]);
    });
  });

  describe('ownershipProblems', () => {
    const claims = [
      { ref: 'mx', account: 'acct_1Merchant', mode: 'standalone' as const, connectedAccounts: [] },
      { ref: 'us', account: 'acct_1Us', mode: 'platform' as const, connectedAccounts: ['acct_1UsListed'] },
    ];

    it.each([
      ['another set own account', 'acct_1Merchant', 'account-owned-by-set'],
      ['an account another platform set lists', 'acct_1UsListed', 'account-listed-by-another-set'],
    ])("a set's own account that is %s is refused", (_, account, reason) => {
      expect(writer.ownershipProblems(claims, account, [], 'account')).toEqual([{ path: 'account', reason }]);
    });

    it.each([
      ['another set own account', 'acct_1Us', 'account-owned-by-set'],
      ['listed by another platform set', 'acct_1UsListed', 'account-listed-by-another-set'],
      ['the set own account', 'acct_1Platform', 'own-account-listed'],
    ])('a listed account that is %s is refused by path', (_, account, reason) => {
      expect(writer.ownershipProblems(claims, 'acct_1Platform', [{ account, path: 'connectedAccounts[1]' }])).toEqual([
        { path: 'connectedAccounts[1]', reason },
      ]);
    });

    it('an account no set owns or lists passes', () => {
      expect(
        writer.ownershipProblems(
          claims,
          'acct_1Platform',
          [{ account: 'acct_1Free', path: 'connectedAccounts[0]' }],
          'account',
        ),
      ).toEqual([]);
    });
  });

  describe('recheckClaims', () => {
    it('an added account another set claims after the write is a 409 account-in-several-sets; the write stays', async () => {
      put('set-eu', setPayload({ connectedAccounts: ['acct_1A'] }));
      mockCommercetools.beforeNextRead = () =>
        put('set-us', setPayload({ account: 'acct_1Us', connectedAccounts: ['acct_1A'] }, 'set-us'));
      await expect(
        writer.recheckClaims('eu', [{ account: 'acct_1A', path: 'connectedAccounts[0]' }], new Map()),
      ).rejects.toMatchObject({
        code: 'ConfigurationConflict',
        httpErrorStatus: 409,
        fields: { key: 'set-eu', reason: 'account-in-several-sets', path: 'connectedAccounts[0]' },
      });
      expect(mockDb.has('set-eu')).toBe(true);
    });

    it('passes when no other set claims the account', async () => {
      put('set-eu', setPayload({ connectedAccounts: ['acct_1A'] }));
      await expect(
        writer.recheckClaims('eu', [{ account: 'acct_1A', path: 'connectedAccounts[0]' }], new Map()),
      ).resolves.toBeUndefined();
    });
  });
});
