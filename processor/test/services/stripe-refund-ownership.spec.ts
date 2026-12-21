/**
 * SB3-293 / KI-060 — regression for ADR-034: refund.created / refund.updated own the Refund transaction.
 *
 * Runs the payments SDK's REAL DefaultPaymentService.updatePayment (its transaction matching and state transitions,
 * @commercetools/connect-payments-sdk) against an in-memory commercetools payment. Only the two commercetools HTTP calls
 * (getPaymentById, updatePayment) and Stripe are replaced. That matters here: the defect was the SDK matching every
 * refund of a charge to the first one by (type, interactionId) and dropping it, which a mocked updatePayment hides.
 */
import Stripe from 'stripe';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { Payment, PaymentUpdateAction, Transaction } from '@commercetools/platform-sdk';
import { paymentSDK } from '../../src/payment-sdk';
import { StripePaymentService } from '../../src/services/stripe-payment.service';
import { refundTransactionState } from '../../src/services/stripe-payment.service';
import { StripeEventConverter } from '../../src/services/converters/stripeEventConverter';
import * as Config from '../../src/config/config';
import * as StripeClient from '../../src/clients/stripe.client';
import { log } from '../../src/libs/logger';

jest.mock('../../src/libs/logger');

const PAYMENT_ID = 'ct-pay-1';
const PI = 'pi_1';

/** A commercetools payment held in memory; the SDK's update actions are applied to it as commercetools would. */
const ledger = (transactions: Transaction[] = []) => {
  const payment = {
    id: PAYMENT_ID,
    version: 1,
    interfaceId: PI,
    amountPlanned: { type: 'centPrecision', centAmount: 5997, currencyCode: 'USD', fractionDigits: 2 },
    paymentMethodInfo: { method: 'card' },
    paymentStatus: {},
    transactions,
    interfaceInteractions: [],
  } as unknown as Payment;
  let nextId = 1;

  const apply = (action: PaymentUpdateAction) => {
    switch (action.action) {
      case 'addTransaction':
        payment.transactions.push({ id: `tx-${nextId++}`, ...action.transaction } as Transaction);
        break;
      case 'changeTransactionState':
        payment.transactions.find((tx) => tx.id === action.transactionId)!.state = action.state;
        break;
      case 'changeTransactionInteractionId':
        payment.transactions.find((tx) => tx.id === action.transactionId)!.interactionId = action.interactionId;
        break;
      default:
        break;
    }
  };

  const ctAPI = (paymentSDK.ctPaymentService as unknown as { ctAPI: { payment: Record<string, unknown> } }).ctAPI;
  jest
    .spyOn(ctAPI.payment as { getPaymentById: (id: string) => Promise<Payment> }, 'getPaymentById')
    .mockImplementation(async () => structuredClone(payment));
  const update = jest
    .spyOn(
      ctAPI.payment as { updatePayment: (o: { actions: PaymentUpdateAction[] }) => Promise<Payment> },
      'updatePayment',
    )
    .mockImplementation(async ({ actions }) => {
      actions.forEach(apply);
      payment.version += 1;
      return structuredClone(payment);
    });

  return {
    payment,
    update,
    refunds: () =>
      payment.transactions
        .filter((tx) => tx.type === 'Refund')
        .map((tx) => ({ id: tx.interactionId, amount: tx.amount.centAmount, state: tx.state })),
    types: () => payment.transactions.map((tx) => tx.type),
  };
};

const charged = (): Transaction[] => [
  {
    id: 'tx-auth',
    type: 'Authorization',
    state: 'Success',
    amount: { type: 'centPrecision', centAmount: 5997, currencyCode: 'USD', fractionDigits: 2 },
    interactionId: PI,
  } as Transaction,
  {
    id: 'tx-charge',
    type: 'Charge',
    state: 'Success',
    amount: { type: 'centPrecision', centAmount: 5997, currencyCode: 'USD', fractionDigits: 2 },
    interactionId: PI,
  } as Transaction,
];

const refundObject = (id: string, amount: number, status: string, stamped = true, currency = 'usd') =>
  ({
    id,
    object: 'refund',
    amount,
    currency,
    status,
    payment_intent: PI,
    metadata: stamped ? { ct_payment_id: PAYMENT_ID } : {},
  }) as unknown as Stripe.Refund;

const refundEvent = (type: string, refund: Stripe.Refund): Stripe.Event =>
  ({ id: `evt_${type}_${refund.id}`, object: 'event', type, data: { object: refund } }) as unknown as Stripe.Event;

describe('SB3-293 — refunds are owned by the refund events (ADR-034), against the real payments SDK', () => {
  const service = new StripePaymentService({
    ctCartService: paymentSDK.ctCartService,
    ctPaymentService: paymentSDK.ctPaymentService,
    ctOrderService: paymentSDK.ctOrderService,
  });
  /** Stripe's current view of each refund: what refunds.retrieve answers. */
  let stripeRefunds: Map<string, Stripe.Refund>;
  let stripe: {
    refunds: { retrieve: jest.Mock; create: jest.Mock };
    paymentIntents: { retrieve: jest.Mock };
  };

  /** Stripe moves the refund to this status; the event then carries it, as Stripe sends it. */
  const stripeSays = (refund: Stripe.Refund) => {
    stripeRefunds.set(refund.id, refund);
    return refund;
  };
  const deliver = (type: string, refund: Stripe.Refund) => service.processStripeRefundEvent(refundEvent(type, refund));

  beforeEach(() => {
    jest.spyOn(Config, 'getConfig').mockReturnValue({
      ...Config.config,
      multiAccountEnabled: false,
      stripeSecretKey: 'sk_test_x',
    });
    stripeRefunds = new Map();
    stripe = {
      refunds: {
        retrieve: jest.fn(async (id: string) => stripeRefunds.get(id)),
        create: jest.fn(),
      },
      paymentIntents: { retrieve: jest.fn(async () => ({ id: PI, metadata: { ct_payment_id: PAYMENT_ID } })) },
    };
    jest.spyOn(StripeClient, 'stripeApi').mockReturnValue(stripe as unknown as Stripe);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('two partial refunds ($20 + $30 of $59.97) are both recorded with their own id and amount, and no Chargeback', async () => {
    // Before (KI-060, reproduced live 2026-12-02 on 1d8299f): Refund 2000 + Chargeback 2000, both with the
    // PaymentIntent id; the $30 refund's charge.refunded matched them and was dropped ("no actions to perform").
    const ct = ledger(charged());

    await deliver('refund.created', stripeSays(refundObject('re_A', 2000, 'succeeded')));
    await deliver('refund.updated', refundObject('re_A', 2000, 'succeeded'));
    await deliver('refund.created', stripeSays(refundObject('re_B', 3000, 'succeeded')));
    await deliver('refund.updated', refundObject('re_B', 3000, 'succeeded'));

    expect(ct.refunds()).toEqual([
      { id: 're_A', amount: 2000, state: 'Success' },
      { id: 're_B', amount: 3000, state: 'Success' },
    ]);
    expect(ct.types()).not.toContain('Chargeback');
  });

  test('charge.refunded converts to no transaction at all', () => {
    const event = {
      id: 'evt_ch',
      type: 'charge.refunded',
      data: {
        object: {
          id: 'ch_1',
          object: 'charge',
          payment_intent: PI,
          amount_refunded: 5000,
          currency: 'usd',
          metadata: { ct_payment_id: PAYMENT_ID },
        },
      },
    } as unknown as Stripe.Event;

    expect(new StripeEventConverter().convert(event).transactions).toEqual([]);
  });

  test('a card refund (instant) is one Success transaction, however many deliveries arrive', async () => {
    const ct = ledger(charged());
    const refund = stripeSays(refundObject('re_card', 1500, 'succeeded'));

    await deliver('refund.created', refund);
    await deliver('refund.updated', refund);
    await deliver('refund.updated', refund); // a redelivery

    expect(ct.refunds()).toEqual([{ id: 're_card', amount: 1500, state: 'Success' }]);
    expect(ct.payment.transactions).toHaveLength(3);
  });

  test('deliveries out of order converge on the current state: a late refund.created never moves a Success back', async () => {
    const ct = ledger(charged());
    stripeSays(refundObject('re_A', 2000, 'succeeded'));

    await deliver('refund.updated', refundObject('re_A', 2000, 'succeeded'));
    await deliver('refund.created', refundObject('re_A', 2000, 'pending')); // the snapshot it carries is stale

    expect(ct.refunds()).toEqual([{ id: 're_A', amount: 2000, state: 'Success' }]);
  });

  test('a bank-transfer refund reads Pending until it settles, then Success', async () => {
    const ct = ledger(charged());

    await deliver('refund.created', stripeSays(refundObject('re_bt', 2000, 'pending')));
    expect(ct.refunds()).toEqual([{ id: 're_bt', amount: 2000, state: 'Pending' }]);

    await deliver('refund.updated', stripeSays(refundObject('re_bt', 2000, 'succeeded')));
    expect(ct.refunds()).toEqual([{ id: 're_bt', amount: 2000, state: 'Success' }]);
  });

  test('a rejected bank-transfer refund ends Failure, never read as completed', async () => {
    const ct = ledger(charged());

    await deliver('refund.created', stripeSays(refundObject('re_bt', 2000, 'pending')));
    await deliver('refund.failed', stripeSays(refundObject('re_bt', 2000, 'failed')));

    expect(ct.refunds()).toEqual([{ id: 're_bt', amount: 2000, state: 'Failure' }]);
  });

  test('requires_action (Stripe asks the customer for bank details) is Pending; no answer ends Failure', async () => {
    const ct = ledger(charged());

    await deliver('refund.created', stripeSays(refundObject('re_ra', 2000, 'requires_action')));
    expect(ct.refunds()).toEqual([{ id: 're_ra', amount: 2000, state: 'Pending' }]);

    await deliver('refund.updated', stripeSays(refundObject('re_ra', 2000, 'failed')));
    expect(ct.refunds()).toEqual([{ id: 're_ra', amount: 2000, state: 'Failure' }]);
  });

  test("a succeeded refund the customer's bank sends back is Failure, and Success again once it is paid out", async () => {
    const ct = ledger(charged());

    await deliver('refund.created', stripeSays(refundObject('re_back', 2000, 'succeeded')));
    await deliver('refund.updated', stripeSays(refundObject('re_back', 2000, 'requires_action')));
    expect(ct.refunds()).toEqual([{ id: 're_back', amount: 2000, state: 'Failure' }]);

    await deliver('refund.updated', stripeSays(refundObject('re_back', 2000, 'pending'))); // new details sent
    expect(ct.refunds()).toEqual([{ id: 're_back', amount: 2000, state: 'Failure' }]); // commercetools: no way back to Pending

    await deliver('refund.updated', stripeSays(refundObject('re_back', 2000, 'succeeded')));
    expect(ct.refunds()).toEqual([{ id: 're_back', amount: 2000, state: 'Success' }]);
  });

  test('a delivery that read the refund while pending does not degrade the Success another delivery recorded (R-013)', async () => {
    const ct = ledger(charged());

    await deliver('refund.updated', stripeSays(refundObject('re_race', 2000, 'succeeded')));
    // The other delivery's refunds.retrieve answered before the refund settled.
    stripe.refunds.retrieve.mockResolvedValueOnce(refundObject('re_race', 2000, 'pending') as never);
    await deliver('refund.created', refundObject('re_race', 2000, 'pending'));

    expect(ct.refunds()).toEqual([{ id: 're_race', amount: 2000, state: 'Success' }]);
  });

  test('a refund issued in the Stripe Dashboard (no stamp) is routed through its PaymentIntent', async () => {
    const ct = ledger(charged());

    await deliver('refund.created', stripeSays(refundObject('re_dash', 700, 'succeeded', false)));

    expect(stripe.paymentIntents.retrieve).toHaveBeenCalledWith(PI, undefined, undefined);
    expect(ct.refunds()).toEqual([{ id: 're_dash', amount: 700, state: 'Success' }]);
  });

  test("a refund whose PaymentIntent is not this connector's is skipped", async () => {
    const ct = ledger(charged());
    stripe.paymentIntents.retrieve.mockResolvedValue({ id: PI, metadata: {} } as never);

    await deliver('refund.created', stripeSays(refundObject('re_other', 700, 'succeeded', false)));

    expect(ct.update).not.toHaveBeenCalled();
  });

  test('a refund status this connector does not know writes nothing', async () => {
    const ct = ledger(charged());

    await deliver('refund.updated', stripeSays(refundObject('re_new', 700, 'some_future_status')));

    expect(ct.update).not.toHaveBeenCalled();
  });

  test('multi-account off: a refund of another commercetools project sharing the Stripe account is acknowledged, not failed', async () => {
    // Its stamp names a payment this project does not have. Throwing would answer non-2xx: Stripe redelivers for three
    // days and then disables the endpoint. Multi-account mode already answered 200 here; single-account now does too.
    const ct = ledger(charged());
    const ctAPI = (paymentSDK.ctPaymentService as unknown as { ctAPI: { payment: { getPaymentById: unknown } } }).ctAPI;
    jest
      .spyOn(ctAPI.payment as { getPaymentById: () => Promise<Payment> }, 'getPaymentById')
      .mockRejectedValue(Object.assign(new Error('not found'), { statusCode: 404 }) as never);

    await expect(
      deliver('refund.created', stripeSays(refundObject('re_foreign', 700, 'succeeded'))),
    ).resolves.toBeUndefined();
    expect(ct.update).not.toHaveBeenCalled();
  });

  test('a transient commercetools read failure is still rethrown, so the delivery is redelivered', async () => {
    ledger(charged());
    const ctAPI = (paymentSDK.ctPaymentService as unknown as { ctAPI: { payment: { getPaymentById: unknown } } }).ctAPI;
    jest
      .spyOn(ctAPI.payment as { getPaymentById: () => Promise<Payment> }, 'getPaymentById')
      .mockRejectedValue(Object.assign(new Error('unavailable'), { statusCode: 503 }) as never);

    await expect(deliver('refund.created', stripeSays(refundObject('re_A', 2000, 'succeeded')))).rejects.toThrow();
  });

  test.each([
    // Stripe represents ISK/UGX with two decimals (500 ISK is 50000): the transaction carries commercetools units
    // (ADR-031, SB3-285).
    ['isk', 50000, 500, 'ISK'],
    ['ugx', 120000, 1200, 'UGX'],
    ['usd', 2000, 2000, 'USD'],
  ])(
    'a %s refund of %i Stripe units is recorded as %i in commercetools',
    async (currency, stripeAmount, ctAmount, code) => {
      const ct = ledger(charged());

      await deliver('refund.created', stripeSays(refundObject('re_cur', stripeAmount, 'succeeded', true, currency)));

      const tx = ct.payment.transactions.find((t) => t.interactionId === 're_cur')!;
      expect(tx.amount).toMatchObject({ centAmount: ctAmount, currencyCode: code });
    },
  );

  test('a commercetools failure is rethrown, so the delivery is redelivered', async () => {
    ledger(charged()).update.mockRejectedValue(new Error('commercetools unavailable') as never);

    await expect(deliver('refund.created', stripeSays(refundObject('re_A', 2000, 'succeeded')))).rejects.toThrow(
      'commercetools unavailable',
    );
  });

  describe('N-1 — refunds requested through the connector', () => {
    /** Stripe's idempotency: the same key answers the refund it already created, a new key creates one. */
    const stripeIdempotency = () => {
      const byKey = new Map<string, Stripe.Refund>();
      stripe.refunds.create.mockImplementation((async (
        params: { amount: number },
        options: { idempotencyKey: string },
      ) => {
        const existing = byKey.get(options.idempotencyKey);
        if (existing) return existing;
        const refund = stripeSays(refundObject(`re_${byKey.size + 1}`, params.amount, 'succeeded'));
        byKey.set(options.idempotencyKey, refund);
        return refund;
      }) as never);
      return byKey;
    };
    const refund = (cents: number) =>
      service.modifyPayment({
        paymentId: PAYMENT_ID,
        data: { actions: [{ action: 'refundPayment', amount: { centAmount: cents, currencyCode: 'USD' } }] },
      });

    test('a third refund of an amount already used is issued for real, even before any webhook arrives', async () => {
      // Before: the second refund was never recorded, so the Refund count in the key stayed at 1 and a third $30
      // refund reused the second one's key — answered "approved" with the second refund's id, no money moved.
      const ct = ledger(charged());
      const keys = stripeIdempotency();

      await refund(2000);
      await refund(3000);
      const third = await refund(3000);

      expect(keys.size).toBe(3);
      expect(third.outcome).toBe('received');
      expect(third.pspReference).toBe('re_3');
      expect(ct.refunds()).toEqual([
        { id: 're_1', amount: 2000, state: 'Success' },
        { id: 're_2', amount: 3000, state: 'Success' },
        { id: 're_3', amount: 3000, state: 'Success' },
      ]);
    });

    test('the refund events then match the transaction already recorded: no duplicate', async () => {
      const ct = ledger(charged());
      stripeIdempotency();

      await refund(2000);
      await deliver('refund.created', stripeRefunds.get('re_1')!);
      await deliver('refund.updated', stripeRefunds.get('re_1')!);

      expect(ct.refunds()).toEqual([{ id: 're_1', amount: 2000, state: 'Success' }]);
    });

    test('a refund issued in Stripe is still reported when recording it fails; the refund events record it', async () => {
      const ct = ledger(charged());
      stripeIdempotency();
      ct.update.mockRejectedValueOnce(new Error('commercetools unavailable') as never);

      const result = await refund(2000);

      expect(result.outcome).toBe('received');
      expect(result.pspReference).toBe('re_1');
      expect(ct.refunds()).toEqual([]);

      await deliver('refund.created', stripeRefunds.get('re_1')!);
      expect(ct.refunds()).toEqual([{ id: 're_1', amount: 2000, state: 'Success' }]);
    });

    test('a stale pending answer from refunds.create does not degrade a Success a refund event already recorded (R-013)', async () => {
      // Bank-transfer rails: refunds.create answers `pending`, and the refund settles before refundPayment records that
      // answer. Stripe never moves a succeeded refund back to pending, and sends no further event for it, so writing
      // Failure here would stay for good and invite a second, manual refund.
      const ct = ledger(charged());
      stripe.refunds.create.mockImplementation((async (params: { amount: number }) => {
        const answer = refundObject('re_bt', params.amount, 'pending');
        await deliver('refund.updated', stripeSays(refundObject('re_bt', params.amount, 'succeeded')));
        return answer;
      }) as never);

      const result = await refund(2000);

      expect(result.outcome).toBe('received');
      expect(ct.refunds()).toEqual([{ id: 're_bt', amount: 2000, state: 'Success' }]);
    });

    describe("a refund the customer's bank returned, while Stripe pays it out again (ADR-034 §9)", () => {
      /** re_back: succeeded, returned by the bank (Failure in commercetools), then `status` in Stripe now. */
      const returnedThen = async (status: string) => {
        const ct = ledger(charged());
        const keys = stripeIdempotency();
        await deliver('refund.created', stripeSays(refundObject('re_back', 2000, 'succeeded')));
        await deliver('refund.updated', stripeSays(refundObject('re_back', 2000, 'requires_action')));
        if (status !== 'requires_action')
          await deliver('refund.updated', stripeSays(refundObject('re_back', 2000, status)));
        return { ct, keys };
      };

      test.each(['pending', 'requires_action'])(
        'while Stripe holds the returned refund as %s, a new refund of the same amount is refused, not issued',
        async (status) => {
          const { ct } = await returnedThen(status);
          expect(ct.refunds()).toEqual([{ id: 're_back', amount: 2000, state: 'Failure' }]);

          const second = await refund(2000);

          expect(second.outcome).toBe('rejected');
          expect(stripe.refunds.create).not.toHaveBeenCalled();
        },
      );

      test('once Stripe says the returned refund failed for good, a new refund is issued', async () => {
        const { ct } = await returnedThen('failed');

        const second = await refund(2000);

        expect(second.outcome).toBe('received');
        expect(stripe.refunds.create).toHaveBeenCalledTimes(1);
        expect(ct.refunds()).toEqual([
          { id: 're_back', amount: 2000, state: 'Failure' },
          { id: 're_1', amount: 2000, state: 'Success' },
        ]);
      });

      test('the usual path (no refund recorded as Failure) reads no refund from Stripe before issuing', async () => {
        ledger(charged());
        stripeIdempotency();

        await refund(2000);

        expect(stripe.refunds.retrieve).not.toHaveBeenCalled();
        expect(stripe.refunds.create).toHaveBeenCalledTimes(1);
      });

      test('a requires_action read after Failure stays Failure (no Pending claimed in the log)', () => {
        expect(refundTransactionState('requires_action', 'Failure' as never)).toBe('Failure');
      });

      /** A Refund/Failure transaction as written before June 2025: the rejected refund named the PaymentIntent. */
      const legacyRejected = (): Transaction =>
        ({
          id: 'tx-legacy',
          type: 'Refund',
          state: 'Failure',
          amount: { type: 'centPrecision', centAmount: 5997, currencyCode: 'USD', fractionDigits: 2 },
          interactionId: PI,
        }) as Transaction;
      const noSuchRefund = (id: string) =>
        new Stripe.errors.StripeInvalidRequestError({
          type: 'invalid_request_error',
          code: 'resource_missing',
          message: `No such refund: '${id}'`,
          statusCode: 404,
        } as never);

      test('a legacy Failure transaction naming the PaymentIntent does not block the payment: the refund is issued', async () => {
        const ct = ledger([...charged(), legacyRejected()]);
        stripeIdempotency();
        stripe.refunds.retrieve.mockImplementation((async (id: string) => {
          if (!stripeRefunds.has(id)) throw noSuchRefund(id);
          return stripeRefunds.get(id);
        }) as never);

        const result = await refund(2000);

        expect(stripe.refunds.retrieve).toHaveBeenCalledWith(PI, undefined, undefined);
        expect(result.outcome).toBe('received');
        expect(ct.refunds()).toEqual([
          { id: PI, amount: 5997, state: 'Failure' },
          { id: 're_1', amount: 2000, state: 'Success' },
        ]);
      });

      test('a Stripe read that fails for another reason refuses the refund; a later retry issues it', async () => {
        const ct = ledger([...charged()]);
        stripeIdempotency();
        await deliver('refund.created', stripeSays(refundObject('re_back', 2000, 'failed')));
        stripe.refunds.retrieve.mockRejectedValueOnce(
          new Stripe.errors.StripeConnectionError({ message: 'connection reset' } as never) as never,
        );

        const first = await refund(2000);
        expect(first.outcome).toBe('rejected');
        expect(stripe.refunds.create).not.toHaveBeenCalled();

        const retry = await refund(2000);
        expect(retry.outcome).toBe('received');
        expect(ct.refunds()).toEqual([
          { id: 're_back', amount: 2000, state: 'Failure' },
          { id: 're_1', amount: 2000, state: 'Success' },
        ]);
      });

      test('a refund Stripe canceled does not block a new one', async () => {
        ledger(charged());
        stripeIdempotency();
        await deliver('refund.created', stripeSays(refundObject('re_can', 2000, 'canceled')));

        expect((await refund(2000)).outcome).toBe('received');
      });

      test('a Failure refund Stripe already paid (its event lost) blocks this request, is recorded, and unblocks the next', async () => {
        const ct = ledger(charged());
        stripeIdempotency();
        await deliver('refund.created', stripeSays(refundObject('re_lag', 2000, 'failed')));
        stripeSays(refundObject('re_lag', 2000, 'succeeded')); // Stripe has moved on; its event never arrives

        expect((await refund(2000)).outcome).toBe('rejected');
        expect(stripe.refunds.create).not.toHaveBeenCalled();
        expect(ct.refunds()).toEqual([{ id: 're_lag', amount: 2000, state: 'Success' }]);

        expect((await refund(1000)).outcome).toBe('received');
      });

      test('the refusal names the open refund in the log', async () => {
        await returnedThen('requires_action');

        await refund(2000);

        expect(log.error).toHaveBeenCalledWith(
          expect.stringContaining('[STRIPE_REFUND_STILL_OPEN]'),
          expect.objectContaining({ paymentId: PAYMENT_ID, refundId: 're_back', status: 'requires_action' }),
        );
      });

      test('the block covers the whole payment: a refund of another amount is refused too (documented cost)', async () => {
        await returnedThen('pending');

        expect((await refund(500)).outcome).toBe('rejected');
        expect(stripe.refunds.create).not.toHaveBeenCalled();
      });

      test('Success and Pending refunds are never read: only Failure ones are', async () => {
        ledger(charged());
        stripeIdempotency();
        await deliver('refund.created', stripeSays(refundObject('re_ok', 1000, 'succeeded')));
        await deliver('refund.created', stripeSays(refundObject('re_wait', 1000, 'pending')));
        stripe.refunds.retrieve.mockClear();

        expect((await refund(1000)).outcome).toBe('received');
        expect(stripe.refunds.retrieve).not.toHaveBeenCalled();
      });

      test('a refund of another PaymentIntent named by a Failure transaction does not block this payment', async () => {
        ledger(charged());
        stripeIdempotency();
        await deliver('refund.created', stripeSays(refundObject('re_mine', 1000, 'failed')));
        stripeSays({
          ...refundObject('re_mine', 1000, 'requires_action'),
          payment_intent: 'pi_other',
        } as Stripe.Refund);

        expect((await refund(1000)).outcome).toBe('received');
      });

      test('a Failure transaction without an id is not read and does not block', async () => {
        ledger([...charged(), { ...legacyRejected(), interactionId: undefined } as unknown as Transaction]);
        stripeIdempotency();

        expect((await refund(1000)).outcome).toBe('received');
        expect(stripe.refunds.retrieve).not.toHaveBeenCalled();
      });

      test('on a connected account the refund is read on that account, as the refund itself is created', async () => {
        const ct = ledger(charged());
        await deliver('refund.created', stripeSays(refundObject('re_back', 2000, 'succeeded')));
        await deliver('refund.updated', stripeSays(refundObject('re_back', 2000, 'requires_action')));
        stripe.refunds.retrieve.mockClear();
        const connected = { account: 'acct_connected', stripeAccount: 'acct_connected' };

        const open = await (
          service as unknown as { refundStillOpenInStripe: (p: Payment, t: unknown) => Promise<Stripe.Refund> }
        ).refundStillOpenInStripe(ct.payment, connected);

        expect(open.id).toBe('re_back');
        expect(stripe.refunds.retrieve).toHaveBeenCalledWith('re_back', undefined, { stripeAccount: 'acct_connected' });
      });

      test('every Failure refund is checked: a closed one first does not hide an open one after it', async () => {
        ledger(charged());
        stripeIdempotency();
        await deliver('refund.created', stripeSays(refundObject('re_closed', 1000, 'failed')));
        await deliver('refund.created', stripeSays(refundObject('re_open', 2000, 'succeeded')));
        await deliver('refund.updated', stripeSays(refundObject('re_open', 2000, 'requires_action')));

        expect((await refund(2000)).outcome).toBe('rejected');
        expect(stripe.refunds.retrieve).toHaveBeenCalledWith('re_open', undefined, undefined);
      });

      test('the whole cycle: blocked while re-paid, then Stripe pays it, commercetools reads Success, refunds resume', async () => {
        const { ct } = await returnedThen('pending');
        expect((await refund(2000)).outcome).toBe('rejected');

        await deliver('refund.updated', stripeSays(refundObject('re_back', 2000, 'succeeded')));
        expect(ct.refunds()).toEqual([{ id: 're_back', amount: 2000, state: 'Success' }]);

        const next = await refund(1000);
        expect(next.outcome).toBe('received');
        expect(ct.refunds()).toEqual([
          { id: 're_back', amount: 2000, state: 'Success' },
          { id: 're_1', amount: 1000, state: 'Success' },
        ]);
      });

      test('reversePayment goes through the same guard: no refund while the returned one is re-paid', async () => {
        const { ct } = await returnedThen('requires_action');

        const result = await service.reversePayment({ payment: ct.payment, merchantReference: 'm' } as never);

        expect(result.outcome).toBe('rejected');
        expect(stripe.refunds.create).not.toHaveBeenCalled();
      });
    });

    test('a retry after a lost response is NOT deduplicated: it issues a second real refund (accepted, ADR-034 §5)', async () => {
      // The first refund is recorded as soon as Stripe accepts it, so the retry — which goes through modifyPayment and
      // re-reads the payment — counts it and derives a new key. From the payment alone a retry is indistinguishable
      // from a genuine second refund of the same amount. The base did the same once the webhook had recorded the first;
      // a caller-supplied key is the follow-up that would close it.
      const ct = ledger(charged());
      const keys = stripeIdempotency();

      await refund(2000); // its response is lost on the caller's side
      await refund(2000); // the caller retries

      expect(keys.size).toBe(2);
      expect(stripe.refunds.create).toHaveBeenCalledTimes(2);
      expect(ct.refunds()).toEqual([
        { id: 're_1', amount: 2000, state: 'Success' },
        { id: 're_2', amount: 2000, state: 'Success' },
      ]);
    });
  });
});

describe('refundTransactionState', () => {
  test.each([
    ['pending', undefined, 'Pending'],
    ['requires_action', undefined, 'Pending'],
    ['pending', 'Pending', 'Pending'],
    ['succeeded', 'Pending', 'Success'],
    ['failed', 'Pending', 'Failure'],
    ['canceled', 'Pending', 'Failure'],
    ['requires_action', 'Success', 'Failure'],
    // Stripe never moves a succeeded refund back to pending (a returned one goes to requires_action): a pending read
    // after Success is stale — refundPayment's refunds.create answer, or an earlier read — and keeps Success (R-013).
    ['pending', 'Success', 'Success'],
    ['pending', 'Failure', 'Failure'],
    ['succeeded', 'Failure', 'Success'],
    ['something_new', undefined, undefined],
  ])('%s with %s recorded → %s', (status, recorded, expected) => {
    expect(refundTransactionState(status, recorded)).toBe(expected);
  });
});
