import { jest } from '@jest/globals';
import type { Cart, Payment } from '@commercetools/platform-sdk';
import { mockGetPaymentResult } from './mock-payment-results';
import type {
  ConfigurationSnapshot,
  CredentialSet,
  StoreEntry,
} from '../../src/services/credentials/configuration-store';
import type { StripeTarget } from '../../src/services/credentials/account-resolver';

/*
 * Multi-account fixtures (SB3-208): two credential sets, the stores routed to them, and the targets a call on each
 * account resolves to. Shared by the service specs that run a payment, a customer or a webhook on an account.
 */

export const credentialSet = (
  ref: string,
  account: string,
  mode: CredentialSet['mode'],
  connectedAccounts: string[] = [],
  multiOperations = false,
): CredentialSet => ({
  ref,
  account,
  mode,
  connectedAccounts,
  publishableKey: 'pk_test_x',
  secretKey: () => 'sk_test_x',
  capabilities: { multiOperations },
});

/** eu: a platform set listing one connected account. mx: a standalone set. */
export const EU_SET = credentialSet('eu', 'acct_1Platform', 'platform', ['acct_1Connected', 'acct_1Other']);
export const MX_SET = credentialSet('mx', 'acct_1Merchant', 'standalone');

export const CONNECTED_TARGET: StripeTarget = {
  set: EU_SET,
  account: 'acct_1Connected',
  stripeAccount: 'acct_1Connected',
};
export const OTHER_CONNECTED_TARGET: StripeTarget = {
  set: EU_SET,
  account: 'acct_1Other',
  stripeAccount: 'acct_1Other',
};
export const OWN_TARGET: StripeTarget = { set: MX_SET, account: 'acct_1Merchant' };

export const STORES: Record<string, StoreEntry> = {
  'store-de': { status: 'routed', setRef: 'eu', account: 'acct_1Connected' },
  'store-fr': { status: 'routed', setRef: 'eu', account: 'acct_1Other' },
  'store-mx': { status: 'routed', setRef: 'mx', account: 'acct_1Merchant' },
  'store-x': { status: 'refused', reason: 'account-not-in-set' },
};

/**
 * store-de reassigned from acct_1Connected to acct_1Other, both listed under the eu set: for the tests of a cart that
 * already has a Payment, which stays on the account of its first attempt (ADR-029, Reassigning a store).
 */
export const REASSIGNED_STORES: Record<string, StoreEntry> = {
  ...STORES,
  'store-de': { status: 'routed', setRef: 'eu', account: 'acct_1Other' },
};

export const snapshotOf = ({
  sets = [EU_SET, MX_SET],
  stores = STORES,
  defaultAccountForUnmappedStores = false,
  rules = { stores: {}, countries: {} },
  rulesInForce = true,
}: {
  sets?: CredentialSet[];
  stores?: Record<string, StoreEntry>;
  defaultAccountForUnmappedStores?: boolean;
  rules?: ConfigurationSnapshot['rules'];
  rulesInForce?: boolean;
} = {}): ConfigurationSnapshot => ({
  stores: new Map(Object.entries(stores)),
  sets: new Map(sets.map((set) => [set.ref, set])),
  defaultAccountForUnmappedStores,
  rulesInForce,
  rules,
});

/** A Stripe client of a credential set: every resource a payment, customer or webhook path calls. */
export const fakeStripeClient = () => ({
  customers: { retrieve: jest.fn(), search: jest.fn(), create: jest.fn() },
  customerSessions: { create: jest.fn() },
  ephemeralKeys: { create: jest.fn() },
  paymentIntents: { create: jest.fn(), retrieve: jest.fn(), update: jest.fn(), capture: jest.fn(), cancel: jest.fn() },
  refunds: { create: jest.fn(), list: jest.fn(), retrieve: jest.fn() },
  charges: { retrieve: jest.fn() },
  balanceTransactions: { list: jest.fn() },
  subscriptions: { update: jest.fn(), create: jest.fn(), retrieve: jest.fn(), list: jest.fn(), cancel: jest.fn() },
  setupIntents: { create: jest.fn(), retrieve: jest.fn() },
  prices: { search: jest.fn(), create: jest.fn(), update: jest.fn() },
  products: { search: jest.fn(), create: jest.fn(), retrieve: jest.fn() },
  coupons: { retrieve: jest.fn(), create: jest.fn(), del: jest.fn() },
  invoices: { retrieve: jest.fn(), sendInvoice: jest.fn() },
});
export type FakeStripeClient = ReturnType<typeof fakeStripeClient>;

/**
 * The payment with its first transaction recording this account and this cart, as the connector writes them; undefined
 * records nothing of that one.
 */
export const recordedOn = <P extends Pick<Payment, 'transactions'>>(
  payment: P,
  account?: unknown,
  cartId?: string,
): P => {
  const fields = {
    ...(account === undefined ? {} : { stripeConnector_stripeAccountId: account }),
    ...(cartId === undefined ? {} : { stripeConnector_ctCartId: cartId }),
  };
  return {
    ...payment,
    transactions: [
      {
        id: 'tx-initial',
        timestamp: '2026-11-21T00:00:00.000Z',
        type: 'Authorization',
        amount: { type: 'centPrecision', currencyCode: 'EUR', centAmount: 1000, fractionDigits: 2 },
        state: 'Success',
        ...(Object.keys(fields).length === 0 ? {} : { custom: { type: { typeId: 'type', id: 'tx-type' }, fields } }),
      },
      ...payment.transactions,
    ],
  };
};

/** The id withPayments gives a cart, and the cart a Payment from ownPayment was created for unless another is named. */
export const CART_ID = 'cart-with-payments';

/** The connector's own commercetools API client, as the config under test names it (CTP_CLIENT_ID). */
export const CONNECTOR_CLIENT_ID = 'connector-api-client';

/**
 * A Payment this connector created (its paymentInterface, and commercetools recording the connector's API client as
 * its creator) for this cart, recording this account; undefined records no account, and a null cart records no cart
 * (a Payment created before the connector recorded one).
 */
export const ownPayment = (id: string, account?: unknown, cartId: string | null = CART_ID): Payment =>
  recordedOn(
    {
      ...mockGetPaymentResult,
      id,
      paymentMethodInfo: { ...mockGetPaymentResult.paymentMethodInfo, paymentInterface: 'stripe' },
      createdBy: { clientId: CONNECTOR_CLIENT_ID },
      transactions: [],
    },
    account,
    cartId ?? undefined,
  );

/**
 * A Payment a shopper made and added to their own cart (manage_my_payments): this connector's paymentInterface,
 * written by the shopper, but created by another API client, or with no creator recorded.
 */
export const shopperPayment = (id: string, account?: unknown, createdBy?: Payment['createdBy']): Payment => ({
  ...recordedOn(
    {
      ...mockGetPaymentResult,
      id,
      paymentMethodInfo: { ...mockGetPaymentResult.paymentMethodInfo, paymentInterface: 'stripe' },
      transactions: [],
    },
    account,
    CART_ID,
  ),
  ...(createdBy ? { createdBy } : {}),
});

/**
 * A Payment another connector put on the cart (a gift card): another paymentInterface, no Stripe account. Created by
 * the connector's own API client and recording this cart, so only its paymentInterface tells it apart.
 */
export const foreignPayment = (id: string): Payment => ({
  ...ownPayment(id, undefined),
  paymentMethodInfo: { method: 'giftcard', paymentInterface: 'giftcard-connector' },
});

/** The cart with exactly these Payment references (none is a new cart), with this id. */
export const withPayments = <C extends Cart>(cart: C, ids: string[] = [], cartId: string = CART_ID): C => ({
  ...cart,
  id: cartId,
  paymentInfo: { payments: ids.map((id) => ({ typeId: 'payment' as const, id })) },
});
