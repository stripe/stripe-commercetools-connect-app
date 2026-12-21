jest.mock('stripe', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => {}),
}));

/**
 * SB3-284 — the reconcile of a subscription with no `ct_payment_id` must find the subscription's OWN CT payment
 * and link it, after any step of handleCtPaymentCreation failed (create the payment, add it to the cart, write
 * `ct_payment_id` in Stripe). The CT payments and the cart live in memory; the payment-creation service is the
 * real one, so a failure can be injected at each of its three steps and the retry observed.
 */
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { StripeSubscriptionService } from '../../src/services/stripe-subscription.service';
import { mockGetSubscriptionCartWithVariant } from '../utils/mock-cart-data';
import Stripe from 'stripe';
import { Cart, Payment } from '@commercetools/connect-payments-sdk';
import * as Config from '../../src/config/config';
import { isFromSubscriptionInvoice } from '../../src/utils';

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

const amountPlanned = { centAmount: 2000, currencyCode: 'USD', fractionDigits: 2 };
const serverError = () => Object.assign(new Error('Stripe API error'), { statusCode: 500, type: 'StripeAPIError' });

// ---- in-memory commercetools ---------------------------------------------------------------------
let cart: Cart;
let payments: Map<string, Payment>;
const failNext = { createPayment: 0, addPayment: 0, subscriptionUpdate: 0 };

function putPayment(id: string, interfaceId: string, onCart: boolean) {
  payments.set(id, { id, interfaceId } as Payment);
  if (onCart) {
    cart.paymentInfo = { payments: [...(cart.paymentInfo?.payments ?? []), { typeId: 'payment', id }] };
  }
}
const paymentsWithInterface = (interfaceId: string) =>
  [...payments.values()].filter((p) => p.interfaceId === interfaceId);
const read = (): Cart => structuredClone(cart);

// ---- in-memory Stripe -------------------------------------------------------------------------
let subMetadata: Record<string, string>;
let piMetadata: Record<string, string>;
let subscriptionUpdate: jest.Mock;
let paymentIntentUpdate: jest.Mock;

const subscription = (metadata: Record<string, string> = subMetadata) =>
  ({ id: 'sub_1', customer: 'cus_123', metadata: { ...metadata } }) as unknown as Stripe.Subscription;

describe('resolveReconciledPaymentReference — the subscription’s own CT payment (SB3-284)', () => {
  let service: StripeSubscriptionService;
  const resolve = (args: { interactionId?: string; paymentIntentId?: string; sub?: Stripe.Subscription }) =>
    (
      service as unknown as {
        resolveReconciledPaymentReference: (a: object) => Promise<string>;
      }
    ).resolveReconciledPaymentReference({
      cart: read(),
      subscription: args.sub ?? subscription(),
      amountPlanned,
      interactionId: args.interactionId,
      paymentIntentId: args.paymentIntentId,
    });
  const create = (interactionId: string, paymentIntentId?: string) =>
    (
      service as unknown as {
        paymentCreationService: { handleCtPaymentCreation: (a: object) => Promise<string> };
      }
    ).paymentCreationService.handleCtPaymentCreation({
      cart: read(),
      amountPlanned,
      subscriptionId: 'sub_1',
      interactionId,
      paymentIntentId,
    });

  beforeEach(() => {
    jest.resetAllMocks();
    jest
      .spyOn(Config, 'getConfig')
      .mockReturnValue({ projectKey: 'test-project-key', multiAccountEnabled: false } as ReturnType<
        typeof Config.getConfig
      >);
    cart = mockGetSubscriptionCartWithVariant(1);
    cart.paymentInfo = undefined;
    payments = new Map();
    subMetadata = { cart_id: cart.id };
    piMetadata = {};
    Object.assign(failNext, { createPayment: 0, addPayment: 0, subscriptionUpdate: 0 });

    subscriptionUpdate = jest.fn(async (_id: string, params: Stripe.SubscriptionUpdateParams) => {
      if (failNext.subscriptionUpdate > 0) {
        failNext.subscriptionUpdate--;
        throw serverError();
      }
      subMetadata = { ...subMetadata, ...(params.metadata as Record<string, string>) };
      return subscription();
    });
    paymentIntentUpdate = jest.fn(async (_id: string, params: Stripe.PaymentIntentUpdateParams) => {
      piMetadata = { ...piMetadata, ...(params.metadata as Record<string, string>) };
      return {};
    });
    Stripe.prototype.subscriptions = { update: subscriptionUpdate } as unknown as Stripe.SubscriptionsResource;
    Stripe.prototype.paymentIntents = { update: paymentIntentUpdate } as unknown as Stripe.PaymentIntentsResource;

    let created = 0;
    const ctPaymentService = {
      createPayment: jest.fn(async ({ interfaceId }: { interfaceId: string }) => {
        if (failNext.createPayment > 0) {
          failNext.createPayment--;
          throw new Error('commercetools 503');
        }
        const id = `pay_new_${++created}`;
        putPayment(id, interfaceId, false);
        return { id };
      }),
      findPaymentsByInterfaceId: jest.fn(async ({ interfaceId }: { interfaceId: string }) =>
        paymentsWithInterface(interfaceId),
      ),
    };
    const ctCartService = {
      getCart: jest.fn(async () => read()),
      addPayment: jest.fn(async ({ paymentId }: { paymentId: string }) => {
        if (failNext.addPayment > 0) {
          failNext.addPayment--;
          throw new Error('commercetools 503');
        }
        cart.paymentInfo = { payments: [...(cart.paymentInfo?.payments ?? []), { typeId: 'payment', id: paymentId }] };
        return read();
      }),
    };
    service = new StripeSubscriptionService({ ctCartService, ctPaymentService, ctOrderService: {} } as never);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('sequence 1 — the ct_payment_id write failed: the retry returns the same payment and links it', async () => {
    failNext.subscriptionUpdate = 1;
    await expect(create('in_1')).rejects.toThrow('Stripe API error');
    expect(subMetadata.ct_payment_id).toBeUndefined();

    const reference = await resolve({ interactionId: 'in_1' });

    expect(reference).toBe('pay_new_1');
    expect(subMetadata.ct_payment_id).toBe('pay_new_1'); // renewals find it now
    expect(paymentsWithInterface('in_1')).toHaveLength(1);
  });

  test('sequence 2 — the cart holds an older payment and creating this one failed: a payment is created for it', async () => {
    putPayment('pay_old', 'in_expired', true);
    failNext.createPayment = 1;
    await expect(create('in_1')).rejects.toThrow('commercetools 503');

    const reference = await resolve({ interactionId: 'in_1' });

    expect(reference).not.toBe('pay_old');
    expect(payments.get(reference)!.interfaceId).toBe('in_1');
    expect(subMetadata.ct_payment_id).toBe(reference);
  });

  test('sequence 3 — the payment was created but not added to the cart: the retry adds that one, no second', async () => {
    failNext.addPayment = 1;
    await expect(create('in_1')).rejects.toThrow('commercetools 503');
    expect(cart.paymentInfo?.payments ?? []).toHaveLength(0);

    const reference = await resolve({ interactionId: 'in_1' });

    expect(reference).toBe('pay_new_1');
    expect(paymentsWithInterface('in_1')).toHaveLength(1);
    expect(cart.paymentInfo!.payments.map(({ id }) => id)).toEqual(['pay_new_1']);
    expect(subMetadata.ct_payment_id).toBe('pay_new_1');
  });

  test('sequence 3 with an older payment on the cart: the own payment is added and returned, not the older one', async () => {
    putPayment('pay_old', 'in_expired', true);
    failNext.addPayment = 1;
    await expect(create('in_1')).rejects.toThrow('commercetools 503');

    const reference = await resolve({ interactionId: 'in_1' });

    expect(reference).toBe('pay_new_1');
    expect(paymentsWithInterface('in_1')).toHaveLength(1);
    expect(cart.paymentInfo!.payments.map(({ id }) => id)).toEqual(['pay_old', 'pay_new_1']);
  });

  test('the own payment is returned when a foreign one was added to the cart after it', async () => {
    putPayment('pay_own', 'in_1', true);
    putPayment('pay_foreign', 'in_other', true);

    expect(await resolve({ interactionId: 'in_1' })).toBe('pay_own');
    expect(subMetadata.ct_payment_id).toBe('pay_own');
  });

  test('a free-anchor payment keyed on the subscription id is found', async () => {
    putPayment('pay_anchor', 'sub_1', true);

    expect(await resolve({ interactionId: 'sub_1' })).toBe('pay_anchor');
    expect(subMetadata.ct_payment_id).toBe('pay_anchor');
  });

  test('the link is written on the PaymentIntent too, and on the subscription last', async () => {
    putPayment('pay_own', 'in_1', true);

    expect(await resolve({ interactionId: 'in_1', paymentIntentId: 'pi_1' })).toBe('pay_own');

    expect(piMetadata.ct_payment_id).toBe('pay_own');
    expect(subMetadata.ct_payment_id).toBe('pay_own');
    expect(paymentIntentUpdate.mock.invocationCallOrder[0]).toBeLessThan(
      subscriptionUpdate.mock.invocationCallOrder[0],
    );
  });

  test('a 500 on the first link write, then a retry that links — under a new idempotency key', async () => {
    putPayment('pay_own', 'in_1', true);
    failNext.subscriptionUpdate = 1;

    await expect(resolve({ interactionId: 'in_1' })).rejects.toThrow('Stripe API error');
    expect(subMetadata.ct_payment_id).toBeUndefined();
    await new Promise((r) => setTimeout(r, 2)); // the attempt part of the key moves with time

    expect(await resolve({ interactionId: 'in_1' })).toBe('pay_own');
    expect(subMetadata.ct_payment_id).toBe('pay_own');
    const keys = subscriptionUpdate.mock.calls.map(
      ([, , options]) => (options as Stripe.RequestOptions).idempotencyKey,
    );
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]); // a fixed key would replay the stored 500 for 24 h
  });

  test('a cart with no payment of this subscription creates one, as before', async () => {
    const reference = await resolve({ interactionId: 'in_1' });

    expect(reference).toBe('pay_new_1');
    expect(paymentsWithInterface('in_1')).toHaveLength(1);
    expect(subMetadata.ct_payment_id).toBe('pay_new_1');
  });

  test('ct_payment_id already on the subscription returns it, with no lookup and no write', async () => {
    putPayment('pay_other', 'in_1', true);

    expect(await resolve({ interactionId: 'in_1', sub: subscription({ ct_payment_id: 'pay_linked' }) })).toBe(
      'pay_linked',
    );
    expect(subscriptionUpdate).not.toHaveBeenCalled();
  });

  // ---- /subscription: the recovered PaymentIntent carries what an uninterrupted creation writes ----
  const subscriptionEvent = (metadata: Record<string, string>) =>
    ({ type: 'payment_intent.succeeded', data: { object: { metadata } } }) as unknown as Stripe.Event;
  const creationMetadata = (ctPaymentId: string) => ({
    ...(
      service as unknown as { paymentCreationService: { getPaymentMetadata: (c: Cart) => Record<string, string> } }
    ).paymentCreationService.getPaymentMetadata(read()),
    subscription_id: 'sub_1',
    ct_payment_id: ctPaymentId,
  });

  test('an uninterrupted /subscription creation writes the cart keys, subscription_id and ct_payment_id on the PaymentIntent', async () => {
    expect(await create('in_1', 'pi_1')).toBe('pay_new_1');

    expect(piMetadata).toEqual(creationMetadata('pay_new_1'));
    expect(isFromSubscriptionInvoice(subscriptionEvent(piMetadata))).toBe(true);
  });

  test('sequence 3 on /subscription — the recovered PaymentIntent carries the same metadata, so its payment_intent.succeeded is a subscription one', async () => {
    failNext.addPayment = 1;
    await expect(create('in_1', 'pi_1')).rejects.toThrow('commercetools 503');
    expect(piMetadata).toEqual({}); // the creator stopped before writing anything on the PaymentIntent

    expect(await resolve({ interactionId: 'in_1', paymentIntentId: 'pi_1' })).toBe('pay_new_1');

    expect(piMetadata).toEqual(creationMetadata('pay_new_1'));
    expect(isFromSubscriptionInvoice(subscriptionEvent(piMetadata))).toBe(true);
    expect(subMetadata.ct_payment_id).toBe('pay_new_1');
  });

  test('the payment found on the cart with no metadata anywhere is linked with the full PaymentIntent metadata', async () => {
    putPayment('pay_own', 'in_1', true);

    expect(await resolve({ interactionId: 'in_1', paymentIntentId: 'pi_1' })).toBe('pay_own');

    expect(piMetadata).toEqual(creationMetadata('pay_own'));
    expect(isFromSubscriptionInvoice(subscriptionEvent(piMetadata))).toBe(true);
  });

  test('sequence 1 on /subscription — after the subscription write failed, the PaymentIntent still ends with the full metadata', async () => {
    failNext.subscriptionUpdate = 1;
    await expect(create('in_1', 'pi_1')).rejects.toThrow('Stripe API error');

    expect(await resolve({ interactionId: 'in_1', paymentIntentId: 'pi_1' })).toBe('pay_new_1');

    expect(piMetadata).toEqual(creationMetadata('pay_new_1'));
    expect(subMetadata.ct_payment_id).toBe('pay_new_1');
  });

  test('the subscription link stays ct_payment_id only, as an uninterrupted creation writes it', async () => {
    putPayment('pay_own', 'in_1', true);

    await resolve({ interactionId: 'in_1', paymentIntentId: 'pi_1' });

    expect(subscriptionUpdate.mock.calls[0][1]).toEqual({ metadata: { ct_payment_id: 'pay_own' } });
  });
});
