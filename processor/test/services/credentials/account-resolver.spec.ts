import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type {
  ConfigurationSnapshot,
  CredentialSet,
  StoreEntry,
} from '../../../src/services/credentials/configuration-store';

const loadConfiguration = jest.fn<() => Promise<ConfigurationSnapshot>>();
const config: { multiAccountEnabled: boolean; stripeEnableMultiOperations?: boolean; clientId?: string } = {
  multiAccountEnabled: true,
  clientId: 'connector-api-client',
};
const defaultClient = { name: 'default client' };
const setClient = { name: 'set client' };
const stripeApi = jest.fn(() => defaultClient);
const stripeClientForSet = jest.fn<(set: unknown) => typeof setClient>(() => setClient);
const log = { warn: jest.fn(), error: jest.fn(), info: jest.fn() };

jest.mock('../../../src/services/credentials/configuration-store', () => ({
  loadConfiguration: () => loadConfiguration(),
}));
jest.mock('../../../src/config/config', () => ({ getConfig: () => config }));
jest.mock('../../../src/clients/stripe.client', () => ({
  stripeApi: () => stripeApi(),
  stripeClientForSet: (set: unknown) => stripeClientForSet(set),
}));
jest.mock('../../../src/libs/logger', () => ({ log }));

import type Stripe from 'stripe';
import type { Payment } from '@commercetools/platform-sdk';
import {
  customerMapKey,
  DEFAULT_TARGET,
  confirmationStanding,
  eventMayWriteToPayment,
  isConnectorPaymentOfCart,
  notOfThisCart,
  multiOperationsFor,
  readCustomerIdsByAccount,
  recordedAccountForLog,
  recordedAccountMatches,
  recordedAccountOf,
  requestOptionsFor,
  taxCalculationAccountNotSupported,
  resolveCustomerAccounts,
  resolveForEvent,
  resolveForPayment,
  resolveForSet,
  resolveForStore,
  resetIgnoredAccountsForTesting,
  stripeClientFor,
} from '../../../src/services/credentials/account-resolver';

const credentialSet = (
  ref: string,
  account: string,
  mode: CredentialSet['mode'],
  connectedAccounts: string[] = [],
): CredentialSet => ({
  ref,
  account,
  mode,
  connectedAccounts,
  publishableKey: 'pk_test_x',
  secretKey: () => 'sk_test_x',
  capabilities: { multiOperations: false },
});

// eu: a platform set listing two connected accounts, one of which no store routes to.
const EU = credentialSet('eu', 'acct_1Platform', 'platform', ['acct_1Connected', 'acct_1Unrouted']);
// mx: a standalone set.
const MX = credentialSet('mx', 'acct_1Merchant', 'standalone');
// us: another platform set, with a connected account of its own.
const US = credentialSet('us', 'acct_1PlatformUs', 'platform', ['acct_1UsOnly']);

const STORES: Record<string, StoreEntry> = {
  'store-de': { status: 'routed', setRef: 'eu', account: 'acct_1Connected' },
  'store-at': { status: 'routed', setRef: 'eu', account: 'acct_1Platform' },
  'store-mx': { status: 'routed', setRef: 'mx', account: 'acct_1Merchant' },
  'store-x': { status: 'refused', reason: 'account-not-in-set' },
  'store-gone': { status: 'routed', setRef: 'gone', account: 'acct_1Gone' },
};

const snapshot = ({
  sets = [EU, MX, US],
  stores = STORES,
  refuseAll,
  defaultAccountForUnmappedStores = false,
}: {
  sets?: CredentialSet[];
  stores?: Record<string, StoreEntry>;
  refuseAll?: string;
  defaultAccountForUnmappedStores?: boolean;
} = {}): ConfigurationSnapshot => ({
  refuseAll,
  stores: new Map(Object.entries(stores)),
  sets: new Map(sets.map((set) => [set.ref, set])),
  defaultAccountForUnmappedStores,
  rules: { stores: {}, countries: {} },
});

const serve = (value: ConfigurationSnapshot = snapshot()) => loadConfiguration.mockResolvedValue(value);

/** A Payment whose first transaction records this account (undefined: no field). */
const payment = (recorded?: unknown) =>
  ({
    transactions: [
      {
        id: 't1',
        type: 'Authorization',
        amount: { type: 'centPrecision', currencyCode: 'EUR', centAmount: 100, fractionDigits: 2 },
        state: 'Success',
        ...(recorded === undefined
          ? {}
          : {
              custom: {
                type: { typeId: 'type', id: 'type-id' },
                fields: { stripeConnector_stripeAccountId: recorded },
              },
            }),
      },
    ],
  }) as never;

describe('account-resolver', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetIgnoredAccountsForTesting();
    config.multiAccountEnabled = true;
    serve();
  });

  afterEach(() => {
    config.multiAccountEnabled = true;
  });

  describe('with the switch off, every source answers the default target and the store is never read', () => {
    beforeEach(() => {
      config.multiAccountEnabled = false;
    });

    it.each([
      ['store', () => resolveForStore('store-de')],
      ['event', () => resolveForEvent('eu', 'acct_1Connected')],
      ['payment', () => resolveForPayment(payment('acct_1Connected'))],
      ['set', () => resolveForSet('eu')],
    ])('%s', async (_, resolve) => {
      expect(await resolve()).toEqual({ ok: true, target: {} });
      expect(loadConfiguration).not.toHaveBeenCalled();
    });

    it('customer: the default account with the single customer id field, nothing else', async () => {
      const accounts = await resolveCustomerAccounts({
        storeKey: 'store-de',
        defaultCustomerId: 'cus_1Default',
        customerIdsByAccount: JSON.stringify({ acct_1Connected: 'cus_1Connected' }),
      });
      expect(accounts).toEqual([{ target: {}, customerId: 'cus_1Default' }]);
      expect(loadConfiguration).not.toHaveBeenCalled();
    });

    it('customer: no customer id gives no account', async () => {
      expect(await resolveCustomerAccounts({})).toEqual([]);
    });
  });

  describe('store: a new purchase', () => {
    it('a store routed to a standalone set: its own account, no header', async () => {
      expect(await resolveForStore('store-mx')).toEqual({ ok: true, target: { set: MX, account: 'acct_1Merchant' } });
    });

    it('a store routed to a connected account of a platform set: the account as header', async () => {
      expect(await resolveForStore('store-de')).toEqual({
        ok: true,
        target: { set: EU, account: 'acct_1Connected', stripeAccount: 'acct_1Connected' },
      });
    });

    it("a store routed to the platform's own account: no header", async () => {
      expect(await resolveForStore('store-at')).toEqual({ ok: true, target: { set: EU, account: 'acct_1Platform' } });
    });

    it('a refused entry: its reason, never the default account', async () => {
      serve(snapshot({ defaultAccountForUnmappedStores: true }));
      expect(await resolveForStore('store-x')).toEqual({ ok: false, reason: 'account-not-in-set' });
    });

    it('a routed entry whose set is gone: set-unavailable', async () => {
      expect(await resolveForStore('store-gone')).toEqual({ ok: false, reason: 'set-unavailable' });
    });

    it('an unmapped store with the option off: unmapped-store', async () => {
      expect(await resolveForStore('store-unknown')).toEqual({ ok: false, reason: 'unmapped-store' });
    });

    it('an unmapped store with the option on: the default target', async () => {
      serve(snapshot({ defaultAccountForUnmappedStores: true }));
      expect(await resolveForStore('store-unknown')).toEqual({ ok: true, target: {} });
    });

    it('a cart with no store reads as an unmapped store', async () => {
      expect(await resolveForStore(undefined)).toEqual({ ok: false, reason: 'unmapped-store' });
      serve(snapshot({ defaultAccountForUnmappedStores: true }));
      expect(await resolveForStore(undefined)).toEqual({ ok: true, target: {} });
    });

    it('refuseAll refuses every new purchase, routed or not', async () => {
      serve(snapshot({ refuseAll: 'no valid rules document', defaultAccountForUnmappedStores: true }));
      expect(await resolveForStore('store-mx')).toEqual({ ok: false, reason: 'no valid rules document' });
      expect(await resolveForStore('store-unknown')).toEqual({ ok: false, reason: 'no valid rules document' });
    });
  });

  describe('event: verified with a set, or on the default endpoint', () => {
    it('the default endpoint with no event account: the default target', async () => {
      expect(await resolveForEvent(undefined, undefined)).toEqual({ ok: true, target: {} });
    });

    it('the default endpoint with an event account: account-not-configured', async () => {
      expect(await resolveForEvent(undefined, 'acct_1Connected')).toEqual({
        ok: false,
        reason: 'account-not-configured',
      });
    });

    it("a set's own account, from the event or implied: no header", async () => {
      const own = { ok: true, target: { set: EU, account: 'acct_1Platform' } };
      expect(await resolveForEvent('eu', 'acct_1Platform')).toEqual(own);
      expect(await resolveForEvent('eu', undefined)).toEqual(own);
    });

    it('a connected account listed under that set: the account as header', async () => {
      expect(await resolveForEvent('eu', 'acct_1Connected')).toEqual({
        ok: true,
        target: { set: EU, account: 'acct_1Connected', stripeAccount: 'acct_1Connected' },
      });
    });

    it('a connected account listed under that set with no store routed to it: resolves', async () => {
      expect(await resolveForEvent('eu', 'acct_1Unrouted')).toEqual({
        ok: true,
        target: { set: EU, account: 'acct_1Unrouted', stripeAccount: 'acct_1Unrouted' },
      });
    });

    it('a connected account listed only under another set: account-not-configured', async () => {
      expect(await resolveForEvent('eu', 'acct_1UsOnly')).toEqual({ ok: false, reason: 'account-not-configured' });
    });

    it('a standalone set and another account: account-not-configured', async () => {
      expect(await resolveForEvent('mx', 'acct_1Connected')).toEqual({ ok: false, reason: 'account-not-configured' });
    });

    it('an unknown set: unknown-set', async () => {
      expect(await resolveForEvent('ca', 'acct_1Platform')).toEqual({ ok: false, reason: 'unknown-set' });
    });
  });

  describe('payment: the account recorded on its first transaction', () => {
    it('none recorded: the default target, never the store routing', async () => {
      expect(await resolveForPayment(payment())).toEqual({ ok: true, target: {} });
      expect(await resolveForPayment({ transactions: [] })).toEqual({ ok: true, target: {} });
    });

    it('recorded and listed, with no store routed to it: resolves, with the header', async () => {
      expect(await resolveForPayment(payment('acct_1Unrouted'))).toEqual({
        ok: true,
        target: { set: EU, account: 'acct_1Unrouted', stripeAccount: 'acct_1Unrouted' },
      });
    });

    it('recorded on a connected account whose last store was since reassigned: still listed, so it resolves', async () => {
      // store-de once routed to acct_1Connected; now every store points elsewhere.
      serve(
        snapshot({
          stores: { 'store-de': { status: 'routed', setRef: 'eu', account: 'acct_1Platform' } },
        }),
      );
      expect(await resolveForPayment(payment('acct_1Connected'))).toEqual({
        ok: true,
        target: { set: EU, account: 'acct_1Connected', stripeAccount: 'acct_1Connected' },
      });
    });

    it('recorded but not listed by any set: account-not-configured', async () => {
      expect(await resolveForPayment(payment('acct_1Stranger'))).toEqual({
        ok: false,
        reason: 'account-not-configured',
      });
    });

    it("a set's own account: no header", async () => {
      expect(await resolveForPayment(payment('acct_1Merchant'))).toEqual({
        ok: true,
        target: { set: MX, account: 'acct_1Merchant' },
      });
    });

    it.each([['merchant'], [''], [42], [null]])(
      'a recorded value that is not an acct_ id (%p) is refused',
      async (value) => {
        expect(await resolveForPayment(payment(value))).toEqual({ ok: false, reason: 'invalid-recorded-account' });
      },
    );

    it("refuseAll keeps a set's own account and a listed connected account reachable", async () => {
      serve(snapshot({ refuseAll: 'no valid routing document', stores: {} }));
      expect(await resolveForPayment(payment('acct_1Merchant'))).toMatchObject({ ok: true });
      expect(await resolveForPayment(payment('acct_1Connected'))).toMatchObject({ ok: true });
    });

    it('a process with no snapshot yet (no sets): account-not-configured', async () => {
      serve(snapshot({ refuseAll: 'the configuration could not be read (read-failed)', sets: [], stores: {} }));
      expect(await resolveForPayment(payment('acct_1Merchant'))).toEqual({
        ok: false,
        reason: 'account-not-configured',
      });
    });
  });

  describe('configured accounts: one deterministic answer', () => {
    it('an account listed under two platform sets resolves to the lowest ref, whatever the Map order', async () => {
      const b = credentialSet('b', 'acct_1PlatformB', 'platform', ['acct_1Shared']);
      const a = credentialSet('a', 'acct_1PlatformA', 'platform', ['acct_1Shared']);
      serve(snapshot({ sets: [b, a] }));
      expect(await resolveForPayment(payment('acct_1Shared'))).toEqual({
        ok: true,
        target: { set: a, account: 'acct_1Shared', stripeAccount: 'acct_1Shared' },
      });
    });

    it("a set's own account listed by another platform set resolves to its own set, no header", async () => {
      const lister = credentialSet('a', 'acct_1PlatformA', 'platform', ['acct_1Merchant']);
      serve(snapshot({ sets: [lister, MX] }));
      expect(await resolveForPayment(payment('acct_1Merchant'))).toEqual({
        ok: true,
        target: { set: MX, account: 'acct_1Merchant' },
      });
    });
  });

  describe('set: at deploy', () => {
    it('a known set: its own account, no header', async () => {
      expect(await resolveForSet('eu')).toEqual({ ok: true, target: { set: EU, account: 'acct_1Platform' } });
    });

    it('an unknown set: unknown-set', async () => {
      expect(await resolveForSet('ca')).toEqual({ ok: false, reason: 'unknown-set' });
    });
  });

  describe('the customer map field', () => {
    it.each([[undefined], [null], [''], ['{}']])('%p reads as empty, with no warning', (raw) => {
      expect(readCustomerIdsByAccount(raw)).toEqual(new Map());
      expect(log.warn).not.toHaveBeenCalled();
    });

    it('reads account-scope keys with customer ids', () => {
      const raw = JSON.stringify({ acct_1Connected: 'cus_1A', acct_1Merchant: 'cus_1B' });
      expect(readCustomerIdsByAccount(raw)).toEqual(
        new Map([
          ['acct_1Connected', 'cus_1A'],
          ['acct_1Merchant', 'cus_1B'],
        ]),
      );
      expect(log.warn).not.toHaveBeenCalled();
    });

    it.each([['not json'], ['["cus_1A"]'], ['"cus_1A"'], [42]])(
      'a value that is not a JSON object (%p) reads as empty, with one warning naming no value',
      (raw) => {
        expect(readCustomerIdsByAccount(raw)).toEqual(new Map());
        expect(log.warn).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(log.warn.mock.calls)).not.toContain('cus_1A');
      },
    );

    it('skips keys that are not accounts and values that are not customer ids, with one warning and a count', () => {
      const raw = JSON.stringify({
        acct_1Connected: 'cus_1A',
        'acct_1Connected/store-de': 'cus_1B',
        acct_1Merchant: 'customer',
        acct_1Other: 7,
      });
      expect(readCustomerIdsByAccount(raw)).toEqual(new Map([['acct_1Connected', 'cus_1A']]));
      expect(log.warn).toHaveBeenCalledTimes(1);
      expect(log.warn).toHaveBeenCalledWith(expect.any(String), { skipped: 3 });
    });
  });

  describe('customer: where its subscriptions may live', () => {
    const map = (value: Record<string, string>) => JSON.stringify(value);

    it('the store hint first, then each configured map account, then the default account', async () => {
      const accounts = await resolveCustomerAccounts({
        storeKey: 'store-de',
        defaultCustomerId: 'cus_1Default',
        customerIdsByAccount: map({ acct_1Merchant: 'cus_1M', acct_1Connected: 'cus_1C' }),
      });
      expect(accounts).toEqual([
        {
          target: { set: EU, account: 'acct_1Connected', stripeAccount: 'acct_1Connected' },
          customerId: 'cus_1C',
        },
        { target: { set: MX, account: 'acct_1Merchant' }, customerId: 'cus_1M' },
        { target: {}, customerId: 'cus_1Default' },
      ]);
    });

    it('a hint that resolves to the default account yields the default customer id once', async () => {
      serve(snapshot({ defaultAccountForUnmappedStores: true }));
      const accounts = await resolveCustomerAccounts({
        storeKey: 'store-unknown',
        defaultCustomerId: 'cus_1Default',
        customerIdsByAccount: map({ acct_1Merchant: 'cus_1M' }),
      });
      expect(accounts).toEqual([
        { target: {}, customerId: 'cus_1Default' },
        { target: { set: MX, account: 'acct_1Merchant' }, customerId: 'cus_1M' },
      ]);
    });

    it('a refused hint is skipped silently and the walk goes on', async () => {
      const accounts = await resolveCustomerAccounts({
        storeKey: 'store-x',
        defaultCustomerId: 'cus_1Default',
        customerIdsByAccount: map({ acct_1Merchant: 'cus_1M' }),
      });
      expect(accounts).toEqual([
        { target: { set: MX, account: 'acct_1Merchant' }, customerId: 'cus_1M' },
        { target: {}, customerId: 'cus_1Default' },
      ]);
      expect(log.warn).not.toHaveBeenCalled();
    });

    it('a routed hint whose account the map lacks yields nothing for the hint', async () => {
      const accounts = await resolveCustomerAccounts({
        storeKey: 'store-de',
        customerIdsByAccount: map({ acct_1Merchant: 'cus_1M' }),
      });
      expect(accounts).toEqual([{ target: { set: MX, account: 'acct_1Merchant' }, customerId: 'cus_1M' }]);
    });

    it('a map account that is not configured is skipped and logged with the account only', async () => {
      const accounts = await resolveCustomerAccounts({
        defaultCustomerId: 'cus_1Default',
        customerIdsByAccount: map({ acct_1Stranger: 'cus_1S', acct_1Unrouted: 'cus_1U' }),
      });
      expect(accounts).toEqual([
        {
          target: { set: EU, account: 'acct_1Unrouted', stripeAccount: 'acct_1Unrouted' },
          customerId: 'cus_1U',
        },
        { target: {}, customerId: 'cus_1Default' },
      ]);
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('[STRIPE_ACCOUNT_IGNORED]'), {
        account: 'acct_1Stranger',
      });
      expect(JSON.stringify(log.warn.mock.calls)).not.toContain('cus_1S');
    });

    describe('an ignored account is logged once per configuration snapshot', () => {
      const ignoredFor = (account: string) =>
        log.warn.mock.calls.filter(
          ([message, meta]) =>
            String(message).includes('[STRIPE_ACCOUNT_IGNORED]') && (meta as { account?: string })?.account === account,
        );
      const walk = (account: string) => resolveCustomerAccounts({ customerIdsByAccount: map({ [account]: 'cus_1A' }) });

      it('the same account, on later calls and for other customers, is not logged again', async () => {
        await walk('acct_1Repeat');
        await walk('acct_1Repeat');
        await resolveCustomerAccounts({ customerIdsByAccount: map({ acct_1Repeat: 'cus_1B' }) });
        expect(ignoredFor('acct_1Repeat')).toHaveLength(1);
      });

      it('another account is logged on its own', async () => {
        await walk('acct_1First');
        await walk('acct_1Second');
        expect(ignoredFor('acct_1First')).toHaveLength(1);
        expect(ignoredFor('acct_1Second')).toHaveLength(1);
      });

      it('the same snapshot served again (cached, or kept after a failed read) keeps what was logged', async () => {
        const kept = snapshot();
        serve(kept);
        await walk('acct_1Silent');
        await resolveCustomerAccounts({});
        serve(kept);
        await walk('acct_1Silent');
        expect(ignoredFor('acct_1Silent')).toHaveLength(1);
      });

      it('a new snapshot forgets every ignored account, so one still not configured is logged again', async () => {
        await walk('acct_1Again');
        serve(snapshot());
        await walk('acct_1Again');
        expect(ignoredFor('acct_1Again')).toHaveLength(2);
      });

      it('an account configured in a later snapshot and dropped again is logged again', async () => {
        await walk('acct_1Returns');
        const listing = credentialSet('eu', 'acct_1Platform', 'platform', ['acct_1Connected', 'acct_1Returns']);
        serve(snapshot({ sets: [listing, MX, US] }));
        await walk('acct_1Returns');
        serve(snapshot());
        await walk('acct_1Returns');
        expect(ignoredFor('acct_1Returns')).toHaveLength(2);
      });

      it('the test reset hook forgets them too', async () => {
        await walk('acct_1Reset');
        resetIgnoredAccountsForTesting();
        await walk('acct_1Reset');
        expect(ignoredFor('acct_1Reset')).toHaveLength(2);
      });
    });

    it('one entry per account, the first kept', async () => {
      const accounts = await resolveCustomerAccounts({
        storeKey: 'store-mx',
        customerIdsByAccount: map({ acct_1Merchant: 'cus_1M' }),
      });
      expect(accounts).toEqual([{ target: { set: MX, account: 'acct_1Merchant' }, customerId: 'cus_1M' }]);
    });

    it('a malformed map reads as empty and still reaches the default account', async () => {
      const accounts = await resolveCustomerAccounts({
        defaultCustomerId: 'cus_1Default',
        customerIdsByAccount: '{not json',
      });
      expect(accounts).toEqual([{ target: {}, customerId: 'cus_1Default' }]);
      expect(log.warn).toHaveBeenCalledTimes(1);
    });
  });

  // The @ts-expect-error directives in this block are checked by NO repository command: tsconfig.json covers src/
  // only, and ts-jest only transpiles. If the read-only types were dropped, the directives would become unused
  // (TS2578) while npm run lint, tsc --noEmit and jest all stayed green. Check them by hand from processor/ with
  //   npx tsc --noEmit --strict --esModuleInterop --skipLibCheck --target es2022 --module node16 \
  //     --moduleResolution node16 src/global.d.ts test/services/credentials/account-resolver.spec.ts
  // What jest itself enforces here is only the run-time half: the default target is frozen.
  describe('a resolved target is read-only', () => {
    it('the default target cannot be changed: rejected by the compiler, and frozen at run time', async () => {
      config.multiAccountEnabled = false;
      const resolution = await resolveForStore('store-de');
      if (!resolution.ok) throw new Error('expected the default target');
      expect(() => {
        // @ts-expect-error a target is read-only: assigning to it does not compile
        resolution.target.account = 'acct_1Changed';
      }).toThrow(TypeError);
      const [candidate] = await resolveCustomerAccounts({ defaultCustomerId: 'cus_1Default' });
      expect(() => {
        // @ts-expect-error a customer candidate's target is read-only too
        candidate.target.account = 'acct_1Changed';
      }).toThrow(TypeError);
    });

    it("a target's set is read-only all the way down to the compiler, but not frozen at run time", async () => {
      const own = credentialSet('own', 'acct_1Own', 'standalone');
      serve(snapshot({ sets: [own] }));
      const resolution = await resolveForSet('own');
      if (!resolution.ok || !resolution.target.set) throw new Error('expected a set target');
      const { set } = resolution.target;
      // @ts-expect-error the set a target carries is shared with the configuration cache: read-only through it
      set.account = 'acct_1Changed';
      // @ts-expect-error nested fields too
      set.capabilities.multiOperations = true;
      // Only the compiler stops these: the set object itself is not frozen.
      expect(own).toMatchObject({ account: 'acct_1Changed', capabilities: { multiOperations: true } });
    });
  });

  describe('stripeClientFor', () => {
    it('the default target calls with the default client', () => {
      expect(stripeClientFor({})).toBe(defaultClient);
      expect(stripeClientForSet).not.toHaveBeenCalled();
    });

    it("a set's target calls with that set's client", () => {
      expect(stripeClientFor({ set: EU, account: 'acct_1Connected', stripeAccount: 'acct_1Connected' })).toBe(
        setClient,
      );
      expect(stripeClientForSet).toHaveBeenCalledWith(EU);
      expect(stripeApi).not.toHaveBeenCalled();
    });
  });

  describe('requestOptionsFor', () => {
    it('the default target with nothing to send: undefined, so the call keeps its old arguments', () => {
      expect(requestOptionsFor(DEFAULT_TARGET)).toBeUndefined();
      expect(requestOptionsFor({})).toBeUndefined();
    });

    it('the default target passes the given options through unchanged', () => {
      expect(requestOptionsFor({}, { idempotencyKey: 'k-1' })).toEqual({ idempotencyKey: 'k-1' });
    });

    it("a set's own account sends no Stripe-Account header", () => {
      expect(requestOptionsFor({ set: MX, account: 'acct_1Merchant' })).toBeUndefined();
      expect(requestOptionsFor({ set: MX, account: 'acct_1Merchant' }, { idempotencyKey: 'k' })).toEqual({
        idempotencyKey: 'k',
      });
    });

    it('a connected account of a platform set sends it as Stripe-Account, merged with the given options', () => {
      const target = { set: EU, account: 'acct_1Connected', stripeAccount: 'acct_1Connected' };
      expect(requestOptionsFor(target)).toEqual({ stripeAccount: 'acct_1Connected' });
      expect(requestOptionsFor(target, { idempotencyKey: 'k', apiVersion: '2025-01-01' })).toEqual({
        idempotencyKey: 'k',
        apiVersion: '2025-01-01',
        stripeAccount: 'acct_1Connected',
      });
    });
  });

  describe('multiOperationsFor', () => {
    it('the default target follows STRIPE_ENABLE_MULTI_OPERATIONS', () => {
      config.stripeEnableMultiOperations = true;
      expect(multiOperationsFor(DEFAULT_TARGET)).toBe(true);
      config.stripeEnableMultiOperations = false;
      expect(multiOperationsFor(DEFAULT_TARGET)).toBe(false);
    });

    it("a set's target follows the set's own capability, whatever the environment flag says", () => {
      const on = { ...EU, capabilities: { multiOperations: true } };
      config.stripeEnableMultiOperations = false;
      expect(multiOperationsFor({ set: on, account: 'acct_1Platform' })).toBe(true);
      config.stripeEnableMultiOperations = true;
      expect(multiOperationsFor({ set: EU, account: 'acct_1Platform' })).toBe(false);
    });
  });

  describe('recordedAccountOf', () => {
    it('the account recorded on the first transaction, as stored', () => {
      expect(recordedAccountOf(payment('acct_1Connected'))).toBe('acct_1Connected');
      expect(recordedAccountOf(payment('not-an-account'))).toBe('not-an-account');
    });

    it('nothing recorded, no transaction, or a value that is not a string: undefined', () => {
      expect(recordedAccountOf(payment())).toBeUndefined();
      expect(recordedAccountOf({ transactions: [] } as never)).toBeUndefined();
      expect(recordedAccountOf(payment(42))).toBeUndefined();
    });
  });

  describe('recordedAccountForLog', () => {
    it('the account, null when none is recorded, unreadable when the value is not a string', () => {
      expect(recordedAccountForLog(payment('acct_1Connected'))).toBe('acct_1Connected');
      expect(recordedAccountForLog(payment())).toBeNull();
      expect(recordedAccountForLog(payment(42))).toBe('unreadable');
    });
  });

  describe('recordedAccountMatches (the webhook check)', () => {
    it('the recorded account matches itself only', () => {
      expect(recordedAccountMatches(payment('acct_1Connected'), 'acct_1Connected')).toBe(true);
      expect(recordedAccountMatches(payment('acct_1Connected'), 'acct_1Other')).toBe(false);
      expect(recordedAccountMatches(payment('acct_1Connected'), undefined)).toBe(false);
    });

    it('nothing recorded is the default account', () => {
      expect(recordedAccountMatches(payment(), undefined)).toBe(true);
      expect(recordedAccountMatches({ transactions: [] } as never, undefined)).toBe(true);
      expect(recordedAccountMatches(payment(), 'acct_1Connected')).toBe(false);
    });

    it.each([42, null, { account: 'acct_1Connected' }])(
      'a recorded value that is not a string (%p) matches no account, the default one included',
      (value) => {
        expect(recordedAccountMatches(payment(value), undefined)).toBe(false);
        expect(recordedAccountMatches(payment(value), 'acct_1Connected')).toBe(false);
      },
    );
  });

  describe('taxCalculationAccountNotSupported', () => {
    it('a store on the default account may send its tax calculation, and nothing is logged', () => {
      expect(taxCalculationAccountNotSupported(DEFAULT_TARGET, 'store-default', true)).toBe(false);
      expect(log.error).not.toHaveBeenCalled();
    });

    it('a store on another account that sends no tax calculation is not concerned', () => {
      expect(
        taxCalculationAccountNotSupported(
          { set: EU, account: 'acct_1Connected', stripeAccount: 'acct_1Connected' },
          'store-de',
          false,
        ),
      ).toBe(false);
      expect(log.error).not.toHaveBeenCalled();
    });

    it.each([
      ['a connected account', { set: EU, account: 'acct_1Connected', stripeAccount: 'acct_1Connected' }, 'eu'],
      ["a set's own account", { set: MX, account: 'acct_1Merchant' }, 'mx'],
    ])(
      'a tax calculation from a store routed to %s is refused, logged with the store key and the set ref only',
      (_, target, ref) => {
        expect(taxCalculationAccountNotSupported(target, 'store-de', true)).toBe(true);
        expect(log.error).toHaveBeenCalledTimes(1);
        expect(log.error).toHaveBeenCalledWith(
          expect.stringContaining('[STRIPE_TAX_CALCULATION_ACCOUNT_NOT_SUPPORTED]'),
          { storeKey: 'store-de', set: ref },
        );
      },
    );
  });

  describe('customerMapKey', () => {
    it('is the account (the account scope)', () => {
      expect(customerMapKey({ set: EU, account: 'acct_1Connected', stripeAccount: 'acct_1Connected' })).toBe(
        'acct_1Connected',
      );
      expect(customerMapKey({ set: MX, account: 'acct_1Merchant' })).toBe('acct_1Merchant');
    });
  });

  describe('eventMayWriteToPayment (the webhook check on a payment already read)', () => {
    const event = { id: 'evt_1', type: 'invoice.paid' } as Pick<Stripe.Event, 'id' | 'type'>;
    const connected = { set: EU, account: 'acct_1Connected', stripeAccount: 'acct_1Connected' };
    const trace = { paymentId: 'payment-1', storeKey: 'store-de' };

    it('with the switch off: true whatever is recorded, and nothing is logged', () => {
      config.multiAccountEnabled = false;
      expect(eventMayWriteToPayment(event, connected, payment('acct_1Other'), trace)).toBe(true);
      expect(eventMayWriteToPayment(event, DEFAULT_TARGET, payment(42), trace)).toBe(true);
      expect(log.error).not.toHaveBeenCalled();
    });

    it('the recorded account of the event: true, nothing logged', () => {
      expect(eventMayWriteToPayment(event, connected, payment('acct_1Connected'), trace)).toBe(true);
      expect(log.error).not.toHaveBeenCalled();
    });

    it('nothing recorded is the default account', () => {
      expect(eventMayWriteToPayment(event, DEFAULT_TARGET, payment(), trace)).toBe(true);
      expect(eventMayWriteToPayment(event, connected, payment(), trace)).toBe(false);
    });

    it('a mismatch: false, one line with the event, the payment, the store key and both accounts', () => {
      expect(eventMayWriteToPayment(event, connected, payment('acct_1Other'), trace)).toBe(false);
      expect(log.error).toHaveBeenCalledTimes(1);
      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('[STRIPE_ACCOUNT_MISMATCH]'), {
        eventId: 'evt_1',
        eventType: 'invoice.paid',
        paymentId: 'payment-1',
        storeKey: 'store-de',
        eventAccount: 'acct_1Connected',
        paymentAccount: 'acct_1Other',
      });
    });

    it('a recorded value that is not a string is a mismatch, logged as unreadable', () => {
      expect(
        eventMayWriteToPayment(event, DEFAULT_TARGET, payment(42), { paymentId: 'payment-1', storeKey: null }),
      ).toBe(false);
      expect(log.error).toHaveBeenCalledWith(
        expect.stringContaining('[STRIPE_ACCOUNT_MISMATCH]'),
        expect.objectContaining({ storeKey: null, eventAccount: null, paymentAccount: 'unreadable' }),
      );
    });
  });
  // The one test that decides a cart's account and whether a confirmation may continue: each of its three halves
  // alone makes a Payment not count.
  describe("isConnectorPaymentOfCart (this connector's Payment of this cart)", () => {
    const own = (
      overrides: Record<string, unknown> = {},
      cartField: Record<string, unknown> = { stripeConnector_ctCartId: 'cart-a' },
    ) =>
      ({
        paymentMethodInfo: { paymentInterface: 'stripe' },
        createdBy: { clientId: 'connector-api-client' },
        transactions: [{ custom: { type: { typeId: 'type', id: 't' }, fields: cartField } }],
        ...overrides,
      }) as unknown as Payment;

    it('created by the connector for this cart: counts, with or without an account recorded beside the cart', () => {
      expect(isConnectorPaymentOfCart(own(), 'cart-a')).toBe(true);
      expect(
        isConnectorPaymentOfCart(
          own({}, { stripeConnector_ctCartId: 'cart-a', stripeConnector_stripeAccountId: 'acct_1Connected' }),
          'cart-a',
        ),
      ).toBe(true);
    });

    it.each([
      ['created for another cart', own(), 'cart-b'],
      ['with no cart recorded (a Payment from before)', own({}, {}), 'cart-a'],
      ['with no custom fields on its first transaction', own({ transactions: [{}] }), 'cart-a'],
      ['with no transaction', own({ transactions: [] }), 'cart-a'],
      [
        'created by the connector client under another paymentInterface',
        own({ paymentMethodInfo: { paymentInterface: 'giftcard-connector' } }),
        'cart-a',
      ],
      ['created by another API client', own({ createdBy: { clientId: 'storefront-client' } }), 'cart-a'],
      ['with no creator recorded', own({ createdBy: undefined }), 'cart-a'],
      ['with a creator but no client id', own({ createdBy: { anonymousId: 'anon-1' } }), 'cart-a'],
    ])('%s: does not count', (_, payment, cartId) => {
      expect(isConnectorPaymentOfCart(payment, cartId)).toBe(false);
    });

    // ADR-033: ownership compares against the connector's names ('stripe' + STRIPE_ACCEPTED_PAYMENT_INTERFACES), not
    // against the current session's value.
    describe('under a paymentInterface listed in STRIPE_ACCEPTED_PAYMENT_INTERFACES', () => {
      const ENV = 'STRIPE_ACCEPTED_PAYMENT_INTERFACES';
      const saved = process.env[ENV];
      beforeEach(() => {
        process.env[ENV] = 'stripe-eu';
      });
      afterEach(() => {
        if (saved === undefined) delete process.env[ENV];
        else process.env[ENV] = saved;
      });

      it('a Payment created under a configured name counts', () => {
        expect(isConnectorPaymentOfCart(own({ paymentMethodInfo: { paymentInterface: 'stripe-eu' } }), 'cart-a')).toBe(
          true,
        );
      });

      it("a Payment created under 'stripe' (before the setting) still counts", () => {
        expect(isConnectorPaymentOfCart(own(), 'cart-a')).toBe(true);
      });

      it.each([
        ['a name that is not listed', { paymentInterface: 'adyen' }],
        ['no paymentInterface', {}],
      ])('%s does not count', (_, paymentMethodInfo) => {
        expect(isConnectorPaymentOfCart(own({ paymentMethodInfo }), 'cart-a')).toBe(false);
      });
    });

    describe('confirmationStanding (what a confirmation may do with the Payment)', () => {
      it.each([
        ['this connector Payment of this cart', own(), 'of-this-cart'],
        [
          'legacy: this connector Payment with no custom on its first transaction',
          own({ transactions: [{}] }),
          'legacy',
        ],
        ['legacy: a custom with neither field', own({}, { merchantField: 'x' }), 'legacy'],
        [
          'recording an account but no cart: not legacy',
          own({}, { stripeConnector_stripeAccountId: 'acct_1Connected' }),
          'not-of-this-cart',
        ],
        ['recording another cart', own({}, { stripeConnector_ctCartId: 'cart-b' }), 'not-of-this-cart'],
        [
          'nothing recorded but made by another API client',
          own({ transactions: [{}], createdBy: { clientId: 'storefront-client' } }),
          'not-of-this-cart',
        ],
        [
          'nothing recorded but under another paymentInterface',
          own({ transactions: [{}], paymentMethodInfo: { paymentInterface: 'giftcard-connector' } }),
          'not-of-this-cart',
        ],
      ])('%s: %s', (_, payment, standing) => {
        expect(confirmationStanding(payment, 'cart-a')).toBe(standing);
      });

      it('notOfThisCart logs one tagged line with the trace and returns the error to throw', () => {
        const error = notOfThisCart('refused', { ctCartId: 'cart-a', paymentReference: 'payment-1' });
        expect(error).toEqual(new Error('refused'));
        expect(log.error).toHaveBeenCalledWith(expect.stringContaining('[STRIPE_PAYMENT_NOT_OF_THIS_CART]'), {
          ctCartId: 'cart-a',
          paymentReference: 'payment-1',
        });
      });
    });

    it('an empty client id in the configuration never matches a Payment with no creator', () => {
      config.clientId = '';
      try {
        expect(isConnectorPaymentOfCart(own({ createdBy: { clientId: '' } }), 'cart-a')).toBe(false);
      } finally {
        config.clientId = 'connector-api-client';
      }
    });
  });
});
