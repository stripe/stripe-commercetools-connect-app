jest.mock('stripe', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => {}),
}));

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { StripeSubscriptionService } from '../../src/services/stripe-subscription.service';
import { CtPaymentCreationService } from '../../src/services/ct-payment-creation.service';
import { paymentSDK } from '../../src/payment-sdk';
import { customLineItem, lineItem, mockGetSubscriptionCartWithVariant, shippingInfo } from '../utils/mock-cart-data';
import * as CartClient from '../../src/services/commerce-tools/cart-client';
import * as PriceClient from '../../src/services/commerce-tools/price-client';
import { CustomLineItem, LineItem, Product } from '@commercetools/platform-sdk';
import { lineItemStripeSubscriptionIdField } from '../../src/custom-types/custom-types';
import Stripe from 'stripe';
import { Cart } from '@commercetools/connect-payments-sdk';
import { BasicSubscriptionData } from '../../src/services/types/stripe-subscription.type';
import * as Config from '../../src/config/config';

jest.mock('../../src/libs/logger', () => ({
  log: {
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('../../src/payment-sdk', () => ({
  paymentSDK: {
    ctCartService: {},
    ctPaymentService: {},
    ctOrderService: {},
    ctAPI: {
      carts: jest.fn(() => ({
        withId: jest.fn(() => ({
          get: jest.fn(() => Promise.resolve({ body: mockGetSubscriptionCartWithVariant(1) })),
        })),
      })),
    },
  },
}));

jest.mock('../../src/libs/logger');

jest.mock('../../src/services/commerce-tools/cart-client', () => ({
  getCartExpanded: jest.fn(() => Promise.resolve(mockGetSubscriptionCartWithVariant(1))),
  freezeCart: jest.fn(() => Promise.resolve()),
  updateCartById: jest.fn(() => Promise.resolve()),
  createCartWithProduct: jest.fn(),
}));

interface FlexibleConfig {
  [key: string]: string | number | boolean | Config.PaymentFeatures;
}

function setupMockConfig(keysAndValues: Record<string, string>) {
  const mockConfig: FlexibleConfig = {};
  Object.keys(keysAndValues).forEach((key) => {
    mockConfig[key] = keysAndValues[key];
  });

  jest.spyOn(Config, 'getConfig').mockReturnValue(mockConfig as ReturnType<typeof Config.getConfig>);
}

const baseConfig = {
  projectKey: 'test-project-key',
  stripeCollectBillingAddress: 'auto',
  stripeSecretKey: 'sk_test_123',
  subscriptionPaymentHandling: 'createOrder',
};

// Builds a prepareSubscriptionData result for a given cart + priceId.
function prepareDataFor(cart: Cart, priceId = 'price_123'): BasicSubscriptionData {
  return {
    cart,
    stripeCustomerId: 'cus_123',
    subscriptionParams: { customer: 'cus_123' },
    billingAddress: '123 Main St',
    merchantReturnUrl: 'http://example.com',
    lineItemAmount: { centAmount: 1000, currencyCode: 'USD', fractionDigits: 2 },
    amountPlanned: { centAmount: 1000, currencyCode: 'USD', fractionDigits: 2 },
    priceId,
    shippingPriceId: undefined,
  } as unknown as BasicSubscriptionData;
}

// Attaches an existing Stripe subscription id to the subscription line item's custom fields.
function cartWithExistingSubscriptionId(subscriptionId: string): Cart {
  const cart = mockGetSubscriptionCartWithVariant(1);
  cart.lineItems = cart.lineItems.map((li) => ({
    ...li,
    custom: {
      type: { typeId: 'type', id: 'line-item-type-id' },
      fields: { [lineItemStripeSubscriptionIdField]: subscriptionId },
    },
  }));
  return cart;
}

describe('stripe-subscription.service idempotency (SB3-226)', () => {
  const opts = {
    ctCartService: paymentSDK.ctCartService,
    ctPaymentService: paymentSDK.ctPaymentService,
    ctOrderService: paymentSDK.ctOrderService,
  };
  const service = new StripeSubscriptionService(opts);

  beforeEach(() => {
    jest.setTimeout(10000);
    jest.resetAllMocks();

    Stripe.prototype.prices = {
      search: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    } as unknown as Stripe.PricesResource;
    Stripe.prototype.subscriptions = {
      create: jest.fn(),
      retrieve: jest.fn(),
      update: jest.fn(),
      list: jest.fn(),
      cancel: jest.fn(),
    } as unknown as Stripe.SubscriptionsResource;
    Stripe.prototype.setupIntents = {
      create: jest.fn(),
      retrieve: jest.fn(),
    } as unknown as Stripe.SetupIntentsResource;
    Stripe.prototype.invoices = {
      sendInvoice: jest.fn(),
    } as unknown as Stripe.InvoicesResource;
    Stripe.prototype.coupons = { list: jest.fn() } as unknown as Stripe.CouponsResource;

    setupMockConfig(baseConfig);

    jest.spyOn(CtPaymentCreationService.prototype, 'handleCtPaymentCreation').mockResolvedValue('payment_ref_123');
    jest.spyOn(StripeSubscriptionService.prototype, 'saveSubscriptionId').mockResolvedValue();
    // No one-time items — keep the create payload simple and avoid extra Stripe calls.
    jest.spyOn(StripeSubscriptionService.prototype, 'getAllLineItemPrices').mockResolvedValue([]);
    // SB3-284: the cart reservation is exercised in stripe-subscription.service.concurrency.spec.ts;
    // here it is granted so these tests keep testing what they name.
    jest
      .spyOn(
        StripeSubscriptionService.prototype as unknown as { reserveSubscriptionCreation: () => unknown },
        'reserveSubscriptionCreation',
      )
      .mockImplementation((async (cart: { version: number }) => ({
        outcome: 'won',
        cart,
        marker: 'reserved:0:0:test',
        keyVersion: cart.version,
        tookOver: false,
      })) as never);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const createdSubscription = {
    id: 'sub_mock_id',
    status: 'active',
    latest_invoice: {
      id: 'in_123',
      confirmation_secret: {
        client_secret: 'pi_3MtwBwLkdIwHu7ix28a3tqPa_secret_YrKJUKribcBjcG8HVhfZluoGH',
        type: 'payment_intent',
      },
    },
  } as unknown as Stripe.Response<Stripe.Subscription>;

  describe('createSubscription — derived idempotency key', () => {
    test('two sequential calls with the SAME cart pass the SAME derived key to subscriptions.create', async () => {
      const cart = mockGetSubscriptionCartWithVariant(1); // stable id + version across both calls
      jest
        .spyOn(StripeSubscriptionService.prototype, 'prepareSubscriptionData')
        .mockResolvedValue(prepareDataFor(cart));
      const createSpy = jest.spyOn(Stripe.prototype.subscriptions, 'create').mockResolvedValue(createdSubscription);

      await service.createSubscription();
      await service.createSubscription();

      const expectedKey = `subscription-${cart.id}-${cart.version}`;
      expect(createSpy).toHaveBeenCalledTimes(2);
      expect((createSpy.mock.calls[0][1] as Stripe.RequestOptions).idempotencyKey).toBe(expectedKey);
      expect((createSpy.mock.calls[1][1] as Stripe.RequestOptions).idempotencyKey).toBe(expectedKey);
    });

    test('SB3-226 fix 2: the key stays the SAME for one cart id+version even if the resolved priceId differs', async () => {
      const cart = mockGetSubscriptionCartWithVariant(1);
      const prepareSpy = jest.spyOn(StripeSubscriptionService.prototype, 'prepareSubscriptionData');
      const createSpy = jest.spyOn(Stripe.prototype.subscriptions, 'create').mockResolvedValue(createdSubscription);

      // Same cart, but a retry resolves a brand-new Stripe Price (prices.create minted a fresh id).
      prepareSpy.mockResolvedValueOnce(prepareDataFor(cart, 'price_first'));
      await service.createSubscription();
      prepareSpy.mockResolvedValueOnce(prepareDataFor(cart, 'price_second_minted_on_retry'));
      await service.createSubscription();

      const expectedKey = `subscription-${cart.id}-${cart.version}`;
      expect((createSpy.mock.calls[0][1] as Stripe.RequestOptions).idempotencyKey).toBe(expectedKey);
      expect((createSpy.mock.calls[1][1] as Stripe.RequestOptions).idempotencyKey).toBe(expectedKey);
    });

    test('a genuinely different cart yields a DIFFERENT idempotency key', async () => {
      const cartA = mockGetSubscriptionCartWithVariant(1);
      const cartB = mockGetSubscriptionCartWithVariant(1); // different random id
      const prepareSpy = jest.spyOn(StripeSubscriptionService.prototype, 'prepareSubscriptionData');
      const createSpy = jest.spyOn(Stripe.prototype.subscriptions, 'create').mockResolvedValue(createdSubscription);

      prepareSpy.mockResolvedValueOnce(prepareDataFor(cartA));
      await service.createSubscription();
      prepareSpy.mockResolvedValueOnce(prepareDataFor(cartB));
      await service.createSubscription();

      const keyA = (createSpy.mock.calls[0][1] as Stripe.RequestOptions).idempotencyKey;
      const keyB = (createSpy.mock.calls[1][1] as Stripe.RequestOptions).idempotencyKey;
      expect(keyA).toBe(`subscription-${cartA.id}-${cartA.version}`);
      expect(keyB).toBe(`subscription-${cartB.id}-${cartB.version}`);
      expect(keyA).not.toBe(keyB);
    });
  });

  describe('createSubscription — pre-create guard', () => {
    test('when the line item already has a subscription id, subscriptions.create is NOT called and the existing sub is returned', async () => {
      const cart = cartWithExistingSubscriptionId('sub_existing');
      jest
        .spyOn(StripeSubscriptionService.prototype, 'prepareSubscriptionData')
        .mockResolvedValue(prepareDataFor(cart));
      const retrieveSpy = jest.spyOn(Stripe.prototype.subscriptions, 'retrieve').mockResolvedValue({
        id: 'sub_existing',
        status: 'incomplete',
        customer: 'cus_123',
        metadata: { ct_payment_id: 'pay_existing', cart_id: cart.id },
        latest_invoice: {
          id: 'in_existing',
          confirmation_secret: { client_secret: 'pi_existing_secret_abc', type: 'payment_intent' },
        },
      } as unknown as Stripe.Response<Stripe.Subscription>);
      const createSpy = jest.spyOn(Stripe.prototype.subscriptions, 'create');

      const result = await service.createSubscription();

      expect(retrieveSpy).toHaveBeenCalledWith('sub_existing', { expand: ['latest_invoice.confirmation_secret'] });
      expect(createSpy).not.toHaveBeenCalled();
      expect(result.subscriptionId).toBe('sub_existing');
      expect(result.paymentReference).toBe('pay_existing');
    });

    test('a canceled existing subscription is treated as absent — create IS called with the derived key', async () => {
      const cart = cartWithExistingSubscriptionId('sub_canceled');
      jest
        .spyOn(StripeSubscriptionService.prototype, 'prepareSubscriptionData')
        .mockResolvedValue(prepareDataFor(cart));
      jest.spyOn(Stripe.prototype.subscriptions, 'retrieve').mockResolvedValue({
        id: 'sub_canceled',
        status: 'canceled',
        customer: 'cus_123',
        // metadata.cart_id matches so the cart-binding check passes and the test actually
        // reaches the canceled/incomplete_expired status branch (not the cart-binding short-circuit).
        metadata: { cart_id: cart.id },
      } as unknown as Stripe.Response<Stripe.Subscription>);
      const createSpy = jest.spyOn(Stripe.prototype.subscriptions, 'create').mockResolvedValue(createdSubscription);

      const result = await service.createSubscription();

      expect(createSpy).toHaveBeenCalledTimes(1);
      expect((createSpy.mock.calls[0][1] as Stripe.RequestOptions).idempotencyKey).toBe(
        `subscription-${cart.id}-${cart.version}`,
      );
      expect(result.subscriptionId).toBe('sub_mock_id');
    });

    test('SB3-226 fix 1: an existing sub whose metadata.cart_id is a DIFFERENT cart (replicated/reorder) is ignored — create IS called even though the customer matches', async () => {
      const cart = cartWithExistingSubscriptionId('sub_from_original_cart');
      jest
        .spyOn(StripeSubscriptionService.prototype, 'prepareSubscriptionData')
        .mockResolvedValue(prepareDataFor(cart)); // cart customer = cus_123
      jest.spyOn(Stripe.prototype.subscriptions, 'retrieve').mockResolvedValue({
        id: 'sub_from_original_cart',
        status: 'active',
        customer: 'cus_123', // same customer (reorder keeps it)
        metadata: { ct_payment_id: 'pay_original', cart_id: 'a-different-original-cart-id' },
        latest_invoice: {
          id: 'in_original',
          confirmation_secret: { client_secret: 'pi_original_secret', type: 'payment_intent' },
        },
      } as unknown as Stripe.Response<Stripe.Subscription>);
      const createSpy = jest.spyOn(Stripe.prototype.subscriptions, 'create').mockResolvedValue(createdSubscription);

      const result = await service.createSubscription();

      // The replicated cart must NOT reconcile onto the old subscription; a fresh one is created.
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(result.subscriptionId).toBe('sub_mock_id');
    });

    test('SB3-226 fix 1: an existing sub whose metadata.cart_id matches this cart still reconciles (no create)', async () => {
      const cart = cartWithExistingSubscriptionId('sub_same_cart');
      jest
        .spyOn(StripeSubscriptionService.prototype, 'prepareSubscriptionData')
        .mockResolvedValue(prepareDataFor(cart));
      jest.spyOn(Stripe.prototype.subscriptions, 'retrieve').mockResolvedValue({
        id: 'sub_same_cart',
        status: 'active',
        customer: 'cus_123',
        metadata: { ct_payment_id: 'pay_same_cart', cart_id: cart.id },
        latest_invoice: { id: 'in_same_cart' },
      } as unknown as Stripe.Response<Stripe.Subscription>);
      const createSpy = jest.spyOn(Stripe.prototype.subscriptions, 'create');

      const result = await service.createSubscription();

      expect(createSpy).not.toHaveBeenCalled();
      expect(result.subscriptionId).toBe('sub_same_cart');
      expect(result.paymentReference).toBe('pay_same_cart');
    });
  });

  describe('createSubscriptionFromSetupIntent — derived idempotency key + guard', () => {
    beforeEach(() => {
      jest.spyOn(Stripe.prototype.setupIntents, 'retrieve').mockResolvedValue({
        payment_method: 'pm_123',
      } as Stripe.Response<Stripe.SetupIntent>);
    });

    // SB3-284: the key is cart + version only; the SetupIntent id is no longer part of it.
    test('same cart + setup intent produces a deterministic cart+version key', async () => {
      const cart = mockGetSubscriptionCartWithVariant(1);
      jest
        .spyOn(StripeSubscriptionService.prototype, 'prepareSubscriptionData')
        .mockResolvedValue(prepareDataFor(cart));
      const createSpy = jest.spyOn(Stripe.prototype.subscriptions, 'create').mockResolvedValue({
        id: 'sub_123',
        status: 'active',
        latest_invoice: { id: 'in_123' },
      } as unknown as Stripe.Response<Stripe.Subscription>);

      await service.createSubscriptionFromSetupIntent('setup_intent_123');
      await service.createSubscriptionFromSetupIntent('setup_intent_123');

      const expectedKey = `subscription-${cart.id}-${cart.version}`;
      expect((createSpy.mock.calls[0][1] as Stripe.RequestOptions).idempotencyKey).toBe(expectedKey);
      expect((createSpy.mock.calls[1][1] as Stripe.RequestOptions).idempotencyKey).toBe(expectedKey);
    });

    test('a different setup intent id yields the SAME key for the same cart version (SB3-284)', async () => {
      const cart = mockGetSubscriptionCartWithVariant(1);
      jest
        .spyOn(StripeSubscriptionService.prototype, 'prepareSubscriptionData')
        .mockResolvedValue(prepareDataFor(cart));
      const createSpy = jest.spyOn(Stripe.prototype.subscriptions, 'create').mockResolvedValue({
        id: 'sub_123',
        status: 'active',
        latest_invoice: { id: 'in_123' },
      } as unknown as Stripe.Response<Stripe.Subscription>);

      await service.createSubscriptionFromSetupIntent('seti_a');
      await service.createSubscriptionFromSetupIntent('seti_b');

      const keyA = (createSpy.mock.calls[0][1] as Stripe.RequestOptions).idempotencyKey;
      const keyB = (createSpy.mock.calls[1][1] as Stripe.RequestOptions).idempotencyKey;
      expect(keyA).toBe(`subscription-${cart.id}-${cart.version}`);
      expect(keyB).toBe(keyA);
    });

    test('pre-create guard: existing subscription id short-circuits create and reconciles', async () => {
      const cart = cartWithExistingSubscriptionId('sub_existing_si');
      jest
        .spyOn(StripeSubscriptionService.prototype, 'prepareSubscriptionData')
        .mockResolvedValue(prepareDataFor(cart));
      const retrieveSpy = jest.spyOn(Stripe.prototype.subscriptions, 'retrieve').mockResolvedValue({
        id: 'sub_existing_si',
        status: 'active',
        customer: 'cus_123',
        metadata: { ct_payment_id: 'pay_existing_si', cart_id: cart.id },
        latest_invoice: { id: 'in_existing_si' },
      } as unknown as Stripe.Response<Stripe.Subscription>);
      const createSpy = jest.spyOn(Stripe.prototype.subscriptions, 'create');

      const result = await service.createSubscriptionFromSetupIntent('setup_intent_123');

      expect(retrieveSpy).toHaveBeenCalledWith('sub_existing_si', { expand: ['latest_invoice'] });
      expect(createSpy).not.toHaveBeenCalled();
      expect(result.subscriptionId).toBe('sub_existing_si');
      expect(result.paymentReference).toBe('pay_existing_si');
    });
  });

  // SB3-226 validation hardening — five defects found in the reconcile branch.
  describe('reconcile-branch hardening', () => {
    test('defect 1 (IDOR): a subscription owned by a different Stripe customer is ignored, create IS called', async () => {
      const cart = cartWithExistingSubscriptionId('sub_victim');
      jest
        .spyOn(StripeSubscriptionService.prototype, 'prepareSubscriptionData')
        .mockResolvedValue(prepareDataFor(cart)); // cart customer = cus_123
      jest.spyOn(Stripe.prototype.subscriptions, 'retrieve').mockResolvedValue({
        id: 'sub_victim',
        status: 'active',
        customer: 'cus_ATTACKER_VICTIM', // belongs to someone else
        latest_invoice: {
          id: 'in_victim',
          confirmation_secret: { client_secret: 'pi_victim_secret_leak', type: 'payment_intent' },
        },
      } as unknown as Stripe.Response<Stripe.Subscription>);
      const createSpy = jest.spyOn(Stripe.prototype.subscriptions, 'create').mockResolvedValue(createdSubscription);

      const result = await service.createSubscription();

      // Victim's subscription must NOT be returned; a fresh one is created for the caller instead.
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(result.subscriptionId).toBe('sub_mock_id');
      expect(result.clientSecret).not.toBe('pi_victim_secret_leak');
    });

    test('defect 2: reconcile reuses the existing CT payment — handleCtPaymentCreation is NOT called again', async () => {
      const cart = cartWithExistingSubscriptionId('sub_existing');
      jest
        .spyOn(StripeSubscriptionService.prototype, 'prepareSubscriptionData')
        .mockResolvedValue(prepareDataFor(cart));
      jest.spyOn(Stripe.prototype.subscriptions, 'retrieve').mockResolvedValue({
        id: 'sub_existing',
        status: 'active',
        customer: 'cus_123',
        metadata: { ct_payment_id: 'pay_existing', cart_id: cart.id },
        latest_invoice: { id: 'in_existing' },
      } as unknown as Stripe.Response<Stripe.Subscription>);
      const createPaymentSpy = jest.spyOn(CtPaymentCreationService.prototype, 'handleCtPaymentCreation');
      jest.spyOn(Stripe.prototype.subscriptions, 'create');

      const result = await service.createSubscription();

      expect(createPaymentSpy).not.toHaveBeenCalled();
      expect(result.paymentReference).toBe('pay_existing');
    });

    test('defect 3: a transient retrieve error does NOT create a subscription and propagates', async () => {
      const cart = cartWithExistingSubscriptionId('sub_existing');
      jest
        .spyOn(StripeSubscriptionService.prototype, 'prepareSubscriptionData')
        .mockResolvedValue(prepareDataFor(cart));
      // 5xx / network-style error — not resource_missing.
      jest
        .spyOn(Stripe.prototype.subscriptions, 'retrieve')
        .mockRejectedValue(Object.assign(new Error('Stripe is down'), { statusCode: 500, type: 'api_error' }));
      const createSpy = jest.spyOn(Stripe.prototype.subscriptions, 'create').mockResolvedValue(createdSubscription);

      await expect(service.createSubscription()).rejects.toBeDefined();
      expect(createSpy).not.toHaveBeenCalled();
    });

    test('defect 3b: a resource_missing retrieve error DOES fall through to a fresh create', async () => {
      const cart = cartWithExistingSubscriptionId('sub_deleted');
      jest
        .spyOn(StripeSubscriptionService.prototype, 'prepareSubscriptionData')
        .mockResolvedValue(prepareDataFor(cart));
      jest
        .spyOn(Stripe.prototype.subscriptions, 'retrieve')
        .mockRejectedValue(
          Object.assign(new Error('No such subscription'), { code: 'resource_missing', statusCode: 404 }),
        );
      const createSpy = jest.spyOn(Stripe.prototype.subscriptions, 'create').mockResolvedValue(createdSubscription);

      const result = await service.createSubscription();

      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(result.subscriptionId).toBe('sub_mock_id');
    });

    test('defect 4: reconcile in send_invoice mode does NOT call sendInvoice', async () => {
      const cart = cartWithExistingSubscriptionId('sub_existing_si');
      jest.spyOn(StripeSubscriptionService.prototype, 'prepareSubscriptionData').mockResolvedValue({
        ...prepareDataFor(cart),
        subscriptionParams: { customer: 'cus_123', collection_method: 'send_invoice' },
      } as unknown as BasicSubscriptionData);
      jest.spyOn(Stripe.prototype.setupIntents, 'retrieve').mockResolvedValue({
        payment_method: 'pm_123',
      } as Stripe.Response<Stripe.SetupIntent>);
      jest.spyOn(Stripe.prototype.subscriptions, 'retrieve').mockResolvedValue({
        id: 'sub_existing_si',
        status: 'active',
        customer: 'cus_123',
        metadata: { ct_payment_id: 'pay_existing_si', cart_id: cart.id },
        latest_invoice: { id: 'in_existing_si' },
      } as unknown as Stripe.Response<Stripe.Subscription>);
      const sendInvoiceSpy = jest.spyOn(Stripe.prototype.invoices, 'sendInvoice');
      const createSpy = jest.spyOn(Stripe.prototype.subscriptions, 'create');

      const result = await service.createSubscriptionFromSetupIntent('setup_intent_123');

      expect(createSpy).not.toHaveBeenCalled();
      expect(sendInvoiceSpy).not.toHaveBeenCalled();
      expect(result.subscriptionId).toBe('sub_existing_si');
    });

    test('SB3-226 fix 3 residual: reconcile in send_invoice mode with a DRAFT invoice DOES send it (recovers a failed original send)', async () => {
      const cart = cartWithExistingSubscriptionId('sub_draft_si');
      jest.spyOn(StripeSubscriptionService.prototype, 'prepareSubscriptionData').mockResolvedValue({
        ...prepareDataFor(cart),
        subscriptionParams: { customer: 'cus_123', collection_method: 'send_invoice' },
      } as unknown as BasicSubscriptionData);
      jest.spyOn(Stripe.prototype.setupIntents, 'retrieve').mockResolvedValue({
        payment_method: 'pm_123',
      } as Stripe.Response<Stripe.SetupIntent>);
      jest.spyOn(Stripe.prototype.subscriptions, 'retrieve').mockResolvedValue({
        id: 'sub_draft_si',
        status: 'active',
        customer: 'cus_123',
        metadata: { ct_payment_id: 'pay_draft_si', cart_id: cart.id },
        latest_invoice: { id: 'in_draft_si', status: 'draft' }, // never sent
      } as unknown as Stripe.Response<Stripe.Subscription>);
      const sendInvoiceSpy = jest
        .spyOn(Stripe.prototype.invoices, 'sendInvoice')
        .mockResolvedValue({ status: 'open' } as unknown as Stripe.Response<Stripe.Invoice>);
      const createSpy = jest.spyOn(Stripe.prototype.subscriptions, 'create');

      const result = await service.createSubscriptionFromSetupIntent('setup_intent_123');

      expect(createSpy).not.toHaveBeenCalled();
      expect(sendInvoiceSpy).toHaveBeenCalledWith('in_draft_si');
      expect(result.subscriptionId).toBe('sub_draft_si');
      expect(result.paymentReference).toBe('pay_draft_si'); // still reuses the original CT payment
    });

    test('SB3-226 fix 3 residual: reconcile in send_invoice mode with an OPEN (already-sent) invoice does NOT re-send', async () => {
      const cart = cartWithExistingSubscriptionId('sub_open_si');
      jest.spyOn(StripeSubscriptionService.prototype, 'prepareSubscriptionData').mockResolvedValue({
        ...prepareDataFor(cart),
        subscriptionParams: { customer: 'cus_123', collection_method: 'send_invoice' },
      } as unknown as BasicSubscriptionData);
      jest.spyOn(Stripe.prototype.setupIntents, 'retrieve').mockResolvedValue({
        payment_method: 'pm_123',
      } as Stripe.Response<Stripe.SetupIntent>);
      jest.spyOn(Stripe.prototype.subscriptions, 'retrieve').mockResolvedValue({
        id: 'sub_open_si',
        status: 'active',
        customer: 'cus_123',
        metadata: { ct_payment_id: 'pay_open_si', cart_id: cart.id },
        latest_invoice: { id: 'in_open_si', status: 'open' }, // already sent
      } as unknown as Stripe.Response<Stripe.Subscription>);
      const sendInvoiceSpy = jest.spyOn(Stripe.prototype.invoices, 'sendInvoice');
      const createSpy = jest.spyOn(Stripe.prototype.subscriptions, 'create');

      const result = await service.createSubscriptionFromSetupIntent('setup_intent_123');

      expect(createSpy).not.toHaveBeenCalled();
      expect(sendInvoiceSpy).not.toHaveBeenCalled();
      expect(result.subscriptionId).toBe('sub_open_si');
    });

    test('defect 5: an active reconciled sub returns a success response without re-validating a confirmation secret', async () => {
      const cart = cartWithExistingSubscriptionId('sub_active');
      jest
        .spyOn(StripeSubscriptionService.prototype, 'prepareSubscriptionData')
        .mockResolvedValue(prepareDataFor(cart));
      // active sub, latest_invoice with NO confirmation_secret — old validateSubscription would throw.
      jest.spyOn(Stripe.prototype.subscriptions, 'retrieve').mockResolvedValue({
        id: 'sub_active',
        status: 'active',
        customer: 'cus_123',
        metadata: { ct_payment_id: 'pay_active', cart_id: cart.id },
        latest_invoice: { id: 'in_active' },
      } as unknown as Stripe.Response<Stripe.Subscription>);
      const createSpy = jest.spyOn(Stripe.prototype.subscriptions, 'create');

      const result = await service.createSubscription();

      expect(createSpy).not.toHaveBeenCalled();
      expect(result.subscriptionId).toBe('sub_active');
      expect(result.paymentReference).toBe('pay_active');
      expect(result.clientSecret).toBe(''); // no secret to confirm on an already-active sub
    });
  });

  // SB3-226 fix 3 — persist the subscription id BEFORE the fragile sendInvoice call so a shopper retry
  // after a sendInvoice throw hits the guard instead of minting a second subscription.
  describe('createSubscriptionFromSetupIntent — persist order vs sendInvoice (SB3-226 fix 3)', () => {
    beforeEach(() => {
      jest.spyOn(Stripe.prototype.setupIntents, 'retrieve').mockResolvedValue({
        payment_method: 'pm_123',
      } as Stripe.Response<Stripe.SetupIntent>);
    });

    test('saveSubscriptionId runs before sendInvoice in send_invoice mode', async () => {
      const cart = mockGetSubscriptionCartWithVariant(1); // no existing subscription id → fresh create
      jest.spyOn(StripeSubscriptionService.prototype, 'prepareSubscriptionData').mockResolvedValue({
        ...prepareDataFor(cart),
        subscriptionParams: { customer: 'cus_123', collection_method: 'send_invoice' },
      } as unknown as BasicSubscriptionData);
      jest.spyOn(Stripe.prototype.subscriptions, 'create').mockResolvedValue({
        id: 'sub_fresh_si',
        status: 'active',
        latest_invoice: { id: 'in_fresh_si' },
      } as unknown as Stripe.Response<Stripe.Subscription>);
      const saveSpy = jest.spyOn(StripeSubscriptionService.prototype, 'saveSubscriptionId').mockResolvedValue();
      const sendInvoiceSpy = jest
        .spyOn(Stripe.prototype.invoices, 'sendInvoice')
        .mockResolvedValue({ status: 'open' } as unknown as Stripe.Response<Stripe.Invoice>);

      await service.createSubscriptionFromSetupIntent('setup_intent_123');

      expect(saveSpy).toHaveBeenCalledWith(cart, 'sub_fresh_si');
      expect(sendInvoiceSpy).toHaveBeenCalled();
      expect(saveSpy.mock.invocationCallOrder[0]).toBeLessThan(sendInvoiceSpy.mock.invocationCallOrder[0]);
    });

    test('a sendInvoice rejection still leaves the subscription id persisted (guard can catch a retry)', async () => {
      const cart = mockGetSubscriptionCartWithVariant(1);
      jest.spyOn(StripeSubscriptionService.prototype, 'prepareSubscriptionData').mockResolvedValue({
        ...prepareDataFor(cart),
        subscriptionParams: { customer: 'cus_123', collection_method: 'send_invoice' },
      } as unknown as BasicSubscriptionData);
      jest.spyOn(Stripe.prototype.subscriptions, 'create').mockResolvedValue({
        id: 'sub_fresh_si',
        status: 'active',
        latest_invoice: { id: 'in_fresh_si' },
      } as unknown as Stripe.Response<Stripe.Subscription>);
      const saveSpy = jest.spyOn(StripeSubscriptionService.prototype, 'saveSubscriptionId').mockResolvedValue();
      jest
        .spyOn(Stripe.prototype.invoices, 'sendInvoice')
        .mockRejectedValue(Object.assign(new Error('Invoice already sent'), { statusCode: 400 }));

      await expect(service.createSubscriptionFromSetupIntent('setup_intent_123')).rejects.toBeDefined();

      expect(saveSpy).toHaveBeenCalledWith(cart, 'sub_fresh_si');
    });
  });
});

/**
 * SB3-208 (ADR-030): every subscription, catalog and price-sync write carries a key derived from what
 * it acts on, instead of a random one.
 */
describe('stripe-subscription.service derived idempotency keys (SB3-208)', () => {
  const opts = {
    ctCartService: paymentSDK.ctCartService,
    ctPaymentService: paymentSDK.ctPaymentService,
    ctOrderService: paymentSDK.ctOrderService,
  };
  const service = new StripeSubscriptionService(opts);
  // Private methods are exercised directly: each is the one place its Stripe write is made.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const internals = service as any;

  const HEX32 = '[0-9a-f]{32}';
  const keyOf = (mock: { mock: { calls: unknown[][] } }, call = 0, argument = 2) =>
    (mock.mock.calls[call][argument] as Stripe.RequestOptions).idempotencyKey;

  const stripePrice = (overrides: Partial<Stripe.Price>) =>
    ({
      id: 'price_old',
      active: true,
      unit_amount: 150000,
      currency: 'usd',
      nickname: 'Monthly',
      ...overrides,
    }) as Stripe.Price;
  const searchResult = <T>(data: T[]) => ({ data }) as unknown as Stripe.Response<Stripe.ApiSearchResult<T>>;

  beforeEach(() => {
    jest.resetAllMocks();
    Stripe.prototype.prices = {
      search: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    } as unknown as Stripe.PricesResource;
    Stripe.prototype.products = {
      search: jest.fn(),
      create: jest.fn(),
    } as unknown as Stripe.ProductsResource;
    Stripe.prototype.subscriptions = {
      retrieve: jest.fn(),
      update: jest.fn(),
      cancel: jest.fn(),
    } as unknown as Stripe.SubscriptionsResource;
    Stripe.prototype.setupIntents = { create: jest.fn() } as unknown as Stripe.SetupIntentsResource;
    setupMockConfig(baseConfig);
    jest.spyOn(StripeSubscriptionService.prototype, 'validateCustomerSubscription').mockResolvedValue({});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('subscription', () => {
    test('SetupIntent creation keys on the cart, its version and a digest of the request', async () => {
      const cart = mockGetSubscriptionCartWithVariant(1);
      const create = jest.spyOn(Stripe.prototype.setupIntents, 'create').mockResolvedValue({
        id: 'seti_1',
        client_secret: 'seti_1_secret',
      } as Stripe.Response<Stripe.SetupIntent>);

      await service.createStripeSetupIntent({ stripeCustomerId: 'cus_1', cart });
      await service.createStripeSetupIntent({ stripeCustomerId: 'cus_1', cart });

      expect(keyOf(create, 0, 1)).toMatch(new RegExp(`^setup-intent-${cart.id}-${cart.version}-${HEX32}$`));
      expect(keyOf(create, 1, 1)).toBe(keyOf(create, 0, 1));
    });

    test('cancel keys on the subscription', async () => {
      const cancel = jest
        .spyOn(Stripe.prototype.subscriptions, 'cancel')
        .mockResolvedValue({ id: 'sub_1', status: 'canceled' } as Stripe.Response<Stripe.Subscription>);

      await service.cancelSubscription({ customerId: 'cust_1', subscriptionId: 'sub_1' });

      expect(cancel).toHaveBeenCalledWith(
        'sub_1',
        { invoice_now: false, prorate: true },
        { idempotencyKey: 'subscription-cancel-sub_1' },
      );
    });

    test('update keys on the subscription, the price it moves from and a digest of the request', async () => {
      const cart = mockGetSubscriptionCartWithVariant(1);
      jest.spyOn(Stripe.prototype.subscriptions, 'retrieve').mockResolvedValue({
        id: 'sub_1',
        items: { data: [{ id: 'si_1', price: { id: 'price_current', unit_amount: 500 }, quantity: 1 }] },
      } as unknown as Stripe.Response<Stripe.Subscription>);
      jest.spyOn(PriceClient, 'getProductById').mockResolvedValue({
        id: 'product_1',
        masterData: { current: { masterVariant: { id: 1, attributes: [] }, variants: [] } },
      } as unknown as Product);
      jest.spyOn(PriceClient, 'getPriceFromProduct').mockReturnValue({
        centAmount: 700,
        currencyCode: 'USD',
        fractionDigits: 2,
      });
      jest.mocked(CartClient.createCartWithProduct).mockResolvedValue(cart);
      jest.spyOn(StripeSubscriptionService.prototype, 'getCreateSubscriptionPriceId').mockResolvedValue('price_new');
      const update = jest
        .spyOn(Stripe.prototype.subscriptions, 'update')
        .mockResolvedValue({ id: 'sub_1' } as Stripe.Response<Stripe.Subscription>);

      await service.updateSubscription({
        customerId: 'cust_1',
        subscriptionId: 'sub_1',
        newSubscriptionVariantId: 'product_1',
        newSubscriptionPriceId: 'ct_price_1',
        newSubscriptionVariantPosition: 1,
      });

      expect(keyOf(update)).toMatch(new RegExp(`^subscription-update-sub_1-price_current-${HEX32}$`));
    });

    test('patch uses the key the caller sends', async () => {
      const update = jest
        .spyOn(Stripe.prototype.subscriptions, 'update')
        .mockResolvedValue({ id: 'sub_1' } as Stripe.Response<Stripe.Subscription>);

      await service.patchSubscription({
        customerId: 'cust_1',
        subscriptionId: 'sub_1',
        params: { pause_collection: { behavior: 'void' } },
        options: { idempotencyKey: 'caller-key-1' },
      });

      expect(update).toHaveBeenCalledWith(
        'sub_1',
        { pause_collection: { behavior: 'void' } },
        { idempotencyKey: 'caller-key-1' },
      );
    });

    test('patch without a caller key sends a fresh key each time, so a repeated change is never replayed', async () => {
      const update = jest
        .spyOn(Stripe.prototype.subscriptions, 'update')
        .mockResolvedValue({ id: 'sub_1' } as Stripe.Response<Stripe.Subscription>);

      // pause -> resume -> pause: the second pause starts from the same state as the first. A derived key would be
      // the same for both and Stripe would replay the first response, leaving the subscription resumed.
      for (const params of [{ pause_collection: { behavior: 'void' } }, { pause_collection: null }]) {
        await service.patchSubscription({ customerId: 'cust_1', subscriptionId: 'sub_1', params });
      }
      await service.patchSubscription({
        customerId: 'cust_1',
        subscriptionId: 'sub_1',
        params: { pause_collection: { behavior: 'void' } },
      });

      const keys = [0, 1, 2].map((call) => keyOf(update, call));
      keys.forEach((key) => expect(key).toMatch(/^[0-9a-f-]{36}$/));
      expect(new Set(keys).size).toBe(3);
    });
  });

  describe('catalog', () => {
    test('product creation keys on the commercetools product or shipping method and a digest', async () => {
      const create = jest
        .spyOn(Stripe.prototype.products, 'create')
        .mockResolvedValue({ id: 'prod_1' } as Stripe.Response<Stripe.Product>);

      await service.createStripeProduct({ product: lineItem });
      await service.createStripeProduct({ shipping: shippingInfo });

      expect(keyOf(create, 0, 1)).toMatch(new RegExp(`^product-product-id-1-${HEX32}$`));
      expect(keyOf(create, 1, 1)).toMatch(new RegExp(`^product-shipping-method-id-${HEX32}$`));
    });

    test('custom line item product keys on the slug; a 256-character slug is hashed to at most 255 characters', async () => {
      jest.spyOn(Stripe.prototype.products, 'search').mockResolvedValue(searchResult<Stripe.Product>([]));
      const create = jest
        .spyOn(Stripe.prototype.products, 'create')
        .mockResolvedValue({ id: 'prod_1' } as Stripe.Response<Stripe.Product>);

      await internals.getStripeProductForCustomLineItem({ ...customLineItem, slug: 'setup-fee' } as CustomLineItem);
      await internals.getStripeProductForCustomLineItem({ ...customLineItem, slug: 's'.repeat(256) } as CustomLineItem);

      expect(keyOf(create, 0, 1)).toMatch(new RegExp(`^custom-line-item-product-setup-fee-${HEX32}$`));
      expect(keyOf(create, 1, 1)).toMatch(/^custom-line-item-product-[0-9a-f]{64}$/);
      expect(keyOf(create, 1, 1)!.length).toBeLessThanOrEqual(255);
    });

    test('a line item price created with no predecessor carries "none"', async () => {
      jest.spyOn(Stripe.prototype.prices, 'search').mockResolvedValue(searchResult<Stripe.Price>([]));
      jest.spyOn(StripeSubscriptionService.prototype, 'getStripeProduct').mockResolvedValue('prod_1');
      const create = jest
        .spyOn(Stripe.prototype.prices, 'create')
        .mockResolvedValue({ id: 'price_new' } as Stripe.Response<Stripe.Price>);

      await internals.getLineItemPriceId(lineItem as LineItem);

      expect(keyOf(create, 0, 1)).toMatch(new RegExp(`^price-price-id-1-none-${HEX32}$`));
    });

    test('a line item price created after deactivating one carries that price id', async () => {
      jest
        .spyOn(Stripe.prototype.prices, 'search')
        .mockResolvedValue(searchResult([stripePrice({ id: 'price_old', unit_amount: 1 })]));
      jest.spyOn(StripeSubscriptionService.prototype, 'getStripeProduct').mockResolvedValue('prod_1');
      const create = jest
        .spyOn(Stripe.prototype.prices, 'create')
        .mockResolvedValue({ id: 'price_new' } as Stripe.Response<Stripe.Price>);

      await internals.getLineItemPriceId(lineItem as LineItem);

      expect(keyOf(create, 0, 1)).toMatch(new RegExp(`^price-price-id-1-price_old-${HEX32}$`));
    });

    test('a subscription price created after deactivating one carries that price id, and "none" without one', async () => {
      const cart = mockGetSubscriptionCartWithVariant(1);
      const amount = { centAmount: 999, currencyCode: 'USD', fractionDigits: 2 };
      const search = jest.spyOn(Stripe.prototype.prices, 'search');
      jest.spyOn(StripeSubscriptionService.prototype, 'getStripeProduct').mockResolvedValue('prod_1');
      const create = jest
        .spyOn(Stripe.prototype.prices, 'create')
        .mockResolvedValue({ id: 'price_new' } as Stripe.Response<Stripe.Price>);

      search.mockResolvedValueOnce(searchResult([stripePrice({ id: 'price_old', unit_amount: 1 })]));
      await service.getCreateSubscriptionPriceId(cart, amount);
      search.mockResolvedValueOnce(searchResult<Stripe.Price>([]));
      await service.getCreateSubscriptionPriceId(cart, amount);

      expect(keyOf(create, 0, 1)).toMatch(new RegExp(`^price-price-id-1-price_old-${HEX32}$`));
      expect(keyOf(create, 1, 1)).toMatch(new RegExp(`^price-price-id-1-none-${HEX32}$`));
    });

    test('a shipping price that replaces an inactive one carries its id', async () => {
      const cart = mockGetSubscriptionCartWithVariant(1);
      jest
        .spyOn(Stripe.prototype.prices, 'search')
        .mockResolvedValue(searchResult([stripePrice({ id: 'price_inactive', active: false })]));
      jest.spyOn(StripeSubscriptionService.prototype, 'getStripeProduct').mockResolvedValue('prod_1');
      const create = jest
        .spyOn(Stripe.prototype.prices, 'create')
        .mockResolvedValue({ id: 'price_new' } as Stripe.Response<Stripe.Price>);

      await service.getSubscriptionShippingPriceId(cart);

      expect(keyOf(create, 0, 1)).toMatch(new RegExp(`^shipping-price-shipping-method-id-price_inactive-${HEX32}$`));
    });

    test('deactivation keys on the price and a digest; another nickname gives another key', async () => {
      const update = jest.spyOn(Stripe.prototype.prices, 'update');

      await service.disableStripePrice(stripePrice({ nickname: 'Monthly' }), lineItem as LineItem);
      await service.disableStripePrice(stripePrice({ nickname: 'Monthly' }), lineItem as LineItem);
      await service.disableStripePrice(stripePrice({ nickname: 'Yearly' }), lineItem as LineItem);

      expect(keyOf(update, 0)).toMatch(new RegExp(`^price-deactivate-price_old-${HEX32}$`));
      expect(keyOf(update, 1)).toBe(keyOf(update, 0));
      expect(keyOf(update, 2)).not.toBe(keyOf(update, 0));
    });
  });

  describe('price sync', () => {
    const subscription = {
      id: 'sub_1',
      items: {
        data: [
          {
            id: 'si_1',
            quantity: 1,
            price: { id: 'price_current', recurring: { interval: 'month', interval_count: 1 }, nickname: 'Monthly' },
          },
        ],
      },
    } as unknown as Stripe.Subscription;

    test('the price it creates stamps the commercetools price id and keys on the product and a digest', async () => {
      jest.spyOn(Stripe.prototype.prices, 'search').mockResolvedValue(searchResult<Stripe.Price>([]));
      jest
        .spyOn(Stripe.prototype.products, 'search')
        .mockResolvedValue(searchResult([{ id: 'prod_1' } as Stripe.Product]));
      const create = jest
        .spyOn(Stripe.prototype.prices, 'create')
        .mockResolvedValue({ id: 'price_new' } as Stripe.Response<Stripe.Price>);
      const ctPrice = { centAmount: 1200, currencyCode: 'USD', fractionDigits: 2, priceId: 'ct-price-1' };

      await internals.getOrCreateStripePriceForProduct('ct-product-1', ctPrice, subscription);
      await internals.getOrCreateStripePriceForProduct('ct-product-1', ctPrice, subscription);

      const params = create.mock.calls[0][0] as Stripe.PriceCreateParams;
      expect(params.metadata).toEqual({ ct_variant_sku: 'ct-product-1', ct_price_id: 'ct-price-1' });
      expect(keyOf(create, 0, 1)).toMatch(new RegExp(`^price-sync-price-ct-product-1-${HEX32}$`));
      expect(keyOf(create, 1, 1)).toBe(keyOf(create, 0, 1));
    });

    test('the subscription price change keys on the subscription and the price it moves from', async () => {
      const update = jest.spyOn(Stripe.prototype.subscriptions, 'update');

      await internals.updateSubscriptionPrice('sub_1', subscription.items.data[0], 'price_new');

      expect(keyOf(update)).toMatch(new RegExp(`^subscription-price-sub_1-price_current-${HEX32}$`));
    });

    test('the renewal price change keys on the subscription and the price it moves from', async () => {
      const cart = mockGetSubscriptionCartWithVariant(1);
      jest.mocked(CartClient.updateCartById).mockResolvedValue(cart);
      jest.mocked(CartClient.getCartExpanded).mockResolvedValue(cart);
      jest.spyOn(StripeSubscriptionService.prototype, 'getCreateSubscriptionPriceId').mockResolvedValue('price_new');
      const update = jest.spyOn(Stripe.prototype.subscriptions, 'update');
      const renewing = {
        ...subscription,
        items: {
          data: [{ ...subscription.items.data[0], price: { id: 'price_current', unit_amount: 1, currency: 'usd' } }],
        },
      } as unknown as Stripe.Subscription;

      await internals.updateSubscriptionPriceIfNeeded(cart, renewing);

      expect(keyOf(update)).toMatch(new RegExp(`^subscription-price-sub_1-price_current-${HEX32}$`));
    });
  });

  describe('metadata', () => {
    test('the subscription metadata write keys on the subscription and the value written', async () => {
      const update = jest.spyOn(Stripe.prototype.subscriptions, 'update');

      await service.updateSubscriptionMetadata({ subscriptionId: 'sub_1', ctPaymentId: 'ct-payment-1' });
      await service.updateSubscriptionMetadata({ subscriptionId: 'sub_1', ctPaymentId: 'ct-payment-1' });
      await service.updateSubscriptionMetadata({ subscriptionId: 'sub_1', ctPaymentId: 'ct-payment-2' });

      expect(keyOf(update, 0)).toMatch(new RegExp(`^subscription-metadata-sub_1-${HEX32}$`));
      expect(keyOf(update, 1)).toBe(keyOf(update, 0));
      expect(keyOf(update, 2)).not.toBe(keyOf(update, 0));
    });
  });
});
