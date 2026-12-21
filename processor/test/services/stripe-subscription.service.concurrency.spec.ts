jest.mock('stripe', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => {}),
}));

/**
 * SB3-284 — two overlapping POST /subscription/withSetupIntent on one cart.
 *
 * The cart lives in memory with commercetools' optimistic-concurrency semantics (a write carrying a
 * stale version is refused with 409 ConcurrentModification), and the Stripe mock creates one
 * subscription per distinct idempotency key (a repeated key replays). That is the behaviour measured
 * live in the SB3-284 research (arm A: two subscriptions, the loser's cart write failed with
 * ConcurrentModification). Before the fix, the first test creates two subscriptions; after it, one.
 */
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import {
  StripeSubscriptionService,
  SUBSCRIPTION_CREATE_MAX_NETWORK_RETRIES,
  SUBSCRIPTION_CREATE_TIMEOUT_MS,
  SUBSCRIPTION_RESERVATION_PREFIX,
  SUBSCRIPTION_RESERVATION_TTL_MS,
} from '../../src/services/stripe-subscription.service';
import { CtPaymentCreationService } from '../../src/services/ct-payment-creation.service';
import { StripeCouponService } from '../../src/services/stripe-coupon.service';
import { mockGetSubscriptionCartWithVariant } from '../utils/mock-cart-data';
import { lineItemStripeSubscriptionIdField } from '../../src/custom-types/custom-types';
import * as CartClient from '../../src/services/commerce-tools/cart-client';
import * as CustomTypeHelper from '../../src/services/commerce-tools/custom-type-helper';
import Stripe from 'stripe';
import { Cart } from '@commercetools/connect-payments-sdk';
import { CartUpdateAction } from '@commercetools/platform-sdk';
import { BasicSubscriptionData } from '../../src/services/types/stripe-subscription.type';
import * as Config from '../../src/config/config';

jest.mock('../../src/libs/logger', () => ({
  log: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

jest.mock('../../src/payment-sdk', () => ({
  paymentSDK: { ctCartService: {}, ctPaymentService: {}, ctOrderService: {}, ctAPI: { client: {} } },
}));

jest.mock('../../src/services/commerce-tools/cart-client', () => ({
  getCartExpanded: jest.fn(),
  updateCartById: jest.fn(),
  freezeCart: jest.fn(() => Promise.resolve()),
  createCartWithProduct: jest.fn(),
}));

// The real helper looks the custom type up in commercetools; here the line item already carries it.
jest.mock('../../src/services/commerce-tools/custom-type-helper', () => ({
  getCustomFieldUpdateActions: jest.fn(),
}));
const customFieldActions = async ({ fields, idValue }: { fields: Record<string, string>; idValue: object }) =>
  Object.entries(fields).map(([name, value]) => ({ ...idValue, action: 'setLineItemCustomField', name, value }));

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- in-memory commercetools cart -------------------------------------------------------------
let stored: Cart;
const read = (): Cart => structuredClone(stored);
const subscriptionField = (cart: Cart = stored) =>
  cart.lineItems[0].custom?.fields?.[lineItemStripeSubscriptionIdField] as string | undefined;

function setSubscriptionField(value: string | undefined) {
  const lineItem = stored.lineItems[0];
  const fields = { ...(lineItem.custom?.fields ?? {}) };
  if (value === undefined) {
    delete fields[lineItemStripeSubscriptionIdField];
  } else {
    fields[lineItemStripeSubscriptionIdField] = value;
  }
  stored.lineItems[0] = { ...lineItem, custom: { type: { typeId: 'type', id: 'line-item-type-id' }, fields } };
}

async function updateCart(cart: Cart, actions: CartUpdateAction[]): Promise<Cart> {
  await tick(1);
  if (cart.version !== stored.version) {
    throw Object.assign(new Error(`Object ${cart.id} has a different version than expected.`), {
      code: 'ConcurrentModification',
      statusCode: 409,
    });
  }
  for (const action of actions) {
    if (action.action === 'setLineItemCustomField') {
      setSubscriptionField(action.value as string | undefined);
    }
  }
  stored.version += 1;
  // Like commercetools: an update answers the cart WITHOUT the productType expansion the reads ask for.
  const answer = read();
  answer.lineItems = answer.lineItems.map((li) => ({
    ...li,
    productType: { typeId: 'product-type', id: li.productType.id },
  }));
  return answer;
}

// ---- in-memory Stripe --------------------------------------------------------------------------
type FakeSub = {
  id: string;
  status: string;
  created: number;
  metadata: Record<string, string>;
  default_payment_method?: string;
};
let subsById: Map<string, FakeSub>;
// Like Stripe: a reused key replays its first response when the parameters match, and answers 400
// idempotency_error when they differ (a different default_payment_method, i.e. another SetupIntent).
// A key can also hold a stored error (Stripe keeps the first result of a key that started executing, errors
// included): replayed with the same parameters, answered with idempotency_error with others.
let firstByKey: Map<string, { subId?: string; params: string; error?: Error }>;

const idempotencyError = () =>
  Object.assign(new Error('Keys for idempotent requests can only be used with the same parameters.'), {
    type: 'StripeIdempotencyError',
    rawType: 'idempotency_error',
    statusCode: 400,
  });

const asStripe = (sub: FakeSub) => ({ ...sub, customer: 'cus_123', latest_invoice: { id: `in_${sub.id}` } });

function stripeCreate(params: Stripe.SubscriptionCreateParams, options: Stripe.RequestOptions) {
  return (async () => {
    await tick(30); // Stripe round trip: long enough for the other request to overlap
    const first = firstByKey.get(options.idempotencyKey!);
    if (first) {
      if (first.params !== JSON.stringify(params)) {
        throw idempotencyError();
      }
      if (first.error) {
        throw first.error;
      }
      return asStripe(subsById.get(first.subId!)!);
    }
    const id = `sub_${subsById.size + 1}`;
    const sub: FakeSub = {
      id,
      status: 'active',
      created: Math.floor(Date.now() / 1000),
      metadata: { ...(params.metadata as Record<string, string>) },
      default_payment_method: params.default_payment_method as string,
    };
    subsById.set(id, sub);
    firstByKey.set(options.idempotencyKey!, { subId: id, params: JSON.stringify(params) });
    return asStripe(sub);
  })();
}

// Owner request that dies with an ambiguous failure AFTER Stripe committed the create.
const commitThenTimeOut = (params: Stripe.SubscriptionCreateParams, options: Stripe.RequestOptions) =>
  stripeCreate(params, options).then(() => {
    throw Object.assign(new Error('Request timed out'), { type: 'StripeConnectionError' });
  });

const asData = (cart: Cart): BasicSubscriptionData =>
  ({
    cart,
    stripeCustomerId: 'cus_123',
    subscriptionParams: { customer: 'cus_123' },
    amountPlanned: { centAmount: 2000, currencyCode: 'USD', fractionDigits: 2 },
    priceId: 'price_123',
    shippingPriceId: undefined,
  }) as unknown as BasicSubscriptionData;

describe('createSubscriptionFromSetupIntent — concurrency (SB3-284)', () => {
  let service: StripeSubscriptionService;
  let createSpy: jest.Mock;
  let paymentCreation: jest.SpiedFunction<CtPaymentCreationService['handleCtPaymentCreation']>;

  beforeEach(() => {
    jest.resetAllMocks();
    stored = mockGetSubscriptionCartWithVariant(1);
    stored.version = 3;
    subsById = new Map();
    firstByKey = new Map();

    jest.spyOn(Config, 'getConfig').mockReturnValue({
      projectKey: 'test-project-key',
      stripeSecretKey: 'sk_test_123',
    } as ReturnType<typeof Config.getConfig>);

    (CartClient.getCartExpanded as jest.Mock).mockImplementation(async () => read());
    (CartClient.updateCartById as jest.Mock).mockImplementation(updateCart as never);
    (CustomTypeHelper.getCustomFieldUpdateActions as jest.Mock).mockImplementation(customFieldActions as never);

    createSpy = jest.fn(stripeCreate as never);
    Stripe.prototype.subscriptions = {
      create: createSpy,
      retrieve: jest.fn(async (id: string) => ({
        ...subsById.get(id),
        customer: 'cus_123',
        latest_invoice: { id: `in_${id}`, status: 'paid' },
      })),
      // Like Stripe: metadata keys are merged into the existing ones, never replace them.
      update: jest.fn(
        async (id: string, { metadata, ...params }: { default_payment_method?: string; metadata?: object }) => {
          const sub = subsById.get(id)!;
          Object.assign(sub, params);
          sub.metadata = { ...sub.metadata, ...(metadata as Record<string, string>) };
          return sub;
        },
      ),
      list: jest.fn(async () => ({ data: [...subsById.values()].reverse().map(asStripe) })),
    } as unknown as Stripe.SubscriptionsResource;
    Stripe.prototype.setupIntents = {
      retrieve: jest.fn(async (id: string) => {
        await tick(5);
        return { payment_method: `pm_${id}` };
      }),
    } as unknown as Stripe.SetupIntentsResource;
    Stripe.prototype.invoices = {
      sendInvoice: jest.fn(),
      pay: jest.fn(async () => ({ id: 'in_sub_1', status: 'paid' })),
    } as unknown as Stripe.InvoicesResource;

    jest
      .spyOn(StripeSubscriptionService.prototype, 'prepareSubscriptionData')
      .mockImplementation((async () => asData(read())) as never);
    jest.spyOn(StripeSubscriptionService.prototype, 'getAllLineItemPrices').mockResolvedValue([]);
    jest.spyOn(StripeCouponService.prototype, 'getStripeCoupons').mockResolvedValue([]);
    // The winner's CT payment: created, then written onto the subscription metadata (updatePaymentMetadata).
    paymentCreation = jest
      .spyOn(CtPaymentCreationService.prototype, 'handleCtPaymentCreation')
      .mockImplementation(async ({ subscriptionId }) => {
        await tick(10);
        subsById.get(subscriptionId!)!.metadata.ct_payment_id = `pay_${subscriptionId}`;
        return `pay_${subscriptionId}`;
      });

    service = new StripeSubscriptionService({
      ctCartService: { getCart: jest.fn(async () => read()) },
      ctPaymentService: { findPaymentsByInterfaceId: async () => [] },
      ctOrderService: {},
    } as never);
    Object.assign(service, { reservationWaitIntervalMs: 5, reservationWaitAttempts: 50 });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('two overlapping requests with different SetupIntents create ONE subscription and both get it', async () => {
    const results = await Promise.allSettled([
      service.createSubscriptionFromSetupIntent('seti_a'),
      service.createSubscriptionFromSetupIntent('seti_b'),
    ]);

    // The double collect: every subscription Stripe created charged the cart once.
    expect(subsById.size).toBe(1);
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(paymentCreation).toHaveBeenCalledTimes(1);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    const [a, b] = results.map((r) => (r as PromiseFulfilledResult<unknown>).value);
    expect(a).toEqual({ subscriptionId: 'sub_1', paymentReference: 'pay_sub_1' });
    expect(b).toEqual(a);
    expect(subscriptionField()).toBe('sub_1');
  });

  test('the creation key is the cart and the version every racer read, without the SetupIntent, bounded in time', async () => {
    await service.createSubscriptionFromSetupIntent('seti_a');

    expect(createSpy.mock.calls[0][1]).toEqual({
      idempotencyKey: `subscription-${stored.id}-3`,
      timeout: SUBSCRIPTION_CREATE_TIMEOUT_MS,
      maxNetworkRetries: SUBSCRIPTION_CREATE_MAX_NETWORK_RETRIES,
    });
    // The strict worst case of that create — every attempt timing out, and stripe-node honouring a Stripe
    // Retry-After of up to 60 s (MAX_RETRY_AFTER_WAIT) between them — fits inside the TTL with room left
    // for persisting the id and the CT payment (no takeover of a live owner).
    const worstCaseMs =
      SUBSCRIPTION_CREATE_TIMEOUT_MS * (SUBSCRIPTION_CREATE_MAX_NETWORK_RETRIES + 1) +
      60_000 * SUBSCRIPTION_CREATE_MAX_NETWORK_RETRIES;
    expect(worstCaseMs).toBeLessThanOrEqual(SUBSCRIPTION_RESERVATION_TTL_MS - 60_000);
  });

  test('a sequential second request reconciles onto the first subscription (SB3-226 still holds)', async () => {
    const first = await service.createSubscriptionFromSetupIntent('seti_a');
    const second = await service.createSubscriptionFromSetupIntent('seti_b');

    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
  });

  test('a fresh reservation whose owner never finishes answers 409 without calling Stripe', async () => {
    setSubscriptionField(`${SUBSCRIPTION_RESERVATION_PREFIX}${Date.now()}:3:owner`);
    Object.assign(service, { reservationWaitAttempts: 3 });

    await expect(service.createSubscriptionFromSetupIntent('seti_a')).rejects.toMatchObject({
      code: 'SubscriptionCreationInProgress',
      httpErrorStatus: 409,
    });
    expect(createSpy).not.toHaveBeenCalled();
  });

  test('a slow owner is not taken over before the TTL (61 s is still live)', async () => {
    setSubscriptionField(`${SUBSCRIPTION_RESERVATION_PREFIX}${Date.now() - 61_000}:3:owner`);
    Object.assign(service, { reservationWaitAttempts: 2 });

    await expect(service.createSubscriptionFromSetupIntent('seti_a')).rejects.toMatchObject({
      code: 'SubscriptionCreationInProgress',
    });
    expect(createSpy).not.toHaveBeenCalled();
  });

  test('a stale reservation whose owner died before Stripe is taken over, keyed on its recorded version', async () => {
    stored.version = 7; // the dead owner reserved at version 2; the cart moved on since
    setSubscriptionField(
      `${SUBSCRIPTION_RESERVATION_PREFIX}${Date.now() - SUBSCRIPTION_RESERVATION_TTL_MS - 1}:2:dead`,
    );

    const result = await service.createSubscriptionFromSetupIntent('seti_a');

    expect(createSpy).toHaveBeenCalledTimes(1);
    expect((createSpy.mock.calls[0][1] as Stripe.RequestOptions).idempotencyKey).toBe(`subscription-${stored.id}-2`);
    expect(result.subscriptionId).toBe('sub_1');
    expect(subscriptionField()).toBe('sub_1');
  });

  test('a marker stamped in the future does not block the cart for good', async () => {
    // The marker shape without a key version (`reserved:<ms>`): an older parser read this as a live reservation forever.
    setSubscriptionField(`${SUBSCRIPTION_RESERVATION_PREFIX}${Date.now() + 3_600_000}`);

    const result = await service.createSubscriptionFromSetupIntent('seti_a');

    expect(result.subscriptionId).toBe('sub_1');
  });

  test('a concurrent edit that is not a reservation is not mistaken for one', async () => {
    (CartClient.updateCartById as jest.Mock).mockImplementationOnce(async () => {
      stored.version += 1; // someone else edited the cart; the field stays empty
      throw Object.assign(new Error('version mismatch'), { code: 'ConcurrentModification', statusCode: 409 });
    });

    await expect(service.createSubscriptionFromSetupIntent('seti_a')).rejects.toMatchObject({ statusCode: 409 });
    expect(createSpy).not.toHaveBeenCalled();
  });

  test('a cart edit between the reservation and the save does not orphan the subscription', async () => {
    createSpy.mockImplementationOnce(async (params: never, options: never) => {
      const sub = await stripeCreate(params, options);
      stored.version += 1; // e.g. a storefront recalculation while Stripe was answering
      return sub;
    });

    const result = await service.createSubscriptionFromSetupIntent('seti_a');

    expect(result).toEqual({ subscriptionId: 'sub_1', paymentReference: 'pay_sub_1' });
    expect(subscriptionField()).toBe('sub_1');
    expect(paymentCreation).toHaveBeenCalledTimes(1);
  });

  test('a coupon refusal leaves no reservation behind', async () => {
    (StripeCouponService.prototype.getStripeCoupons as jest.Mock).mockRejectedValueOnce(
      Object.assign(new Error('Discount code no longer applies'), { code: 'DiscountCodeNonApplicable' }) as never,
    );

    await expect(service.createSubscriptionFromSetupIntent('seti_a')).rejects.toBeDefined();
    expect(subscriptionField()).toBeUndefined();
    expect(stored.version).toBe(3);

    const retry = await service.createSubscriptionFromSetupIntent('seti_a');
    expect(retry.subscriptionId).toBe('sub_1');
  });

  describe('when Stripe refuses the create', () => {
    test('a definite refusal releases the reservation, and the retry gets a fresh key', async () => {
      createSpy.mockImplementationOnce(async () => {
        throw Object.assign(new Error('No such PaymentMethod'), { type: 'StripeInvalidRequestError', statusCode: 400 });
      });

      await expect(service.createSubscriptionFromSetupIntent('seti_a')).rejects.toBeDefined();
      expect(subscriptionField()).toBeUndefined();

      const retry = await service.createSubscriptionFromSetupIntent('seti_b');

      const [firstKey, retryKey] = createSpy.mock.calls.map((c) => (c[1] as Stripe.RequestOptions).idempotencyKey);
      expect(retryKey).not.toBe(firstKey);
      expect(retry.subscriptionId).toBe('sub_1');
    });

    test('an ambiguous failure keeps the reservation (the subscription may exist)', async () => {
      createSpy.mockImplementationOnce(async () => {
        throw Object.assign(new Error('Stripe 500'), { type: 'StripeAPIError', statusCode: 500 });
      });

      await expect(service.createSubscriptionFromSetupIntent('seti_a')).rejects.toBeDefined();
      expect(subscriptionField()?.startsWith(SUBSCRIPTION_RESERVATION_PREFIX)).toBe(true);
    });

    test('a loser whose winner released answers 409 instead of creating', async () => {
      createSpy.mockImplementationOnce(async () => {
        await tick(30);
        throw Object.assign(new Error('declined'), { type: 'StripeInvalidRequestError', statusCode: 400 });
      });

      const results = await Promise.allSettled([
        service.createSubscriptionFromSetupIntent('seti_a'),
        service.createSubscriptionFromSetupIntent('seti_b'),
      ]);

      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
      expect((results[1] as PromiseRejectedResult).reason).toMatchObject({ code: 'SubscriptionCreationInProgress' });
    });
  });

  describe('timeout after Stripe committed, then a retry after the TTL (review r1)', () => {
    let now: number;
    beforeEach(() => {
      now = Date.now();
      jest.spyOn(Date, 'now').mockImplementation(() => now);
      stored.paymentInfo = undefined; // the dead owner never reached its CT payment
    });

    test('the takeover adopts the existing subscription: one subscription, one CT payment', async () => {
      createSpy.mockImplementationOnce(commitThenTimeOut as never);
      await expect(service.createSubscriptionFromSetupIntent('seti_a')).rejects.toMatchObject({
        type: 'StripeConnectionError',
      });
      expect(subsById.size).toBe(1); // charged at Stripe, no CT payment yet
      expect(paymentCreation).not.toHaveBeenCalled();

      now += SUBSCRIPTION_RESERVATION_TTL_MS + 1_000;
      const retry = await service.createSubscriptionFromSetupIntent('seti_b');

      expect(subsById.size).toBe(1);
      expect(retry).toEqual({ subscriptionId: 'sub_1', paymentReference: 'pay_sub_1' });
      expect(paymentCreation).toHaveBeenCalledTimes(1);
      expect(subscriptionField()).toBe('sub_1');
    });

    test('if the lookup misses it, the replayed key answers idempotency_error and the subscription is adopted, not released', async () => {
      createSpy.mockImplementationOnce(commitThenTimeOut as never);
      await expect(service.createSubscriptionFromSetupIntent('seti_a')).rejects.toBeDefined();
      (Stripe.prototype.subscriptions.list as jest.Mock).mockResolvedValueOnce({ data: [] } as never);

      now += SUBSCRIPTION_RESERVATION_TTL_MS + 1_000;
      const retry = await service.createSubscriptionFromSetupIntent('seti_b');

      // The takeover replayed the original key (version 3) with another card: Stripe refused, nothing new.
      expect((createSpy.mock.calls[1][1] as Stripe.RequestOptions).idempotencyKey).toBe(`subscription-${stored.id}-3`);
      expect(subsById.size).toBe(1);
      expect(retry.subscriptionId).toBe('sub_1');
      expect(paymentCreation).toHaveBeenCalledTimes(1);
    });

    test('a request arriving during the adoption waits for it: one CT payment (review r2)', async () => {
      createSpy.mockImplementationOnce(commitThenTimeOut as never);
      await expect(service.createSubscriptionFromSetupIntent('seti_a')).rejects.toBeDefined();

      now += SUBSCRIPTION_RESERVATION_TTL_MS + 1_000; // the subscription is now older than the TTL
      // A slow CT payment: the concurrent request polls many times while the adopter is still creating it.
      paymentCreation.mockImplementation(async ({ subscriptionId }) => {
        await tick(60);
        subsById.get(subscriptionId!)!.metadata.ct_payment_id = `pay_${subscriptionId}`;
        return `pay_${subscriptionId}`;
      });
      const [adopter, concurrent] = await Promise.all([
        service.createSubscriptionFromSetupIntent('seti_b'),
        (async () => {
          await tick(3); // lands while the adopter holds its fresh reservation
          return service.createSubscriptionFromSetupIntent('seti_c');
        })(),
      ]);

      expect(paymentCreation).toHaveBeenCalledTimes(1);
      expect(concurrent).toEqual(adopter);
      expect(adopter).toEqual({ subscriptionId: 'sub_1', paymentReference: 'pay_sub_1' });
    });

    test('adopting a subscription that already has its CT payment reuses it (forged stale marker, review r2)', async () => {
      const done = await service.createSubscriptionFromSetupIntent('seti_a');
      expect(paymentCreation).toHaveBeenCalledTimes(1);
      setSubscriptionField(`${SUBSCRIPTION_RESERVATION_PREFIX}0:3:forged`); // client-writable field

      const again = await service.createSubscriptionFromSetupIntent('seti_b');

      expect(again).toEqual(done);
      expect(paymentCreation).toHaveBeenCalledTimes(1);
      expect(subsById.size).toBe(1);
      expect(subscriptionField()).toBe('sub_1');
    });

    test('a replayed key that resolves to nothing re-versions the cart instead of locking it for 24 h (review r2)', async () => {
      // The dead owner's create (version 3) left Stripe a stored 500 and no subscription.
      firstByKey.set(`subscription-${stored.id}-3`, {
        params: 'the dead owner card',
        error: Object.assign(new Error('Stripe 500'), { type: 'StripeAPIError', statusCode: 500 }),
      });
      setSubscriptionField(`${SUBSCRIPTION_RESERVATION_PREFIX}${now - SUBSCRIPTION_RESERVATION_TTL_MS - 1}:3:dead`);

      await expect(service.createSubscriptionFromSetupIntent('seti_b')).rejects.toMatchObject({
        code: 'SubscriptionCreationInProgress',
      });
      expect(subscriptionField()).toBeUndefined(); // released, not left for the next takeover

      const next = await service.createSubscriptionFromSetupIntent('seti_b');
      expect((createSpy.mock.calls.at(-1)![1] as Stripe.RequestOptions).idempotencyKey).not.toBe(
        `subscription-${stored.id}-3`,
      );
      expect(next.subscriptionId).toBe('sub_1');
    });
  });

  describe('a request that lands between the owner saving the id and creating its CT payment', () => {
    test('waits for the CT payment instead of creating a second one', async () => {
      subsById.set('sub_1', {
        id: 'sub_1',
        status: 'active',
        created: Math.floor(Date.now() / 1000),
        metadata: { cart_id: stored.id },
      });
      setSubscriptionField('sub_1');
      const ownerSubscription = subsById.get('sub_1')!;
      setTimeout(() => {
        ownerSubscription.metadata.ct_payment_id = 'pay_owner'; // the owner finishes its CT payment
      }, 20);

      const result = await service.createSubscriptionFromSetupIntent('seti_b');

      expect(result).toEqual({ subscriptionId: 'sub_1', paymentReference: 'pay_owner' });
      expect(paymentCreation).not.toHaveBeenCalled();
    });

    test('an old subscription whose creator never made the CT payment still gets one (ADR-021 recovery)', async () => {
      subsById.set('sub_1', {
        id: 'sub_1',
        status: 'active',
        created: Math.floor((Date.now() - 10 * 60_000) / 1000),
        metadata: { cart_id: stored.id },
      });
      setSubscriptionField('sub_1');
      stored.paymentInfo = undefined; // the creator died before its CT payment reached the cart

      const result = await service.createSubscriptionFromSetupIntent('seti_b');

      expect(result.subscriptionId).toBe('sub_1');
      expect(paymentCreation).toHaveBeenCalledTimes(1);
    });
  });

  describe('retry after a declined card', () => {
    function declinedSubscription() {
      subsById.set('sub_1', {
        id: 'sub_1',
        status: 'incomplete',
        created: Math.floor(Date.now() / 1000),
        default_payment_method: 'pm_seti_declined',
        metadata: { cart_id: stored.id, ct_payment_id: 'pay_sub_1' },
      });
      setSubscriptionField('sub_1');
      (Stripe.prototype.subscriptions.retrieve as jest.Mock).mockImplementation((async (id: string) => ({
        ...subsById.get(id),
        customer: 'cus_123',
        latest_invoice: { id: 'in_sub_1', status: 'open' },
      })) as never);
    }

    test('pays the open first invoice with the new card instead of returning it unpaid', async () => {
      declinedSubscription();

      const result = await service.createSubscriptionFromSetupIntent('seti_new');

      expect(createSpy).not.toHaveBeenCalled();
      expect(Stripe.prototype.subscriptions.update).toHaveBeenCalledWith(
        'sub_1',
        { default_payment_method: 'pm_seti_new' },
        { idempotencyKey: 'subscription-retry-payment-method-sub_1-seti_new' },
      );
      expect(Stripe.prototype.invoices.pay).toHaveBeenCalledWith(
        'in_sub_1',
        { payment_method: 'pm_seti_new' },
        { idempotencyKey: 'subscription-retry-pay-in_sub_1-seti_new' },
      );
      expect(result).toEqual({ subscriptionId: 'sub_1', paymentReference: 'pay_sub_1' });
    });

    test('a repeat with the same card does not charge again', async () => {
      declinedSubscription();

      await service.createSubscriptionFromSetupIntent('seti_declined');

      expect(Stripe.prototype.invoices.pay).not.toHaveBeenCalled();
    });

    test('two declines in a row still leave the shopper a fresh SetupIntent for a third card', async () => {
      declinedSubscription();
      const setupIntentCreate = jest.fn(async () => ({ id: 'seti_x', client_secret: 'seti_x_secret' }));
      Object.assign(Stripe.prototype.setupIntents, { create: setupIntentCreate });
      const setupIntentKey = async () => {
        await service.createStripeSetupIntent({ stripeCustomerId: 'cus_123', cart: read() });
        return (setupIntentCreate.mock.calls.at(-1) as unknown as [unknown, Stripe.RequestOptions])[1].idempotencyKey;
      };

      const keyBeforeSecondCard = await setupIntentKey();
      expect(await setupIntentKey()).toBe(keyBeforeSecondCard); // repeated calls before confirming still share one

      // The second card is declined too: invoices.pay throws the card error.
      (Stripe.prototype.invoices.pay as jest.Mock).mockRejectedValueOnce(
        Object.assign(new Error('Your card was declined.'), { type: 'StripeCardError', statusCode: 402 }) as never,
      );
      await expect(service.createSubscriptionFromSetupIntent('seti_second')).rejects.toBeDefined();

      const keyForThirdCard = await setupIntentKey();
      expect(keyForThirdCard).not.toBe(keyBeforeSecondCard);

      const third = await service.createSubscriptionFromSetupIntent('seti_third');
      expect(Stripe.prototype.invoices.pay).toHaveBeenLastCalledWith(
        'in_sub_1',
        { payment_method: 'pm_seti_third' },
        { idempotencyKey: 'subscription-retry-pay-in_sub_1-seti_third' },
      );
      expect(third.subscriptionId).toBe('sub_1');
      expect(createSpy).not.toHaveBeenCalled();
    });

    test('a planted subscription id of another cart does not change the SetupIntent key', async () => {
      subsById.set('sub_other', {
        id: 'sub_other',
        status: 'incomplete',
        created: Math.floor(Date.now() / 1000),
        default_payment_method: 'pm_victim',
        metadata: { cart_id: 'another-cart' },
      });
      setSubscriptionField('sub_other');
      const setupIntentCreate = jest.fn(async () => ({ id: 'seti_x', client_secret: 'seti_x_secret' }));
      Object.assign(Stripe.prototype.setupIntents, { create: setupIntentCreate });

      await service.createStripeSetupIntent({ stripeCustomerId: 'cus_123', cart: read() });

      const key = (setupIntentCreate.mock.calls[0] as unknown as [unknown, Stripe.RequestOptions])[1].idempotencyKey;
      expect(key).not.toContain('pm_victim');
    });
  });

  describe('the owner fails after saving the subscription id, and says so (review round 2)', () => {
    const failedMarker = 'ct_payment_creation_failed_at';
    const updateMock = () => Stripe.prototype.subscriptions.update as jest.Mock;

    beforeEach(() => {
      stored.paymentInfo = undefined; // the failed owner never got a CT payment onto the cart
      // A wait would answer 409 at once: a retry that reaches the reconcile proves it was not made to wait.
      Object.assign(service, { reservationWaitAttempts: 2 });
    });

    test('a failed CT payment creation: the immediate retry reconciles and creates exactly one CT payment', async () => {
      paymentCreation.mockRejectedValueOnce(new Error('commercetools 503') as never);

      await expect(service.createSubscriptionFromSetupIntent('seti_a')).rejects.toThrow('commercetools 503');
      expect(subscriptionField()).toBe('sub_1'); // SB3-226: the id stays, so the retry cannot create a second one
      expect(subsById.get('sub_1')!.metadata[failedMarker]).toEqual(expect.any(String));
      expect(updateMock()).toHaveBeenCalledWith(
        'sub_1',
        { metadata: { [failedMarker]: expect.any(String) } },
        { idempotencyKey: 'subscription-ct-payment-failed-sub_1' },
      );

      const retry = await service.createSubscriptionFromSetupIntent('seti_a');

      expect(retry).toEqual({ subscriptionId: 'sub_1', paymentReference: 'pay_sub_1' });
      expect(paymentCreation).toHaveBeenCalledTimes(2); // the one that failed, and exactly one that succeeded
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(subsById.size).toBe(1);
    });

    test('a failed sendInvoice (send_invoice): the immediate retry reconciles and creates exactly one CT payment', async () => {
      (StripeSubscriptionService.prototype.prepareSubscriptionData as jest.Mock).mockImplementation((async () => ({
        ...asData(read()),
        subscriptionParams: { customer: 'cus_123', collection_method: 'send_invoice' },
      })) as never);
      (Stripe.prototype.invoices.sendInvoice as jest.Mock).mockRejectedValueOnce(
        Object.assign(new Error('Stripe 500'), { type: 'StripeAPIError', statusCode: 500 }) as never,
      );

      await expect(service.createSubscriptionFromSetupIntent('seti_a')).rejects.toThrow('Stripe 500');
      expect(paymentCreation).not.toHaveBeenCalled();
      expect(subsById.get('sub_1')!.metadata[failedMarker]).toEqual(expect.any(String));

      const retry = await service.createSubscriptionFromSetupIntent('seti_a');

      expect(retry).toEqual({ subscriptionId: 'sub_1', paymentReference: 'pay_sub_1' });
      expect(paymentCreation).toHaveBeenCalledTimes(1);
      expect(createSpy).toHaveBeenCalledTimes(1);
    });

    test('if marking the subscription fails too, the retry falls back to waiting for the TTL', async () => {
      paymentCreation.mockRejectedValueOnce(new Error('commercetools 503') as never);
      updateMock().mockRejectedValueOnce(new Error('Stripe 500') as never);

      // The owner's own error reaches the client, not the marking's.
      await expect(service.createSubscriptionFromSetupIntent('seti_a')).rejects.toThrow('commercetools 503');
      expect(subsById.get('sub_1')!.metadata[failedMarker]).toBeUndefined();

      await expect(service.createSubscriptionFromSetupIntent('seti_a')).rejects.toMatchObject({
        code: 'SubscriptionCreationInProgress',
        httpErrorStatus: 409,
      });
      expect(paymentCreation).toHaveBeenCalledTimes(1);
    });

    test('an owner still creating the CT payment (no marker) still makes the retry wait', async () => {
      subsById.set('sub_1', {
        id: 'sub_1',
        status: 'active',
        created: Math.floor(Date.now() / 1000),
        metadata: { cart_id: stored.id },
      });
      setSubscriptionField('sub_1');

      await expect(service.createSubscriptionFromSetupIntent('seti_b')).rejects.toMatchObject({
        code: 'SubscriptionCreationInProgress',
      });
      expect(paymentCreation).not.toHaveBeenCalled();
    });
  });

  describe('a commercetools conflict on the reservation of a cart holding a rejected subscription id (review round 2)', () => {
    const conflictOnce = (onConflict: () => void = () => {}) =>
      (CartClient.updateCartById as jest.Mock).mockImplementationOnce(async () => {
        onConflict();
        stored.version += 1; // an unrelated edit re-versioned the cart
        throw Object.assign(new Error('version mismatch'), { code: 'ConcurrentModification', statusCode: 409 });
      });
    const retrieveMock = () => Stripe.prototype.subscriptions.retrieve as jest.Mock;

    test('a canceled subscription: the conflict is answered at once (1 cart read, 1 retrieve)', async () => {
      subsById.set('sub_old', { id: 'sub_old', status: 'canceled', created: 1, metadata: { cart_id: stored.id } });
      setSubscriptionField('sub_old');
      conflictOnce();

      await expect(service.createSubscriptionFromSetupIntent('seti_a')).rejects.toMatchObject({
        code: 'ConcurrentModification',
        statusCode: 409,
      });
      expect(CartClient.getCartExpanded).toHaveBeenCalledTimes(1);
      expect(retrieveMock()).toHaveBeenCalledTimes(1);
      expect(createSpy).not.toHaveBeenCalled();
    });

    test("another cart's subscription (replicateCart): the conflict is answered at once (1 cart read, 1 retrieve)", async () => {
      subsById.set('sub_other', {
        id: 'sub_other',
        status: 'active',
        created: Math.floor(Date.now() / 1000),
        metadata: { cart_id: 'another-cart', ct_payment_id: 'pay_other' },
      });
      setSubscriptionField('sub_other');
      conflictOnce();

      await expect(service.createSubscriptionFromSetupIntent('seti_a')).rejects.toMatchObject({
        code: 'ConcurrentModification',
        statusCode: 409,
      });
      expect(CartClient.getCartExpanded).toHaveBeenCalledTimes(1);
      expect(retrieveMock()).toHaveBeenCalledTimes(1);
      expect(createSpy).not.toHaveBeenCalled();
    });

    test('a winner that replaced a rejected id between our read and our write is still returned', async () => {
      subsById.set('sub_old', { id: 'sub_old', status: 'canceled', created: 1, metadata: { cart_id: stored.id } });
      setSubscriptionField('sub_old');
      conflictOnce(() => {
        subsById.set('sub_w', {
          id: 'sub_w',
          status: 'active',
          created: Math.floor(Date.now() / 1000),
          metadata: { cart_id: stored.id, ct_payment_id: 'pay_w' },
        });
        setSubscriptionField('sub_w');
      });

      const result = await service.createSubscriptionFromSetupIntent('seti_a');

      expect(result).toEqual({ subscriptionId: 'sub_w', paymentReference: 'pay_w' });
      expect(createSpy).not.toHaveBeenCalled();
    });

    test('a winner that persisted its real subscription id between our read and our write is still returned', async () => {
      conflictOnce(() => {
        subsById.set('sub_w', {
          id: 'sub_w',
          status: 'active',
          created: Math.floor(Date.now() / 1000),
          metadata: { cart_id: stored.id, ct_payment_id: 'pay_w' },
        });
        setSubscriptionField('sub_w');
      });

      const result = await service.createSubscriptionFromSetupIntent('seti_a');

      expect(result).toEqual({ subscriptionId: 'sub_w', paymentReference: 'pay_w' });
      expect(createSpy).not.toHaveBeenCalled();
      expect(paymentCreation).not.toHaveBeenCalled();
    });
  });
});
