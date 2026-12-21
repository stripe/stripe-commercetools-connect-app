/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('stripe', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => {}),
}));

import Stripe from 'stripe';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { Cart, ErrorInvalidOperation } from '@commercetools/connect-payments-sdk';
import { DefaultCartService } from '@commercetools/connect-payments-sdk/dist/commercetools/services/ct-cart.service';
import { DefaultPaymentService } from '@commercetools/connect-payments-sdk/dist/commercetools/services/ct-payment.service';
import {
  StripeSubscriptionService,
  SUBSCRIPTION_CREATE_MAX_NETWORK_RETRIES,
  SUBSCRIPTION_CREATE_TIMEOUT_MS,
} from '../../src/services/stripe-subscription.service';
import { StripeCustomerService } from '../../src/services/stripe-customer.service';
import { StripePaymentService } from '../../src/services/stripe-payment.service';
import { CtPaymentCreationService } from '../../src/services/ct-payment-creation.service';
import { StripeCouponService } from '../../src/services/stripe-coupon.service';
import { SubscriptionEventConverter } from '../../src/services/converters/subscriptionEventConverter';
import { paymentSDK } from '../../src/payment-sdk';
import * as Config from '../../src/config/config';
import * as ConfigurationStore from '../../src/services/credentials/configuration-store';
import * as CartClient from '../../src/services/commerce-tools/cart-client';
import * as CustomerClient from '../../src/services/commerce-tools/customer-client';
import * as CustomTypeHelper from '../../src/services/commerce-tools/custom-type-helper';
import * as PaymentClient from '../../src/services/commerce-tools/payment-client';
import * as PriceClient from '../../src/services/commerce-tools/price-client';
import * as StripeClient from '../../src/clients/stripe.client';
import * as Context from '../../src/libs/fastify/context/context';
import * as Logger from '../../src/libs/logger/index';
import { eventMayWriteToPayment, StripeTarget } from '../../src/services/credentials/account-resolver';
import { customLineItem, mockGetCartResult, mockGetSubscriptionCartWithVariant } from '../utils/mock-cart-data';
import { mockCtCustomerData, mockCtCustomerId } from '../utils/mock-customer-data';
import { mockGetPaymentResult } from '../utils/mock-payment-results';
import { mock_SetCustomTypeActions } from '../utils/mock-actions-data';
import {
  CART_ID,
  CONNECTED_TARGET,
  CONNECTOR_CLIENT_ID,
  EU_SET,
  fakeStripeClient,
  FakeStripeClient,
  OTHER_CONNECTED_TARGET,
  ownPayment,
  REASSIGNED_STORES,
  recordedOn,
  snapshotOf,
  withPayments,
} from '../utils/mock-credentials-data';

jest.mock('../../src/libs/logger');

/**
 * SB3-208 (ADR-029). A subscription is created, with its customer, catalog and coupons, in the cart's account;
 * a cart that already has a Payment created for it stays on the account of its first attempt. An existing subscription
 * is confirmed, renewed, synchronised and managed in its own account, and every subscription webhook write is checked
 * against the account recorded on the subscription's originating Payment.
 */
describe('stripe-subscription.service — multi-account mode (SB3-208)', () => {
  const service = new StripeSubscriptionService({
    ctCartService: paymentSDK.ctCartService,
    ctPaymentService: paymentSDK.ctPaymentService,
    ctOrderService: paymentSDK.ctOrderService,
  });

  let loadConfiguration: jest.SpiedFunction<typeof ConfigurationStore.loadConfiguration>;
  let setClient: FakeStripeClient;
  let getPayment: jest.SpiedFunction<typeof DefaultPaymentService.prototype.getPayment>;

  const configure = (multiAccountEnabled: boolean, overrides: Record<string, unknown> = {}) =>
    jest.spyOn(Config, 'getConfig').mockReturnValue({
      projectKey: 'test-project',
      multiAccountEnabled,
      stripeCollectBillingAddress: 'auto',
      merchantReturnUrl: 'https://shop.example/return',
      subscriptionPriceSyncEnabled: true,
      clientId: CONNECTOR_CLIENT_ID,
      ...overrides,
    } as unknown as ReturnType<typeof Config.getConfig>);

  const linesTagged = (tag: string, level: 'error' | 'warn' = 'error') =>
    (Logger.log[level] as jest.Mock).mock.calls.filter(([message]) => String(message).includes(tag));
  const setClientCalls = () =>
    Object.values(setClient).flatMap((resource) =>
      Object.values(resource).flatMap((fn) => (fn as unknown as jest.Mock).mock.calls),
    );
  const allStripeCalls = () => JSON.stringify(setClientCalls());
  const keyOf = (mock: jest.Mock, call = 0) =>
    (mock.mock.calls[call][mock.mock.calls[call].length - 1] as Stripe.RequestOptions).idempotencyKey;

  const subscriptionCartOf = (storeKey: string, paymentIds: string[] = [], subscriptionId?: string): Cart => {
    const cart = mockGetSubscriptionCartWithVariant(1);
    const [subscriptionLine] = cart.lineItems;
    return withPayments(
      {
        ...cart,
        store: { typeId: 'store' as const, key: storeKey },
        lineItems: [
          subscriptionId
            ? {
                ...subscriptionLine,
                custom: {
                  type: { typeId: 'type' as const, id: 'line-type' },
                  fields: { stripeConnector_stripeSubscriptionId: subscriptionId },
                },
              }
            : subscriptionLine,
        ],
      } as Cart,
      paymentIds,
    );
  };

  beforeEach(() => {
    jest.resetAllMocks();
    configure(true);
    loadConfiguration = jest.spyOn(ConfigurationStore, 'loadConfiguration').mockResolvedValue(snapshotOf());
    setClient = fakeStripeClient();
    jest.spyOn(StripeClient, 'stripeClientForSet').mockReturnValue(setClient as unknown as Stripe);
    jest.spyOn(Context, 'getMerchantReturnUrlFromContext').mockReturnValue(undefined);
    getPayment = jest.spyOn(DefaultPaymentService.prototype, 'getPayment');
    const defaultClient = fakeStripeClient();
    for (const [resource, methods] of Object.entries(defaultClient)) {
      (Stripe.prototype as any)[resource] = methods;
    }
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  /** The commercetools side of a creation: customer, payment amount, the line item write, the Payment, the freeze. */
  const arrangeCreation = (cart: Cart) => {
    jest.spyOn(CartClient, 'getCartExpanded').mockResolvedValue(cart);
    jest.spyOn(StripeCustomerService.prototype, 'getCtCustomer').mockResolvedValue(mockCtCustomerData);
    jest.spyOn(DefaultCartService.prototype, 'getPaymentAmount').mockResolvedValue({
      centAmount: 150000,
      currencyCode: 'USD',
      fractionDigits: 2,
    });
    jest.spyOn(CartClient, 'updateCartById').mockResolvedValue(cart);
    jest.spyOn(CustomTypeHelper, 'getCustomFieldUpdateActions').mockResolvedValue(mock_SetCustomTypeActions);
    jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(cart);
    jest.spyOn(CartClient, 'freezeCart').mockResolvedValue(cart);
    const createPayment = jest
      .spyOn(DefaultPaymentService.prototype, 'createPayment')
      .mockResolvedValue({ ...mockGetPaymentResult, id: 'payment-new' });
    jest.spyOn(DefaultCartService.prototype, 'addPayment').mockResolvedValue(cart);
    const recordedAccounts = () =>
      createPayment.mock.calls.map(
        ([draft]) =>
          (draft as { transactions: { custom?: { fields: Record<string, string> } }[] }).transactions[0].custom?.fields
            .stripeConnector_stripeAccountId,
      );
    return { createPayment, recordedAccounts };
  };

  /** A Stripe catalog that has nothing yet in the account: every product and price is created there. */
  const emptyCatalogOn = (client: FakeStripeClient) => {
    client.prices.search.mockResolvedValue({ data: [] } as never);
    client.products.search.mockResolvedValue({ data: [] } as never);
    client.products.create.mockResolvedValue({ id: 'prod_new' } as never);
    client.prices.create.mockResolvedValue({ id: 'price_new' } as never);
  };

  const incompleteSubscription = (cart: Cart, overrides: Record<string, unknown> = {}) => ({
    id: 'sub_1',
    status: 'incomplete',
    customer: 'cus_1Connected',
    metadata: { cart_id: cart.id, ct_payment_id: 'payment-1' },
    latest_invoice: { id: 'in_1', status: 'open', confirmation_secret: { client_secret: 'pi_1_secret_abc' } },
    ...overrides,
  });

  describe('creation on the cart account', () => {
    test('a store on a connected account: customer, catalog, subscription and its Payment all in that account', async () => {
      const cart = { ...subscriptionCartOf('store-de'), customLineItems: [{ ...customLineItem, slug: 'fee' }] } as Cart;
      const { recordedAccounts } = arrangeCreation(cart);
      jest.spyOn(CustomerClient, 'updateCustomerById').mockResolvedValue(mockCtCustomerData);
      const coupons = jest.spyOn(StripeCouponService.prototype, 'getStripeCoupons');
      setClient.customers.search.mockResolvedValue({ data: [{ id: 'cus_1Connected' }] } as never);
      emptyCatalogOn(setClient);
      setClient.subscriptions.create.mockResolvedValue(incompleteSubscription(cart) as never);
      setClient.paymentIntents.update.mockResolvedValue({} as never);
      setClient.subscriptions.update.mockResolvedValue({} as never);

      const response = await service.createSubscription();

      expect(response).toEqual(expect.objectContaining({ subscriptionId: 'sub_1', paymentReference: 'payment-new' }));
      const header = { stripeAccount: 'acct_1Connected' };
      expect(setClient.customers.search).toHaveBeenCalledWith(expect.anything(), header);
      expect(setClient.prices.search).toHaveBeenCalledWith(expect.anything(), header);
      expect(setClient.products.search).toHaveBeenCalledWith(expect.anything(), header);
      // The subscription's product, the shipping method's product, then the custom line item's product.
      expect(setClient.products.create.mock.calls.map(([, options]) => options)).toEqual([
        { idempotencyKey: expect.stringMatching(/^product-product-id-1-[0-9a-f]{32}-acct_1Connected$/), ...header },
        { idempotencyKey: expect.stringMatching(/^product-.*-acct_1Connected$/), ...header },
        {
          idempotencyKey: expect.stringMatching(/^custom-line-item-product-fee-[0-9a-f]{32}-acct_1Connected$/),
          ...header,
        },
      ]);
      expect(setClient.prices.create).toHaveBeenCalledWith(expect.anything(), {
        idempotencyKey: expect.stringMatching(/^price-.*-acct_1Connected$/),
        ...header,
      });
      expect(coupons).toHaveBeenCalledWith(cart, CONNECTED_TARGET);
      expect(setClient.subscriptions.create).toHaveBeenCalledWith(
        expect.objectContaining({
          customer: 'cus_1Connected',
          metadata: expect.objectContaining({ ct_store_key: 'store-de', cart_id: cart.id }),
        }),
        { idempotencyKey: `subscription-${cart.id}-${cart.version}-acct_1Connected`, ...header },
      );
      expect(recordedAccounts()).toEqual(['acct_1Connected']);
      expect(setClient.paymentIntents.update).toHaveBeenCalledWith(
        'pi_1',
        expect.anything(),
        expect.objectContaining(header),
      );
      expect(setClient.subscriptions.update).toHaveBeenCalledWith(
        'sub_1',
        expect.anything(),
        expect.objectContaining(header),
      );
      expect(Stripe.prototype.subscriptions.create).not.toHaveBeenCalled();
      expect(Stripe.prototype.prices.create).not.toHaveBeenCalled();
      expect(Stripe.prototype.customers.search).not.toHaveBeenCalled();
      expect(linesTagged('[STRIPE_SUBSCRIPTION_ACCOUNT_NOT_SUPPORTED_YET]')).toEqual([]);
    });

    test('the customer of a non-default account never comes from the single stripeCustomerId field', async () => {
      const cart = subscriptionCartOf('store-mx');
      arrangeCreation(cart);
      const findOrCreate = jest
        .spyOn(StripeCustomerService.prototype, 'retrieveOrCreateStripeCustomerId')
        .mockResolvedValue('cus_1Merchant');

      const data = await service.prepareSubscriptionData({ basicData: true });

      expect(findOrCreate).toHaveBeenCalledWith(cart, mockCtCustomerData, undefined, {
        set: expect.objectContaining({ ref: 'mx' }),
        account: 'acct_1Merchant',
      });
      expect(data.stripeCustomerId).toBe('cus_1Merchant');
      expect(data.target).toEqual(expect.objectContaining({ account: 'acct_1Merchant' }));
    });

    test('createSetupIntent on a connected account: the set client, its header, a key ending with the account', async () => {
      const cart = subscriptionCartOf('store-de');
      arrangeCreation(cart);
      jest
        .spyOn(StripeCustomerService.prototype, 'retrieveOrCreateStripeCustomerId')
        .mockResolvedValue('cus_1Connected');
      setClient.setupIntents.create.mockResolvedValue({ id: 'seti_1', client_secret: 'seti_1_secret' } as never);

      await expect(service.createSetupIntent()).resolves.toEqual(
        expect.objectContaining({ clientSecret: 'seti_1_secret' }),
      );

      expect(setClient.setupIntents.create).toHaveBeenCalledWith(
        expect.objectContaining({
          customer: 'cus_1Connected',
          metadata: expect.objectContaining({ ct_store_key: 'store-de' }),
        }),
        {
          idempotencyKey: expect.stringMatching(
            new RegExp(`^setup-intent-${cart.id}-${cart.version}-[0-9a-f]{32}-acct_1Connected$`),
          ),
          stripeAccount: 'acct_1Connected',
        },
      );
      expect(Stripe.prototype.setupIntents.create).not.toHaveBeenCalled();
    });

    test('a store sent to the default account: the default client and the keys of before', async () => {
      loadConfiguration.mockResolvedValue(snapshotOf({ defaultAccountForUnmappedStores: true }));
      const cart = subscriptionCartOf('store-unmapped');
      arrangeCreation(cart);
      jest.spyOn(StripeCustomerService.prototype, 'retrieveOrCreateStripeCustomerId').mockResolvedValue('cus_Example');
      const defaultClient = Stripe.prototype as unknown as FakeStripeClient;
      emptyCatalogOn(defaultClient);
      defaultClient.subscriptions.create.mockResolvedValue(
        incompleteSubscription(cart, { customer: 'cus_Example' }) as never,
      );

      await service.createSubscription();

      expect(defaultClient.subscriptions.create).toHaveBeenCalledWith(expect.anything(), {
        idempotencyKey: `subscription-${cart.id}-${cart.version}`,
      });
      expect(defaultClient.prices.search.mock.calls[0]).toHaveLength(1);
      expect(keyOf(defaultClient.prices.create as jest.Mock)).not.toMatch(/acct_/);
      expect(setClient.subscriptions.create).not.toHaveBeenCalled();
    });

    // The single stripeCustomerId field is how the management API finds a customer's older subscriptions on the
    // default account, so a purchase replaces it only when Stripe says the saved customer no longer exists.
    describe("the default account's saved customer id", () => {
      const defaultClient = () => Stripe.prototype as unknown as FakeStripeClient;
      let saveCustomer: jest.SpiedFunction<typeof CustomerClient.updateCustomerById>;

      beforeEach(() => {
        loadConfiguration.mockResolvedValue(snapshotOf({ defaultAccountForUnmappedStores: true }));
        arrangeCreation(subscriptionCartOf('store-unmapped'));
        saveCustomer = jest.spyOn(CustomerClient, 'updateCustomerById').mockResolvedValue(mockCtCustomerData);
      });

      test('a check that fails with a Stripe outage fails the purchase: nothing replaced, no subscription', async () => {
        defaultClient().customers.retrieve.mockRejectedValue(
          Object.assign(new Error('Stripe unavailable'), { type: 'StripeAPIError', statusCode: 500 }),
        );

        await expect(service.createSubscription()).rejects.toBeDefined();

        expect(defaultClient().customers.retrieve).toHaveBeenCalledWith('cus_Example');
        expect(defaultClient().customers.search).not.toHaveBeenCalled();
        expect(defaultClient().customers.create).not.toHaveBeenCalled();
        expect(saveCustomer).not.toHaveBeenCalled();
        expect(defaultClient().subscriptions.create).not.toHaveBeenCalled();
      });

      test('a saved customer that still exists but is another customer: not used, not overwritten', async () => {
        defaultClient().customers.retrieve.mockResolvedValue({
          id: 'cus_Example',
          metadata: { ct_customer_id: 'someone-else' },
        } as never);
        defaultClient().customers.search.mockResolvedValue({ data: [{ id: 'cus_1Found' }] } as never);

        const data = await service.prepareSubscriptionData({ basicData: true });

        expect(data.stripeCustomerId).toBe('cus_1Found');
        expect(saveCustomer).not.toHaveBeenCalled();
      });

      test('a saved customer Stripe no longer has (resource_missing): the one found replaces it', async () => {
        defaultClient().customers.retrieve.mockRejectedValue(
          Object.assign(new Error('No such customer'), { code: 'resource_missing', statusCode: 404 }),
        );
        defaultClient().customers.search.mockResolvedValue({ data: [{ id: 'cus_1Found' }] } as never);

        const data = await service.prepareSubscriptionData({ basicData: true });

        expect(data.stripeCustomerId).toBe('cus_1Found');
        expect(saveCustomer).toHaveBeenCalledTimes(1);
      });
    });

    test.each([
      ['createSubscription', () => service.createSubscription()],
      ['createSubscriptionFromSetupIntent', () => service.createSubscriptionFromSetupIntent('seti_1')],
      ['createSetupIntent', () => service.createSetupIntent()],
    ])('%s from a refused store: [STRIPE_STORE_REFUSED] before any Stripe call', async (_, run) => {
      const cart = subscriptionCartOf('store-x');
      jest.spyOn(CartClient, 'getCartExpanded').mockResolvedValue(cart);
      const getCtCustomer = jest.spyOn(StripeCustomerService.prototype, 'getCtCustomer');

      await expect(run()).rejects.toBeInstanceOf(ErrorInvalidOperation);

      expect(getCtCustomer).not.toHaveBeenCalled();
      expect(setClientCalls()).toEqual([]);
      expect(Stripe.prototype.subscriptions.create).not.toHaveBeenCalled();
      expect(Stripe.prototype.setupIntents.retrieve).not.toHaveBeenCalled();
      expect(linesTagged('[STRIPE_STORE_REFUSED]')).toEqual([
        [expect.any(String), { ctCartId: cart.id, storeKey: 'store-x', reason: 'account-not-in-set' }],
      ]);
      expect(linesTagged('[STRIPE_SUBSCRIPTION_ACCOUNT_NOT_SUPPORTED_YET]')).toEqual([]);
    });

    test('with the switch off: the stored customer id once Stripe says it is this customer (SB3-250), no routing, no Payment read, no find-or-create', async () => {
      configure(false);
      const cart = subscriptionCartOf('store-de', ['payment-1']);
      arrangeCreation(cart);
      const findOrCreate = jest.spyOn(StripeCustomerService.prototype, 'retrieveOrCreateStripeCustomerId');
      (Stripe.prototype.customers.retrieve as unknown as jest.Mock).mockResolvedValue({
        id: 'cus_Example',
        metadata: { ct_customer_id: mockCtCustomerId },
      } as never);

      const data = await service.prepareSubscriptionData({ basicData: true });

      expect(data.stripeCustomerId).toBe('cus_Example');
      expect(data.target).toEqual({});
      expect(Stripe.prototype.customers.retrieve).toHaveBeenCalledTimes(1);
      expect(findOrCreate).not.toHaveBeenCalled();
      expect(loadConfiguration).not.toHaveBeenCalled();
      expect(getPayment).not.toHaveBeenCalled();
    });
  });

  // ADR-029, Reassigning a store: store-de routed to acct_1Connected when the cart's first attempt was made, and to
  // acct_1Other now.
  describe('a cart that already has a payment stays on the account of its first attempt', () => {
    beforeEach(() => {
      loadConfiguration.mockResolvedValue(snapshotOf({ stores: REASSIGNED_STORES }));
      getPayment.mockResolvedValue(ownPayment('payment-1', 'acct_1Connected'));
      jest
        .spyOn(StripeCustomerService.prototype, 'retrieveOrCreateStripeCustomerId')
        .mockResolvedValue('cus_1Connected');
      jest.spyOn(service, 'getCreateSubscriptionPriceId').mockResolvedValue('price_1');
      jest.spyOn(service, 'getSubscriptionShippingPriceId').mockResolvedValue(undefined);
    });

    test('the /subscription route retried: the existing subscription is reconciled on the old account, nothing created', async () => {
      const cart = subscriptionCartOf('store-de', ['payment-1'], 'sub_1');
      arrangeCreation(cart);
      setClient.subscriptions.retrieve.mockResolvedValue(incompleteSubscription(cart) as never);

      const response = await service.createSubscription();

      expect(setClient.subscriptions.retrieve).toHaveBeenCalledWith(
        'sub_1',
        { expand: ['latest_invoice.confirmation_secret'] },
        { stripeAccount: 'acct_1Connected' },
      );
      expect(response).toEqual(
        expect.objectContaining({
          subscriptionId: 'sub_1',
          clientSecret: 'pi_1_secret_abc',
          paymentReference: 'payment-1',
        }),
      );
      expect(setClient.subscriptions.create).not.toHaveBeenCalled();
      expect(Stripe.prototype.subscriptions.create).not.toHaveBeenCalled();
      expect(service.getCreateSubscriptionPriceId).toHaveBeenCalledWith(cart, expect.anything(), CONNECTED_TARGET);
      expect(allStripeCalls()).not.toContain('acct_1Other');
    });

    test('the SetupIntent route retried: SetupIntent and subscription stay on the old account, no second one', async () => {
      const cart = subscriptionCartOf('store-de', ['payment-1'], 'sub_1');
      const { createPayment } = arrangeCreation(cart);
      setClient.setupIntents.create.mockResolvedValue({ id: 'seti_1', client_secret: 'seti_1_secret' } as never);
      setClient.setupIntents.retrieve.mockResolvedValue({ id: 'seti_1', payment_method: 'pm_1' } as never);
      setClient.subscriptions.retrieve.mockResolvedValue(
        // Created by the first attempt with this SetupIntent's card (SB3-284: same card → no retry charge).
        incompleteSubscription(cart, {
          latest_invoice: { id: 'in_1', status: 'open' },
          default_payment_method: 'pm_1',
        }) as never,
      );

      await service.createSetupIntent();
      const result = await service.createSubscriptionFromSetupIntent('seti_1');

      expect(keyOf(setClient.setupIntents.create as jest.Mock)).toMatch(/-acct_1Connected$/);
      expect(setClient.setupIntents.retrieve).toHaveBeenCalledWith('seti_1', { stripeAccount: 'acct_1Connected' });
      expect(setClient.subscriptions.retrieve).toHaveBeenCalledWith(
        'sub_1',
        { expand: ['latest_invoice'] },
        {
          stripeAccount: 'acct_1Connected',
        },
      );
      expect(result).toEqual({ subscriptionId: 'sub_1', paymentReference: 'payment-1' });
      expect(setClient.subscriptions.create).not.toHaveBeenCalled();
      expect(Stripe.prototype.subscriptions.create).not.toHaveBeenCalled();
      expect(createPayment).not.toHaveBeenCalled();
      expect(allStripeCalls()).not.toContain('acct_1Other');
    });

    test('a new cart of the same store: the store account now, and its Payment records it', async () => {
      const cart = subscriptionCartOf('store-de');
      const { recordedAccounts } = arrangeCreation(cart);
      setClient.setupIntents.create.mockResolvedValue({ id: 'seti_2', client_secret: 'seti_2_secret' } as never);
      setClient.setupIntents.retrieve.mockResolvedValue({ id: 'seti_2', payment_method: 'pm_2' } as never);
      setClient.subscriptions.create.mockResolvedValue({ id: 'sub_2', latest_invoice: { id: 'in_2' } } as never);
      setClient.subscriptions.update.mockResolvedValue({} as never);

      await service.createSetupIntent();
      await service.createSubscriptionFromSetupIntent('seti_2');

      expect(keyOf(setClient.setupIntents.create as jest.Mock)).toMatch(/-acct_1Other$/);
      expect(setClient.subscriptions.create).toHaveBeenCalledWith(expect.anything(), {
        idempotencyKey: `subscription-${cart.id}-${cart.version}-acct_1Other`, // SB3-284: no SetupIntent in the key
        timeout: SUBSCRIPTION_CREATE_TIMEOUT_MS,
        maxNetworkRetries: SUBSCRIPTION_CREATE_MAX_NETWORK_RETRIES,
        stripeAccount: 'acct_1Other',
      });
      expect(recordedAccounts()).toEqual(['acct_1Other']);
      expect(getPayment).not.toHaveBeenCalled();
    });
  });

  describe('confirmation on the account recorded on the payment', () => {
    const arrangeConfirm = (payment: ReturnType<typeof ownPayment>) => {
      const cart = withPayments(mockGetSubscriptionCartWithVariant(1), ['payment-1']);
      jest.spyOn(CartClient, 'getCartExpanded').mockResolvedValue(cart);
      getPayment.mockResolvedValue({ ...payment, interfaceId: 'in_1' });
      const write = jest
        .spyOn(CtPaymentCreationService.prototype, 'updateSubscriptionPaymentTransactions')
        .mockResolvedValue(undefined);
      return { write };
    };
    const confirm = () =>
      service.confirmSubscriptionPayment({
        subscriptionId: 'sub_1',
        paymentReference: 'payment-1',
        paymentIntentId: 'pi_1',
      });

    test('after the store was reassigned, the confirmation still reads Stripe on the recorded account', async () => {
      loadConfiguration.mockResolvedValue(snapshotOf({ stores: REASSIGNED_STORES }));
      const { write } = arrangeConfirm(ownPayment('payment-1', 'acct_1Connected'));
      setClient.subscriptions.retrieve.mockResolvedValue({ id: 'sub_1', latest_invoice: { id: 'in_1' } } as never);
      setClient.paymentIntents.retrieve.mockResolvedValue({ status: 'succeeded' } as never);

      await confirm();

      expect(setClient.subscriptions.retrieve).toHaveBeenCalledWith(
        'sub_1',
        { expand: ['latest_invoice.payment_intent'] },
        { stripeAccount: 'acct_1Connected' },
      );
      expect(write).toHaveBeenCalled();
      expect(Stripe.prototype.subscriptions.retrieve).not.toHaveBeenCalled();
      expect(allStripeCalls()).not.toContain('acct_1Other');
    });

    test('a recorded account that is no longer configured: rejected, no Stripe call on any client', async () => {
      const { write } = arrangeConfirm(ownPayment('payment-1', 'acct_1Gone'));

      await expect(confirm()).rejects.toThrow('the payment account is not configured');

      expect(write).not.toHaveBeenCalled();
      expect(setClient.subscriptions.retrieve).not.toHaveBeenCalled();
      expect(Stripe.prototype.subscriptions.retrieve).not.toHaveBeenCalled();
    });

    // A Payment counts for a cart only if the connector created it for that cart (ADR-029): a shopper can move an
    // uncharged Payment between their own carts, which would carry one cart's account to another.
    test.each([
      ['moved from another cart', () => ownPayment('payment-1', 'acct_1Connected', 'cart-a')],
      ['of the default account, moved from another cart', () => ownPayment('payment-1', undefined, 'cart-a')],
      ['recording an account but no cart (not legacy)', () => ownPayment('payment-1', 'acct_1Connected', null)],
      [
        'made by a shopper',
        () => ({ ...ownPayment('payment-1', 'acct_1Connected'), createdBy: { clientId: 'storefront' } }),
      ],
    ])('a Payment %s: refused, no Stripe call on any client, nothing written, one line', async (_, payment) => {
      const { write } = arrangeConfirm(payment());

      await expect(confirm()).rejects.toThrow('the payment does not belong to this cart');

      expect(write).not.toHaveBeenCalled();
      expect(setClientCalls()).toEqual([]);
      expect(Stripe.prototype.subscriptions.retrieve).not.toHaveBeenCalled();
      expect(Stripe.prototype.paymentIntents.retrieve).not.toHaveBeenCalled();
      expect(loadConfiguration).not.toHaveBeenCalled();
      expect(linesTagged('[STRIPE_PAYMENT_NOT_OF_THIS_CART]')).toEqual([
        [expect.any(String), { ctCartId: CART_ID, paymentReference: 'payment-1' }],
      ]);
    });

    // A legacy Payment (this connector's, nothing recorded on it) is on the default account; its cart is known only
    // from the subscription's cart_id metadata, read from the retrieve the confirmation already makes.
    describe('with the switch on, a legacy Payment', () => {
      const legacy = () => ownPayment('payment-1', undefined, null);

      test('on its own cart: confirmed on the default client, one subscription retrieve, the old arguments', async () => {
        const { write } = arrangeConfirm(legacy());
        (Stripe.prototype.subscriptions.retrieve as jest.Mock).mockResolvedValue({
          id: 'sub_1',
          metadata: { cart_id: CART_ID },
          latest_invoice: { id: 'in_1' },
        } as never);
        (Stripe.prototype.paymentIntents.retrieve as jest.Mock).mockResolvedValue({ status: 'succeeded' } as never);

        await confirm();

        expect((Stripe.prototype.subscriptions.retrieve as jest.Mock).mock.calls).toEqual([
          ['sub_1', { expand: ['latest_invoice.payment_intent'] }],
        ]);
        expect(write).toHaveBeenCalled();
        expect(setClientCalls()).toEqual([]);
        expect(linesTagged('[STRIPE_PAYMENT_NOT_OF_THIS_CART]')).toEqual([]);
      });

      test.each([
        ['moved to another cart (its subscription names that cart)', { cart_id: 'cart-a' }],
        ['whose subscription carries no cart_id', {}],
      ])('%s: refused after the one retrieve, before the Payment is read again or written', async (_, metadata) => {
        const { write } = arrangeConfirm(legacy());
        (Stripe.prototype.subscriptions.retrieve as jest.Mock).mockResolvedValue({
          id: 'sub_1',
          metadata,
          latest_invoice: { id: 'in_1' },
        } as never);

        await expect(confirm()).rejects.toThrow('the payment does not belong to this cart');

        expect(Stripe.prototype.subscriptions.retrieve).toHaveBeenCalledTimes(1);
        expect(Stripe.prototype.paymentIntents.retrieve).not.toHaveBeenCalled();
        expect(getPayment).toHaveBeenCalledTimes(1);
        expect(write).not.toHaveBeenCalled();
        expect(setClientCalls()).toEqual([]);
        expect(linesTagged('[STRIPE_PAYMENT_NOT_OF_THIS_CART]')).toEqual([
          [expect.any(String), { ctCartId: CART_ID, paymentReference: 'payment-1' }],
        ]);
      });
    });

    test.each([
      ['its own', () => ownPayment('payment-1')],
      ['moved from another cart, unchecked as before', () => ownPayment('payment-1', undefined, 'cart-a')],
      [
        'legacy, its subscription naming another cart, unchecked as before',
        () => ownPayment('payment-1', undefined, null),
      ],
    ])(
      'with the switch off, a Payment %s: the default client and the one Payment read of before',
      async (_, payment) => {
        configure(false);
        const { write } = arrangeConfirm(payment());
        (Stripe.prototype.subscriptions.retrieve as jest.Mock).mockResolvedValue({
          metadata: { cart_id: 'cart-a' },
          latest_invoice: { id: 'in_1' },
        } as never);
        (Stripe.prototype.paymentIntents.retrieve as jest.Mock).mockResolvedValue({ status: 'succeeded' } as never);

        await confirm();

        expect(getPayment).toHaveBeenCalledTimes(1);
        expect((Stripe.prototype.subscriptions.retrieve as jest.Mock).mock.calls).toEqual([
          ['sub_1', { expand: ['latest_invoice.payment_intent'] }],
        ]);
        expect(write).toHaveBeenCalled();
        expect(loadConfiguration).not.toHaveBeenCalled();
        expect(Logger.log.error).not.toHaveBeenCalled();
      },
    );
  });

  describe('subscription webhooks write only to a payment of the account the event was verified for', () => {
    // SB3-250: the renewal ownership guard has its own suite (order-creation spec); these tests are about the account
    // check, so the paying Stripe customer is the subscription's customer here.
    beforeEach(() => {
      jest.spyOn(StripeSubscriptionService.prototype as never, 'paidByOwner').mockResolvedValue(true as never);
    });

    const subscription = {
      id: 'sub_1',
      metadata: { ct_payment_id: 'payment-1', ct_store_key: 'store-de', cart_id: 'cart-1' },
    };
    const invoice = (billingReason = 'subscription_cycle') => ({
      id: 'in_1',
      billing_reason: billingReason,
      payment_intent: null,
      charge: null,
      parent: { subscription_details: { subscription, metadata: { cart_id: 'cart-1' } } },
    });
    const event = (type: string, object: unknown) =>
      ({ id: 'evt_1', type, data: { object } }) as unknown as Stripe.Event;
    const mismatches = () => linesTagged('[STRIPE_ACCOUNT_MISMATCH]');

    let updatePayment: jest.SpiedFunction<typeof DefaultPaymentService.prototype.updatePayment>;
    let paidOrder: jest.Mock;
    let failedOrder: jest.Mock;
    let orderFromCart: jest.Mock;

    /** Nothing written and no order created or processed: the order step of either handler never ran. */
    const expectNoOrder = () => {
      expect(paidOrder).not.toHaveBeenCalled();
      expect(failedOrder).not.toHaveBeenCalled();
      expect(orderFromCart).not.toHaveBeenCalled();
    };

    beforeEach(() => {
      updatePayment = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockResolvedValue(mockGetPaymentResult);
      jest.spyOn(SubscriptionEventConverter.prototype, 'convert').mockReturnValue({
        id: 'payment-1',
        pspReference: 'pi_1',
        transactions: [{ type: 'Charge', state: 'Success', amount: { centAmount: 1000, currencyCode: 'USD' } }],
      } as never);
      paidOrder = jest
        .spyOn(StripeSubscriptionService.prototype as any, 'handleOrderProcessingForPaidEvent')
        .mockResolvedValue(true) as unknown as jest.Mock;
      failedOrder = jest
        .spyOn(StripeSubscriptionService.prototype as any, 'handleFailedEventOrder')
        .mockResolvedValue(true) as unknown as jest.Mock;
      orderFromCart = jest
        .spyOn(StripeSubscriptionService.prototype as any, 'createSubscriptionOrderFromCart')
        .mockResolvedValue(true) as unknown as jest.Mock;
      setClient.invoices.retrieve.mockResolvedValue(invoice() as never);
      (Stripe.prototype.invoices.retrieve as jest.Mock).mockResolvedValue(invoice() as never);
    });

    const invoiceHandlers: [string, (target: StripeTarget) => Promise<void>][] = [
      ['invoice.paid', (target) => service.processSubscriptionEventPaid(event('invoice.paid', { id: 'in_1' }), target)],
      [
        'invoice.payment_failed',
        (target) => service.processSubscriptionEventFailed(event('invoice.payment_failed', { id: 'in_1' }), target),
      ],
    ];

    test.each(invoiceHandlers)(
      '%s of the recorded account: processed, the invoice read on that account',
      async (_, run) => {
        getPayment.mockResolvedValue(ownPayment('payment-1', 'acct_1Connected'));

        await run(CONNECTED_TARGET);

        expect(setClient.invoices.retrieve).toHaveBeenCalledWith('in_1', expect.anything(), {
          stripeAccount: 'acct_1Connected',
        });
        expect(updatePayment).toHaveBeenCalled();
        // The order step ran here, so its absence in the mismatch cases below is the check's doing.
        expect(paidOrder.mock.calls.length + failedOrder.mock.calls.length).toBe(1);
        expect(mismatches()).toEqual([]);
      },
    );

    test.each(invoiceHandlers)(
      '%s of another account: nothing written, no order created or processed, one line with both accounts',
      async (type, run) => {
        getPayment.mockResolvedValue(ownPayment('payment-1', 'acct_1Other'));

        await expect(run(CONNECTED_TARGET)).resolves.toBeUndefined();

        expect(updatePayment).not.toHaveBeenCalled();
        expectNoOrder();
        expect(mismatches()).toEqual([
          [
            expect.any(String),
            {
              eventId: 'evt_1',
              eventType: type,
              paymentId: 'payment-1',
              storeKey: 'store-de',
              eventAccount: 'acct_1Connected',
              paymentAccount: 'acct_1Other',
            },
          ],
        ]);
      },
    );

    test.each(invoiceHandlers)('%s: none recorded is the default account', async (_, run) => {
      getPayment.mockResolvedValue(ownPayment('payment-1'));

      await run({});
      expect(updatePayment).toHaveBeenCalled();
      updatePayment.mockClear();

      await run(CONNECTED_TARGET);
      expect(updatePayment).not.toHaveBeenCalled();
      expect(mismatches()).toHaveLength(1);
    });

    test.each(invoiceHandlers)('%s: a recorded value that is not a string is a mismatch', async (_, run) => {
      getPayment.mockResolvedValue(ownPayment('payment-1', 42));

      await run({});

      expect(updatePayment).not.toHaveBeenCalled();
      expectNoOrder();
      expect(mismatches()).toEqual([[expect.any(String), expect.objectContaining({ paymentAccount: 'unreadable' })]]);
    });

    // The Payment commercetools has for the invoice's PaymentIntent (a failed attempt's) replaces the originating one
    // as the Payment written to, so it passes the same account check first.
    describe("the Payment of the invoice's PaymentIntent is checked too", () => {
      let findByInterfaceId: jest.SpiedFunction<typeof DefaultPaymentService.prototype.findPaymentsByInterfaceId>;

      beforeEach(() => {
        const withIntent = { ...invoice(), payment_intent: { id: 'pi_retry' } };
        setClient.invoices.retrieve.mockResolvedValue(withIntent as never);
        (Stripe.prototype.invoices.retrieve as jest.Mock).mockResolvedValue(withIntent as never);
        getPayment.mockResolvedValue(ownPayment('payment-1', 'acct_1Connected'));
        findByInterfaceId = jest.spyOn(DefaultPaymentService.prototype, 'findPaymentsByInterfaceId');
      });

      test.each(invoiceHandlers)(
        '%s: a swapped Payment of another account: nothing written, no order, one line naming it',
        async (type, run) => {
          findByInterfaceId.mockResolvedValue([ownPayment('payment-retry', 'acct_1Other')]);

          await expect(run(CONNECTED_TARGET)).resolves.toBeUndefined();

          expect(findByInterfaceId).toHaveBeenCalledWith({ interfaceId: 'pi_retry' });
          expect(updatePayment).not.toHaveBeenCalled();
          expectNoOrder();
          expect(mismatches()).toEqual([
            [
              expect.any(String),
              {
                eventId: 'evt_1',
                eventType: type,
                paymentId: 'payment-retry',
                storeKey: 'store-de',
                eventAccount: 'acct_1Connected',
                paymentAccount: 'acct_1Other',
              },
            ],
          ]);
        },
      );

      test.each(invoiceHandlers)('%s: a swapped Payment of the same account is written to', async (_, run) => {
        findByInterfaceId.mockResolvedValue([ownPayment('payment-retry', 'acct_1Connected')]);

        await run(CONNECTED_TARGET);

        expect(updatePayment).toHaveBeenCalled();
        expect(orderFromCart).toHaveBeenCalledWith(expect.objectContaining({ paymentId: 'payment-retry' }));
        expect(mismatches()).toEqual([]);
      });

      test.each(invoiceHandlers)(
        '%s: with the switch off, no check: the swapped Payment is written to',
        async (_, run) => {
          configure(false);
          findByInterfaceId.mockResolvedValue([ownPayment('payment-retry', 'acct_1Other')]);

          await run({});

          expect(updatePayment).toHaveBeenCalled();
          expect(orderFromCart).toHaveBeenCalledWith(expect.objectContaining({ paymentId: 'payment-retry' }));
          expect(mismatches()).toEqual([]);
        },
      );
    });

    test('invoice.paid of a first cycle: order creation gets the event account', async () => {
      setClient.invoices.retrieve.mockResolvedValue(invoice('subscription_create') as never);
      getPayment.mockResolvedValue(ownPayment('payment-1', 'acct_1Connected'));
      // SB3-250: invoice.paid reads the cart of a first cycle for its ownership check before any write.
      jest
        .spyOn(paymentSDK.ctCartService, 'getCartByPaymentId')
        .mockResolvedValue({ id: 'cart-1', customerId: mockCtCustomerId } as never);
      const createOrder = jest
        .spyOn(StripeSubscriptionService.prototype as any, 'createSubscriptionOrderFromCart')
        .mockResolvedValue(true);

      await service.processSubscriptionEventPaid(event('invoice.paid', { id: 'in_1' }), CONNECTED_TARGET);

      expect(createOrder).toHaveBeenCalledWith(
        expect.objectContaining({ paymentId: 'payment-1', target: CONNECTED_TARGET }),
      );
    });

    describe('a payment that is not found yet (the ADR-021 window): exactly as before, in both modes', () => {
      const withoutPaymentId = {
        ...invoice(),
        parent: { subscription_details: { subscription: { id: 'sub_1', metadata: {} }, metadata: {} } },
      };

      test.each([
        ['off', false, {}],
        ['on, /stripe/webhooks', true, {}],
        ['on, a set endpoint', true, CONNECTED_TARGET],
      ])('switch %s', async (_, on, target) => {
        configure(on);
        setClient.invoices.retrieve.mockResolvedValue(withoutPaymentId as never);
        (Stripe.prototype.invoices.retrieve as jest.Mock).mockResolvedValue(withoutPaymentId as never);
        jest.spyOn(DefaultPaymentService.prototype, 'findPaymentsByInterfaceId').mockResolvedValue([]);
        jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void) => {
          fn();
          return 0;
        }) as never);

        await expect(
          service.processSubscriptionEventPaid(event('invoice.paid', { id: 'in_1' }), target),
        ).resolves.toBeUndefined();

        expect((Logger.log.error as jest.Mock).mock.calls).toEqual([
          ['Cannot process invoice with ID: in_1. Missing payment ID in subscription metadata.'],
        ]);
        expect(getPayment).not.toHaveBeenCalled();
        expect(updatePayment).not.toHaveBeenCalled();
      });
    });

    describe('customer.subscription.deleted', () => {
      const deleted = () => event('customer.subscription.deleted', subscription);
      const arrangeCart = () => {
        jest.spyOn(DefaultCartService.prototype, 'getCartByPaymentId').mockResolvedValue(mockGetCartResult());
        jest.spyOn(CartClient, 'isCartFrozen').mockReturnValue(true);
        return jest.spyOn(CartClient, 'unfreezeCart').mockResolvedValue(mockGetCartResult());
      };

      test('of the recorded account: the cart is unfrozen', async () => {
        getPayment.mockResolvedValue(ownPayment('payment-1', 'acct_1Connected'));
        const unfreeze = arrangeCart();

        await service.processSubscriptionEventDeleted(deleted(), CONNECTED_TARGET);

        expect(unfreeze).toHaveBeenCalled();
      });

      test('of another account: the cart stays frozen, one mismatch line', async () => {
        getPayment.mockResolvedValue(ownPayment('payment-1', 'acct_1Other'));
        const unfreeze = arrangeCart();

        await service.processSubscriptionEventDeleted(deleted(), CONNECTED_TARGET);

        expect(unfreeze).not.toHaveBeenCalled();
        expect(DefaultCartService.prototype.getCartByPaymentId).not.toHaveBeenCalled();
        expect(mismatches()).toEqual([[expect.any(String), expect.objectContaining({ storeKey: 'store-de' })]]);
      });

      test('a payment that cannot be read: logged, nothing unfrozen, answered normally', async () => {
        getPayment.mockRejectedValue(new Error('Service Unavailable'));
        const unfreeze = arrangeCart();

        await expect(service.processSubscriptionEventDeleted(deleted(), CONNECTED_TARGET)).resolves.toBeUndefined();

        expect(unfreeze).not.toHaveBeenCalled();
        expect(Logger.log.error).toHaveBeenCalledWith('Error unfreezing cart after subscription cancellation.', {
          errorMessage: 'Service Unavailable',
        });
      });

      test('with the switch off: no payment is read, the cart is unfrozen as before', async () => {
        configure(false);
        const unfreeze = arrangeCart();

        await service.processSubscriptionEventDeleted(deleted());

        expect(getPayment).not.toHaveBeenCalled();
        expect(unfreeze).toHaveBeenCalled();
      });
    });

    describe('payment_intent.payment_failed of a settled subscription payment (late return)', () => {
      const lateReturn = () =>
        event('payment_intent.payment_failed', {
          id: 'pi_1',
          metadata: { ct_payment_id: 'payment-1', ct_store_key: 'store-de' },
        });
      const settled = (account: unknown) => ({
        ...ownPayment('payment-1', account),
        transactions: [
          ...ownPayment('payment-1', account).transactions,
          {
            id: 'charge',
            type: 'Charge',
            state: 'Success',
            amount: { type: 'centPrecision', currencyCode: 'USD', centAmount: 1000, fractionDigits: 2 },
          },
        ],
      });

      test('of the recorded account: the payment is marked', async () => {
        getPayment.mockResolvedValue(settled('acct_1Connected') as never);
        const mark = jest.spyOn(PaymentClient, 'setPaymentStatusInterface').mockResolvedValue(undefined as never);

        await service.processSubscriptionEventLateReturn(lateReturn(), CONNECTED_TARGET);

        expect(mark).toHaveBeenCalled();
      });

      test('of another account: no mark, one mismatch line with the store key', async () => {
        getPayment.mockResolvedValue(settled('acct_1Other') as never);
        const mark = jest.spyOn(PaymentClient, 'setPaymentStatusInterface').mockResolvedValue(undefined as never);

        await service.processSubscriptionEventLateReturn(lateReturn(), CONNECTED_TARGET);

        expect(mark).not.toHaveBeenCalled();
        expect(mismatches()).toEqual([[expect.any(String), expect.objectContaining({ storeKey: 'store-de' })]]);
      });
    });
  });

  describe('renewals record the account the event was verified for', () => {
    const renewalInvoice = {
      id: 'in_2',
      currency: 'usd',
      amount_paid: 1000,
      amount_due: 1000,
      total: 1000,
      charge: null,
      parent: { subscription_details: { metadata: { cart_id: 'cart-1', ct_customer_id: mockCtCustomerId } } },
      // The period this invoice billed for the subscription's product item (SB3-292).
      lines: {
        data: [{ quantity: 1, parent: { subscription_item_details: { subscription_item: 'si_1', proration: false } } }],
      },
    };
    const updateData = { id: 'payment-1', pspReference: 'pi_2', transactions: [] };

    test.each(['handlePaidSubscriptionPaymentWithCart', 'handleSubscriptionPaymentWithCart'])(
      '%s (add to the order)',
      async (method) => {
        const getCart = jest
          .spyOn(DefaultCartService.prototype, 'getCart')
          .mockImplementation(
            async ({ id }) => ({ ...mockGetCartResult(), id, store: { typeId: 'store', key: 'store-fr' } }) as never,
          );
        const createRenewal = jest
          .spyOn(CtPaymentCreationService.prototype, 'handleCtPaymentSubscription')
          .mockResolvedValue('payment-renewal');
        // No payment recorded yet for the invoice's PaymentIntent (handlePaidSubscriptionPaymentWithCart's guard).
        jest.spyOn(DefaultPaymentService.prototype, 'findPaymentsByInterfaceId').mockResolvedValue([]);
        jest
          .spyOn(StripeSubscriptionService.prototype as any, 'handleSubscriptionPaymentAddToOrder')
          .mockResolvedValue(undefined);
        const original = recordedOn(mockGetPaymentResult, 'acct_1Connected');

        await (service as any)[method](renewalInvoice, {}, original, updateData, CONNECTED_TARGET);
        await (service as any)[method](renewalInvoice, {}, original, updateData, {});

        expect(createRenewal.mock.calls.map(([props]) => props.account)).toEqual(['acct_1Connected', undefined]);
        // The renewal Payment records the cart the invoice metadata names (createCtPayment writes the cart it is given).
        expect(getCart.mock.calls).toEqual([[{ id: 'cart-1' }], [{ id: 'cart-1' }]]);
        expect(createRenewal.mock.calls.map(([props]) => props.cart.id)).toEqual(['cart-1', 'cart-1']);
      },
    );

    test('create-order mode: the renewal Payment, its order and the repointed metadata are on the event account', async () => {
      // A renewal cart carries no shipping method or discount code (SB3-292: the check refuses one that does).
      const renewalCart = {
        ...mockGetCartResult(),
        id: 'cart-renewal',
        paymentInfo: { payments: [] },
        shippingInfo: undefined,
        discountCodes: [],
        cartState: 'Frozen',
      };
      // SB3-292: the renewal is rebuilt as the line Stripe billed (the price identity), frozen and verified.
      const subscription = {
        id: 'sub_1',
        items: {
          data: [
            {
              id: 'si_1',
              price: {
                id: 'price_1',
                unit_amount: 1000,
                metadata: { ct_variant_sku: renewalCart.lineItems[0].variant.sku },
              },
            },
          ],
        },
      };
      jest.spyOn(CartClient, 'freezeCart').mockResolvedValue(renewalCart as never);
      jest.spyOn(DefaultPaymentService.prototype, 'findPaymentsByInterfaceId').mockResolvedValue([]);
      jest.spyOn(paymentSDK.ctOrderService, 'getOrderByPaymentId').mockResolvedValue({ id: 'order-1' } as never);
      jest.spyOn(CustomerClient, 'getCustomerById').mockResolvedValue(mockCtCustomerData);
      const fromOrder = jest
        .spyOn(StripeSubscriptionService.prototype as any, 'createCartFromOrder')
        .mockResolvedValue(renewalCart);
      jest.spyOn(StripePaymentService.prototype, 'updateCartAddress').mockResolvedValue(renewalCart as never);
      const createPayment = jest
        .spyOn(DefaultPaymentService.prototype, 'createPayment')
        .mockResolvedValue({ ...mockGetPaymentResult, id: 'payment-renewal' });
      jest.spyOn(DefaultCartService.prototype, 'addPayment').mockResolvedValue(renewalCart as never);
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(renewalCart as never);
      const createOrder = jest.spyOn(StripePaymentService.prototype, 'createOrder').mockResolvedValue(undefined);
      setClient.paymentIntents.update.mockResolvedValue({} as never);
      setClient.subscriptions.update.mockResolvedValue({} as never);

      const created = await (service as any).handleSubscriptionPaymentCreateNewOrder(
        subscription,
        renewalInvoice,
        updateData,
        'Paid',
        CONNECTED_TARGET,
      );

      expect(created).toBe('payment-renewal');
      expect(fromOrder).toHaveBeenCalledWith(
        { id: 'order-1' },
        mockCtCustomerData,
        subscription,
        expect.objectContaining({ sku: renewalCart.lineItems[0].variant.sku, quantity: 1 }),
        CONNECTED_TARGET,
      );
      expect(createOrder).toHaveBeenCalledWith(expect.objectContaining({ target: CONNECTED_TARGET }));
      expect(setClient.paymentIntents.update).toHaveBeenCalledWith(
        'pi_2',
        expect.anything(),
        expect.objectContaining({ stripeAccount: 'acct_1Connected' }),
      );
      expect(setClient.subscriptions.update).toHaveBeenCalledWith(
        'sub_1',
        { metadata: expect.objectContaining({ ct_payment_id: 'payment-renewal' }) },
        {
          idempotencyKey: expect.stringMatching(/^subscription-metadata-sub_1-[0-9a-f]{32}-acct_1Connected$/),
          stripeAccount: 'acct_1Connected',
        },
      );

      // The next event of this subscription reads the renewal Payment the metadata now names: it passes the check.
      const recorded = (createPayment.mock.calls[0][0] as any).transactions[0].custom.fields
        .stripeConnector_stripeAccountId;
      const renewal = recordedOn(mockGetPaymentResult, recorded);
      expect(
        eventMayWriteToPayment({ id: 'evt_3', type: 'invoice.paid' }, CONNECTED_TARGET, renewal, {
          paymentId: 'payment-renewal',
          storeKey: null,
        }),
      ).toBe(true);
    });

    test('the renewal price update runs on the event account', async () => {
      const cart = mockGetSubscriptionCartWithVariant(1);
      const subscription = {
        id: 'sub_1',
        items: { data: [{ id: 'si_1', price: { id: 'price_old', unit_amount: 999, currency: 'usd' } }] },
      };
      jest.spyOn(CartClient, 'updateCartById').mockResolvedValue(cart);
      jest.spyOn(CartClient, 'getCartExpanded').mockResolvedValue(cart);
      const priceId = jest.spyOn(service, 'getCreateSubscriptionPriceId').mockResolvedValue('price_new');
      setClient.subscriptions.update.mockResolvedValue({} as never);

      await (service as any).updateSubscriptionPriceIfNeeded(cart, subscription, CONNECTED_TARGET);

      expect(priceId).toHaveBeenCalledWith(cart, expect.anything(), CONNECTED_TARGET);
      expect(setClient.subscriptions.update).toHaveBeenCalledWith('sub_1', expect.anything(), {
        idempotencyKey: expect.stringMatching(/^subscription-price-sub_1-price_old-[0-9a-f]{32}-acct_1Connected$/),
        stripeAccount: 'acct_1Connected',
      });
    });
  });

  describe('the ADR-027 hold of a blocked first cycle', () => {
    const hold = (target: StripeTarget) =>
      (service as any).holdBlockedFirstCycle({
        invoice: { id: 'in_1', billing_reason: 'subscription_create' },
        subscription: { id: 'sub_1' },
        paymentId: 'payment-1',
        cartId: 'cart-1',
        reason: 'cart-drift',
        target,
      });

    beforeEach(() => {
      getPayment.mockResolvedValue(mockGetPaymentResult);
      jest.spyOn(PaymentClient, 'setPaymentStatusInterface').mockResolvedValue(undefined as never);
    });

    test("on a connected account: the set's client, a key ending with the account", async () => {
      setClient.subscriptions.update.mockResolvedValue({} as never);

      await hold(CONNECTED_TARGET);

      expect(setClient.subscriptions.update).toHaveBeenCalledWith('sub_1', expect.anything(), {
        idempotencyKey: 'hold-cart-1-in_1-cart-drift-acct_1Connected',
        stripeAccount: 'acct_1Connected',
      });
    });

    test('on the default account: the key of before', async () => {
      (Stripe.prototype.subscriptions.update as jest.Mock).mockResolvedValue({} as never);

      await hold({});

      expect(Stripe.prototype.subscriptions.update).toHaveBeenCalledWith('sub_1', expect.anything(), {
        idempotencyKey: 'hold-cart-1-in_1-cart-drift',
      });
    });
  });

  describe('price sync (invoice.upcoming) on the event account', () => {
    test('every Stripe call on the event target, keys ending with the account', async () => {
      const subscription = {
        id: 'sub_1',
        items: {
          data: [
            {
              id: 'si_1',
              quantity: 1,
              price: {
                id: 'price_old',
                product: 'prod_1',
                unit_amount: 1000,
                nickname: 'Monthly',
                recurring: { interval: 'month', interval_count: 1 },
              },
            },
          ],
        },
      };
      setClient.subscriptions.retrieve.mockResolvedValue(subscription as never);
      setClient.products.retrieve.mockResolvedValue({
        id: 'prod_1',
        metadata: { ct_product_id: 'ct-prod-1' },
      } as never);
      jest
        .spyOn(PriceClient, 'getProductMasterPrice')
        .mockResolvedValue({ centAmount: 1500, currencyCode: 'USD', fractionDigits: 2, priceId: 'ct-price-2' });
      setClient.prices.search.mockResolvedValue({ data: [] } as never);
      setClient.products.search.mockResolvedValue({ data: [{ id: 'prod_1' }] } as never);
      setClient.prices.create.mockResolvedValue({ id: 'price_new' } as never);
      setClient.subscriptions.update.mockResolvedValue({} as never);
      const header = { stripeAccount: 'acct_1Connected' };

      await service.processSubscriptionEventUpcoming(
        event('invoice.upcoming', { parent: { subscription_details: { subscription: 'sub_1' } } }),
        CONNECTED_TARGET,
      );

      expect(setClient.subscriptions.retrieve).toHaveBeenCalledWith('sub_1', header);
      expect(setClient.products.retrieve).toHaveBeenCalledWith('prod_1', header);
      expect(setClient.prices.search).toHaveBeenCalledWith(expect.anything(), header);
      expect(setClient.products.search).toHaveBeenCalledWith(expect.anything(), header);
      expect(setClient.prices.create).toHaveBeenCalledWith(expect.anything(), {
        idempotencyKey: expect.stringMatching(/^price-sync-price-ct-prod-1-[0-9a-f]{32}-acct_1Connected$/),
        ...header,
      });
      expect(setClient.subscriptions.update).toHaveBeenCalledWith('sub_1', expect.anything(), {
        idempotencyKey: expect.stringMatching(/^subscription-price-sub_1-price_old-[0-9a-f]{32}-acct_1Connected$/),
        ...header,
      });
      expect(Stripe.prototype.subscriptions.retrieve).not.toHaveBeenCalled();
    });

    function event(type: string, object: unknown) {
      return { id: 'evt_1', type, data: { object } } as unknown as Stripe.Event;
    }
  });

  describe('the management API walks the accounts of the customer', () => {
    const MAP_FIELD = 'stripeConnector_stripeCustomerIdsByAccount';
    const customer = (map: Record<string, string>) => ({
      ...mockCtCustomerData,
      custom: {
        type: { typeId: 'type', id: 'mock-type-id' },
        fields: { stripeConnector_stripeCustomerId: 'cus_Default', [MAP_FIELD]: JSON.stringify(map) },
      },
    });
    const listOf = (...ids: string[]) => ({ data: ids.map((id) => ({ id, status: 'active' })) });
    const ownedHere = { id: 'cus_1Connected', metadata: { ct_customer_id: mockCtCustomerId } };
    const defaultClient = () => Stripe.prototype as unknown as FakeStripeClient;

    beforeEach(() => {
      jest
        .spyOn(CustomerClient, 'getCustomerById')
        .mockResolvedValue(customer({ acct_1Connected: 'cus_1Connected', acct_1Gone: 'cus_Gone' }) as never);
      setClient.customers.retrieve.mockResolvedValue(ownedHere as never);
      setClient.subscriptions.list.mockResolvedValue(listOf('sub_conn') as never);
      // SB3-250 (FU-SB3-208-1): the default account's saved customer is checked too; here it is this customer.
      defaultClient().customers.retrieve.mockResolvedValue({
        id: 'cus_Default',
        metadata: { ct_customer_id: mockCtCustomerId },
      } as never);
      defaultClient().subscriptions.list.mockResolvedValue(listOf('sub_def') as never);
    });

    test('the storeKey account first, then the configured map accounts, then the default field', async () => {
      const subscriptions = await service.getCustomerSubscriptions(mockCtCustomerId, 'store-de');

      expect(subscriptions.map(({ id }) => id)).toEqual(['sub_conn', 'sub_def']);
      expect(setClient.customers.retrieve).toHaveBeenCalledWith('cus_1Connected', { stripeAccount: 'acct_1Connected' });
      expect(setClient.subscriptions.list).toHaveBeenCalledWith(
        { customer: 'cus_1Connected', expand: ['data.latest_invoice', 'data.default_payment_method'] },
        { stripeAccount: 'acct_1Connected' },
      );
      expect(defaultClient().subscriptions.list).toHaveBeenCalledWith({
        customer: 'cus_Default',
        expand: ['data.latest_invoice', 'data.default_payment_method'],
      });
      expect(defaultClient().customers.retrieve).toHaveBeenCalledWith('cus_Default');
      expect(linesTagged('[STRIPE_ACCOUNT_IGNORED]', 'warn')).toEqual([
        [expect.any(String), { account: 'acct_1Gone' }],
      ]);
    });

    test('a storeKey whose account the customer has no entry for: the walk goes on to the map and the default', async () => {
      const subscriptions = await service.getCustomerSubscriptions(mockCtCustomerId, 'store-fr');

      expect(subscriptions.map(({ id }) => id)).toEqual(['sub_conn', 'sub_def']);
    });

    test('cancel, update and patch act where the subscription was found, with keys ending with the account', async () => {
      setClient.subscriptions.cancel.mockResolvedValue({ id: 'sub_conn', status: 'canceled' } as never);
      setClient.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_conn',
        items: { data: [{ id: 'si_1', quantity: 1, price: { id: 'price_old', unit_amount: 1000 } }] },
      } as never);
      setClient.subscriptions.update.mockResolvedValue({ id: 'sub_conn' } as never);
      jest.spyOn(PriceClient, 'getProductById').mockResolvedValue({
        id: 'prod-1',
        masterData: { current: { masterVariant: { id: 1, attributes: [] } } },
      } as never);
      jest
        .spyOn(PriceClient, 'getPriceFromProduct')
        .mockReturnValue({ centAmount: 1500, currencyCode: 'USD', fractionDigits: 2 });
      jest.spyOn(CartClient, 'createCartWithProduct').mockResolvedValue(mockGetSubscriptionCartWithVariant(1));
      const priceId = jest.spyOn(service, 'getCreateSubscriptionPriceId').mockResolvedValue('price_new');
      const header = { stripeAccount: 'acct_1Connected' };

      await service.cancelSubscription({
        customerId: mockCtCustomerId,
        subscriptionId: 'sub_conn',
        storeKey: 'store-de',
      });
      await service.updateSubscription({
        customerId: mockCtCustomerId,
        subscriptionId: 'sub_conn',
        newSubscriptionVariantId: 'prod-1',
        newSubscriptionPriceId: 'ct-price-1',
        newSubscriptionVariantPosition: 1,
      });
      await service.patchSubscription({
        customerId: mockCtCustomerId,
        subscriptionId: 'sub_conn',
        params: { metadata: { a: 'b' } },
      });
      await service.patchSubscription({
        customerId: mockCtCustomerId,
        subscriptionId: 'sub_conn',
        params: { metadata: { a: 'c' } },
        options: { idempotencyKey: 'caller-key' },
      });

      expect(setClient.subscriptions.cancel).toHaveBeenCalledWith('sub_conn', expect.anything(), {
        idempotencyKey: 'subscription-cancel-sub_conn-acct_1Connected',
        ...header,
      });
      expect(setClient.subscriptions.retrieve).toHaveBeenCalledWith('sub_conn', header);
      expect(priceId).toHaveBeenCalledWith(expect.anything(), expect.anything(), CONNECTED_TARGET);
      expect(setClient.subscriptions.update.mock.calls.map(([, , options]) => options)).toEqual([
        {
          idempotencyKey: expect.stringMatching(
            /^subscription-update-sub_conn-price_old-[0-9a-f]{32}-acct_1Connected$/,
          ),
          ...header,
        },
        // A patch with no caller key gets a fresh random key (a derived one could replay a reversed change).
        { idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/), ...header },
        { idempotencyKey: 'caller-key', ...header },
      ]);
      expect(defaultClient().subscriptions.cancel).not.toHaveBeenCalled();
      expect(defaultClient().subscriptions.update).not.toHaveBeenCalled();
    });

    test.each([
      ['names another customer', { id: 'cus_1Connected', metadata: { ct_customer_id: 'someone-else' } }],
      ['carries no customer metadata', { id: 'cus_1Connected', metadata: {} }],
      ['is deleted', { id: 'cus_1Connected', deleted: true }],
    ])(
      'a map entry whose Stripe customer %s: skipped, logged with ids only, its subscriptions not listed',
      async (_, found) => {
        setClient.customers.retrieve.mockResolvedValue(found as never);

        const subscriptions = await service.getCustomerSubscriptions(mockCtCustomerId);

        expect(subscriptions.map(({ id }) => id)).toEqual(['sub_def']);
        expect(setClient.subscriptions.list).not.toHaveBeenCalled();
        expect(linesTagged('[STRIPE_CUSTOMER_MAP_INVALID]', 'warn')).toEqual([
          [expect.any(String), { ctCustomerId: mockCtCustomerId, account: 'acct_1Connected' }],
        ]);
      },
    );

    test('a map customer that does not exist in its account (resource_missing) is skipped the same way', async () => {
      setClient.customers.retrieve.mockRejectedValue(
        Object.assign(new Error('No such customer'), { code: 'resource_missing' }),
      );

      await expect(service.getCustomerSubscriptions(mockCtCustomerId)).resolves.toHaveLength(1);
      expect(linesTagged('[STRIPE_CUSTOMER_MAP_INVALID]', 'warn')).toHaveLength(1);
    });

    test('cancelling a subscription only a skipped account holds: the usual 400 message, naming no account', async () => {
      setClient.customers.retrieve.mockResolvedValue({
        id: 'cus_1Connected',
        metadata: { ct_customer_id: 'x' },
      } as never);

      const failure = service.cancelSubscription({ customerId: mockCtCustomerId, subscriptionId: 'sub_conn' });

      await expect(failure).rejects.toThrow(`Subscription sub_conn does not belong to customer ${mockCtCustomerId}`);
      await expect(failure).rejects.not.toThrow(/acct_/);
      expect(setClient.subscriptions.cancel).not.toHaveBeenCalled();
    });

    test.each([
      ['a 500', Object.assign(new Error('Server error on acct_1Connected'), { statusCode: 500 })],
      ['a permission error', Object.assign(new Error('Not permitted on acct_1Connected'), { statusCode: 403 })],
    ])('a verification that fails with %s fails the walk; the account is not dropped without an error', async (_, error) => {
      setClient.customers.retrieve.mockRejectedValue(error);

      await expect(service.getCustomerSubscriptions(mockCtCustomerId)).rejects.toThrow(
        new Error(`Failed to retrieve subscriptions for customer ${mockCtCustomerId}`),
      );

      expect(linesTagged('[STRIPE_CUSTOMER_MAP_INVALID]', 'warn')).toEqual([]);
      expect(Logger.log.error).toHaveBeenCalledWith(
        `Failed to retrieve subscriptions for customer ${mockCtCustomerId}`,
        {
          account: 'acct_1Connected',
          error: expect.any(Object),
        },
      );
    });

    test('a list failure on a non-default account: no Stripe text in the message', async () => {
      setClient.subscriptions.list.mockRejectedValue(new Error('No such customer on acct_1Connected'));

      const failure = service.getCustomerSubscriptions(mockCtCustomerId);

      await expect(failure).rejects.toThrow(
        new Error(`Failed to retrieve subscriptions for customer ${mockCtCustomerId}`),
      );
    });

    test('a list failure on the default account: the message and the log of before', async () => {
      defaultClient().subscriptions.list.mockRejectedValue(new Error('boom'));

      await expect(service.getCustomerSubscriptions(mockCtCustomerId)).rejects.toThrow(
        new Error(`Failed to retrieve subscriptions for customer ${mockCtCustomerId}: Error: boom`),
      );
      expect(Logger.log.error).toHaveBeenCalledWith(
        `Failed to retrieve subscriptions for customer ${mockCtCustomerId}`,
        {
          errorMessage: 'boom',
        },
      );
    });

    test('with the switch off: only the default account, its arguments and log of before, its saved customer verified (SB3-250)', async () => {
      configure(false);

      const subscriptions = await service.getCustomerSubscriptions(mockCtCustomerId, 'store-de');

      expect(subscriptions.map(({ id }) => id)).toEqual(['sub_def']);
      expect(defaultClient().customers.retrieve).toHaveBeenCalledTimes(1);
      expect(defaultClient().customers.retrieve).toHaveBeenCalledWith('cus_Default');
      expect(defaultClient().subscriptions.list.mock.calls).toEqual([
        [{ customer: 'cus_Default', expand: ['data.latest_invoice', 'data.default_payment_method'] }],
      ]);
      expect(setClient.customers.retrieve).not.toHaveBeenCalled();
      expect(setClient.subscriptions.list).not.toHaveBeenCalled();
      expect(loadConfiguration).not.toHaveBeenCalled();
      expect(Logger.log.info).toHaveBeenCalledWith(`Retrieved 1 subscriptions for customer ${mockCtCustomerId}`);
    });

    // SB3-250 (closes FU-SB3-208-1): the shopper can write the default account's single field too. A victim's cus_
    // written there must not let list, cancel, update or patch act on the victim's subscriptions, in either mode.
    describe.each([
      ['the switch off', false],
      ['the switch on', true],
    ])("the default field names another customer's Stripe customer, with %s", (_, multiAccount) => {
      beforeEach(() => {
        configure(multiAccount as boolean);
        jest.spyOn(CustomerClient, 'getCustomerById').mockResolvedValue(customer({}) as never);
        defaultClient().customers.retrieve.mockResolvedValue({
          id: 'cus_Default',
          metadata: { ct_customer_id: 'victim-ct-customer-id' },
        } as never);
        defaultClient().subscriptions.list.mockResolvedValue(listOf('sub_victim') as never);
      });

      test("list returns none of the victim's subscriptions, and never lists them", async () => {
        const subscriptions = await service.getCustomerSubscriptions(mockCtCustomerId);

        expect(subscriptions).toEqual([]);
        expect(defaultClient().subscriptions.list).not.toHaveBeenCalled();
        expect(linesTagged('[STRIPE_CUSTOMER_MAP_INVALID]', 'warn')).toEqual([
          [expect.stringContaining('default account'), { ctCustomerId: mockCtCustomerId, account: null }],
        ]);
      });

      test.each([
        ['cancel', () => service.cancelSubscription({ customerId: mockCtCustomerId, subscriptionId: 'sub_victim' })],
        [
          'update',
          () =>
            service.updateSubscription({
              customerId: mockCtCustomerId,
              subscriptionId: 'sub_victim',
              newSubscriptionVariantId: 'prod-1',
              newSubscriptionPriceId: 'ct-price-1',
              newSubscriptionVariantPosition: 1,
            }),
        ],
        [
          'patch',
          () =>
            service.patchSubscription({
              customerId: mockCtCustomerId,
              subscriptionId: 'sub_victim',
              params: { metadata: {} },
            }),
        ],
      ])("%s of the victim's subscription is refused, nothing changed in Stripe", async (_name, change) => {
        await expect(change()).rejects.toThrow(
          `Subscription sub_victim does not belong to customer ${mockCtCustomerId}`,
        );
        expect(defaultClient().subscriptions.cancel).not.toHaveBeenCalled();
        expect(defaultClient().subscriptions.update).not.toHaveBeenCalled();
      });

      // PR #437 review round 2 (ADR-008 addendum, Decision 1): the management API decides with the customer service's
      // one ownership predicate, the one the purchase and order-time checks use, not a copy of its own.
      test('the saved customer is judged by the shared predicate, stripeCustomerOwnership', async () => {
        const ownership = jest.spyOn(StripeCustomerService.prototype, 'stripeCustomerOwnership');

        await service.getCustomerSubscriptions(mockCtCustomerId);

        expect(ownership).toHaveBeenCalledWith('cus_Default', mockCtCustomerId, expect.anything());
        expect(ownership.mock.calls.find(([id]) => id === 'cus_Default')?.[2]?.account).toBeUndefined();
        await expect(
          ownership.mock.results[ownership.mock.calls.findIndex(([id]) => id === 'cus_Default')].value,
        ).resolves.toBe('not-this-customer');
      });

      test("the shared predicate's answer is the one that decides: 'valid' lets the account be listed", async () => {
        jest.spyOn(StripeCustomerService.prototype, 'stripeCustomerOwnership').mockResolvedValue('valid');

        const subscriptions = await service.getCustomerSubscriptions(mockCtCustomerId);

        expect(subscriptions.map(({ id }) => id)).toContain('sub_victim');
        expect(linesTagged('[STRIPE_CUSTOMER_MAP_INVALID]', 'warn')).toEqual([]);
      });
    });

    test('a map entry is judged by the shared predicate in its own account; a non-answer from it fails the walk', async () => {
      const ownership = jest.spyOn(StripeCustomerService.prototype, 'stripeCustomerOwnership');

      await service.getCustomerSubscriptions(mockCtCustomerId);

      expect(ownership).toHaveBeenCalledWith(
        'cus_1Connected',
        mockCtCustomerId,
        expect.objectContaining({ account: 'acct_1Connected' }),
      );

      ownership.mockRejectedValueOnce(Object.assign(new Error('Server error'), { statusCode: 500 }));
      await expect(service.getCustomerSubscriptions(mockCtCustomerId)).rejects.toThrow(
        new Error(`Failed to retrieve subscriptions for customer ${mockCtCustomerId}`),
      );
      expect(linesTagged('[STRIPE_CUSTOMER_MAP_INVALID]', 'warn')).toEqual([]);
    });

    describe('cancel, update and patch', () => {
      const failing = Object.assign(new Error('No such subscription on acct_1Connected; key sk_live_...abcd'), {
        raw: { message: 'No such subscription on acct_1Connected', type: 'invalid_request_error' },
      });
      const changes: [string, (subscriptionId: string) => Promise<unknown>, string][] = [
        [
          'cancel',
          (subscriptionId) => service.cancelSubscription({ customerId: mockCtCustomerId, subscriptionId }),
          'Failed to cancel subscription',
        ],
        [
          'update',
          (subscriptionId) =>
            service.updateSubscription({
              customerId: mockCtCustomerId,
              subscriptionId,
              newSubscriptionVariantId: 'prod-1',
              newSubscriptionPriceId: 'ct-price-1',
              newSubscriptionVariantPosition: 1,
            }),
          'Failed to update subscription',
        ],
        [
          'patch',
          (subscriptionId) =>
            service.patchSubscription({ customerId: mockCtCustomerId, subscriptionId, params: { metadata: {} } }),
          'Failed to update subscription',
        ],
      ];
      const arrangeFailure = (client: FakeStripeClient) => {
        client.subscriptions.cancel.mockRejectedValue(failing);
        client.subscriptions.retrieve.mockRejectedValue(failing);
        client.subscriptions.update.mockRejectedValue(failing);
      };

      test.each(changes)('%s logs the list line it logged before, in both modes', async (_, change) => {
        for (const on of [false, true]) {
          configure(on);
          (Logger.log.info as jest.Mock).mockClear();
          defaultClient().subscriptions.cancel.mockResolvedValue({ id: 'sub_def', status: 'canceled' } as never);
          defaultClient().subscriptions.update.mockResolvedValue({ id: 'sub_def' } as never);
          defaultClient().subscriptions.retrieve.mockRejectedValue(new Error('stop the update after the walk'));

          await change('sub_def').catch(() => undefined);

          const expected = on ? 2 : 1;
          expect(Logger.log.info).toHaveBeenCalledWith(
            `Retrieved ${expected} subscriptions for customer ${mockCtCustomerId}`,
          );
        }
      });

      test.each(changes)(
        '%s on a non-default account: a message naming no account and no Stripe text; the details in the log',
        async (_, change, message) => {
          arrangeFailure(setClient);

          const failure = change('sub_conn');

          await expect(failure).rejects.toThrow(new Error(`${message} sub_conn`));
          await expect(failure).rejects.not.toThrow(/acct_|sk_|No such/);
          expect(Logger.log.error).toHaveBeenCalledWith(
            `${message} sub_conn`,
            expect.objectContaining({ account: 'acct_1Connected', error: expect.anything() }),
          );
          expect(JSON.stringify((Logger.log.error as jest.Mock).mock.calls)).not.toContain('errorMessage');
        },
      );

      test.each(changes)(
        '%s on the default account: the Stripe error and the log line of before',
        async (_, change, message) => {
          arrangeFailure(defaultClient());

          const failure = change('sub_def');

          await expect(failure).rejects.toThrow('No such subscription on acct_1Connected');
          expect(Logger.log.error).toHaveBeenCalledWith(
            `${message} sub_def`,
            expect.objectContaining({ errorMessage: failing.message }),
          );
          expect(JSON.stringify((Logger.log.error as jest.Mock).mock.calls)).not.toContain('"account"');
        },
      );
    });
  });

  test('the fixtures name two accounts of one set, so a target is never confused with another', () => {
    expect(CONNECTED_TARGET.set).toBe(EU_SET);
    expect(OTHER_CONNECTED_TARGET.set).toBe(EU_SET);
    expect(CONNECTED_TARGET.account).not.toBe(OTHER_CONNECTED_TARGET.account);
  });
});
