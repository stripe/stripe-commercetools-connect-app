/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SB3-287 / ADR-015: is a redelivered `invoice.paid` a no-op on the payment's transactions?
 *
 * With SB3-287 a transient commercetools failure on the flag of a blocked first cycle (ADR-027) throws
 * SubscriptionHoldFailedError, so Stripe redelivers `invoice.paid`, and the redelivery runs the transaction loop of
 * processSubscriptionEventPaid again before it reaches the hold. KI-057 records that this loop appended a second set
 * on a redelivery. These tests deliver the same event twice through the payments SDK's REAL DefaultPaymentService
 * (its own read, consolidation and update logic) over an in-memory commercetools payment, with the flag failing the
 * first time with the commercetools client's REAL 504 rejection, and compare the payment's transactions.
 */
jest.mock('stripe', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => {}),
}));

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import Stripe from 'stripe';
import { Payment, Transaction } from '@commercetools/platform-sdk';
import { DefaultPaymentService } from '@commercetools/connect-payments-sdk/dist/commercetools/services/ct-payment.service';
import { StripeSubscriptionService } from '../../src/services/stripe-subscription.service';
import { CtPaymentCreationService } from '../../src/services/ct-payment-creation.service';
import { StripePaymentService } from '../../src/services/stripe-payment.service';
import { paymentSDK } from '../../src/payment-sdk';
import * as PaymentClient from '../../src/services/commerce-tools/payment-client';
import { METADATA_PAYMENT_ID_FIELD } from '../../src/constants';
import { mockEvent__invoice_paid__simple, mockInvoiceExpanded__simple } from '../utils/mock-subscription-data';
import { captureRealCtRejection } from '../utils/real-ct-errors';

jest.mock('../../src/libs/logger', () => ({
  log: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

jest.mock('../../src/services/commerce-tools/cart-client', () => ({
  createCartFromDraft: jest.fn(),
  getCartExpanded: jest.fn(),
  updateCartById: jest.fn(),
  freezeCart: jest.fn(),
  isCartFrozen: jest.fn().mockReturnValue(true),
}));

const PAYMENT_ID = 'ct_payment_123';
const INVOICE_ID = 'in_123';

/**
 * A commercetools payment held in memory, behind the `ctAPI.payment` surface DefaultPaymentService calls. It applies
 * the transaction update actions the way commercetools does and records every update request it receives.
 */
const inMemoryCtPayment = () => {
  let payment: Payment = {
    id: PAYMENT_ID,
    version: 1,
    amountPlanned: { type: 'centPrecision', currencyCode: 'USD', centAmount: 2000, fractionDigits: 2 },
    transactions: [],
    interfaceInteractions: [],
    paymentMethodInfo: { method: 'card' },
    paymentStatus: {},
    interfaceId: INVOICE_ID,
    createdAt: '2026-12-08T00:00:00.000Z',
    lastModifiedAt: '2026-12-08T00:00:00.000Z',
  };
  const updates: { actions: Array<Record<string, any>> }[] = [];
  let txSeq = 0;
  const clone = (): Payment => JSON.parse(JSON.stringify(payment));

  const apply = (action: Record<string, any>) => {
    const tx = (id: string) => payment.transactions.find((t) => t.id === id) as Transaction;
    switch (action.action) {
      case 'addTransaction':
        payment.transactions.push({
          id: `tx-${++txSeq}`,
          timestamp: '2026-12-08T00:00:00.000Z',
          ...action.transaction,
          amount: { type: 'centPrecision', fractionDigits: 2, ...action.transaction.amount },
        });
        break;
      case 'changeTransactionState':
        tx(action.transactionId).state = action.state;
        break;
      case 'changeTransactionInteractionId':
        tx(action.transactionId).interactionId = action.interactionId;
        break;
      case 'setTransactionInterfaceId':
        (tx(action.transactionId) as any).interfaceId = action.interfaceId;
        break;
      default:
        break; // non-transaction actions (method info, interactions) do not affect what is compared
    }
  };

  const ctAPI = {
    payment: {
      getPaymentById: async (id: string) => {
        if (id !== PAYMENT_ID) throw new Error(`unknown payment ${id}`);
        return clone();
      },
      find: async () => ({ results: [] }),
      updatePayment: async (opts: { resource: { id: string; version: number }; actions: Record<string, any>[] }) => {
        if (opts.resource.version !== payment.version) throw new Error('version conflict');
        updates.push({ actions: opts.actions });
        opts.actions.forEach(apply);
        payment = { ...payment, version: payment.version + 1 };
        return clone();
      },
    },
  };
  return { ctAPI, transactions: () => clone().transactions, updates };
};

const sdkLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };

/**
 * A blocked first-cycle invoice on the current Stripe API (basil and later), where `invoice.payment_intent` is not
 * populated, so `invoice.paid` keys its transactions by the invoice id. 2000 collected against a 7000 cart: the
 * amount guard blocks and holds (ADR-027).
 */
const blockedFirstCycleInvoice = (overrides: Record<string, unknown> = {}) => ({
  ...mockInvoiceExpanded__simple,
  id: INVOICE_ID,
  billing_reason: 'subscription_create',
  collection_method: 'charge_automatically',
  customer: 'cus_owner', // a Stripe invoice always names its customer: the one invoice.paid checks (SB3-250)
  amount_paid: 2000,
  total: 2000,
  starting_balance: 0,
  currency: 'usd',
  payment_intent: undefined,
  charge: { id: 'ch_123', billing_details: { address: { country: 'US' } } },
  parent: {
    subscription_details: {
      subscription: {
        ...mockInvoiceExpanded__simple.parent.subscription_details.subscription,
        metadata: { [METADATA_PAYMENT_ID_FIELD]: PAYMENT_ID },
        trial_end: null,
      },
      metadata: mockInvoiceExpanded__simple.parent.subscription_details.metadata,
    },
  },
  ...overrides,
});

// SB3-250: a subscription is bought by a signed-in customer (a guest cart cannot create one: Stripe requires a
// customer), and invoice.paid checks that the paying Stripe customer is that customer before writing anything.
const CT_CUSTOMER_ID = 'dbde17fe-726c-4271-befb-b3194e3726b8';

const grownCart = {
  id: 'cart_123',
  customerId: CT_CUSTOMER_ID,
  cartState: 'Active',
  version: 3,
  discountCodes: [],
  totalPrice: { type: 'centPrecision', currencyCode: 'USD', centAmount: 7000, fractionDigits: 2 },
};

describe('invoice.paid redelivery after a transient failure of the blocked-first-cycle flag (SB3-287, KI-057)', () => {
  let store: ReturnType<typeof inMemoryCtPayment>;
  let service: StripeSubscriptionService;
  let confirm: CtPaymentCreationService;

  beforeEach(() => {
    store = inMemoryCtPayment();
    const ctPaymentService = new DefaultPaymentService({ ctAPI: store.ctAPI as any, logger: sdkLogger as any });
    const opts = {
      ctCartService: paymentSDK.ctCartService,
      ctPaymentService,
      ctOrderService: paymentSDK.ctOrderService,
    };
    service = new StripeSubscriptionService(opts as any);
    confirm = new CtPaymentCreationService({ ctCartService: paymentSDK.ctCartService, ctPaymentService } as any);

    Stripe.prototype.subscriptions = { update: jest.fn(async () => ({})) } as unknown as Stripe.SubscriptionsResource;
    Stripe.prototype.customers = {
      retrieve: jest.fn(async () => ({ id: 'cus_owner', metadata: { ct_customer_id: CT_CUSTOMER_ID } })),
    } as unknown as Stripe.CustomersResource;
    jest.spyOn(paymentSDK.ctCartService, 'getCartByPaymentId').mockResolvedValue(grownCart as any);
    jest.spyOn(StripePaymentService.prototype, 'updateCartAddress').mockResolvedValue(grownCart as any);
    jest.spyOn(StripePaymentService.prototype, 'createOrder').mockResolvedValue(undefined as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  /**
   * The two deliveries: the first fails the flag with the client's real 504, the redelivery succeeds.
   * `redeliverySkips` is how many of the redelivery's transactions the SDK finds already written (2 = all of them).
   */
  const deliverTwice = async (invoice: object, redeliverySkips = 2) => {
    jest.spyOn(CtPaymentCreationService.prototype, 'getStripeInvoiceExpanded').mockResolvedValue(invoice as any);
    const real504 = await captureRealCtRejection('504');
    const flag = jest
      .spyOn(PaymentClient, 'setPaymentStatusInterface')
      .mockRejectedValueOnce(real504)
      .mockResolvedValueOnce({} as Payment);

    await expect(service.processSubscriptionEventPaid(mockEvent__invoice_paid__simple)).rejects.toMatchObject({
      name: 'SubscriptionHoldFailedError',
    });
    const afterFirst = store.transactions();
    const updatesBeforeRedelivery = store.updates.length;
    sdkLogger.info.mockClear();

    await expect(service.processSubscriptionEventPaid(mockEvent__invoice_paid__simple)).resolves.toBeUndefined();

    // The redelivery did run the transaction loop through the SDK: two transactions (Authorization + Charge), each
    // read, consolidated against the payment and, when already written, skipped because nothing was left to write.
    const skipped = sdkLogger.info.mock.calls.filter(
      (call) => call[1] === 'Update payment skipped, no actions to perform',
    ).length;
    expect(skipped).toBe(redeliverySkips);
    expect(flag).toHaveBeenCalledTimes(2);
    // The hold is repeated with the same derived idempotency key, so Stripe applies the pause once.
    expect(Stripe.prototype.subscriptions.update).toHaveBeenCalledTimes(2);
    expect((Stripe.prototype.subscriptions.update as jest.Mock).mock.calls[1][2]).toEqual(
      (Stripe.prototype.subscriptions.update as jest.Mock).mock.calls[0][2],
    );
    return {
      afterFirst,
      afterSecond: store.transactions(),
      redeliveryUpdates: store.updates.slice(updatesBeforeRedelivery),
    };
  };

  const summary = (txs: Transaction[]) => txs.map((t) => `${t.type}/${t.state}/${t.interactionId}`).sort();

  test('card first cycle: the redelivery leaves the transactions unchanged and writes nothing', async () => {
    // Confirm (card, PaymentIntent succeeded): Authorization + Charge Success, keyed by the invoice id.
    await confirm.updateSubscriptionPaymentTransactions({
      payment: await store.ctAPI.payment.getPaymentById(PAYMENT_ID),
      interactionId: INVOICE_ID,
      subscriptionId: 'sub_123',
      isPending: false,
    });
    expect(summary(store.transactions())).toEqual(['Authorization/Success/in_123', 'Charge/Success/in_123']);

    const { afterFirst, afterSecond, redeliveryUpdates } = await deliverTwice(blockedFirstCycleInvoice());

    expect(summary(afterFirst)).toEqual(['Authorization/Success/in_123', 'Charge/Success/in_123']);
    expect(afterSecond).toEqual(afterFirst);
    expect(redeliveryUpdates).toEqual([]);
  });

  test('ACH first cycle (confirm left Charge Pending): the first delivery settles it, the redelivery changes nothing', async () => {
    // Confirm (ACH, PaymentIntent processing): Authorization Success + Charge Pending, keyed by the invoice id.
    await confirm.updateSubscriptionPaymentTransactions({
      payment: await store.ctAPI.payment.getPaymentById(PAYMENT_ID),
      interactionId: INVOICE_ID,
      subscriptionId: 'sub_123',
      isPending: true,
    });
    expect(summary(store.transactions())).toEqual(['Authorization/Success/in_123', 'Charge/Pending/in_123']);

    const { afterFirst, afterSecond, redeliveryUpdates } = await deliverTwice(blockedFirstCycleInvoice());

    // The first delivery moves the Charge Pending → Success in place (no second Charge). The redelivery reads the
    // Charge as no longer pending and sends Authorization + Charge Success, both matched by type + invoice id.
    expect(summary(afterFirst)).toEqual(['Authorization/Success/in_123', 'Charge/Success/in_123']);
    expect(afterSecond).toEqual(afterFirst);
    expect(redeliveryUpdates).toEqual([]);
  });

  // The limit of the above: on a Stripe API version before basil `invoice.payment_intent` is populated, and
  // `invoice.paid` keys a card cycle by the PaymentIntent id while confirm keyed it by the invoice id. The parallel
  // set is added by the FIRST delivery; the redelivery still matches it and adds nothing.
  test('limit — pre-basil invoice (payment_intent populated): the first delivery adds a pi_-keyed set, the redelivery adds nothing', async () => {
    await confirm.updateSubscriptionPaymentTransactions({
      payment: await store.ctAPI.payment.getPaymentById(PAYMENT_ID),
      interactionId: INVOICE_ID,
      subscriptionId: 'sub_123',
      isPending: false,
    });

    const { afterFirst, afterSecond, redeliveryUpdates } = await deliverTwice(
      blockedFirstCycleInvoice({ payment_intent: { id: 'pi_123', object: 'payment_intent' } }),
    );

    expect(summary(afterFirst)).toEqual([
      'Authorization/Success/in_123',
      'Authorization/Success/pi_123',
      'Charge/Success/in_123',
      'Charge/Success/pi_123',
    ]);
    expect(afterSecond).toEqual(afterFirst);
    expect(redeliveryUpdates).toEqual([]);
  });

  // The same limit on an ACH first cycle is where the REDELIVERY itself duplicates. The first delivery reads the
  // Charge Pending, keys by the invoice id (subscriptionEventConverter isPaymentChargePending) and settles it in
  // place; the redelivery no longer reads a pending Charge, keys by the PaymentIntent id and appends one
  // Authorization and one Charge — two of each after one replay.
  test('limit — pre-basil ACH first cycle: the redelivery adds a pi_-keyed Authorization and Charge', async () => {
    await confirm.updateSubscriptionPaymentTransactions({
      payment: await store.ctAPI.payment.getPaymentById(PAYMENT_ID),
      interactionId: INVOICE_ID,
      subscriptionId: 'sub_123',
      isPending: true,
    });
    expect(summary(store.transactions())).toEqual(['Authorization/Success/in_123', 'Charge/Pending/in_123']);

    const { afterFirst, afterSecond, redeliveryUpdates } = await deliverTwice(
      blockedFirstCycleInvoice({ payment_intent: { id: 'pi_123', object: 'payment_intent' } }),
      0,
    );

    expect(summary(afterFirst)).toEqual(['Authorization/Success/in_123', 'Charge/Success/in_123']);
    expect(summary(afterSecond)).toEqual([
      'Authorization/Success/in_123',
      'Authorization/Success/pi_123',
      'Charge/Success/in_123',
      'Charge/Success/pi_123',
    ]);
    expect(redeliveryUpdates.length).toBeGreaterThan(0);
  });
});
