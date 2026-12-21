import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { readFileSync } from 'fs';
import { join } from 'path';
import { inspect } from 'util';
import type { ApplyBody } from '../../../src/services/credentials/configuration-admin';

/*
 * The admin operations (ADR-029): read, load or reload a set, rotate a secret, apply
 * routing and rules. Real crypto and the real reader over an in-memory commercetools; Stripe is a fake client per
 * key, with `stripeApi()` standing for the default account.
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
type Fn = jest.Mock<(...args: unknown[]) => Promise<unknown>>;
type FakeStripe = {
  accounts: { retrieveCurrent: Fn; retrieve: Fn };
  webhookEndpoints: { create: Fn; update: Fn; retrieve: Fn };
};

const mockDb = new Map<string, StoredObject>();
const mockCommercetools = {
  ids: 0,
  reads: 0,
  /** Runs before each read with its number: what another admin does between two reads. */
  beforeRead: undefined as ((read: number) => void) | undefined,
  failWrite: undefined as ((draft: Draft) => boolean) | undefined,
  read: jest.fn(async (container: string) => {
    mockCommercetools.reads += 1;
    mockCommercetools.beforeRead?.(mockCommercetools.reads);
    const results = [...mockDb.values()].filter((object) => object.container === container);
    return { limit: 500, offset: 0, count: results.length, total: results.length, results };
  }),
  write: jest.fn(async (draft: Draft) => {
    if (mockCommercetools.failWrite?.(draft)) {
      mockCommercetools.failWrite = undefined;
      throw Object.assign(new Error('Object has a different version than expected.'), { statusCode: 409 });
    }
    const existing = mockDb.get(draft.key);
    if ((!existing && draft.version !== 0) || (existing && draft.version !== existing.version)) {
      throw Object.assign(new Error('Object has a different version than expected.'), { statusCode: 409 });
    }
    const object: StoredObject = {
      id: existing?.id ?? `id-${(mockCommercetools.ids += 1)}`,
      version: existing ? existing.version + 1 : 1,
      container: draft.container,
      key: draft.key,
      value: JSON.parse(JSON.stringify(draft.value)),
      createdAt: '',
      lastModifiedAt: '',
    };
    mockDb.set(draft.key, object);
    return { ...object };
  }),
};

const fakeStripe = (): FakeStripe => ({
  accounts: { retrieveCurrent: jest.fn(), retrieve: jest.fn() },
  webhookEndpoints: { create: jest.fn(), update: jest.fn(), retrieve: jest.fn() },
});
const mockStripe = { keys: [] as string[], set: fakeStripe(), default: fakeStripe() };

jest.mock('../../../src/libs/logger', () => ({
  log: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/services/commerce-tools/custom-object-client', () => ({
  getCustomObjectsInContainer: (container: string) => mockCommercetools.read(container),
  writeCustomObject: (draft: Draft) => mockCommercetools.write(draft),
}));
jest.mock('../../../src/clients/stripe.client', () => ({
  stripeApi: () => mockStripe.default,
  stripeClientForSet: (set: { ref: string; secretKey: () => string }) => {
    mockStripe.keys.push(set.secretKey());
    return mockStripe.set;
  },
}));

type Admin = typeof import('../../../src/services/credentials/configuration-admin');
type Store = typeof import('../../../src/services/credentials/configuration-store');
type Crypto = typeof import('../../../src/services/credentials/credentials-crypto');
type LogFn = jest.Mock<(message: string, meta?: unknown) => void>;

const ADMIN_PATH = '../../../src/services/credentials/configuration-admin';
const STORE_PATH = '../../../src/services/credentials/configuration-store';
const CRYPTO_PATH = '../../../src/services/credentials/credentials-crypto';
const LOGGER_PATH = '../../../src/libs/logger';

const C = 'stripe-connector';
const KEY_V1 = Buffer.alloc(32, 1);
// Fake keys of real length, built at runtime so no literal looks like a key.
const key = (...parts: string[]) => parts.join('_');
const SK = key('sk', 'test', 'a'.repeat(99));
const SK_NEW = key('sk', 'test', 'n'.repeat(95), 'NEW1');
const SK_MX = key('rk', 'test', 'm'.repeat(99));
const SK_US = key('sk', 'test', 'u'.repeat(99));
const SK_LIVE = key('sk', 'live', 'l'.repeat(99));
const SK_DEFAULT = key('sk', 'test', 'd'.repeat(99));
const PK = key('pk', 'test', 'p'.repeat(99));
const WHSEC = key('whsec', 'w'.repeat(28), 'OLD1');
const WHSEC_NEW = key('whsec', 'v'.repeat(28), 'NEW2');
const SERVICE_URL = 'https://connector.example.net';
const ACCOUNT_OF: Record<string, string> = {
  [SK]: 'acct_1Platform',
  [SK_NEW]: 'acct_1Platform',
  [SK_MX]: 'acct_1Merchant',
  [SK_US]: 'acct_1Us',
  [SK_LIVE]: 'acct_1Platform',
};

const stripeError = (type: string, extra: Payload = {}) =>
  Object.assign(new Error(`${type} raised`), { type, ...extra });
const PERMISSION = () => stripeError('StripePermissionError', { statusCode: 403 });
const AUTHENTICATION = () => stripeError('StripeAuthenticationError', { statusCode: 401 });
const MISSING = () => stripeError('StripeInvalidRequestError', { statusCode: 404, code: 'resource_missing' });
const CONNECTION = () => stripeError('StripeConnectionError');

describe('configuration-admin', () => {
  const originalEnv = process.env;
  let admin: Admin;
  let store: Store;
  let crypto: Crypto;
  let log: { error: LogFn; warn: LogFn; info: LogFn };

  const start = ({ defaultKey = SK_DEFAULT }: { defaultKey?: string } = {}) => {
    process.env.STRIPE_MULTI_ACCOUNT_ENABLED = 'true';
    process.env.STRIPE_CREDENTIALS_MASTER_KEY = `v1:${KEY_V1.toString('base64')}`;
    if (defaultKey) process.env.STRIPE_SECRET_KEY = defaultKey;
    else delete process.env.STRIPE_SECRET_KEY;
    jest.resetModules();
    /* eslint-disable @typescript-eslint/no-require-imports */
    admin = require(ADMIN_PATH);
    store = require(STORE_PATH);
    crypto = require(CRYPTO_PATH);
    log = require(LOGGER_PATH).log;
    /* eslint-enable @typescript-eslint/no-require-imports */
  };

  const sign = (k: string, payload: Payload, id: string, version: number) =>
    crypto.signDocument({ container: C, key: k, id, version }, payload);
  const put = (k: string, payload: Payload, version = 1) =>
    mockDb.set(k, {
      id: `id-${k}`,
      version,
      container: C,
      key: k,
      value: sign(k, payload, `id-${k}`, version),
      createdAt: '',
      lastModifiedAt: '',
    });
  const putRaw = (k: string, value: unknown, version = 1) =>
    mockDb.set(k, { id: `id-${k}`, version, container: C, key: k, value, createdAt: '', lastModifiedAt: '' });
  const encrypt = (k: string, field: string, plaintext: string) =>
    crypto.encryptField({ container: C, key: k, field }, plaintext);
  const decrypt = (k: string, field: string, stored: unknown) =>
    crypto.decryptField({ container: C, key: k, field }, stored);
  const payloadOf = (k: string) => (mockDb.get(k)?.value as { payload: Payload }).payload;

  const setPayload = (ref: string, overrides: Payload = {}, secretKey = SK): Payload => ({
    account: 'acct_1Platform',
    mode: 'platform',
    publishableKey: PK,
    secretKey: encrypt(`set-${ref}`, 'secretKey', secretKey),
    ...overrides,
  });
  const putSet = (ref: string, overrides: Payload = {}, secretKey = SK, version = 1) =>
    put(`set-${ref}`, setPayload(ref, overrides, secretKey), version);
  const withEndpoint = (ref: string): Payload => ({
    webhookEndpointId: 'we_1Old',
    webhookSigningSecret: encrypt(`set-${ref}`, 'webhookSigningSecret', WHSEC),
  });

  const platform = (overrides: Payload = {}) => ({
    account: 'acct_1Platform',
    mode: 'platform',
    publishableKey: PK,
    secretKey: SK,
    ...overrides,
  });
  const standalone = (overrides: Payload = {}) => ({
    account: 'acct_1Merchant',
    mode: 'standalone',
    publishableKey: PK,
    secretKey: SK_MX,
    ...overrides,
  });

  const problemsOf = async (promise: Promise<unknown>) => {
    const error = (await promise.then(
      () => {
        throw new Error('expected a refusal');
      },
      (e: unknown) => e,
    )) as { code: string; fields: { problems: { path: string; reason: string; message?: string }[] } };
    expect(error.code).toBe('InvalidConfiguration');
    return error.fields.problems;
  };

  const emptySnapshot = () => ({
    stores: new Map(),
    sets: new Map(),
    defaultAccountForUnmappedStores: false,
    rules: { stores: {}, countries: {} },
  });
  const everythingLogged = () =>
    inspect(
      [log.error, log.warn, log.info].flatMap((fn) => fn.mock.calls),
      { depth: null },
    );
  /** Every audit line, info or warn, in the order written, with its level. */
  const auditLines = () =>
    (['info', 'warn'] as const)
      .flatMap((level) =>
        log[level].mock.calls.map((call, i) => ({ call, level, order: log[level].mock.invocationCallOrder[i] })),
      )
      .filter(({ call: [message] }) => String(message).includes('[STRIPE_CONFIG_CHANGED]'))
      .sort((a, b) => a.order - b.order);
  const audits = () => auditLines().map(({ call }) => call);
  const auditLevels = () => auditLines().map(({ call: [, meta], level }) => [(meta as Payload).key, level]);

  beforeEach(() => {
    process.env = { ...originalEnv, CONNECT_SERVICE_URL: `${SERVICE_URL}/`, STRIPE_API_VERSION: '2025-12-15.clover' };
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => (now += 6_000));
    mockDb.clear();
    mockCommercetools.ids = 0;
    mockCommercetools.reads = 0;
    mockCommercetools.beforeRead = undefined;
    mockCommercetools.failWrite = undefined;
    mockCommercetools.read.mockClear();
    mockCommercetools.write.mockClear();
    mockStripe.keys = [];
    mockStripe.set = fakeStripe();
    mockStripe.default = fakeStripe();
    mockStripe.set.accounts.retrieveCurrent.mockImplementation(async () => ({
      id: ACCOUNT_OF[mockStripe.keys.at(-1) as string],
    }));
    mockStripe.set.accounts.retrieve.mockImplementation(async (id) => ({ id }));
    mockStripe.set.webhookEndpoints.create.mockResolvedValue({ id: 'we_1New', secret: WHSEC_NEW });
    mockStripe.set.webhookEndpoints.update.mockImplementation(async (id) => ({ id }));
    mockStripe.set.webhookEndpoints.retrieve.mockResolvedValue({
      id: 'we_1Old',
      url: 'https://old-host.example.net/stripe/webhooks/eu',
      enabled_events: ['charge.succeeded', 'invoice.paid'],
    });
    mockStripe.default.accounts.retrieveCurrent.mockResolvedValue({ id: 'acct_1Default' });
    start();
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
  });

  describe('readConfigurationView', () => {
    it('shows every document, sets with the last 4 characters of each secret, routing, rules and what is in force', async () => {
      putSet('eu', { connectedAccounts: ['acct_1A'], ...withEndpoint('eu'), capabilities: { multiOperations: true } });
      putSet('us', { account: 'acct_1Us', webhookSigningSecret: 'v1:garbage' }, SK_US);
      put('routing', {
        stores: { 'store-de': { set: 'eu', account: 'acct_1A' }, 'store-x': { set: 'eu', account: 'acct_1B' } },
      });
      put('rules', { stores: {}, countries: {} });
      putRaw('set-zz', { payload: {} });

      const view = await admin.readConfigurationView();

      expect(view.documents).toEqual(
        expect.arrayContaining([
          { key: 'routing', version: 1, verified: true },
          { key: 'set-zz', version: 1, verified: false, reason: 'unsigned' },
        ]),
      );
      expect(view.sets).toEqual([
        {
          ref: 'eu',
          version: 1,
          account: 'acct_1Platform',
          mode: 'platform',
          connectedAccounts: ['acct_1A'],
          publishableKey: PK,
          secretKeyLast4: SK.slice(-4),
          webhookSigningSecretLast4: 'OLD1',
          webhookEndpointId: 'we_1Old',
          capabilities: { multiOperations: true },
        },
        expect.objectContaining({ ref: 'us', secretKeyLast4: SK_US.slice(-4), webhookSigningSecretLast4: null }),
      ]);
      expect(view.routing).toEqual(payloadOf('routing'));
      expect(view.rules).toEqual({ stores: {}, countries: {} });
      expect(view.inForce).toEqual({
        refuseAll: null,
        defaultAccountForUnmappedStores: false,
        refusedStores: [{ store: 'store-x', reason: 'account-not-in-set' }],
      });
      const answer = JSON.stringify(view);
      for (const secret of [SK, SK_US, WHSEC]) expect(answer).not.toContain(secret);
      expect(answer).not.toContain('v1:');
    });
  });

  describe('loadCredentialSet', () => {
    it('loads a new platform set: key and accounts checked, endpoint created with connect, secrets encrypted', async () => {
      const result = await admin.loadCredentialSet(
        'eu',
        platform({ connectedAccounts: ['acct_1A', 'acct_1B'] }),
        'client-1',
      );

      expect(mockStripe.keys[0]).toBe(SK);
      expect(mockStripe.set.accounts.retrieveCurrent).toHaveBeenCalled();
      expect(mockStripe.set.accounts.retrieve.mock.calls.map(([id]) => id)).toEqual(['acct_1A', 'acct_1B']);
      const [params, options] = mockStripe.set.webhookEndpoints.create.mock.calls[0] as [
        Payload,
        { idempotencyKey: string },
      ];
      expect(params).toEqual({
        url: `${SERVICE_URL}/stripe/webhooks/eu`,
        enabled_events: expect.arrayContaining(['charge.succeeded', 'invoice.paid', 'refund.failed']),
        connect: true,
        api_version: '2025-12-15.clover',
        description: 'commercetools Stripe connector, credential set eu',
        metadata: { ref: 'eu', mode: 'platform' },
      });
      expect((params.enabled_events as string[]).length).toBe(17);
      expect(params.enabled_events).toEqual(expect.arrayContaining(['refund.created', 'refund.updated']));
      expect(options.idempotencyKey).toMatch(/^webhook-endpoint-create-eu-[0-9a-f]{32}-acct_1Platform$/);

      const stored = payloadOf('set-eu');
      expect(stored).toMatchObject({
        account: 'acct_1Platform',
        mode: 'platform',
        publishableKey: PK,
        connectedAccounts: ['acct_1A', 'acct_1B'],
        webhookEndpointId: 'we_1New',
      });
      expect(decrypt('set-eu', 'secretKey', stored.secretKey)).toEqual({ ok: true, value: SK });
      expect(decrypt('set-eu', 'webhookSigningSecret', stored.webhookSigningSecret)).toEqual({
        ok: true,
        value: WHSEC_NEW,
      });
      expect(result).toMatchObject({
        preview: false,
        set: { ref: 'eu', version: 2, secretKeyLast4: SK.slice(-4), webhookSigningSecretLast4: 'NEW2' },
        webhookEndpoint: { id: 'we_1New', status: 'created' },
        added: 2,
      });
      expect(audits()).toHaveLength(1);
      expect(audits()[0][1]).toMatchObject({
        actor: 'client-1',
        operation: 'load-set',
        key: 'set-eu',
        version: 2,
        added: 2,
        webhookEndpoint: 'created',
      });
      expect(auditLevels()).toEqual([['set-eu', 'warn']]);
      // The reader accepts what the writer wrote.
      expect((await store.loadConfiguration()).sets.get('eu')?.secretKey()).toBe(SK);
    });

    it('loads a standalone set with a connect: false endpoint', async () => {
      await admin.loadCredentialSet('mx', standalone(), 'client-1');
      expect(mockStripe.set.webhookEndpoints.create.mock.calls[0][0]).toMatchObject({
        connect: false,
        metadata: { ref: 'mx', mode: 'standalone' },
      });
      expect(payloadOf('set-mx')).not.toHaveProperty('connectedAccounts');
    });

    it('a reload with a stored endpoint updates it and never creates one; the signing secret is kept', async () => {
      putSet('eu', withEndpoint('eu'));
      const result = await admin.loadCredentialSet('eu', platform(), 'client-1');
      expect(mockStripe.set.webhookEndpoints.create).not.toHaveBeenCalled();
      expect(mockStripe.set.webhookEndpoints.update).toHaveBeenCalledWith('we_1Old', {
        url: `${SERVICE_URL}/stripe/webhooks/eu`,
        enabled_events: expect.arrayContaining(['charge.succeeded']),
      });
      expect(result).toMatchObject({ webhookEndpoint: { id: 'we_1Old', status: 'updated' } });
      expect(decrypt('set-eu', 'webhookSigningSecret', payloadOf('set-eu').webhookSigningSecret)).toEqual({
        ok: true,
        value: WHSEC,
      });
      expect(audits()[0][1]).toMatchObject({ operation: 'reload-set', webhookEndpoint: 'updated' });
    });

    it('an endpoint deleted in Stripe is created again, its key naming the replaced endpoint', async () => {
      putSet('eu', withEndpoint('eu'));
      mockStripe.set.webhookEndpoints.update.mockRejectedValue(MISSING());
      const result = await admin.loadCredentialSet('eu', platform(), 'client-1');
      const [, options] = mockStripe.set.webhookEndpoints.create.mock.calls[0] as [unknown, { idempotencyKey: string }];
      expect(options.idempotencyKey).toMatch(/^webhook-endpoint-create-eu-we_1Old-/);
      expect(result).toMatchObject({ webhookEndpoint: { id: 'we_1New', status: 'created' } });
    });

    it('without CONNECT_SERVICE_URL no endpoint is created anywhere: pending-deploy, and a stored one is not-updated', async () => {
      delete process.env.CONNECT_SERVICE_URL;
      const created = await admin.loadCredentialSet('eu', platform(), 'client-1');
      expect(created).toMatchObject({ webhookEndpoint: { id: null, status: 'pending-deploy' } });
      putSet('us', { account: 'acct_1Us', ...withEndpoint('us') }, SK_US);
      const reloaded = await admin.loadCredentialSet(
        'us',
        platform({ account: 'acct_1Us', secretKey: SK_US }),
        'client-1',
      );
      expect(reloaded).toMatchObject({ webhookEndpoint: { id: 'we_1Old', status: 'not-updated' } });
      expect(mockStripe.set.webhookEndpoints.create).not.toHaveBeenCalled();
      expect(mockStripe.set.webhookEndpoints.update).not.toHaveBeenCalled();
      expect(payloadOf('set-us').webhookEndpointId).toBe('we_1Old');
      // The audit line says the endpoint was left for the next deploy, not only the answer.
      expect(audits().map(([, meta]) => (meta as Payload).webhookEndpoint)).toEqual(['pending-deploy', 'not-updated']);
    });

    it('a retry after commercetools failed sends the same idempotency key, so Stripe replays the endpoint', async () => {
      mockCommercetools.failWrite = () => true;
      await expect(admin.loadCredentialSet('eu', platform(), 'client-1')).rejects.toMatchObject({
        httpErrorStatus: 409,
      });
      await admin.loadCredentialSet('eu', platform(), 'client-1');
      const keys = mockStripe.set.webhookEndpoints.create.mock.calls.map(
        ([, options]) => (options as { idempotencyKey: string }).idempotencyKey,
      );
      expect(keys).toHaveLength(2);
      expect(keys[0]).toBe(keys[1]);
    });

    it.each([
      [
        'a key of another account',
        () => mockStripe.set.accounts.retrieveCurrent.mockResolvedValue({ id: 'acct_1Other' }),
        'secret-key-other-account',
      ],
      [
        'a key Stripe rejects',
        () => mockStripe.set.accounts.retrieveCurrent.mockRejectedValue(AUTHENTICATION()),
        'secret-key-rejected',
      ],
      [
        'a restricted key that cannot read its account',
        () => mockStripe.set.accounts.retrieveCurrent.mockRejectedValue(PERMISSION()),
        'secret-key-cannot-read-account',
      ],
      [
        'a restricted key that cannot write webhook endpoints',
        () => mockStripe.set.webhookEndpoints.create.mockRejectedValue(PERMISSION()),
        'secret-key-cannot-write-webhook-endpoints',
      ],
    ])('%s is refused, nothing written', async (_, setup, reason) => {
      setup();
      const problems = await problemsOf(admin.loadCredentialSet('eu', platform(), 'client-1'));
      expect(problems).toEqual([expect.objectContaining({ path: 'secretKey', reason })]);
      expect(mockDb.size).toBe(0);
    });

    it('each permission refusal names the permission and no key', async () => {
      mockStripe.set.accounts.retrieveCurrent.mockRejectedValueOnce(PERMISSION());
      const read = await problemsOf(admin.loadCredentialSet('eu', platform(), 'client-1'));
      expect(read[0].message).toBe('A restricted key needs read access to its own account.');
      mockStripe.set.webhookEndpoints.create.mockRejectedValueOnce(PERMISSION());
      const write = await problemsOf(admin.loadCredentialSet('eu', platform(), 'client-1'));
      expect(write[0].message).toBe('A restricted key needs Webhook Endpoints: Write.');
      expect(JSON.stringify([read, write])).not.toContain(SK);
    });

    it('a connection error is a 502 StripeUnavailable, nothing written', async () => {
      mockStripe.set.accounts.retrieveCurrent.mockRejectedValue(CONNECTION());
      await expect(admin.loadCredentialSet('eu', platform(), 'client-1')).rejects.toMatchObject({
        code: 'StripeUnavailable',
        httpErrorStatus: 502,
      });
      expect(mockDb.size).toBe(0);
    });

    it.each([
      [
        'a test publishable key with a live secret key',
        platform({ secretKey: SK_LIVE }),
        { path: 'secretKey', reason: 'key-mode-mismatch' },
      ],
      [
        'a standalone set with connected accounts',
        standalone({ connectedAccounts: ['acct_1A'] }),
        { path: 'connectedAccounts', reason: 'standalone-set' },
      ],
      ['an unknown field', platform({ nickname: 'Europe' }), { path: 'nickname', reason: 'unknown-field' }],
      [
        'an account that is not acct_',
        platform({ account: 'merchant' }),
        { path: 'account', reason: 'invalid-format' },
      ],
      ['a mode that is neither', platform({ mode: 'connected' }), { path: 'mode', reason: 'invalid-value' }],
      [
        'a publishable key that is not pk_',
        platform({ publishableKey: SK }),
        { path: 'publishableKey', reason: 'invalid-format' },
      ],
      [
        'a secret key that is not sk_ or rk_',
        platform({ secretKey: PK }),
        { path: 'secretKey', reason: 'invalid-format' },
      ],
      [
        'a connected account that is not acct_',
        platform({ connectedAccounts: ['acct_1A', 'other'] }),
        { path: 'connectedAccounts[1]', reason: 'invalid-format' },
      ],
      [
        'multiOperations that is not a boolean',
        platform({ capabilities: { multiOperations: 'yes' } }),
        { path: 'capabilities.multiOperations', reason: 'invalid-value' },
      ],
    ])('%s is refused before Stripe is called', async (_, body, problem) => {
      const problems = await problemsOf(admin.loadCredentialSet('eu', body as never, 'client-1'));
      expect(problems).toContainEqual(problem);
      expect(mockStripe.keys).toEqual([]);
      expect(mockDb.size).toBe(0);
    });

    it('an invalid ref is refused', async () => {
      expect(await problemsOf(admin.loadCredentialSet('EU', platform(), 'client-1'))).toEqual([
        { path: 'ref', reason: 'invalid-set-ref' },
      ]);
    });

    it.each([
      ['account', platform({ account: 'acct_1Us', secretKey: SK_US }), 'account-change-unsupported'],
      ['mode', platform({ mode: 'standalone' }), 'mode-change-unsupported'],
    ])('a reload changing the %s is refused', async (path, body, reason) => {
      putSet('eu');
      expect(await problemsOf(admin.loadCredentialSet('eu', body, 'client-1'))).toContainEqual({ path, reason });
    });

    it('a reload with a shorter list keeps the stored accounts: the list only grows', async () => {
      putSet('eu', { connectedAccounts: ['acct_1A', 'acct_1B'] });
      const result = await admin.loadCredentialSet('eu', platform({ connectedAccounts: ['acct_1C'] }), 'client-1');
      expect(payloadOf('set-eu').connectedAccounts).toEqual(['acct_1A', 'acct_1B', 'acct_1C']);
      expect(mockStripe.set.accounts.retrieve.mock.calls.map(([id]) => id)).toEqual(['acct_1C']);
      expect(result).toMatchObject({ added: 1 });
    });

    it('keeps the stored capabilities when the reload does not send them', async () => {
      putSet('eu', { capabilities: { multiOperations: true } });
      await admin.loadCredentialSet('eu', platform(), 'client-1');
      expect(payloadOf('set-eu').capabilities).toEqual({ multiOperations: true });
    });

    it('a stored set that does not verify is a 409 DocumentUnverified without replaceUnverified', async () => {
      putRaw('set-eu', { payload: setPayload('eu') });
      await expect(admin.loadCredentialSet('eu', platform(), 'client-1')).rejects.toMatchObject({
        code: 'DocumentUnverified',
        httpErrorStatus: 409,
        fields: { key: 'set-eu', reason: 'unsigned' },
      });
      expect(mockStripe.keys).toEqual([]);
    });

    describe('one account, one set', () => {
      beforeEach(() => {
        putSet('mx', { mode: 'standalone', account: 'acct_1Merchant' }, SK_MX);
        putSet('us', { account: 'acct_1Us', connectedAccounts: ['acct_1UsListed'] }, SK_US);
      });

      it.each([
        ["another set's own account", 'acct_1Merchant', 'account-owned-by-set'],
        ['an account another platform set lists', 'acct_1UsListed', 'account-listed-by-another-set'],
      ])("a set's own account that is %s is refused", async (_, account, reason) => {
        ACCOUNT_OF[SK_NEW] = account;
        const problems = await problemsOf(
          admin.loadCredentialSet('eu', platform({ account, secretKey: SK_NEW }), 'client-1'),
        );
        ACCOUNT_OF[SK_NEW] = 'acct_1Platform';
        expect(problems).toEqual([{ path: 'account', reason }]);
      });

      it.each([
        ["another set's own account", 'acct_1Us', 'account-owned-by-set'],
        ['an account another platform set lists', 'acct_1UsListed', 'account-listed-by-another-set'],
        ["the set's own account", 'acct_1Platform', 'own-account-listed'],
      ])('a listed account that is %s is refused by path', async (_, account, reason) => {
        const problems = await problemsOf(
          admin.loadCredentialSet('eu', platform({ connectedAccounts: ['acct_1A', account] }), 'client-1'),
        );
        expect(problems).toEqual([{ path: 'connectedAccounts[1]', reason }]);
      });

      it('after the write, an account another set claimed meanwhile is a 409 account-in-several-sets; the set is kept', async () => {
        // The second read is the re-read after the set write: another admin listed the same account under us.
        mockCommercetools.beforeRead = (read) => {
          if (read === 2)
            putSet('us', { account: 'acct_1Us', connectedAccounts: ['acct_1UsListed', 'acct_1A'] }, SK_US, 2);
        };
        // The reader's snapshot is not what is checked here: kept out of the read count.
        jest.spyOn(store, 'loadConfiguration').mockResolvedValue(emptySnapshot());
        await expect(
          admin.loadCredentialSet('eu', platform({ connectedAccounts: ['acct_1A'] }), 'client-1'),
        ).rejects.toMatchObject({
          code: 'ConfigurationConflict',
          httpErrorStatus: 409,
          fields: { key: 'set-eu', reason: 'account-in-several-sets', path: 'connectedAccounts[0]' },
        });
        expect(payloadOf('set-eu').connectedAccounts).toEqual(['acct_1A']);
      });
    });

    describe('the default account (fail closed)', () => {
      it('a standalone set whose account is the default account is refused', async () => {
        mockStripe.default.accounts.retrieveCurrent.mockResolvedValue({ id: 'acct_1Merchant' });
        expect(await problemsOf(admin.loadCredentialSet('mx', standalone(), 'client-1'))).toEqual([
          { path: 'account', reason: 'account-is-default' },
        ]);
        expect(mockStripe.set.webhookEndpoints.create).not.toHaveBeenCalled();
      });

      it('a platform set listing the default account is refused by path', async () => {
        mockStripe.default.accounts.retrieveCurrent.mockResolvedValue({ id: 'acct_1B' });
        const problems = await problemsOf(
          admin.loadCredentialSet('eu', platform({ connectedAccounts: ['acct_1A', 'acct_1B'] }), 'client-1'),
        );
        expect(problems).toEqual([{ path: 'connectedAccounts[1]', reason: 'account-is-default' }]);
      });

      it('a platform set whose own account is the default account is loaded', async () => {
        mockStripe.default.accounts.retrieveCurrent.mockResolvedValue({ id: 'acct_1Platform' });
        await admin.loadCredentialSet('eu', platform({ connectedAccounts: ['acct_1A'] }), 'client-1');
        expect(mockDb.has('set-eu')).toBe(true);
      });

      it('is read once per process', async () => {
        await admin.loadCredentialSet('mx', standalone(), 'client-1');
        await admin.loadCredentialSet('mx', standalone(), 'client-1');
        expect(mockStripe.default.accounts.retrieveCurrent).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['authentication', AUTHENTICATION],
        ['permission', PERMISSION],
        ['connection', CONNECTION],
        ['timeout', () => stripeError('StripeConnectionError', { code: 'ETIMEDOUT' })],
      ])(
        'a failed read (%s) refuses the write with 502 DefaultAccountUnreadable, and is never cached',
        async (_, failure) => {
          mockStripe.default.accounts.retrieveCurrent.mockRejectedValueOnce(failure());
          await expect(admin.loadCredentialSet('mx', standalone(), 'client-1')).rejects.toMatchObject({
            code: 'DefaultAccountUnreadable',
            httpErrorStatus: 502,
            fields: { reason: 'default-account-unreadable' },
          });
          expect(mockDb.size).toBe(0);
          expect(mockStripe.set.webhookEndpoints.create).not.toHaveBeenCalled();
          await admin.loadCredentialSet('mx', standalone(), 'client-1');
          expect(mockStripe.default.accounts.retrieveCurrent).toHaveBeenCalledTimes(2);
        },
      );

      it('with no default key configured there is nothing to compare: not read, and the load proceeds', async () => {
        start({ defaultKey: '' });
        await admin.loadCredentialSet('mx', standalone(), 'client-1');
        expect(mockStripe.default.accounts.retrieveCurrent).not.toHaveBeenCalled();
        expect(mockDb.has('set-mx')).toBe(true);
      });
    });

    it.each([
      ['a permission error', PERMISSION],
      ['a not-found error', MISSING],
    ])(
      'a listed account that answers %s is connected-account-not-accessible, naming both causes',
      async (_, failure) => {
        mockStripe.set.accounts.retrieve.mockRejectedValueOnce(failure());
        const problems = await problemsOf(
          admin.loadCredentialSet('eu', platform({ connectedAccounts: ['acct_1A'] }), 'client-1'),
        );
        expect(problems).toEqual([
          {
            path: 'connectedAccounts[0]',
            reason: 'connected-account-not-accessible',
            message: 'Not connected to this platform, or the key lacks read access to connected accounts.',
          },
        ]);
      },
    );

    it('an authentication error on a listed account keeps secret-key-rejected', async () => {
      mockStripe.set.accounts.retrieve.mockRejectedValueOnce(AUTHENTICATION());
      const problems = await problemsOf(
        admin.loadCredentialSet('eu', platform({ connectedAccounts: ['acct_1A'] }), 'client-1'),
      );
      expect(problems).toEqual([expect.objectContaining({ path: 'secretKey', reason: 'secret-key-rejected' })]);
    });

    it('no submitted value reaches a problem, an answer or a logged line', async () => {
      mockStripe.set.webhookEndpoints.create.mockRejectedValueOnce(
        Object.assign(PERMISSION(), { raw: { message: SK } }),
      );
      const body = platform({ connectedAccounts: ['acct_1Secretish'], nickname: SK });
      const refused = await problemsOf(admin.loadCredentialSet('eu', body, 'client-1'));
      await problemsOf(admin.loadCredentialSet('eu', platform({ connectedAccounts: ['acct_1Secretish'] }), 'client-1'));
      const loaded = await admin.loadCredentialSet(
        'eu',
        platform({ connectedAccounts: ['acct_1Secretish'] }),
        'client-1',
      );
      for (const output of [JSON.stringify(refused), JSON.stringify(loaded), everythingLogged()]) {
        expect(output).not.toContain(SK);
        expect(output).not.toContain(WHSEC_NEW);
      }
      expect(JSON.stringify(audits())).not.toContain('acct_1Secretish');
    });

    it('a Stripe error is logged by type, code, status and request id only: its message never reaches the log', async () => {
      // A masked key as Stripe writes it in an error message, built at runtime so no literal looks like a key.
      const masked = key('sk', 'test', `${'*'.repeat(20)}z9y8`);
      const text = `No such account: 'acct_1Leaky'; the API key ${masked} cannot access it`;
      const leaky = () =>
        Object.assign(PERMISSION(), {
          message: text,
          code: 'account_invalid',
          requestId: 'req_1Leak',
          raw: { message: text },
        });
      const fields = {
        type: 'StripePermissionError',
        code: 'account_invalid',
        statusCode: 403,
        requestId: 'req_1Leak',
      };

      // The deployment's default key (first: once read, it is cached), the set's own key, and an account it lists:
      // the three places that log one.
      mockStripe.default.accounts.retrieveCurrent.mockRejectedValueOnce(leaky());
      await expect(admin.loadCredentialSet('mx', standalone(), 'client-1')).rejects.toMatchObject({
        code: 'DefaultAccountUnreadable',
      });
      mockStripe.set.accounts.retrieveCurrent.mockRejectedValueOnce(leaky());
      await problemsOf(admin.loadCredentialSet('eu', platform(), 'client-1'));
      mockStripe.set.accounts.retrieve.mockRejectedValueOnce(leaky());
      await problemsOf(admin.loadCredentialSet('eu', platform({ connectedAccounts: ['acct_1A'] }), 'client-1'));

      expect(log.warn.mock.calls.map(([, meta]) => (meta as { error: unknown }).error)).toEqual([
        fields,
        fields,
        fields,
      ]);
      const logged = everythingLogged();
      for (const leak of ['acct_1Leaky', masked, 'z9y8', 'No such account']) expect(logged).not.toContain(leak);
    });

    describe('replaceUnverified: a document that does not verify is never trusted', () => {
      const tampered = () =>
        putRaw(
          'set-eu',
          {
            payload: {
              ...setPayload('eu', {
                account: 'acct_1Foreign',
                connectedAccounts: ['acct_1Stolen'],
                ...withEndpoint('eu'),
              }),
            },
            signature: { kid: 'v1', mac: 'AAAA' },
          },
          2,
        );

      it('a full replaceUnverified load writes only the request values; the stored endpoint is never touched', async () => {
        tampered();
        const result = await admin.loadCredentialSet(
          'eu',
          platform({ connectedAccounts: ['acct_1A'], replaceUnverified: true }),
          'client-1',
        );
        const stored = payloadOf('set-eu');
        expect(stored.account).toBe('acct_1Platform');
        expect(stored.connectedAccounts).toEqual(['acct_1A']);
        expect(stored.webhookEndpointId).toBe('we_1New');
        expect(decrypt('set-eu', 'webhookSigningSecret', stored.webhookSigningSecret)).toEqual({
          ok: true,
          value: WHSEC_NEW,
        });
        expect(mockStripe.set.webhookEndpoints.update).not.toHaveBeenCalled();
        expect(result).toMatchObject({ lastValid: 'absent', removedFromList: 0 });
        expect(audits()[0][1]).toMatchObject({ replaceUnverified: true, removedFromList: 0 });
        expect((await store.loadConfiguration()).sets.get('eu')?.account).toBe('acct_1Platform');
      });

      it('with a last valid version, a changed account or mode is refused', async () => {
        putSet('eu', { connectedAccounts: ['acct_1A'] });
        await store.loadConfiguration();
        tampered();
        ACCOUNT_OF[SK_US] = 'acct_1Us';
        expect(
          await problemsOf(
            admin.loadCredentialSet(
              'eu',
              platform({ account: 'acct_1Us', secretKey: SK_US, replaceUnverified: true }),
              'client-1',
            ),
          ),
        ).toContainEqual({ path: 'account', reason: 'account-change-unsupported' });
        expect(
          await problemsOf(
            admin.loadCredentialSet('eu', platform({ mode: 'standalone', replaceUnverified: true }), 'client-1'),
          ),
        ).toContainEqual({ path: 'mode', reason: 'mode-change-unsupported' });
      });

      it('the list is exactly what is sent: removed accounts counted, their stores named; a preview says the same and writes nothing', async () => {
        putSet('eu', { connectedAccounts: ['acct_1A', 'acct_1B', 'acct_1C'] });
        put('routing', {
          stores: { 'store-b': { set: 'eu', account: 'acct_1B' }, 'store-a': { set: 'eu', account: 'acct_1A' } },
        });
        put('rules', { stores: {}, countries: {} });
        await store.loadConfiguration();
        tampered();

        const preview = await admin.loadCredentialSet(
          'eu',
          platform({ connectedAccounts: ['acct_1A'], replaceUnverified: true, preview: true }),
          'client-1',
        );
        expect(preview).toEqual({
          preview: true,
          changes: {
            ref: 'eu',
            operation: 'reload-set',
            added: 0,
            webhookEndpoint: 'would-create',
            removedFromList: 2,
            storesRoutedToRemoved: ['store-b'],
            lastValid: 'present',
          },
        });
        expect(mockStripe.set.webhookEndpoints.create).not.toHaveBeenCalled();
        expect(mockCommercetools.write).not.toHaveBeenCalled();
        expect(audits()).toHaveLength(0);

        const result = await admin.loadCredentialSet(
          'eu',
          platform({ connectedAccounts: ['acct_1A'], replaceUnverified: true }),
          'client-1',
        );
        expect(payloadOf('set-eu').connectedAccounts).toEqual(['acct_1A']);
        expect(result).toMatchObject({ removedFromList: 2, storesRoutedToRemoved: ['store-b'], lastValid: 'present' });
        expect(audits()[0][1]).toMatchObject({ replaceUnverified: true, removedFromList: 2 });
      });

      it('without the flag a shorter list is still unioned', async () => {
        putSet('eu', { connectedAccounts: ['acct_1A', 'acct_1B'] });
        await admin.loadCredentialSet(
          'eu',
          platform({ connectedAccounts: ['acct_1A'], replaceUnverified: true }),
          'client-1',
        );
        expect(payloadOf('set-eu').connectedAccounts).toEqual(['acct_1A', 'acct_1B']);
      });

      it('an interrupted write (create done, signing update not) is resumed with the flag, replaying the same endpoint', async () => {
        mockCommercetools.failWrite = (draft) => draft.version === 1;
        await expect(admin.loadCredentialSet('eu', platform(), 'client-1')).rejects.toMatchObject({
          httpErrorStatus: 409,
        });
        await expect(admin.loadCredentialSet('eu', platform(), 'client-1')).rejects.toMatchObject({
          code: 'DocumentUnverified',
          fields: { key: 'set-eu', reason: 'unsigned' },
        });
        await admin.loadCredentialSet('eu', platform({ replaceUnverified: true }), 'client-1');
        const keys = mockStripe.set.webhookEndpoints.create.mock.calls.map(
          ([, options]) => (options as { idempotencyKey: string }).idempotencyKey,
        );
        expect(keys).toHaveLength(2);
        expect(keys[1]).toBe(keys[0]);
        expect(payloadOf('set-eu').webhookEndpointId).toBe('we_1New');
      });

      describe('every listed account is checked again, kept or new', () => {
        beforeEach(async () => {
          putSet('eu', { connectedAccounts: ['acct_1A', 'acct_1B'] });
          await store.loadConfiguration(); // the last valid list: acct_1A and acct_1B
          tampered();
        });
        const reload = () =>
          admin.loadCredentialSet(
            'eu',
            platform({ connectedAccounts: ['acct_1A', 'acct_1B'], replaceUnverified: true }),
            'client-1',
          );

        it('a kept account another set now lists is refused', async () => {
          putSet('us', { account: 'acct_1Us', connectedAccounts: ['acct_1B'] }, SK_US);
          expect(await problemsOf(reload())).toEqual([
            { path: 'connectedAccounts[1]', reason: 'account-listed-by-another-set' },
          ]);
          expect(mockStripe.set.webhookEndpoints.create).not.toHaveBeenCalled();
        });

        it('a kept account that is the default account is refused', async () => {
          mockStripe.default.accounts.retrieveCurrent.mockResolvedValue({ id: 'acct_1A' });
          expect(await problemsOf(reload())).toEqual([{ path: 'connectedAccounts[0]', reason: 'account-is-default' }]);
        });

        it('a kept account another set claims while the set is written is a 409 account-in-several-sets', async () => {
          mockCommercetools.failWrite = (draft) => {
            if (draft.key === 'set-eu') putSet('us', { account: 'acct_1Us', connectedAccounts: ['acct_1A'] }, SK_US);
            return false;
          };
          await expect(reload()).rejects.toMatchObject({
            code: 'ConfigurationConflict',
            httpErrorStatus: 409,
            fields: { key: 'set-eu', reason: 'account-in-several-sets', path: 'connectedAccounts[0]' },
          });
        });

        it('kept accounts are not counted as added, and are not checked with Stripe again', async () => {
          const result = await reload();
          expect(result).toMatchObject({ added: 0, removedFromList: 0, lastValid: 'present' });
          expect(mockStripe.set.accounts.retrieve).not.toHaveBeenCalled();
        });
      });

      describe('a set document deleted while this process holds its last valid version is a replacement', () => {
        beforeEach(async () => {
          putSet('eu', { connectedAccounts: ['acct_1A', 'acct_1B'] });
          put('routing', {
            stores: { 'store-b': { set: 'eu', account: 'acct_1B' }, 'store-a': { set: 'eu', account: 'acct_1A' } },
          });
          put('rules', { stores: {}, countries: {} });
          await store.loadConfiguration(); // the last valid set: acct_1Platform, platform, acct_1A and acct_1B
          mockDb.delete('set-eu');
          ACCOUNT_OF[SK_US] = 'acct_1Us';
        });

        it('a deleted set re-created with another account is refused without the flag', async () => {
          for (const body of [platform({ account: 'acct_1Us', secretKey: SK_US }), platform()]) {
            await expect(admin.loadCredentialSet('eu', body, 'client-1')).rejects.toMatchObject({
              code: 'DocumentMissing',
              httpErrorStatus: 409,
              fields: { key: 'set-eu', reason: 'missing' },
            });
          }
          expect(mockCommercetools.write).not.toHaveBeenCalled();
          expect(mockStripe.set.webhookEndpoints.create).not.toHaveBeenCalled();
          expect(mockDb.has('set-eu')).toBe(false);
        });

        it('a deleted set re-created with the flag but another account is refused too; its own account reports what it drops', async () => {
          expect(
            await problemsOf(
              admin.loadCredentialSet(
                'eu',
                platform({ account: 'acct_1Us', secretKey: SK_US, replaceUnverified: true }),
                'client-1',
              ),
            ),
          ).toContainEqual({ path: 'account', reason: 'account-change-unsupported' });
          expect(
            await problemsOf(
              admin.loadCredentialSet('eu', platform({ mode: 'standalone', replaceUnverified: true }), 'client-1'),
            ),
          ).toContainEqual({ path: 'mode', reason: 'mode-change-unsupported' });
          expect(mockCommercetools.write).not.toHaveBeenCalled();

          const body = platform({ connectedAccounts: ['acct_1A'], replaceUnverified: true });
          const replaced = { removedFromList: 1, storesRoutedToRemoved: ['store-b'], lastValid: 'present' };
          const preview = await admin.loadCredentialSet('eu', { ...body, preview: true }, 'client-1');
          expect(preview).toEqual({
            preview: true,
            changes: { ref: 'eu', operation: 'reload-set', added: 0, webhookEndpoint: 'would-create', ...replaced },
          });
          expect(mockCommercetools.write).not.toHaveBeenCalled();

          const result = await admin.loadCredentialSet('eu', body, 'client-1');
          expect(result).toMatchObject(replaced);
          expect(payloadOf('set-eu').connectedAccounts).toEqual(['acct_1A']);
          expect(auditLevels()).toEqual([['set-eu', 'warn']]);
          expect(audits()[0][1]).toMatchObject({
            operation: 'reload-set',
            replaceUnverified: true,
            removedFromList: 1,
            stores: ['store-b'],
          });
        });
      });
    });

    it('a preview runs the read checks only: no endpoint, no write, no audit', async () => {
      const preview = await admin.loadCredentialSet(
        'eu',
        platform({ connectedAccounts: ['acct_1A'], preview: true }),
        'client-1',
      );
      expect(preview).toEqual({
        preview: true,
        changes: { ref: 'eu', operation: 'load-set', added: 1, webhookEndpoint: 'would-create' },
      });
      expect(mockStripe.set.accounts.retrieveCurrent).toHaveBeenCalled();
      expect(mockStripe.set.accounts.retrieve).toHaveBeenCalledWith('acct_1A');
      expect(mockStripe.set.webhookEndpoints.create).not.toHaveBeenCalled();
      expect(mockDb.size).toBe(0);
      expect(audits()).toHaveLength(0);
    });

    it('a reload preview of a set with a stored endpoint says would-update and calls no webhook endpoint', async () => {
      putSet('eu', { connectedAccounts: ['acct_1A'], ...withEndpoint('eu') });
      const before = payloadOf('set-eu');
      const preview = await admin.loadCredentialSet(
        'eu',
        platform({ connectedAccounts: ['acct_1A'], preview: true }),
        'client-1',
      );
      expect(preview).toEqual({
        preview: true,
        changes: { ref: 'eu', operation: 'reload-set', added: 0, webhookEndpoint: 'would-update' },
      });
      expect(mockStripe.set.webhookEndpoints.retrieve).not.toHaveBeenCalled();
      expect(mockStripe.set.webhookEndpoints.update).not.toHaveBeenCalled();
      expect(mockStripe.set.webhookEndpoints.create).not.toHaveBeenCalled();
      expect(mockCommercetools.write).not.toHaveBeenCalled();
      expect(payloadOf('set-eu')).toEqual(before);
      expect(audits()).toHaveLength(0);
    });
  });

  describe('rotateSecretKey', () => {
    beforeEach(() => putSet('eu', { connectedAccounts: ['acct_1A'], ...withEndpoint('eu') }));

    it('re-encrypts only the secret key, keeps every other field and re-signs; the reader verifies it', async () => {
      const before = payloadOf('set-eu');
      const result = await admin.rotateSecretKey('eu', { secretKey: SK_NEW }, 'client-1');
      const after = payloadOf('set-eu');
      expect(decrypt('set-eu', 'secretKey', after.secretKey)).toEqual({ ok: true, value: SK_NEW });
      expect(after.webhookSigningSecret).toBe(before.webhookSigningSecret);
      expect({ ...after, secretKey: null }).toEqual({ ...before, secretKey: null });
      expect(result).toMatchObject({
        set: { version: 2, secretKeyLast4: 'NEW1' },
        webhookEndpoint: { id: 'we_1Old', status: 'checked' },
      });
      expect(audits()[0][1]).toMatchObject({ operation: 'rotate-secret-key', fields: ['secretKey'] });
      expect(auditLevels()).toEqual([['set-eu', 'warn']]);
      expect((await store.loadConfiguration()).sets.get('eu')?.secretKey()).toBe(SK_NEW);
      expect(mockStripe.default.accounts.retrieveCurrent).not.toHaveBeenCalled();
    });

    it('proves the new key can write the endpoint by resending its current url and events unchanged, with no service URL', async () => {
      delete process.env.CONNECT_SERVICE_URL;
      await admin.rotateSecretKey('eu', { secretKey: SK_NEW }, 'client-1');
      expect(mockStripe.keys).toEqual([SK_NEW]);
      expect(mockStripe.set.webhookEndpoints.retrieve).toHaveBeenCalledWith('we_1Old');
      expect(mockStripe.set.webhookEndpoints.update).toHaveBeenCalledWith('we_1Old', {
        url: 'https://old-host.example.net/stripe/webhooks/eu',
        enabled_events: ['charge.succeeded', 'invoice.paid'],
      });
    });

    it.each([
      ['retrieve', () => mockStripe.set.webhookEndpoints.retrieve.mockRejectedValue(PERMISSION())],
      ['update', () => mockStripe.set.webhookEndpoints.update.mockRejectedValue(PERMISSION())],
    ])('a permission error on the %s refuses the rotation, nothing written', async (_, setup) => {
      setup();
      expect(await problemsOf(admin.rotateSecretKey('eu', { secretKey: SK_NEW }, 'client-1'))).toEqual([
        expect.objectContaining({ path: 'secretKey', reason: 'secret-key-cannot-write-webhook-endpoints' }),
      ]);
      expect(mockDb.get('set-eu')?.version).toBe(1);
    });

    it('an endpoint missing in Stripe does not block the rotation: status missing', async () => {
      mockStripe.set.webhookEndpoints.retrieve.mockRejectedValue(MISSING());
      expect(await admin.rotateSecretKey('eu', { secretKey: SK_NEW }, 'client-1')).toMatchObject({
        webhookEndpoint: { status: 'missing' },
      });
      expect(mockDb.get('set-eu')?.version).toBe(2);
    });

    it('with no stored endpoint nothing is called: not-checked', async () => {
      putSet('us', { account: 'acct_1Us' }, SK_US);
      ACCOUNT_OF[SK_NEW] = 'acct_1Us';
      const result = await admin.rotateSecretKey('us', { secretKey: SK_NEW }, 'client-1');
      ACCOUNT_OF[SK_NEW] = 'acct_1Platform';
      expect(result).toMatchObject({ webhookEndpoint: { id: null, status: 'not-checked' } });
      expect(mockStripe.set.webhookEndpoints.retrieve).not.toHaveBeenCalled();
    });

    it.each([
      ['a key of another account', SK_US, 'secret-key-other-account'],
      ['a key of the other mode', SK_LIVE, 'key-mode-mismatch'],
    ])('%s is refused', async (_, secretKey, reason) => {
      expect(await problemsOf(admin.rotateSecretKey('eu', { secretKey }, 'client-1'))).toContainEqual(
        expect.objectContaining({ path: 'secretKey', reason }),
      );
    });

    it('an unknown set is a 404, an unverified one a 409', async () => {
      await expect(admin.rotateSecretKey('zz', { secretKey: SK_NEW }, 'client-1')).rejects.toMatchObject({
        code: 'SetNotFound',
        httpErrorStatus: 404,
      });
      putRaw('set-eu', { payload: payloadOf('set-eu'), signature: { kid: 'v1', mac: 'AAAA' } }, 2);
      await expect(admin.rotateSecretKey('eu', { secretKey: SK_NEW }, 'client-1')).rejects.toMatchObject({
        code: 'DocumentUnverified',
        httpErrorStatus: 409,
      });
    });

    it('a tampered set with a changed account plus a replaceUnverified rotation is refused, nothing written', async () => {
      putRaw(
        'set-eu',
        { payload: { ...payloadOf('set-eu'), account: 'acct_1Foreign' }, signature: { kid: 'v1', mac: 'AAAA' } },
        2,
      );
      expect(
        await problemsOf(
          admin.rotateSecretKey('eu', { secretKey: SK_NEW, replaceUnverified: true } as never, 'client-1'),
        ),
      ).toContainEqual({ path: 'replaceUnverified', reason: 'not-allowed-on-rotation' });
      expect(mockCommercetools.write).not.toHaveBeenCalled();
    });

    it('an unknown body field is refused', async () => {
      expect(
        await problemsOf(admin.rotateSecretKey('eu', { secretKey: SK_NEW, account: 'acct_1X' } as never, 'client-1')),
      ).toContainEqual({
        path: 'account',
        reason: 'unknown-field',
      });
    });
  });

  describe('rotateWebhookSigningSecret', () => {
    beforeEach(() => putSet('eu', withEndpoint('eu')));

    it('re-encrypts the signing secret, calls no Stripe API and re-signs', async () => {
      const result = await admin.rotateWebhookSigningSecret('eu', { webhookSigningSecret: WHSEC_NEW }, 'client-1');
      expect(decrypt('set-eu', 'webhookSigningSecret', payloadOf('set-eu').webhookSigningSecret)).toEqual({
        ok: true,
        value: WHSEC_NEW,
      });
      expect(result).toMatchObject({ set: { webhookSigningSecretLast4: 'NEW2' } });
      expect(mockStripe.keys).toEqual([]);
      expect(audits()[0][1]).toMatchObject({
        operation: 'rotate-webhook-signing-secret',
        fields: ['webhookSigningSecret'],
      });
      expect(auditLevels()).toEqual([['set-eu', 'warn']]);
      expect((await store.loadConfiguration()).sets.get('eu')?.webhookSigningSecret?.()).toBe(WHSEC_NEW);
    });

    it('a value that is not whsec_ is refused', async () => {
      expect(
        await problemsOf(admin.rotateWebhookSigningSecret('eu', { webhookSigningSecret: SK }, 'client-1')),
      ).toEqual([{ path: 'webhookSigningSecret', reason: 'invalid-format' }]);
    });
  });

  describe('applyConfiguration', () => {
    beforeEach(() => {
      putSet('eu', { connectedAccounts: ['acct_1Listed'] });
      putSet('mx', { mode: 'standalone', account: 'acct_1Merchant' }, SK_MX);
    });

    const routingStores = () => (payloadOf('routing') as { stores: Payload }).stores;

    it('assigns a store under a standalone set; rules is created empty first, then routing', async () => {
      const result = await admin.applyConfiguration(
        { stores: { 'store-mx': { set: 'mx', account: 'acct_1Merchant' } } },
        'client-1',
      );
      expect(mockCommercetools.write.mock.calls.map(([draft]) => [draft.key, draft.version])).toEqual([
        ['rules', 0],
        ['rules', 1],
        ['routing', 0],
        ['routing', 1],
      ]);
      expect(payloadOf('rules')).toEqual({ stores: {}, countries: {} });
      expect(routingStores()).toEqual({ 'store-mx': { set: 'mx', account: 'acct_1Merchant' } });
      expect(result).toMatchObject({
        preview: false,
        changes: {
          routing: { added: ['store-mx'], changed: [], unchanged: 0 },
          documentsCreated: ['rules', 'routing'],
        },
        written: [
          { key: 'rules', version: 2 },
          { key: 'routing', version: 2 },
        ],
      });
      const snapshot = await store.loadConfiguration();
      expect(snapshot.stores.get('store-mx')).toEqual({ status: 'routed', setRef: 'mx', account: 'acct_1Merchant' });
      expect(snapshot.refuseAll).toBeUndefined();
      expect(mockStripe.default.accounts.retrieveCurrent).not.toHaveBeenCalled();
    });

    it('a store under a platform set to an unlisted account grows the list first, checked with Stripe, then routes it', async () => {
      const result = await admin.applyConfiguration(
        { stores: { 'store-de': { set: 'eu', account: 'acct_1New' } } },
        'client-1',
      );
      expect(mockCommercetools.write.mock.calls.map(([draft]) => draft.key)).toEqual([
        'set-eu',
        'rules',
        'rules',
        'routing',
        'routing',
      ]);
      expect(payloadOf('set-eu').connectedAccounts).toEqual(['acct_1Listed', 'acct_1New']);
      expect(mockStripe.keys).toEqual([SK]);
      expect(mockStripe.set.accounts.retrieve).toHaveBeenCalledWith('acct_1New');
      expect(mockStripe.default.accounts.retrieveCurrent).toHaveBeenCalled();
      expect(result.changes.sets).toEqual([{ ref: 'eu', added: 1 }]);
      expect(audits().map(([, meta]) => (meta as Payload).key)).toEqual(['set-eu', 'rules', 'routing']);
      expect((await store.loadConfiguration()).stores.get('store-de')).toEqual({
        status: 'routed',
        setRef: 'eu',
        account: 'acct_1New',
      });
    });

    it('a listed account is not checked with Stripe again', async () => {
      await admin.applyConfiguration({ stores: { 'store-de': { set: 'eu', account: 'acct_1Listed' } } }, 'client-1');
      expect(mockStripe.keys).toEqual([]);
      expect(mockCommercetools.write.mock.calls.map(([draft]) => draft.key)).not.toContain('set-eu');
    });

    it('rules written first create an empty routing with them', async () => {
      await admin.applyConfiguration({ rules: { countries: { DE: { captureMethod: 'manual' } } } }, 'client-1');
      expect(payloadOf('rules')).toEqual({ stores: {}, countries: { DE: { captureMethod: 'manual' } } });
      expect(payloadOf('routing')).toEqual({ stores: {} });
    });

    it('is an upsert: entries not in the request stay, a reassigned store never shrinks a list', async () => {
      put('routing', {
        stores: {
          constructor: { set: 'mx', account: 'acct_1Merchant' },
          'store-de': { set: 'eu', account: 'acct_1Listed' },
        },
      });
      put('rules', {
        stores: { 'store-de': { captureMethod: 'manual', flowType: 'deferred' } },
        countries: { MX: { captureMethod: 'manual' } },
      });
      const result = await admin.applyConfiguration(
        {
          stores: { 'store-de': { set: 'mx', account: 'acct_1Merchant' } },
          rules: { stores: { 'store-de': { captureMethod: 'automatic' } } },
        },
        'client-1',
      );
      expect(routingStores()).toEqual({
        constructor: { set: 'mx', account: 'acct_1Merchant' },
        'store-de': { set: 'mx', account: 'acct_1Merchant' },
      });
      expect(payloadOf('rules')).toEqual({
        stores: { 'store-de': { captureMethod: 'automatic' } },
        countries: { MX: { captureMethod: 'manual' } },
      });
      expect(payloadOf('set-eu').connectedAccounts).toEqual(['acct_1Listed']);
      expect(result.changes).toMatchObject({
        routing: { added: [], changed: ['store-de'], unchanged: 1 },
        rules: { stores: { added: [], changed: ['store-de'] }, countries: { added: [], changed: [] } },
        documentsCreated: [],
      });
    });

    it('sets and clears the option for unmapped stores', async () => {
      const on = await admin.applyConfiguration({ defaultAccountForUnmappedStores: true }, 'client-1');
      expect(payloadOf('routing')).toEqual({ stores: {}, defaultAccountForUnmappedStores: true });
      expect(on.changes.routing.defaultAccountForUnmappedStores).toEqual({ before: null, after: true });
      await admin.applyConfiguration({ defaultAccountForUnmappedStores: false }, 'client-1');
      expect(payloadOf('routing')).toEqual({ stores: {}, defaultAccountForUnmappedStores: false });
      expect((await store.loadConfiguration()).defaultAccountForUnmappedStores).toBe(false);
    });

    it('stores the validator output: a canonicalized value is stored as canonical', async () => {
      await admin.applyConfiguration(
        { rules: { countries: { AT: { euBankTransferCountry: 'de', setupFutureUsage: ' OFF_SESSION ' } } } },
        'client-1',
      );
      expect(payloadOf('rules')).toMatchObject({
        countries: { AT: { euBankTransferCountry: 'DE', setupFutureUsage: 'off_session' } },
      });
    });

    it.each([
      [
        { rules: { stores: { 'store-de': { captureMethod: 'Manual' } } } },
        { path: 'rules.stores["store-de"].captureMethod', reason: 'invalid-value' },
      ],
      [
        { rules: { stores: { 'store-de': { collectBillingAddress: 'auto' } } } },
        { path: 'rules.stores["store-de"].collectBillingAddress', reason: 'ignored-field' },
      ],
      [
        { rules: { stores: { 'store-de': { bankTransfer: true } } } },
        { path: 'rules.stores["store-de"].bankTransfer', reason: 'unknown-field' },
      ],
      [
        { rules: { countries: { DE: { flowType: 'pi_first', setupFutureUsage: 'off_session' } } } },
        { path: 'rules.countries["DE"].setupFutureUsage', reason: 'conflicting-fields' },
      ],
      [{ rules: { countries: { de: {} } } }, { path: 'rules.countries[0]', reason: 'invalid-country' }],
      [{ rules: { regions: {} } }, { path: 'rules.regions', reason: 'unknown-field' }],
      [
        { stores: { 'a b': { set: 'mx', account: 'acct_1Merchant' } } },
        { path: 'stores[0]', reason: 'invalid-store-key' },
      ],
      [
        { stores: { 'store-x': { set: 'MX', account: 'acct_1Merchant' } } },
        { path: 'stores["store-x"].set', reason: 'invalid-set-ref' },
      ],
      [
        { stores: { 'store-x': { set: 'mx', account: 'merchant' } } },
        { path: 'stores["store-x"].account', reason: 'invalid-format' },
      ],
      [
        { stores: { 'store-x': { set: 'zz', account: 'acct_1Merchant' } } },
        { path: 'stores["store-x"].set', reason: 'set-unavailable' },
      ],
      [
        { stores: { 'store-x': { set: 'mx', account: 'acct_1Other' } } },
        { path: 'stores["store-x"]', reason: 'account-mismatch' },
      ],
      [
        { stores: { 'store-x': { set: 'eu', account: 'acct_1Merchant' } } },
        { path: 'stores["store-x"].account', reason: 'account-owned-by-set' },
      ],
      [
        { stores: { 'store-x': { set: 'eu', account: 'acct_1Platform' } } },
        { path: 'stores["store-x"]', reason: 'platform-own-account-not-routable' },
      ],
      [
        { stores: { 'store-x': { set: 'mx', account: 'acct_1Merchant', extra: 1 } } },
        { path: 'stores["store-x"].extra', reason: 'unknown-field' },
      ],
      [{ zones: {} }, { path: 'zones', reason: 'unknown-field' }],
    ])('refuses %j, nothing written', async (body, problem) => {
      expect(await problemsOf(admin.applyConfiguration(body as never, 'client-1'))).toContainEqual(problem);
      expect(mockCommercetools.write).not.toHaveBeenCalled();
    });

    it('validates a whole mapping before any write or Stripe call: one bad entry among 250 is listed alone', async () => {
      const stores = Object.fromEntries(
        Array.from({ length: 250 }, (_, i) => [
          `store-${i}`,
          { set: 'eu', account: i === 137 ? 'acct_1Merchant' : 'acct_1New' },
        ]),
      );
      const problems = await problemsOf(admin.applyConfiguration({ stores }, 'client-1'));
      expect(problems).toEqual([{ path: 'stores["store-137"].account', reason: 'account-owned-by-set' }]);
      expect(mockCommercetools.write).not.toHaveBeenCalled();
      expect(mockStripe.keys).toEqual([]);
    });

    it('a preview returns the same changes and writes nothing', async () => {
      const body = {
        stores: { 'store-de': { set: 'eu', account: 'acct_1New' } },
        rules: { countries: { DE: { captureMethod: 'manual' } } },
      };
      const preview = await admin.applyConfiguration({ ...body, preview: true }, 'client-1');
      expect(mockCommercetools.write).not.toHaveBeenCalled();
      expect(audits()).toHaveLength(0);
      const applied = await admin.applyConfiguration(body, 'client-1');
      expect(preview).toEqual({ preview: true, changes: applied.changes });
    });

    it('a 409 on routing after rules were written answers 409, keeps rules, and the same request then succeeds', async () => {
      mockCommercetools.failWrite = (draft) => draft.key === 'routing';
      const body = {
        stores: { 'store-mx': { set: 'mx', account: 'acct_1Merchant' } },
        rules: { countries: { MX: { captureMethod: 'manual' } } },
      };
      await expect(admin.applyConfiguration(body, 'client-1')).rejects.toMatchObject({
        code: 'ConfigurationConflict',
        httpErrorStatus: 409,
      });
      expect(payloadOf('rules')).toEqual({ stores: {}, countries: { MX: { captureMethod: 'manual' } } });
      await admin.applyConfiguration(body, 'client-1');
      expect(routingStores()).toEqual({ 'store-mx': { set: 'mx', account: 'acct_1Merchant' } });
    });

    describe('documents that do not verify', () => {
      beforeEach(() => {
        put('routing', {
          stores: {
            'store-old': { set: 'mx', account: 'acct_1Merchant' },
            'store-mx': { set: 'mx', account: 'acct_1Merchant' },
          },
        });
        put('rules', { stores: {}, countries: {} });
      });
      const tamperRouting = () =>
        putRaw(
          'routing',
          {
            payload: { stores: { 'store-evil': { set: 'eu', account: 'acct_1Evil' } } },
            signature: { kid: 'v1', mac: 'AAAA' },
          },
          2,
        );

      it('an unverified routing blocks an apply that writes it, unless replaceUnverified; then the base is empty', async () => {
        await store.loadConfiguration();
        tamperRouting();
        const body = { stores: { 'store-mx': { set: 'mx', account: 'acct_1Merchant' } } };
        await expect(admin.applyConfiguration(body, 'client-1')).rejects.toMatchObject({
          code: 'DocumentUnverified',
          fields: { key: 'routing' },
        });
        const preview = await admin.applyConfiguration({ ...body, replaceUnverified: true, preview: true }, 'client-1');
        expect(preview.changes.storesLosingRouting).toEqual(['store-old']);
        await admin.applyConfiguration({ ...body, replaceUnverified: true }, 'client-1');
        expect(routingStores()).toEqual({ 'store-mx': { set: 'mx', account: 'acct_1Merchant' } });
        expect(audits().find(([, meta]) => (meta as Payload).key === 'routing')?.[1]).toMatchObject({
          replaceUnverified: true,
        });
      });

      describe('replacing routing: the option before the write is the one in force, or unknown', () => {
        const replace = { stores: { 'store-mx': { set: 'mx', account: 'acct_1Merchant' } }, replaceUnverified: true };
        const routingAuditLine = () => audits().find(([, meta]) => (meta as Payload).key === 'routing')?.[1] as Payload;
        const optionInForce = async (value: boolean) => {
          put('routing', {
            stores: { 'store-mx': { set: 'mx', account: 'acct_1Merchant' } },
            defaultAccountForUnmappedStores: value,
          });
          await store.loadConfiguration(); // this process now holds a valid routing with the option
          tamperRouting();
        };

        it('an option in force left out of the request is named, before and after, in the preview and the audit', async () => {
          await optionInForce(true);
          const preview = await admin.applyConfiguration({ ...replace, preview: true }, 'client-1');
          expect(preview.changes.routing.defaultAccountForUnmappedStores).toEqual({ before: true, after: null });
          await admin.applyConfiguration(replace, 'client-1');
          expect(routingAuditLine()).toMatchObject({
            fields: ['stores', 'defaultAccountForUnmappedStores'],
            defaultAccountForUnmappedStores: { before: true, after: null },
            replaceUnverified: true,
          });
        });

        it('an option resent with the value in force is not a change', async () => {
          await optionInForce(true);
          await admin.applyConfiguration({ ...replace, defaultAccountForUnmappedStores: true }, 'client-1');
          expect(routingAuditLine().fields).toEqual(['stores']);
          expect(routingAuditLine()).not.toHaveProperty('defaultAccountForUnmappedStores');
        });

        it('with no valid routing in this process, the audit says the option before is unknown', async () => {
          tamperRouting(); // never read valid by this process
          await admin.applyConfiguration({ ...replace, defaultAccountForUnmappedStores: true }, 'client-1');
          expect(routingAuditLine()).toMatchObject({
            fields: ['stores', 'defaultAccountForUnmappedStores'],
            defaultAccountForUnmappedStores: { before: 'unknown', after: true },
          });
          expect(payloadOf('routing')).toEqual({
            stores: { 'store-mx': { set: 'mx', account: 'acct_1Merchant' } },
            defaultAccountForUnmappedStores: true,
          });
        });
      });

      it('a deleted routing document reports the stores losing routing, and is replaced only with the flag', async () => {
        put('routing', {
          stores: {
            'store-old': { set: 'mx', account: 'acct_1Merchant' },
            'store-mx': { set: 'mx', account: 'acct_1Merchant' },
          },
          defaultAccountForUnmappedStores: true,
        });
        await store.loadConfiguration(); // this process now holds a valid routing
        mockDb.delete('routing');
        const body = { stores: { 'store-mx': { set: 'mx', account: 'acct_1Merchant' } } };
        for (const request of [body, { rules: { countries: { MX: { captureMethod: 'manual' } } } }]) {
          await expect(admin.applyConfiguration(request, 'client-1')).rejects.toMatchObject({
            code: 'DocumentMissing',
            httpErrorStatus: 409,
            fields: { key: 'routing', reason: 'missing' },
          });
        }
        expect(mockCommercetools.write).not.toHaveBeenCalled();

        const preview = await admin.applyConfiguration({ ...body, replaceUnverified: true, preview: true }, 'client-1');
        expect(preview.changes).toMatchObject({
          storesLosingRouting: ['store-old'],
          routing: { defaultAccountForUnmappedStores: { before: true, after: null } },
        });
        expect(mockCommercetools.write).not.toHaveBeenCalled();

        const result = await admin.applyConfiguration({ ...body, replaceUnverified: true }, 'client-1');
        expect(result.changes.storesLosingRouting).toEqual(['store-old']);
        expect(routingStores()).toEqual({ 'store-mx': { set: 'mx', account: 'acct_1Merchant' } });
        expect(auditLevels()).toEqual([['routing', 'warn']]);
        expect(audits()[0][1]).toMatchObject({
          stores: ['store-mx', 'store-old'],
          defaultAccountForUnmappedStores: { before: true, after: null },
          replaceUnverified: true,
        });
      });

      it('a deleted rules document reports the rules left out, and is replaced only with the flag', async () => {
        put('routing', { stores: { 'store-mx': { set: 'mx', account: 'acct_1Merchant' } } });
        put('rules', {
          stores: { 'store-mx': { captureMethod: 'manual' } },
          countries: { MX: { captureMethod: 'manual' }, US: { captureMethod: 'automatic' } },
        });
        await store.loadConfiguration(); // this process now holds valid rules
        mockDb.delete('rules');
        const body = { rules: { countries: { MX: { captureMethod: 'manual' } } } };
        // A routing-only apply would re-create rules too: before this guard, empty, resetting every rule.
        for (const request of [body, { stores: { 'store-mx': { set: 'mx', account: 'acct_1Merchant' } } }]) {
          await expect(admin.applyConfiguration(request, 'client-1')).rejects.toMatchObject({
            code: 'DocumentMissing',
            httpErrorStatus: 409,
            fields: { key: 'rules', reason: 'missing' },
          });
        }
        expect(mockCommercetools.write).not.toHaveBeenCalled();

        const preview = await admin.applyConfiguration({ ...body, replaceUnverified: true, preview: true }, 'client-1');
        expect(preview.changes.rulesLost).toEqual({ stores: ['store-mx'], countries: ['US'] });
        expect(mockCommercetools.write).not.toHaveBeenCalled();

        const result = await admin.applyConfiguration({ ...body, replaceUnverified: true }, 'client-1');
        expect(result.changes.rulesLost).toEqual({ stores: ['store-mx'], countries: ['US'] });
        expect(payloadOf('rules')).toEqual({ stores: {}, countries: { MX: { captureMethod: 'manual' } } });
        expect(auditLevels()).toEqual([['rules', 'warn']]);
        expect(audits()[0][1]).toMatchObject({
          fields: ['stores', 'countries'],
          stores: ['store-mx'],
          countries: ['MX', 'US'],
          replaceUnverified: true,
        });
      });

      it('rules never read valid by this process are still created from the request alone', async () => {
        put('routing', { stores: {} });
        mockDb.delete('rules');
        await store.loadConfiguration(); // routing in force, rules never stored
        const result = await admin.applyConfiguration(
          { rules: { countries: { MX: { captureMethod: 'manual' } } } },
          'client-1',
        );
        expect(result.changes).toMatchObject({ documentsCreated: ['rules'] });
        expect(result.changes).not.toHaveProperty('rulesLost');
        expect(auditLevels()).toEqual([['rules', 'info']]);
      });

      it('a rules-only apply succeeds while routing does not verify, and the reverse', async () => {
        tamperRouting();
        await admin.applyConfiguration({ rules: { countries: { MX: { captureMethod: 'manual' } } } }, 'client-1');
        expect(payloadOf('rules')).toMatchObject({ countries: { MX: { captureMethod: 'manual' } } });
        put('routing', { stores: {} }, 3);
        putRaw('rules', { payload: {}, signature: { kid: 'v1', mac: 'AAAA' } }, 3);
        await admin.applyConfiguration(
          { stores: { 'store-mx': { set: 'mx', account: 'acct_1Merchant' } } },
          'client-1',
        );
        expect(routingStores()).toEqual({ 'store-mx': { set: 'mx', account: 'acct_1Merchant' } });
      });

      it('an unverified set named in an apply is set-unavailable, whatever the flag', async () => {
        putRaw('set-mx', { payload: payloadOf('set-mx'), signature: { kid: 'v1', mac: 'AAAA' } }, 2);
        expect(
          await problemsOf(
            admin.applyConfiguration(
              { stores: { 'store-mx': { set: 'mx', account: 'acct_1Merchant' } }, replaceUnverified: true },
              'client-1',
            ),
          ),
        ).toContainEqual({ path: 'stores["store-mx"].set', reason: 'set-unavailable' });
      });
    });

    it('after growing a list, an account another set claimed meanwhile is a 409; neither rules nor routing is written', async () => {
      mockCommercetools.beforeRead = (read) => {
        if (read === 2) putSet('us', { account: 'acct_1Us', connectedAccounts: ['acct_1New'] }, SK_US);
      };
      jest.spyOn(store, 'loadConfiguration').mockResolvedValue(emptySnapshot());
      await expect(
        admin.applyConfiguration({ stores: { 'store-de': { set: 'eu', account: 'acct_1New' } } }, 'client-1'),
      ).rejects.toMatchObject({
        code: 'ConfigurationConflict',
        fields: { key: 'set-eu', reason: 'account-in-several-sets', path: 'stores["store-de"].account' },
      });
      expect(payloadOf('set-eu').connectedAccounts).toEqual(['acct_1Listed', 'acct_1New']);
      expect(mockDb.has('routing')).toBe(false);
      expect(mockDb.has('rules')).toBe(false);
    });

    it("routing to a listed account another set also claims is refused with the reader's reason", async () => {
      putSet('us', { account: 'acct_1Us', connectedAccounts: ['acct_1Listed'] }, SK_US);
      expect(
        await problemsOf(
          admin.applyConfiguration({ stores: { 'store-de': { set: 'eu', account: 'acct_1Listed' } } }, 'client-1'),
        ),
      ).toEqual([{ path: 'stores["store-de"]', reason: 'account-in-several-sets' }]);
    });

    it("an unverified set's last valid version still owns its account", async () => {
      await store.loadConfiguration();
      putRaw('set-mx', { payload: {}, signature: { kid: 'v1', mac: 'AAAA' } }, 2);
      expect(
        await problemsOf(
          admin.applyConfiguration({ stores: { 'store-de': { set: 'eu', account: 'acct_1Merchant' } } }, 'client-1'),
        ),
      ).toContainEqual({ path: 'stores["store-de"].account', reason: 'account-owned-by-set' });
    });

    it('adding the default account to a list is refused, and an unreadable default account refuses the apply', async () => {
      mockStripe.default.accounts.retrieveCurrent.mockResolvedValueOnce({ id: 'acct_1New' });
      expect(
        await problemsOf(
          admin.applyConfiguration({ stores: { 'store-de': { set: 'eu', account: 'acct_1New' } } }, 'client-1'),
        ),
      ).toEqual([{ path: 'stores["store-de"].account', reason: 'account-is-default' }]);
      start(); // a new process: the default account is read again
      mockStripe.default.accounts.retrieveCurrent.mockRejectedValueOnce(CONNECTION());
      await expect(
        admin.applyConfiguration({ stores: { 'store-de': { set: 'eu', account: 'acct_1New' } } }, 'client-1'),
      ).rejects.toMatchObject({ code: 'DefaultAccountUnreadable' });
      expect(mockCommercetools.write).not.toHaveBeenCalled();
    });

    it('the audit names only what changed: stores and countries changed, and the option before and after', async () => {
      put('routing', {
        stores: {
          'store-de': { set: 'mx', account: 'acct_1Merchant' },
          'store-mx': { set: 'mx', account: 'acct_1Merchant' },
        },
        defaultAccountForUnmappedStores: false,
      });
      put('rules', {
        stores: { 'store-de': { captureMethod: 'manual' } },
        countries: { DE: { captureMethod: 'manual' } },
      });
      await admin.applyConfiguration(
        {
          stores: {
            'store-de': { set: 'mx', account: 'acct_1Merchant' },
            'store-new': { set: 'mx', account: 'acct_1Merchant' },
          },
          rules: {
            stores: { 'store-de': { captureMethod: 'manual' } },
            countries: { DE: { captureMethod: 'automatic' }, AT: { captureMethod: 'manual' } },
          },
          defaultAccountForUnmappedStores: true,
        },
        'client-1',
      );
      const byKey = Object.fromEntries(audits().map(([, meta]) => [(meta as Payload).key, meta as Payload]));
      expect(byKey.routing).toMatchObject({
        fields: ['stores', 'defaultAccountForUnmappedStores'],
        stores: ['store-new'],
        defaultAccountForUnmappedStores: { before: false, after: true },
      });
      expect(byKey.rules).toMatchObject({ fields: ['countries'], stores: [], countries: ['AT', 'DE'] });

      log.info.mockClear();
      log.warn.mockClear();
      await admin.applyConfiguration({ defaultAccountForUnmappedStores: true }, 'client-1');
      expect(audits()[0][1]).toMatchObject({ key: 'routing', fields: [], stores: [] });
      expect(audits()[0][1]).not.toHaveProperty('defaultAccountForUnmappedStores');
    });

    it('a change of where money settles is logged at warn; rules, and a routing that changes nothing, at info', async () => {
      await admin.applyConfiguration({ rules: { countries: { DE: { captureMethod: 'manual' } } } }, 'client-1');
      expect(auditLevels()).toEqual([
        ['rules', 'info'],
        ['routing', 'info'], // created empty with the rules
      ]);

      log.info.mockClear();
      log.warn.mockClear();
      await admin.applyConfiguration({ defaultAccountForUnmappedStores: true }, 'client-1');
      await admin.applyConfiguration({ defaultAccountForUnmappedStores: true }, 'client-1'); // unchanged
      await admin.applyConfiguration({ stores: { 'store-de': { set: 'eu', account: 'acct_1New' } } }, 'client-1');
      expect(auditLevels()).toEqual([
        ['routing', 'warn'],
        ['routing', 'info'],
        ['set-eu', 'warn'],
        ['routing', 'warn'],
      ]);
    });

    it('a rules-only apply never reads the default account', async () => {
      await admin.applyConfiguration({ rules: { stores: { 'store-de': { captureMethod: 'manual' } } } }, 'client-1');
      expect(mockStripe.default.accounts.retrieveCurrent).not.toHaveBeenCalled();
    });

    // The example docs/multi-account hands merchants must be accepted by this reader as it ships: a copy sent as-is
    // is a preview that writes nothing, and the mapping in it is one the reader would apply. It lives inside
    // processor/ because `commercetools connect validate` builds and tests each application alone, with no other
    // folder of the repository present.
    it('accepts the example configuration file as a preview: nothing written, every store routed', async () => {
      const raw = readFileSync(join(__dirname, '../../../examples/multi-account-configuration.json'), 'utf8');
      expect(raw).not.toMatch(/\b(sk|rk|pk)_(test|live)_|whsec_/);
      const example = JSON.parse(raw) as ApplyBody;
      expect(example.preview).toBe(true);
      putSet('connect-1', {
        account: 'acct_1ExamplePlatform',
        mode: 'platform',
        connectedAccounts: ['acct_1ExampleConnected1', 'acct_1ExampleConnected2'],
      });
      putSet('set-a', { mode: 'standalone', account: 'acct_1ExampleStandaloneA' }, SK_MX);
      mockCommercetools.write.mockClear();

      const result = await admin.applyConfiguration(example, 'client-1');

      expect(result.preview).toBe(true);
      expect(result.written).toBeUndefined();
      expect(mockCommercetools.write).not.toHaveBeenCalled();
      expect(mockStripe.keys).toEqual([]);
      for (const call of [
        mockStripe.default.accounts.retrieveCurrent,
        mockStripe.default.accounts.retrieve,
        mockStripe.default.webhookEndpoints.create,
        mockStripe.default.webhookEndpoints.update,
        mockStripe.default.webhookEndpoints.retrieve,
      ]) {
        expect(call).not.toHaveBeenCalled();
      }
      expect([...result.changes.routing.added].sort()).toEqual(Object.keys(example.stores ?? {}).sort());
      expect(result.changes.rules.stores.added).toEqual(['store-3']);
      expect([...result.changes.rules.countries.added].sort()).toEqual(['DE', 'MX']);
    });
  });

  describe('reconcileWebhookEndpoints (post-deploy)', () => {
    const SET_URL = `${SERVICE_URL}/stripe/webhooks/eu`;
    /** A set endpoint as Stripe returns it: created by the connector for set eu, enabled, at the configured version. */
    const endpointOf = (overrides: Payload = {}) => ({
      id: 'we_1Old',
      url: SET_URL,
      enabled_events: ['charge.succeeded', 'invoice.paid'],
      metadata: { ref: 'eu', mode: 'platform' },
      status: 'enabled',
      api_version: '2025-12-15.clover',
      ...overrides,
    });
    const reconcileLines = () =>
      log.warn.mock.calls.filter(([message]) => String(message).includes('[RECONCILE_WEBHOOK_ENDPOINTS]'));

    it('a stored endpoint is read first, then sent the URL and the events on every deploy, never connect', async () => {
      putSet('eu', withEndpoint('eu'));
      mockStripe.set.webhookEndpoints.retrieve.mockResolvedValue(endpointOf()); // its URL already matches

      const results = await admin.reconcileWebhookEndpoints();

      expect(results).toEqual([{ ref: 'eu', status: 'updated' }]);
      expect(mockStripe.keys).toEqual([SK]);
      expect(mockStripe.set.webhookEndpoints.retrieve).toHaveBeenCalledWith('we_1Old');
      expect(mockStripe.set.webhookEndpoints.update).toHaveBeenCalledTimes(1);
      const [id, params] = mockStripe.set.webhookEndpoints.update.mock.calls[0] as [string, Payload];
      expect(id).toBe('we_1Old');
      expect(Object.keys(params).sort()).toEqual(['enabled_events', 'url']);
      expect(params.url).toBe(SET_URL);
      expect((params.enabled_events as string[]).length).toBe(17);
      expect(params.enabled_events).toEqual(expect.arrayContaining(['refund.created', 'refund.updated']));
      expect(mockStripe.set.webhookEndpoints.retrieve.mock.invocationCallOrder[0]).toBeLessThan(
        mockStripe.set.webhookEndpoints.update.mock.invocationCallOrder[0],
      );
      expect(mockStripe.set.webhookEndpoints.create).not.toHaveBeenCalled();
      expect(mockDb.get('set-eu')?.version).toBe(1); // nothing written
      expect(reconcileLines()).toEqual([]);
    });

    it.each([
      ['the ref of another set', { metadata: { ref: 'us', mode: 'platform' } }],
      ['the other mode', { metadata: { ref: 'eu', mode: 'standalone' } }],
      ['no metadata', { metadata: {} }],
    ])(
      'a stored endpoint whose metadata carries %s is not this set endpoint: failed, and nothing is changed',
      async (_, overrides) => {
        putSet('eu', withEndpoint('eu'));
        mockStripe.set.webhookEndpoints.retrieve.mockResolvedValue(endpointOf(overrides));

        const results = await admin.reconcileWebhookEndpoints();

        expect(results).toEqual([{ ref: 'eu', status: 'failed', reason: 'endpoint-metadata-mismatch' }]);
        expect(mockStripe.set.webhookEndpoints.update).not.toHaveBeenCalled();
        expect(mockStripe.set.webhookEndpoints.create).not.toHaveBeenCalled();
        expect(mockDb.get('set-eu')?.version).toBe(1);
      },
    );

    it('a disabled endpoint fails its set and is neither updated nor re-enabled', async () => {
      putSet('eu', withEndpoint('eu'));
      mockStripe.set.webhookEndpoints.retrieve.mockResolvedValue(endpointOf({ status: 'disabled' }));

      const results = await admin.reconcileWebhookEndpoints();

      expect(results).toEqual([{ ref: 'eu', status: 'failed', reason: 'endpoint-disabled' }]);
      expect(mockStripe.set.webhookEndpoints.update).not.toHaveBeenCalled();
      expect(mockStripe.set.webhookEndpoints.create).not.toHaveBeenCalled();
    });

    it('an endpoint on another API version is reported at warn and still updated, never failed', async () => {
      putSet('eu', withEndpoint('eu'));
      mockStripe.set.webhookEndpoints.retrieve.mockResolvedValue(endpointOf({ api_version: '2024-04-10' }));

      const results = await admin.reconcileWebhookEndpoints();

      expect(results).toEqual([{ ref: 'eu', status: 'updated' }]);
      expect(reconcileLines()).toEqual([
        [
          expect.stringContaining('API version'),
          { set: 'eu', endpointApiVersion: '2024-04-10', configuredApiVersion: '2025-12-15.clover' },
        ],
      ]);
    });

    it('an endpoint gone from Stripe is created again, its key naming the replaced endpoint', async () => {
      putSet('eu', withEndpoint('eu'));
      mockStripe.set.webhookEndpoints.retrieve.mockRejectedValue(MISSING());

      const results = await admin.reconcileWebhookEndpoints();

      expect(results).toEqual([{ ref: 'eu', status: 'created' }]);
      expect(mockStripe.set.webhookEndpoints.update).not.toHaveBeenCalled();
      const [, options] = mockStripe.set.webhookEndpoints.create.mock.calls[0] as [unknown, { idempotencyKey: string }];
      expect(options.idempotencyKey).toMatch(/^webhook-endpoint-create-eu-we_1Old-/);
      expect(payloadOf('set-eu').webhookEndpointId).toBe('we_1New');
    });

    it('an endpoint deleted between the read and the update is created again too', async () => {
      putSet('eu', withEndpoint('eu'));
      mockStripe.set.webhookEndpoints.retrieve.mockResolvedValue(endpointOf());
      mockStripe.set.webhookEndpoints.update.mockRejectedValue(MISSING());

      const results = await admin.reconcileWebhookEndpoints();

      expect(results).toEqual([{ ref: 'eu', status: 'created' }]);
      expect(mockStripe.set.webhookEndpoints.create).toHaveBeenCalledTimes(1);
    });

    it('a set loaded without a service URL gets its endpoint: created from its mode, secret stored encrypted, audited', async () => {
      putSet('eu', { connectedAccounts: ['acct_1A'] });
      putSet('mx', { account: 'acct_1Merchant', mode: 'standalone' }, SK_MX);

      const results = await admin.reconcileWebhookEndpoints();

      expect(results).toEqual([
        { ref: 'eu', status: 'created' },
        { ref: 'mx', status: 'created' },
      ]);
      expect(mockStripe.set.webhookEndpoints.retrieve).not.toHaveBeenCalled();
      const created = mockStripe.set.webhookEndpoints.create.mock.calls.map(([params]) => params as Payload);
      expect(created[0]).toMatchObject({
        url: SET_URL,
        connect: true,
        api_version: '2025-12-15.clover',
        metadata: { ref: 'eu', mode: 'platform' },
      });
      expect(created[1]).toMatchObject({
        url: `${SERVICE_URL}/stripe/webhooks/mx`,
        connect: false,
        metadata: { ref: 'mx', mode: 'standalone' },
      });
      const stored = payloadOf('set-eu');
      expect(stored).toMatchObject({
        account: 'acct_1Platform',
        connectedAccounts: ['acct_1A'],
        webhookEndpointId: 'we_1New',
      });
      expect(decrypt('set-eu', 'webhookSigningSecret', stored.webhookSigningSecret)).toEqual({
        ok: true,
        value: WHSEC_NEW,
      });
      expect(audits()[0][1]).toEqual({
        actor: 'post-deploy',
        operation: 'deploy-create-webhook-endpoint',
        container: C,
        key: 'set-eu',
        version: 2,
        fields: ['webhookEndpointId', 'webhookSigningSecret'],
        webhookEndpoint: 'created',
      });
      expect(auditLevels()).toEqual([
        ['set-eu', 'warn'],
        ['set-mx', 'warn'],
      ]);
      // The reader accepts what the deploy wrote.
      expect((await store.loadConfiguration()).sets.get('eu')?.webhookSigningSecret?.()).toBe(WHSEC_NEW);
    });

    it('a set created at deploy and the same set loaded by the admin endpoint send the same idempotency key', async () => {
      await admin.loadCredentialSet('eu', platform(), 'client-1');
      const [, loaded] = mockStripe.set.webhookEndpoints.create.mock.calls[0] as [unknown, { idempotencyKey: string }];
      mockDb.clear();
      putSet('eu');

      await admin.reconcileWebhookEndpoints();

      const [, deployed] = mockStripe.set.webhookEndpoints.create.mock.calls[1] as [
        unknown,
        { idempotencyKey: string },
      ];
      expect(deployed.idempotencyKey).toBe(loaded.idempotencyKey);
    });

    it.each([
      ['a document that does not verify', () => putRaw('set-eu', { payload: {} }), 'unverified-unsigned'],
      ['a ref outside the charset', () => put('set-Bad_Ref', setPayload('Bad_Ref')), 'invalid-set-ref'],
      ['an invalid account', () => putSet('eu', { account: 'nope' }), 'invalid-account'],
      ['an invalid mode', () => putSet('eu', { mode: 'other' }), 'invalid-mode'],
      [
        'no service URL',
        () => {
          delete process.env.CONNECT_SERVICE_URL;
          putSet('eu', withEndpoint('eu'));
        },
        'service-url-missing',
      ],
      ['a secret key that does not decrypt', () => putSet('eu', { secretKey: 'v1:garbage' }), 'secretKey-malformed'],
      [
        'a key that cannot read the endpoint',
        () => {
          putSet('eu', withEndpoint('eu'));
          mockStripe.set.webhookEndpoints.retrieve.mockRejectedValue(PERMISSION());
        },
        'secret-key-cannot-write-webhook-endpoints',
      ],
      [
        'a key that cannot update the endpoint',
        () => {
          putSet('eu', withEndpoint('eu'));
          mockStripe.set.webhookEndpoints.retrieve.mockResolvedValue(endpointOf());
          mockStripe.set.webhookEndpoints.update.mockRejectedValue(PERMISSION());
        },
        'secret-key-cannot-write-webhook-endpoints',
      ],
      [
        'Stripe unreachable',
        () => {
          putSet('eu', withEndpoint('eu'));
          mockStripe.set.webhookEndpoints.retrieve.mockRejectedValue(CONNECTION());
        },
        'StripeUnavailable',
      ],
      [
        'a concurrent write of the set',
        () => {
          putSet('eu');
          mockCommercetools.failWrite = (draft) => draft.key === 'set-eu';
        },
        'ConfigurationConflict',
      ],
    ])('%s fails that set with a reason code, never a value or a Stripe message', async (_, arrange, reason) => {
      arrange();

      const results = await admin.reconcileWebhookEndpoints();

      expect(results).toEqual([{ ref: expect.any(String), status: 'failed', reason }]);
      const logged = everythingLogged() + JSON.stringify(results);
      for (const secret of [SK, WHSEC, WHSEC_NEW]) expect(logged).not.toContain(secret);
      expect(logged).not.toContain('raised'); // the Stripe error's message
    });

    it('a commercetools write that fails is logged at error with the set and the redacted cause; the result keeps the code', async () => {
      putSet('eu');
      mockCommercetools.write.mockRejectedValueOnce(
        Object.assign(new Error('commercetools is unavailable'), { statusCode: 503 }),
      );

      const results = await admin.reconcileWebhookEndpoints();

      expect(results).toEqual([{ ref: 'eu', status: 'failed', reason: 'write-failed' }]);
      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('[RECONCILE_WEBHOOK_ENDPOINTS]'), {
        set: 'eu',
        error: expect.objectContaining({
          code: 'ConfigurationUnreadable',
          cause: expect.objectContaining({ message: 'commercetools is unavailable', statusCode: 503 }),
        }),
      });
      const logged = everythingLogged() + JSON.stringify(results);
      for (const secret of [SK, WHSEC, WHSEC_NEW]) expect(logged).not.toContain(secret);
    });

    it('one failing set does not stop the next, and documents that are not sets are skipped', async () => {
      putSet('aa', { mode: 'other' });
      put('routing', { stores: {} });
      putSet('eu');

      const results = await admin.reconcileWebhookEndpoints();

      expect(results).toEqual([
        { ref: 'aa', status: 'failed', reason: 'invalid-mode' },
        { ref: 'eu', status: 'created' },
      ]);
    });
  });
});
