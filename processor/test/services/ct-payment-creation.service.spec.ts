import Stripe from 'stripe';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { DefaultCartService } from '@commercetools/connect-payments-sdk/dist/commercetools/services/ct-cart.service';
import { DefaultPaymentService } from '@commercetools/connect-payments-sdk/dist/commercetools/services/ct-payment.service';
import { Cart } from '@commercetools/connect-payments-sdk';
import { paymentSDK } from '../../src/payment-sdk';
import { mockGetCartResult, mockGetCartWithStoreKey } from '../utils/mock-cart-data';
import * as StripeClient from '../../src/clients/stripe.client';
import { transactionStripeAccountCustomType } from '../../src/custom-types/custom-types';
import { CONNECTED_TARGET, fakeStripeClient, FakeStripeClient, OWN_TARGET } from '../utils/mock-credentials-data';
import { mockCtCustomerId } from '../utils/mock-customer-data';
import { CtPaymentCreationService } from '../../src/services/ct-payment-creation.service';
import { StripePaymentServiceOptions } from '../../src/services/types/stripe-payment.type';
import {
  mockGetPaymentAmount,
  mockGetPaymentResult,
  mockStripeCreatePaymentResult,
} from '../utils/mock-payment-results';
import * as Logger from '../../src/libs/logger/index';
import * as ConfigModule from '../../src/config/config';
import { mockInvoice, mockInvoiceId } from '../utils/mock-subscription-data';
import { subscriptionResponseMock } from '../utils/mock-subscription-response';

jest.mock('stripe', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => {}),
}));
jest.mock('../../src/libs/logger');

describe('ct-payment-creation.service', () => {
  const opts: StripePaymentServiceOptions = {
    ctCartService: paymentSDK.ctCartService,
    ctPaymentService: paymentSDK.ctPaymentService,
    ctOrderService: paymentSDK.ctOrderService,
  };
  const paymentCreationService = new CtPaymentCreationService(opts);

  beforeEach(() => {
    jest.setTimeout(10000);
    jest.resetAllMocks();
    Stripe.prototype.paymentIntents = {
      update: jest.fn(),
    } as unknown as Stripe.PaymentIntentsResource;
    Stripe.prototype.subscriptions = {
      update: jest.fn(),
    } as unknown as Stripe.SubscriptionsResource;
    Stripe.prototype.invoices = {
      retrieve: jest.fn(),
    } as unknown as Stripe.InvoicesResource;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('method createCtPayment', () => {
    test('should create ct payment successfully', async () => {
      const getPaymentAmountMock = jest
        .spyOn(DefaultPaymentService.prototype, 'createPayment')
        .mockResolvedValue(mockGetPaymentResult);

      const result = await paymentCreationService.createCtPayment({
        cart: mockGetCartResult(),
        amountPlanned: mockGetPaymentAmount,
        interactionId: mockStripeCreatePaymentResult.id,
      });

      expect(result).toStrictEqual(mockGetPaymentResult.id);
      expect(result).toBeDefined();
      expect(getPaymentAmountMock).toHaveBeenCalled();
    });

    test('should create ct payment without customer ID successfully', async () => {
      const mockCart: Cart = { ...mockGetCartResult(), customerId: undefined };
      const getPaymentAmountMock = jest
        .spyOn(DefaultPaymentService.prototype, 'createPayment')
        .mockResolvedValue(mockGetPaymentResult);

      const result = await paymentCreationService.createCtPayment({
        cart: mockCart,
        amountPlanned: mockGetPaymentAmount,
        interactionId: mockStripeCreatePaymentResult.id,
      });

      expect(result).toStrictEqual(mockGetPaymentResult.id);
      expect(result).toBeDefined();
      expect(getPaymentAmountMock).toHaveBeenCalled();
    });

    test('should create ct payment with anonymous ID successfully', async () => {
      const mockCart: Cart = { ...mockGetCartResult(), customerId: undefined, anonymousId: 'test-anonymous-id' };
      const getPaymentAmountMock = jest
        .spyOn(DefaultPaymentService.prototype, 'createPayment')
        .mockResolvedValue(mockGetPaymentResult);

      const result = await paymentCreationService.createCtPayment({
        cart: mockCart,
        amountPlanned: mockGetPaymentAmount,
        interactionId: mockStripeCreatePaymentResult.id,
      });

      expect(result).toStrictEqual(mockGetPaymentResult.id);
      expect(result).toBeDefined();
      expect(getPaymentAmountMock).toHaveBeenCalled();
    });

    test('should create ct payment for subscription successfully', async () => {
      const getPaymentAmountMock = jest
        .spyOn(DefaultPaymentService.prototype, 'createPayment')
        .mockResolvedValue(mockGetPaymentResult);

      const result = await paymentCreationService.createCtPayment({
        cart: mockGetCartResult(),
        amountPlanned: mockGetPaymentAmount,
        interactionId: mockStripeCreatePaymentResult.id,
      });

      expect(result).toStrictEqual(mockGetPaymentResult.id);
      expect(result).toBeDefined();

      expect(getPaymentAmountMock).toHaveBeenCalled();
    });
  });

  describe('method addCtPayment', () => {
    test('should add ct payment successfully', async () => {
      const addPaymentAmountMock = jest
        .spyOn(DefaultCartService.prototype, 'addPayment')
        .mockResolvedValue(mockGetCartResult());

      await paymentCreationService.addCtPayment(mockGetCartResult(), mockGetPaymentResult.id);
      expect(addPaymentAmountMock).toHaveBeenCalled();
    });
  });

  describe('method handleCtPaymentCreation', () => {
    test('should create and add ct payment successfully', async () => {
      const ctPaymentIdMock = jest
        .spyOn(CtPaymentCreationService.prototype, 'createCtPayment')
        .mockResolvedValue(mockGetPaymentResult.id);
      const addCtPaymentMock = jest.spyOn(CtPaymentCreationService.prototype, 'addCtPayment').mockResolvedValue();
      const updatePaymentMetadataMock = jest
        .spyOn(CtPaymentCreationService.prototype, 'updatePaymentMetadata')
        .mockResolvedValue();

      await paymentCreationService.handleCtPaymentCreation({
        cart: mockGetCartResult(),
        amountPlanned: mockGetPaymentAmount,
        interactionId: mockStripeCreatePaymentResult.id,
      });
      expect(ctPaymentIdMock).toHaveBeenCalled();
      expect(addCtPaymentMock).toHaveBeenCalled();
      expect(updatePaymentMetadataMock).toHaveBeenCalled();
    });

    test('should create and add ct payment successfully', async () => {
      const ctPaymentIdMock = jest
        .spyOn(CtPaymentCreationService.prototype, 'createCtPayment')
        .mockResolvedValue(mockGetPaymentResult.id);
      const addCtPaymentMock = jest.spyOn(CtPaymentCreationService.prototype, 'addCtPayment').mockResolvedValue();
      const updatePaymentMetadataMock = jest
        .spyOn(CtPaymentCreationService.prototype, 'updatePaymentMetadata')
        .mockResolvedValue();

      await paymentCreationService.handleCtPaymentCreation({
        cart: mockGetCartResult(),
        amountPlanned: mockGetPaymentAmount,
        interactionId: mockInvoiceId,
      });
      expect(ctPaymentIdMock).toHaveBeenCalled();
      expect(addCtPaymentMock).toHaveBeenCalled();
      expect(updatePaymentMetadataMock).toHaveBeenCalled();
    });
  });

  describe('method updatePaymentMetadata', () => {
    test('should update metadata for payment intent successfully', async () => {
      const stripeUpdatePaymentIntentMock = jest
        .spyOn(Stripe.prototype.paymentIntents, 'update')
        .mockResolvedValue(mockStripeCreatePaymentResult);

      await paymentCreationService.updatePaymentMetadata({
        cart: mockGetCartResult(),
        ctPaymentId: mockGetPaymentResult.id,
        paymentIntentId: mockStripeCreatePaymentResult.id,
      });
      expect(Logger.log.info).toHaveBeenCalled();
      expect(stripeUpdatePaymentIntentMock).toHaveBeenCalled();
    });

    test('should update metadata for payment intent and subscription successfully', async () => {
      const stripeUpdatePaymentIntentMock = jest
        .spyOn(Stripe.prototype.paymentIntents, 'update')
        .mockResolvedValue(mockStripeCreatePaymentResult);
      const stripeUpdateSubscriptionMock = jest
        .spyOn(Stripe.prototype.subscriptions, 'update')
        .mockResolvedValue(subscriptionResponseMock);

      await paymentCreationService.updatePaymentMetadata({
        cart: mockGetCartResult(),
        ctPaymentId: mockGetPaymentResult.id,
        paymentIntentId: mockStripeCreatePaymentResult.id,
        subscriptionId: subscriptionResponseMock.id,
      });
      expect(Logger.log.info).toHaveBeenCalled();
      expect(stripeUpdatePaymentIntentMock).toHaveBeenCalled();
      expect(stripeUpdateSubscriptionMock).toHaveBeenCalled();
    });

    test('both writes key on the object and the value written: same input same key, another payment another key', async () => {
      const updatePaymentIntent = jest
        .spyOn(Stripe.prototype.paymentIntents, 'update')
        .mockResolvedValue(mockStripeCreatePaymentResult);
      const updateSubscription = jest
        .spyOn(Stripe.prototype.subscriptions, 'update')
        .mockResolvedValue(subscriptionResponseMock);
      jest.spyOn(ConfigModule, 'getConfig').mockReturnValue({
        projectKey: 'test-project',
      } as ReturnType<typeof ConfigModule.getConfig>);
      const cart = mockGetCartResult();
      const keyOf = (mock: { mock: { calls: unknown[][] } }, call: number) =>
        (mock.mock.calls[call][2] as { idempotencyKey: string }).idempotencyKey;

      for (const ctPaymentId of ['ct-payment-1', 'ct-payment-1', 'ct-payment-2']) {
        await paymentCreationService.updatePaymentMetadata({
          cart,
          ctPaymentId,
          paymentIntentId: 'pi_1',
          subscriptionId: 'sub_1',
        });
      }

      expect(keyOf(updatePaymentIntent, 0)).toMatch(/^payment-intent-metadata-pi_1-[0-9a-f]{32}$/);
      expect(keyOf(updateSubscription, 0)).toMatch(/^subscription-metadata-sub_1-[0-9a-f]{32}$/);
      expect(keyOf(updatePaymentIntent, 1)).toBe(keyOf(updatePaymentIntent, 0));
      expect(keyOf(updateSubscription, 1)).toBe(keyOf(updateSubscription, 0));
      expect(keyOf(updatePaymentIntent, 2)).not.toBe(keyOf(updatePaymentIntent, 0));
      expect(keyOf(updateSubscription, 2)).not.toBe(keyOf(updateSubscription, 0));
    });

    test('should not update and log warning', async () => {
      await paymentCreationService.updatePaymentMetadata({
        cart: mockGetCartResult(),
        ctPaymentId: mockGetPaymentResult.id,
      });
      expect(Logger.log.warn).toHaveBeenCalled();
    });
  });

  describe('method getPaymentMetadata', () => {
    test('should return the payment metadata with customer id', () => {
      const cart = mockGetCartResult();
      const paymentMetadataMock = {
        cart_id: cart.id,
        ct_project_key: ConfigModule.getConfig().projectKey,
        ct_customer_id: mockCtCustomerId,
      };
      const result = paymentCreationService.getPaymentMetadata(cart);
      expect(result).toStrictEqual(paymentMetadataMock);
    });

    test('should return the payment metadata withhout customer id', () => {
      const cart: Cart = { ...mockGetCartResult(), customerId: undefined };
      const paymentMetadataMock = {
        cart_id: cart.id,
        ct_project_key: ConfigModule.getConfig().projectKey,
      };
      const result = paymentCreationService.getPaymentMetadata(cart);
      expect(result).toStrictEqual(paymentMetadataMock);
    });
  });

  describe('method updateSubscriptionPaymentTransactions', () => {
    test('should update the payment transaction successfully', async () => {
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockResolvedValue(mockGetPaymentResult);

      await paymentCreationService.updateSubscriptionPaymentTransactions({
        payment: mockGetPaymentResult,
        interactionId: mockStripeCreatePaymentResult.id,
        subscriptionId: subscriptionResponseMock.id,
      });
      expect(updatePaymentMock).toHaveBeenCalled();
      expect(Logger.log.info).toHaveBeenCalled();
    });

    test('should update the payment transaction successfully and with pending', async () => {
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockResolvedValue(mockGetPaymentResult);

      await paymentCreationService.updateSubscriptionPaymentTransactions({
        payment: mockGetPaymentResult,
        interactionId: mockStripeCreatePaymentResult.id,
        subscriptionId: subscriptionResponseMock.id,
        isPending: true,
      });
      expect(updatePaymentMock).toHaveBeenCalled();
      expect(Logger.log.info).toHaveBeenCalled();
    });
  });

  describe('method getStripeInvoiceExpanded', () => {
    test('should get the payment amount successfully', async () => {
      const stripeGetInvoiceMock = jest.spyOn(Stripe.prototype.invoices, 'retrieve').mockResolvedValue(mockInvoice);

      const result = await paymentCreationService.getStripeInvoiceExpanded(mockStripeCreatePaymentResult.id);
      expect(result).toStrictEqual(mockInvoice);
      expect(stripeGetInvoiceMock).toHaveBeenCalled();
    });

    test('on the default target: exactly the arguments of before (no request options)', async () => {
      const retrieve = jest.spyOn(Stripe.prototype.invoices, 'retrieve').mockResolvedValue(mockInvoice);

      await paymentCreationService.getStripeInvoiceExpanded('in_1');

      expect(retrieve).toHaveBeenCalledWith('in_1', {
        expand: [
          'payment_intent',
          'parent.subscription_details.subscription',
          'charge',
          'lines.data.pricing.price_details.price',
        ],
      });
      expect(retrieve.mock.calls[0]).toHaveLength(2);
    });

    // ADR-032, review of 2026-12-11: measured — a cycle invoice after six quantity changes embeds 10
    // of 14 lines, has_more.
    test('more than the embedded lines: every line is read, with the Price expand, before anything decides', async () => {
      const line = (id: string) => ({ id });
      const embedded = { ...mockInvoice, lines: { object: 'list', data: [line('il_1')], has_more: true } };
      jest.spyOn(Stripe.prototype.invoices, 'retrieve').mockResolvedValue(embedded as never);
      const autoPagingToArray = jest.fn().mockResolvedValue([line('il_1'), line('il_2'), line('il_period')]);
      const listLineItems = jest.fn().mockReturnValue({ autoPagingToArray });
      (Stripe.prototype.invoices as unknown as Record<string, unknown>).listLineItems = listLineItems;

      const result = await paymentCreationService.getStripeInvoiceExpanded('in_1');

      expect(listLineItems).toHaveBeenCalledWith('in_1', {
        limit: 100,
        expand: ['data.pricing.price_details.price'],
      });
      expect(result.lines.data.map((l) => l.id)).toEqual(['il_1', 'il_2', 'il_period']);
      expect(result.lines.has_more).toBe(false);
    });

    test('10 lines or fewer: no extra call', async () => {
      const listLineItems = jest.fn();
      (Stripe.prototype.invoices as unknown as Record<string, unknown>).listLineItems = listLineItems;
      jest
        .spyOn(Stripe.prototype.invoices, 'retrieve')
        .mockResolvedValue({ ...mockInvoice, lines: { object: 'list', data: [], has_more: false } } as never);

      await paymentCreationService.getStripeInvoiceExpanded('in_1');

      expect(listLineItems).not.toHaveBeenCalled();
    });

    test("on a set's connected account: the set's client with the Stripe-Account header", async () => {
      const setClient = fakeStripeClient();
      jest.spyOn(StripeClient, 'stripeClientForSet').mockReturnValue(setClient as unknown as Stripe);
      setClient.invoices.retrieve.mockResolvedValue(mockInvoice as never);

      await expect(paymentCreationService.getStripeInvoiceExpanded('in_1', CONNECTED_TARGET)).resolves.toBe(
        mockInvoice,
      );

      expect(setClient.invoices.retrieve).toHaveBeenCalledWith(
        'in_1',
        {
          expand: [
            'payment_intent',
            'parent.subscription_details.subscription',
            'charge',
            'lines.data.pricing.price_details.price',
          ],
        },
        { stripeAccount: 'acct_1Connected' },
      );
      expect(Stripe.prototype.invoices.retrieve).not.toHaveBeenCalled();
    });

    test('should fail to retrieve the invoice', async () => {
      const stripeGetInvoiceMock = jest
        .spyOn(Stripe.prototype.invoices, 'retrieve')
        .mockReturnValue(Promise.reject('test error'));
      try {
        await paymentCreationService.getStripeInvoiceExpanded(mockStripeCreatePaymentResult.id);
      } catch {
        expect(stripeGetInvoiceMock).toHaveBeenCalled();
        expect(Logger.log.error).toHaveBeenCalled();
      }
    });
  });

  describe('method handleCtPaymentSubscription', () => {
    test('should handle ct payment subscription successfully', async () => {
      const updatePaymentMock = jest
        .spyOn(CtPaymentCreationService.prototype, 'createCtPayment')
        .mockResolvedValue('payment-id');

      await paymentCreationService.handleCtPaymentSubscription({
        cart: mockGetCartResult(),
        amountPlanned: mockGetPaymentAmount,
        interactionId: mockStripeCreatePaymentResult.id,
      });
      expect(updatePaymentMock).toHaveBeenCalled();
      expect(Logger.log.info).toHaveBeenCalled();
    });
  });

  describe('the paymentInterface written on a created Payment', () => {
    test("'stripe' when the session names none, as before", async () => {
      const createPayment = jest
        .spyOn(DefaultPaymentService.prototype, 'createPayment')
        .mockResolvedValue(mockGetPaymentResult);

      await paymentCreationService.createCtPayment({
        cart: mockGetCartResult(),
        amountPlanned: mockGetPaymentAmount,
        interactionId: 'pi_1',
      });

      expect(createPayment).toHaveBeenCalledWith(
        expect.objectContaining({ paymentMethodInfo: { paymentInterface: 'stripe' } }),
      );
    });
  });

  // SB3-208: the Payment records the account it lives in; metadata writes follow the PaymentIntent's account.
  describe('multi-account mode', () => {
    let setClient: FakeStripeClient;

    const switchTo = (multiAccountEnabled: boolean) =>
      jest
        .spyOn(ConfigModule, 'getConfig')
        .mockReturnValue({ projectKey: 'test-project', multiAccountEnabled } as unknown as ReturnType<
          typeof ConfigModule.getConfig
        >);

    const createdTransaction = (
      createPayment: jest.SpiedFunction<typeof DefaultPaymentService.prototype.createPayment>,
    ) => (createPayment.mock.calls[0][0] as { transactions: Record<string, unknown>[] }).transactions[0];

    beforeEach(() => {
      setClient = fakeStripeClient();
      jest.spyOn(StripeClient, 'stripeClientForSet').mockReturnValue(setClient as unknown as Stripe);
    });

    // With the switch on the initial transaction always records the cart, the default account included, so the Payment
    // counts for that cart's account only on that cart (ADR-029). With it off nothing is recorded, as before.
    test.each([
      [
        'the switch on, a named account: the cart and the account',
        true,
        'acct_1Connected',
        { stripeConnector_ctCartId: 'cart-a', stripeConnector_stripeAccountId: 'acct_1Connected' },
      ],
      [
        'the switch on, the default account: the cart only (no account field is the default account)',
        true,
        undefined,
        { stripeConnector_ctCartId: 'cart-a' },
      ],
    ])('with %s, on the initial transaction', async (_, enabled, account, fields) => {
      switchTo(enabled);
      const createPayment = jest
        .spyOn(DefaultPaymentService.prototype, 'createPayment')
        .mockResolvedValue(mockGetPaymentResult);

      await paymentCreationService.createCtPayment({
        cart: { ...mockGetCartResult(), id: 'cart-a' },
        amountPlanned: mockGetPaymentAmount,
        interactionId: 'pi_1',
        account,
      });

      expect(createdTransaction(createPayment)).toEqual({
        type: 'Authorization',
        amount: mockGetPaymentAmount,
        state: 'Initial',
        interactionId: 'pi_1',
        custom: { type: { typeId: 'type', key: transactionStripeAccountCustomType.key }, fields },
      });
    });

    test.each([
      ['an account named', 'acct_1Connected'],
      ['no account named', undefined],
    ])('with the switch off and %s, nothing is recorded: the draft of before', async (_, account) => {
      switchTo(false);
      const createPayment = jest
        .spyOn(DefaultPaymentService.prototype, 'createPayment')
        .mockResolvedValue(mockGetPaymentResult);

      await paymentCreationService.createCtPayment({
        cart: { ...mockGetCartResult(), id: 'cart-a' },
        amountPlanned: mockGetPaymentAmount,
        interactionId: 'pi_1',
        account,
      });

      expect(createdTransaction(createPayment)).toEqual({
        type: 'Authorization',
        amount: mockGetPaymentAmount,
        state: 'Initial',
        interactionId: 'pi_1',
      });
    });

    test('ct_store_key joins the metadata only with the switch on', () => {
      const cart = mockGetCartWithStoreKey('store-de');
      switchTo(false);
      expect(paymentCreationService.getPaymentMetadata(cart)).not.toHaveProperty('ct_store_key');
      switchTo(true);
      expect(paymentCreationService.getPaymentMetadata(cart)).toEqual({
        cart_id: cart.id,
        ct_project_key: 'test-project',
        ct_customer_id: mockCtCustomerId,
        ct_store_key: 'store-de',
      });
      expect(paymentCreationService.getPaymentMetadata(mockGetCartResult())).not.toHaveProperty('ct_store_key');
    });

    test("handleCtPaymentCreation records the target's account and writes the metadata on its client", async () => {
      switchTo(true);
      const createCtPayment = jest
        .spyOn(CtPaymentCreationService.prototype, 'createCtPayment')
        .mockResolvedValue('payment-id');
      jest.spyOn(DefaultCartService.prototype, 'addPayment').mockResolvedValue(mockGetCartResult());
      setClient.paymentIntents.update.mockResolvedValue({} as never);
      const cart = mockGetCartResult();

      await paymentCreationService.handleCtPaymentCreation({
        cart,
        amountPlanned: mockGetPaymentAmount,
        interactionId: 'pi_1',
        target: CONNECTED_TARGET,
      });

      expect(createCtPayment).toHaveBeenCalledWith(expect.objectContaining({ account: 'acct_1Connected' }));
      expect(setClient.paymentIntents.update).toHaveBeenCalledWith(
        'pi_1',
        { metadata: { ct_payment_id: 'payment-id' } },
        {
          idempotencyKey: expect.stringMatching(/^payment-intent-metadata-pi_1-[0-9a-f]{32}-acct_1Connected$/),
          stripeAccount: 'acct_1Connected',
        },
      );
      expect(Stripe.prototype.paymentIntents.update).not.toHaveBeenCalled();
    });

    test("updatePaymentMetadata on a set's own account: no header, the account in both keys", async () => {
      switchTo(true);
      setClient.paymentIntents.update.mockResolvedValue({} as never);
      setClient.subscriptions.update.mockResolvedValue({} as never);

      await paymentCreationService.updatePaymentMetadata({
        cart: mockGetCartResult(),
        ctPaymentId: 'payment-id',
        paymentIntentId: 'pi_1',
        subscriptionId: 'sub_1',
        target: OWN_TARGET,
      });

      expect(setClient.paymentIntents.update).toHaveBeenCalledWith('pi_1', expect.anything(), {
        idempotencyKey: expect.stringMatching(/-acct_1Merchant$/),
      });
      expect(setClient.subscriptions.update).toHaveBeenCalledWith('sub_1', expect.anything(), {
        idempotencyKey: expect.stringMatching(/^subscription-metadata-sub_1-[0-9a-f]{32}-acct_1Merchant$/),
      });
    });

    test('updatePaymentMetadata with no target keeps the default client and the default keys', async () => {
      const update = jest.spyOn(Stripe.prototype.paymentIntents, 'update').mockResolvedValue({} as never);

      await paymentCreationService.updatePaymentMetadata({
        cart: mockGetCartResult(),
        ctPaymentId: 'payment-id',
        paymentIntentId: 'pi_1',
      });

      expect(update).toHaveBeenCalledWith('pi_1', expect.anything(), {
        idempotencyKey: expect.stringMatching(/^payment-intent-metadata-pi_1-[0-9a-f]{32}$/),
      });
      expect(StripeClient.stripeClientForSet).not.toHaveBeenCalled();
    });

    test('a renewal Payment records the cart it is given (the one the invoice metadata names) and the account', async () => {
      switchTo(true);
      const createPayment = jest
        .spyOn(DefaultPaymentService.prototype, 'createPayment')
        .mockResolvedValue({ ...mockGetPaymentResult, id: 'payment-renewal' });

      await paymentCreationService.handleCtPaymentSubscription({
        cart: { ...mockGetCartResult(), id: 'cart-of-the-invoice' },
        amountPlanned: mockGetPaymentAmount,
        interactionId: 'in_1',
        account: 'acct_1Connected',
      });

      expect((createdTransaction(createPayment).custom as { fields: unknown }).fields).toEqual({
        stripeConnector_ctCartId: 'cart-of-the-invoice',
        stripeConnector_stripeAccountId: 'acct_1Connected',
      });
    });

    test('handleCtPaymentSubscription passes the renewal account through to the Payment', async () => {
      const createCtPayment = jest
        .spyOn(CtPaymentCreationService.prototype, 'createCtPayment')
        .mockResolvedValue('payment-id');

      await paymentCreationService.handleCtPaymentSubscription({
        cart: mockGetCartResult(),
        amountPlanned: mockGetPaymentAmount,
        interactionId: 'in_1',
        account: 'acct_1Connected',
      });

      expect(createCtPayment).toHaveBeenCalledWith(expect.objectContaining({ account: 'acct_1Connected' }));
    });
  });
});
