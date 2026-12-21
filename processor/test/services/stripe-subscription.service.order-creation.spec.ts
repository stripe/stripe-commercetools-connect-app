/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable @typescript-eslint/no-require-imports */
jest.mock('stripe', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => {}),
}));

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { StripeSubscriptionService } from '../../src/services/stripe-subscription.service';
import { CtPaymentCreationService } from '../../src/services/ct-payment-creation.service';
import { StripePaymentService } from '../../src/services/stripe-payment.service';
import { paymentSDK } from '../../src/payment-sdk';
import { SubscriptionEventConverter } from '../../src/services/converters/subscriptionEventConverter';
import {
  mockEvent__invoice_paid__simple,
  mockEvent__charge_succeeded__with_invoice,
  mockInvoiceExpanded__simple,
} from '../utils/mock-subscription-data';
import { mockPayment__subscription_success } from '../utils/mock-payment-results';
import { DefaultPaymentService } from '@commercetools/connect-payments-sdk/dist/commercetools/services/ct-payment.service';
import * as Config from '../../src/config/config';
import Stripe from 'stripe';
import { METADATA_PAYMENT_ID_FIELD, METADATA_CUSTOMER_ID_FIELD, METADATA_CART_ID_FIELD } from '../../src/constants';
import * as PaymentClient from '../../src/services/commerce-tools/payment-client';

jest.mock('../../src/libs/logger', () => ({
  log: {
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
  },
}));

import { log } from '../../src/libs/logger';
const mockLog = log as jest.Mocked<typeof log>;

jest.mock('../../src/services/commerce-tools/customer-client', () => ({
  getCustomerById: jest.fn(),
}));

jest.mock('../../src/services/commerce-tools/cart-client', () => ({
  createCartFromDraft: jest.fn(),
  getCartExpanded: jest.fn(),
  updateCartById: jest.fn(),
  freezeCart: jest.fn(),
  isCartFrozen: jest.fn().mockReturnValue(true),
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

describe('Subscription Order Creation Fixes (SUB-ORDER-FIX-05)', () => {
  const opts = {
    ctCartService: paymentSDK.ctCartService,
    ctPaymentService: paymentSDK.ctPaymentService,
    ctOrderService: paymentSDK.ctOrderService,
  };
  const stripeSubscriptionService = new StripeSubscriptionService(opts);

  const mockChargeWithAddress = {
    id: 'ch_123',
    billing_details: {
      address: { city: 'Test City', country: 'US', line1: '123 Test St', postal_code: '12345', state: 'CA' },
    },
  };

  /**
   * An expanded invoice in the configuration the amount guard hard-blocks: first cycle,
   * charge_automatically, no trial, real money collected. Override a single field to step outside it
   * and assert the log-only behaviour instead. `trial_end` is lifted onto the subscription, which is
   * where the guard reads it.
   */
  /** `sealedTotal` omitted → the subscription carries no seal (created before the guard shipped). */
  type GuardedInvoiceOverrides = Record<string, unknown> & {
    trial_end?: number;
    sealedTotal?: number;
    sealedCurrency?: string;
  };

  const guardedInvoice = (overrides: Record<string, unknown> = {}) => {
    const { trial_end, sealedTotal, sealedCurrency, ...invoiceOverrides } = overrides as GuardedInvoiceOverrides;
    // The guard compares the invoice `total` (ADR-026 addendum, A7). With no customer balance Stripe collects
    // exactly the total, so `total` follows `amount_paid` unless a test sets it apart (a balance case).
    const amountPaid = (invoiceOverrides.amount_paid as number | undefined) ?? 2000;
    return {
      ...mockInvoiceExpanded__simple,
      billing_reason: 'subscription_create',
      collection_method: 'charge_automatically',
      amount_paid: 2000,
      total: amountPaid,
      starting_balance: 0,
      currency: 'usd',
      parent: {
        subscription_details: {
          subscription: {
            ...mockInvoiceExpanded__simple.parent.subscription_details.subscription,
            metadata: {
              [METADATA_PAYMENT_ID_FIELD]: 'ct_payment_123',
              // Opt-in: no seal unless the test asks for one, so every pre-existing test keeps
              // exercising the amount guard alone (a subscription created before the seal shipped).
              ...(sealedTotal === undefined
                ? {}
                : {
                    ct_cart_total_amount: String(sealedTotal),
                    ct_cart_total_currency: sealedCurrency ?? 'USD',
                  }),
            },
            trial_end: trial_end ?? null,
          },
          metadata: mockInvoiceExpanded__simple.parent.subscription_details.metadata,
        },
      },
      charge: mockChargeWithAddress,
      ...invoiceOverrides,
    };
  };

  /** Cart the order would be minted from. `centAmount` is what the guard compares against. */
  const guardedCart = ({
    centAmount,
    version = 1,
    cartState = 'Active',
    discountCodes = [] as object[],
  }: {
    centAmount: number;
    version?: number;
    cartState?: string;
    discountCodes?: object[];
  }) => ({
    id: 'cart_123',
    cartState,
    version,
    discountCodes,
    totalPrice: { type: 'centPrecision', currencyCode: 'USD', centAmount, fractionDigits: 2 },
  });

  beforeEach(async () => {
    jest.setTimeout(10000);
    jest.resetAllMocks();
    // SB3-250: the customer-ownership guard of invoice.paid has its own spec (customer-ownership); these tests
    // are about what comes after it, so the paying Stripe customer is the cart's customer here.
    jest.spyOn(StripeSubscriptionService.prototype as never, 'paidByOwner').mockResolvedValue(true as never);

    // Restore isCartFrozen default
    const cartClient = require('../../src/services/commerce-tools/cart-client');
    cartClient.isCartFrozen.mockReturnValue(true);

    jest.spyOn(SubscriptionEventConverter.prototype, 'convert').mockReturnValue({
      id: 'payment_123',
      pspReference: 'in_123',
      paymentMethod: 'card',
      pspInteraction: { response: '{}' },
      transactions: [
        {
          amount: { centAmount: 1000, currencyCode: 'USD' },
          interactionId: 'in_123',
          state: 'Success',
          type: 'Charge',
        },
      ],
    });

    Stripe.prototype.subscriptions = {
      create: jest.fn(),
      retrieve: jest.fn(),
      update: jest.fn(),
      list: jest.fn(),
      cancel: jest.fn(),
    } as unknown as Stripe.SubscriptionsResource;

    Stripe.prototype.paymentIntents = {
      create: jest.fn(),
      retrieve: jest.fn(),
      update: jest.fn(),
    } as unknown as Stripe.PaymentIntentsResource;

    Stripe.prototype.invoices = {
      create: jest.fn(),
      retrieve: jest.fn(),
      finalize: jest.fn(),
      send: jest.fn(),
      sendInvoice: jest.fn(),
      finalizeInvoice: jest.fn(),
    } as unknown as Stripe.InvoicesResource;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('Version conflict handling (invoice.paid vs charge.succeeded)', () => {
    test('should log info (not error) when version conflict occurs during order creation', async () => {
      // Simulate: first handler created the order, second handler hits version conflict
      const mockEvent: Stripe.Event = mockEvent__invoice_paid__simple;
      const mockInvoiceWithCharge = {
        ...mockInvoiceExpanded__simple,
        parent: {
          subscription_details: {
            subscription: {
              ...mockInvoiceExpanded__simple.parent.subscription_details.subscription,
              metadata: {
                [METADATA_PAYMENT_ID_FIELD]: 'ct_payment_123',
              },
            },
            metadata: mockInvoiceExpanded__simple.parent.subscription_details.metadata,
          },
        },
        charge: {
          id: 'ch_123',
          billing_details: {
            address: {
              city: 'Test City',
              country: 'US',
              line1: '123 Test St',
              postal_code: '12345',
              state: 'CA',
            },
          },
        },
      };

      jest
        .spyOn(CtPaymentCreationService.prototype, 'getStripeInvoiceExpanded')
        .mockResolvedValue(mockInvoiceWithCharge as any);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(mockPayment__subscription_success);
      jest.spyOn(DefaultPaymentService.prototype, 'findPaymentsByInterfaceId').mockResolvedValue([]);
      // isPaymentChargePending = true so tail block runs
      jest.spyOn(DefaultPaymentService.prototype, 'hasTransactionInState').mockReturnValue(true);
      jest.spyOn(DefaultPaymentService.prototype, 'updatePayment').mockResolvedValue(mockPayment__subscription_success);

      // Mock cart returned by getCartByPaymentId - cart is Active (not yet ordered)
      jest.spyOn(paymentSDK.ctCartService, 'getCartByPaymentId').mockResolvedValue({
        id: 'cart_123',
        cartState: 'Active',
        totalPrice: { type: 'centPrecision', currencyCode: 'USD', centAmount: 1000, fractionDigits: 2 },
        discountCodes: [],
        version: 1,
      } as any);

      // Mock updateCartAddress succeeds
      jest.spyOn(StripePaymentService.prototype, 'updateCartAddress').mockResolvedValue({
        id: 'cart_123',
        cartState: 'Active',
        totalPrice: { type: 'centPrecision', currencyCode: 'USD', centAmount: 1000, fractionDigits: 2 },
        discountCodes: [],
        version: 2,
      } as any);

      // Mock createOrder throws version conflict (concurrent write - other handler already created order)
      jest
        .spyOn(StripePaymentService.prototype, 'createOrder')
        .mockRejectedValue(new Error('ConcurrentModification: version mismatch'));

      await stripeSubscriptionService.processSubscriptionEventPaid(mockEvent);

      // Key assertion: version conflict should be logged as info, not error
      const infoLogCalls = mockLog.info.mock.calls.map((call: any[]) => call[0]);
      const hasVersionConflictInfoLog = infoLogCalls.some(
        (msg: string) => typeof msg === 'string' && msg.includes('version conflict'),
      );
      expect(hasVersionConflictInfoLog).toBe(true);

      // Verify it was NOT logged as error (the outer catch should not have been reached)
      const errorLogCalls = mockLog.error.mock.calls.map((call: any[]) => call[0]);
      const hasVersionConflictErrorLog = errorLogCalls.some(
        (msg: string) => typeof msg === 'string' && msg.includes('ConcurrentModification'),
      );
      expect(hasVersionConflictErrorLog).toBe(false);
    });

    test('should rethrow non-version-conflict errors from createOrder', async () => {
      const mockEvent: Stripe.Event = mockEvent__invoice_paid__simple;
      const mockInvoiceWithCharge = {
        ...mockInvoiceExpanded__simple,
        parent: {
          subscription_details: {
            subscription: {
              ...mockInvoiceExpanded__simple.parent.subscription_details.subscription,
              metadata: {
                [METADATA_PAYMENT_ID_FIELD]: 'ct_payment_123',
              },
            },
            metadata: mockInvoiceExpanded__simple.parent.subscription_details.metadata,
          },
        },
        charge: {
          id: 'ch_123',
          billing_details: {
            address: {
              city: 'Test City',
              country: 'US',
              line1: '123 Test St',
              postal_code: '12345',
              state: 'CA',
            },
          },
        },
      };

      jest
        .spyOn(CtPaymentCreationService.prototype, 'getStripeInvoiceExpanded')
        .mockResolvedValue(mockInvoiceWithCharge as any);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(mockPayment__subscription_success);
      jest.spyOn(DefaultPaymentService.prototype, 'findPaymentsByInterfaceId').mockResolvedValue([]);
      jest.spyOn(DefaultPaymentService.prototype, 'hasTransactionInState').mockReturnValue(true);
      jest.spyOn(DefaultPaymentService.prototype, 'updatePayment').mockResolvedValue(mockPayment__subscription_success);

      jest.spyOn(paymentSDK.ctCartService, 'getCartByPaymentId').mockResolvedValue({
        id: 'cart_123',
        cartState: 'Active',
        totalPrice: { type: 'centPrecision', currencyCode: 'USD', centAmount: 1000, fractionDigits: 2 },
        discountCodes: [],
        version: 1,
      } as any);
      jest.spyOn(StripePaymentService.prototype, 'updateCartAddress').mockResolvedValue({
        id: 'cart_123',
        cartState: 'Active',
        totalPrice: { type: 'centPrecision', currencyCode: 'USD', centAmount: 1000, fractionDigits: 2 },
        discountCodes: [],
        version: 2,
      } as any);

      // Non-version-conflict error
      jest.spyOn(StripePaymentService.prototype, 'createOrder').mockRejectedValue(new Error('Network error'));

      // The outer catch in processSubscriptionEventPaid will catch it and log as error
      await stripeSubscriptionService.processSubscriptionEventPaid(mockEvent);

      const errorLogCalls = mockLog.error.mock.calls.map((call: any[]) => call[0]);
      const hasProcessingErrorLog = errorLogCalls.some(
        (msg: string) => typeof msg === 'string' && msg.includes('Error processing Subscription'),
      );
      expect(hasProcessingErrorLog).toBe(true);
    });

    test('should skip order creation when cart is already Ordered', async () => {
      const mockEvent: Stripe.Event = mockEvent__invoice_paid__simple;
      const mockInvoiceWithCharge = {
        ...mockInvoiceExpanded__simple,
        parent: {
          subscription_details: {
            subscription: {
              ...mockInvoiceExpanded__simple.parent.subscription_details.subscription,
              metadata: {
                [METADATA_PAYMENT_ID_FIELD]: 'ct_payment_123',
              },
            },
            metadata: mockInvoiceExpanded__simple.parent.subscription_details.metadata,
          },
        },
        charge: {
          id: 'ch_123',
          billing_details: {
            address: {
              city: 'Test City',
              country: 'US',
              line1: '123 Test St',
              postal_code: '12345',
              state: 'CA',
            },
          },
        },
      };

      jest
        .spyOn(CtPaymentCreationService.prototype, 'getStripeInvoiceExpanded')
        .mockResolvedValue(mockInvoiceWithCharge as any);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(mockPayment__subscription_success);
      jest.spyOn(DefaultPaymentService.prototype, 'findPaymentsByInterfaceId').mockResolvedValue([]);
      jest.spyOn(DefaultPaymentService.prototype, 'hasTransactionInState').mockReturnValue(true);
      jest.spyOn(DefaultPaymentService.prototype, 'updatePayment').mockResolvedValue(mockPayment__subscription_success);

      // Cart is already ordered (first handler won the race)
      jest.spyOn(paymentSDK.ctCartService, 'getCartByPaymentId').mockResolvedValue({
        id: 'cart_123',
        cartState: 'Ordered',
        version: 3,
      } as any);

      const createOrderSpy = jest.spyOn(StripePaymentService.prototype, 'createOrder');

      await stripeSubscriptionService.processSubscriptionEventPaid(mockEvent);

      // createOrder should not have been called since cart was already Ordered
      expect(createOrderSpy).not.toHaveBeenCalled();

      // Should have logged that the cart was already ordered
      const infoLogCalls = mockLog.info.mock.calls;
      const hasAlreadyOrderedLog = infoLogCalls.some(
        (call: any[]) => typeof call[0] === 'string' && call[0].includes('Cart already ordered'),
      );
      expect(hasAlreadyOrderedLog).toBe(true);
    });
  });

  describe('processSubscriptionEventFailed creates order with paymentState Failed', () => {
    test('should pass paymentState Failed to createSubscriptionOrderFromCart for first payment failures', async () => {
      const mockEvent: Stripe.Event = mockEvent__invoice_paid__simple;
      const failedPayment = {
        ...mockPayment__subscription_success,
        id: 'failed_payment_123',
        transactions: [{ type: 'Charge', state: 'Failure', amount: { centAmount: 1000, currencyCode: 'USD' } }],
      };
      const mockInvoiceWithCharge = {
        ...mockInvoiceExpanded__simple,
        parent: {
          subscription_details: {
            subscription: {
              ...mockInvoiceExpanded__simple.parent.subscription_details.subscription,
              metadata: {
                [METADATA_PAYMENT_ID_FIELD]: 'ct_payment_123',
              },
            },
            metadata: mockInvoiceExpanded__simple.parent.subscription_details.metadata,
          },
        },
        payment_intent: {
          id: 'pi_123',
        },
        charge: {
          id: 'ch_123',
          billing_details: {
            address: {
              city: 'Test City',
              country: 'US',
              line1: '123 Test St',
              postal_code: '12345',
              state: 'CA',
            },
          },
        },
      };

      jest
        .spyOn(CtPaymentCreationService.prototype, 'getStripeInvoiceExpanded')
        .mockResolvedValue(mockInvoiceWithCharge as any);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(mockPayment__subscription_success);
      // findPaymentsByInterfaceId returns a failed payment => isPaymentFailed = true
      // This skips config branching but still fires the tail block
      jest
        .spyOn(DefaultPaymentService.prototype, 'findPaymentsByInterfaceId')
        .mockResolvedValue([failedPayment] as any);
      // isPaymentChargePending = false, but isPaymentFailed = true => tail block still fires
      jest.spyOn(DefaultPaymentService.prototype, 'hasTransactionInState').mockReturnValue(false);
      jest.spyOn(DefaultPaymentService.prototype, 'updatePayment').mockResolvedValue(failedPayment as any);

      jest.spyOn(paymentSDK.ctCartService, 'getCartByPaymentId').mockResolvedValue({
        id: 'cart_123',
        cartState: 'Active',
        totalPrice: { type: 'centPrecision', currencyCode: 'USD', centAmount: 1000, fractionDigits: 2 },
        discountCodes: [],
        version: 1,
      } as any);

      jest.spyOn(StripePaymentService.prototype, 'updateCartAddress').mockResolvedValue({
        id: 'cart_123',
        cartState: 'Active',
        totalPrice: { type: 'centPrecision', currencyCode: 'USD', centAmount: 1000, fractionDigits: 2 },
        discountCodes: [],
        version: 2,
      } as any);

      const createOrderSpy = jest.spyOn(StripePaymentService.prototype, 'createOrder').mockResolvedValue(undefined);

      await stripeSubscriptionService.processSubscriptionEventFailed(mockEvent);

      // Verify createOrder was called with paymentState 'Failed'
      expect(createOrderSpy).toHaveBeenCalled();
      const createOrderCall = createOrderSpy.mock.calls[0][0] as any;
      expect(createOrderCall.paymentState).toBe('Failed');
    });

    test('should pass paymentState Failed to handleSubscriptionPaymentCreateNewOrder for recurring failures', async () => {
      setupMockConfig({
        subscriptionPaymentHandling: 'createOrder',
      });

      const mockEvent: Stripe.Event = mockEvent__invoice_paid__simple;
      const mockInvoiceWithCustomerId = {
        ...mockInvoiceExpanded__simple,
        parent: {
          subscription_details: {
            subscription: {
              ...mockInvoiceExpanded__simple.parent.subscription_details.subscription,
              metadata: {
                [METADATA_PAYMENT_ID_FIELD]: 'ct_payment_123',
              },
            },
            metadata: {
              [METADATA_CUSTOMER_ID_FIELD]: 'ct_customer_123',
            },
          },
        },
        payment_intent: null,
        charge: null,
      };

      jest
        .spyOn(CtPaymentCreationService.prototype, 'getStripeInvoiceExpanded')
        .mockResolvedValue(mockInvoiceWithCustomerId as any);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(mockPayment__subscription_success);
      jest.spyOn(DefaultPaymentService.prototype, 'findPaymentsByInterfaceId').mockResolvedValue([]);
      // isPaymentFailed = false, isPaymentChargePending = false => config branching runs
      jest.spyOn(DefaultPaymentService.prototype, 'hasTransactionInState').mockReturnValue(false);
      jest.spyOn(DefaultPaymentService.prototype, 'updatePayment').mockResolvedValue(mockPayment__subscription_success);

      // Mock handleSubscriptionPaymentCreateNewOrder
      const handleNewOrderSpy = jest
        .spyOn(StripeSubscriptionService.prototype as any, 'handleSubscriptionPaymentCreateNewOrder')
        .mockRejectedValue(new Error('Customer ID not found in invoice metadata'));

      // Cart is already ordered from first payment
      jest.spyOn(paymentSDK.ctCartService, 'getCartByPaymentId').mockResolvedValue({
        id: 'cart_123',
        cartState: 'Ordered',
        version: 3,
      } as any);

      await stripeSubscriptionService.processSubscriptionEventFailed(mockEvent);

      // Verify handleSubscriptionPaymentCreateNewOrder was called with paymentState 'Failed'
      expect(handleNewOrderSpy).toHaveBeenCalled();
      const lastArg = handleNewOrderSpy.mock.calls[0][3];
      expect(lastArg).toBe('Failed');
    });
  });

  describe('processSubscriptionEventCharged respects subscriptionPaymentHandling config', () => {
    const mockInvoiceWithConfig = {
      ...mockInvoiceExpanded__simple,
      parent: {
        subscription_details: {
          subscription: {
            ...mockInvoiceExpanded__simple.parent.subscription_details.subscription,
            metadata: {
              [METADATA_PAYMENT_ID_FIELD]: 'ct_payment_123',
            },
          },
          metadata: {
            [METADATA_CART_ID_FIELD]: 'cart_123',
            [METADATA_CUSTOMER_ID_FIELD]: 'ct_customer_123',
          },
        },
      },
      charge: {
        id: 'ch_123',
        billing_details: {
          address: {
            city: 'Test City',
            country: 'US',
            line1: '123 Test St',
            postal_code: '12345',
            state: 'CA',
          },
        },
      },
    };

    test('should call handleSubscriptionPaymentCreateNewOrder when config is createOrder and not charge pending', async () => {
      setupMockConfig({
        subscriptionPaymentHandling: 'createOrder',
      });

      const mockEvent: Stripe.Event = mockEvent__charge_succeeded__with_invoice;

      jest
        .spyOn(CtPaymentCreationService.prototype, 'getStripeInvoiceExpanded')
        .mockResolvedValue(mockInvoiceWithConfig as any);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(mockPayment__subscription_success);
      // isPaymentChargePending = false => config branching runs
      jest.spyOn(DefaultPaymentService.prototype, 'hasTransactionInState').mockReturnValue(false);
      jest.spyOn(DefaultPaymentService.prototype, 'updatePayment').mockResolvedValue(mockPayment__subscription_success);

      const handleNewOrderSpy = jest
        .spyOn(StripeSubscriptionService.prototype as any, 'handleSubscriptionPaymentCreateNewOrder')
        .mockResolvedValue('new_payment_ref');

      // Tail block will also run, mock cart as Ordered so it skips
      jest.spyOn(paymentSDK.ctCartService, 'getCartByPaymentId').mockResolvedValue({
        id: 'cart_123',
        cartState: 'Ordered',
        version: 3,
      } as any);

      await stripeSubscriptionService.processSubscriptionEventCharged(mockEvent);

      expect(handleNewOrderSpy).toHaveBeenCalled();
      // Verify paymentState 'Paid' is passed
      const paymentStateArg = handleNewOrderSpy.mock.calls[0][3];
      expect(paymentStateArg).toBe('Paid');
    });

    test('should call handlePaidSubscriptionPaymentWithCart when config is addPaymentToOrder and not charge pending', async () => {
      setupMockConfig({
        subscriptionPaymentHandling: 'addPaymentToOrder',
      });

      const mockEvent: Stripe.Event = mockEvent__charge_succeeded__with_invoice;

      const mockInvoiceForAddPayment = {
        ...mockInvoiceWithConfig,
        amount_paid: 1000,
        currency: 'usd',
      };

      jest
        .spyOn(CtPaymentCreationService.prototype, 'getStripeInvoiceExpanded')
        .mockResolvedValue(mockInvoiceForAddPayment as any);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(mockPayment__subscription_success);
      // isPaymentChargePending = false => config branching runs
      jest.spyOn(DefaultPaymentService.prototype, 'hasTransactionInState').mockReturnValue(false);
      jest.spyOn(DefaultPaymentService.prototype, 'updatePayment').mockResolvedValue(mockPayment__subscription_success);

      // No CT payment recorded yet for this invoice's PaymentIntent (the at-least-once guard proceeds).
      jest.spyOn(DefaultPaymentService.prototype, 'findPaymentsByInterfaceId').mockResolvedValue([]);
      // Mock the addPaymentToOrder path
      jest.spyOn(paymentSDK.ctCartService, 'getCart').mockResolvedValue({
        id: 'cart_123',
        lineItems: [],
        totalPrice: { centAmount: 1000, currencyCode: 'USD', fractionDigits: 2 },
      } as any);
      jest.spyOn(CtPaymentCreationService.prototype, 'handleCtPaymentSubscription').mockResolvedValue('new_pay_123');
      jest.spyOn(StripePaymentService.prototype, 'updateCartAddress').mockResolvedValue({
        id: 'cart_123',
        version: 2,
      } as any);
      jest.spyOn(StripePaymentService.prototype, 'createOrder').mockResolvedValue(undefined);
      jest.spyOn(StripePaymentService.prototype, 'addPaymentToOrder').mockResolvedValue(undefined);

      // Tail block mock
      jest.spyOn(paymentSDK.ctCartService, 'getCartByPaymentId').mockResolvedValue({
        id: 'cart_123',
        cartState: 'Ordered',
        version: 3,
      } as any);

      const handleNewOrderSpy = jest
        .spyOn(StripeSubscriptionService.prototype as any, 'handleSubscriptionPaymentCreateNewOrder')
        .mockResolvedValue('new_payment_ref');

      await stripeSubscriptionService.processSubscriptionEventCharged(mockEvent);

      // handleSubscriptionPaymentCreateNewOrder should NOT be called
      expect(handleNewOrderSpy).not.toHaveBeenCalled();
      // handlePaidSubscriptionPaymentWithCart uses getCart to get the cart by ID
      expect(paymentSDK.ctCartService.getCart).toHaveBeenCalledWith({ id: 'cart_123' });
    });

    test('should skip config branching when isPaymentChargePending is true (first payment)', async () => {
      setupMockConfig({
        subscriptionPaymentHandling: 'createOrder',
      });

      const mockEvent: Stripe.Event = mockEvent__charge_succeeded__with_invoice;

      jest
        .spyOn(CtPaymentCreationService.prototype, 'getStripeInvoiceExpanded')
        .mockResolvedValue(mockInvoiceWithConfig as any);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(mockPayment__subscription_success);
      // isPaymentChargePending = true => skip config branching, run tail block
      jest.spyOn(DefaultPaymentService.prototype, 'hasTransactionInState').mockReturnValue(true);
      jest.spyOn(DefaultPaymentService.prototype, 'updatePayment').mockResolvedValue(mockPayment__subscription_success);

      const handleNewOrderSpy = jest
        .spyOn(StripeSubscriptionService.prototype as any, 'handleSubscriptionPaymentCreateNewOrder')
        .mockResolvedValue('new_payment_ref');

      // Tail block runs for first payment
      jest.spyOn(paymentSDK.ctCartService, 'getCartByPaymentId').mockResolvedValue({
        id: 'cart_123',
        cartState: 'Active',
        totalPrice: { type: 'centPrecision', currencyCode: 'USD', centAmount: 1000, fractionDigits: 2 },
        discountCodes: [],
        version: 1,
      } as any);
      jest.spyOn(StripePaymentService.prototype, 'updateCartAddress').mockResolvedValue({
        id: 'cart_123',
        version: 2,
      } as any);
      jest.spyOn(StripePaymentService.prototype, 'createOrder').mockResolvedValue(undefined);

      await stripeSubscriptionService.processSubscriptionEventCharged(mockEvent);

      // Config branching should NOT have run (it's first payment)
      expect(handleNewOrderSpy).not.toHaveBeenCalled();
    });
  });

  describe('Unfrozen cart warning in createSubscriptionOrderFromCart', () => {
    test('should log warning when cart is not frozen', async () => {
      const cartClient = require('../../src/services/commerce-tools/cart-client');
      cartClient.isCartFrozen.mockReturnValue(false);

      const mockEvent: Stripe.Event = mockEvent__invoice_paid__simple;
      const mockInvoiceWithCharge = {
        ...mockInvoiceExpanded__simple,
        parent: {
          subscription_details: {
            subscription: {
              ...mockInvoiceExpanded__simple.parent.subscription_details.subscription,
              metadata: {
                [METADATA_PAYMENT_ID_FIELD]: 'ct_payment_123',
              },
            },
            metadata: mockInvoiceExpanded__simple.parent.subscription_details.metadata,
          },
        },
        charge: {
          id: 'ch_123',
          billing_details: {
            address: {
              city: 'Test City',
              country: 'US',
              line1: '123 Test St',
              postal_code: '12345',
              state: 'CA',
            },
          },
        },
      };

      jest
        .spyOn(CtPaymentCreationService.prototype, 'getStripeInvoiceExpanded')
        .mockResolvedValue(mockInvoiceWithCharge as any);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(mockPayment__subscription_success);
      jest.spyOn(DefaultPaymentService.prototype, 'findPaymentsByInterfaceId').mockResolvedValue([]);
      jest.spyOn(DefaultPaymentService.prototype, 'hasTransactionInState').mockReturnValue(true);
      jest.spyOn(DefaultPaymentService.prototype, 'updatePayment').mockResolvedValue(mockPayment__subscription_success);

      jest.spyOn(paymentSDK.ctCartService, 'getCartByPaymentId').mockResolvedValue({
        id: 'cart_123',
        cartState: 'Active',
        totalPrice: { type: 'centPrecision', currencyCode: 'USD', centAmount: 1000, fractionDigits: 2 },
        discountCodes: [],
        version: 1,
      } as any);
      jest.spyOn(StripePaymentService.prototype, 'updateCartAddress').mockResolvedValue({
        id: 'cart_123',
        cartState: 'Active',
        totalPrice: { type: 'centPrecision', currencyCode: 'USD', centAmount: 1000, fractionDigits: 2 },
        discountCodes: [],
        version: 2,
      } as any);
      jest.spyOn(StripePaymentService.prototype, 'createOrder').mockResolvedValue(undefined);

      await stripeSubscriptionService.processSubscriptionEventPaid(mockEvent);

      // Should have warned about unfrozen cart
      const warnCalls = mockLog.warn.mock.calls;
      const hasUnfrozenWarning = warnCalls.some(
        (call: any[]) => typeof call[0] === 'string' && call[0].includes('unfrozen cart'),
      );
      expect(hasUnfrozenWarning).toBe(true);
    });

    // This case used to assert warn-AND-CONTINUE: an unfrozen, enlarged cart still minted a Paid
    // order. That is the reported risk, so the expectation is now warn-AND-BLOCK.
    // The warning stays — it is a useful signal — but it is no longer the only reaction.
    test('should warn AND block the order when an unfrozen cart no longer matches what was collected', async () => {
      const cartClient = require('../../src/services/commerce-tools/cart-client');
      cartClient.isCartFrozen.mockReturnValue(false);

      jest
        .spyOn(CtPaymentCreationService.prototype, 'getStripeInvoiceExpanded')
        .mockResolvedValue(guardedInvoice() as any);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(mockPayment__subscription_success);
      jest.spyOn(DefaultPaymentService.prototype, 'findPaymentsByInterfaceId').mockResolvedValue([]);
      jest.spyOn(DefaultPaymentService.prototype, 'hasTransactionInState').mockReturnValue(true);
      jest.spyOn(DefaultPaymentService.prototype, 'updatePayment').mockResolvedValue(mockPayment__subscription_success);

      // The scenario: €20.00 collected, then the cart is enlarged to €70.00 before invoice.paid lands.
      jest
        .spyOn(paymentSDK.ctCartService, 'getCartByPaymentId')
        .mockResolvedValue(guardedCart({ centAmount: 7000 }) as any);
      jest
        .spyOn(StripePaymentService.prototype, 'updateCartAddress')
        .mockResolvedValue(guardedCart({ centAmount: 7000, version: 2 }) as any);
      const createOrderSpy = jest.spyOn(StripePaymentService.prototype, 'createOrder').mockResolvedValue(undefined);

      await stripeSubscriptionService.processSubscriptionEventPaid(mockEvent__invoice_paid__simple);

      expect(createOrderSpy).not.toHaveBeenCalled();
      expect(
        mockLog.warn.mock.calls.some((call: any[]) => typeof call[0] === 'string' && call[0].includes('unfrozen cart')),
      ).toBe(true);
      expect(mockLog.error).toHaveBeenCalledWith(
        expect.stringContaining('subscription underpayment guard'),
        expect.objectContaining({ stripeAmountPaid: 2000, cartTotalCentAmount: 7000 }),
      );
    });
  });

  describe('Subscription amount guard', () => {
    beforeEach(() => {
      const cartClient = require('../../src/services/commerce-tools/cart-client');
      cartClient.isCartFrozen.mockReturnValue(true);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(mockPayment__subscription_success);
      jest.spyOn(DefaultPaymentService.prototype, 'findPaymentsByInterfaceId').mockResolvedValue([]);
      jest.spyOn(DefaultPaymentService.prototype, 'hasTransactionInState').mockReturnValue(true);
      jest.spyOn(DefaultPaymentService.prototype, 'updatePayment').mockResolvedValue(mockPayment__subscription_success);
    });

    /** Runs invoice.paid with the given invoice and cart, and reports what the guard did. */
    const runPaidEvent = async (invoice: object, cart: object) => {
      jest.spyOn(CtPaymentCreationService.prototype, 'getStripeInvoiceExpanded').mockResolvedValue(invoice as any);
      jest.spyOn(paymentSDK.ctCartService, 'getCartByPaymentId').mockResolvedValue(cart as any);
      jest.spyOn(StripePaymentService.prototype, 'updateCartAddress').mockResolvedValue(cart as any);
      const createOrderSpy = jest.spyOn(StripePaymentService.prototype, 'createOrder').mockResolvedValue(undefined);

      await stripeSubscriptionService.processSubscriptionEventPaid(mockEvent__invoice_paid__simple);
      return createOrderSpy;
    };

    test('creates the order when the collected amount matches the cart total', async () => {
      const createOrderSpy = await runPaidEvent(guardedInvoice(), guardedCart({ centAmount: 2000 }));

      expect(createOrderSpy).toHaveBeenCalledWith(expect.objectContaining({ paymentState: 'Paid' }));
      expect(mockLog.error).not.toHaveBeenCalledWith(
        expect.stringContaining('subscription underpayment guard'),
        expect.anything(),
      );
    });

    test('pins the validated cart version so a cart that moved after validation cannot mint an order', async () => {
      const createOrderSpy = await runPaidEvent(guardedInvoice(), guardedCart({ centAmount: 2000, version: 7 }));

      expect(createOrderSpy).toHaveBeenCalledWith(expect.objectContaining({ expectedVersion: 7 }));
    });

    test('blocks the order when less was collected than the cart total', async () => {
      const createOrderSpy = await runPaidEvent(guardedInvoice(), guardedCart({ centAmount: 7000 }));

      expect(createOrderSpy).not.toHaveBeenCalled();
      expect(mockLog.error).toHaveBeenCalledWith(
        expect.stringContaining('order NOT created'),
        expect.objectContaining({ stripeAmountPaid: 2000, cartTotalCentAmount: 7000 }),
      );
    });

    // ADR-027: a blocked paid first cycle is HELD — collection paused in Stripe, the CT payment flagged — so the
    // subscription does not keep renewing with no order. Nothing is refunded, cancelled or overwritten.
    describe('hold on a blocked first cycle (ADR-027)', () => {
      const flagSpy = () =>
        jest.spyOn(PaymentClient, 'setPaymentStatusInterface').mockResolvedValue(mockPayment__subscription_success);

      beforeEach(() => {
        jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(mockPayment__subscription_success);
      });

      test('an amount block pauses collection (keep_as_draft) with a derived key, and flags the CT payment', async () => {
        const flag = flagSpy();
        const createOrderSpy = await runPaidEvent(guardedInvoice(), guardedCart({ centAmount: 7000 }));

        expect(createOrderSpy).not.toHaveBeenCalled();
        expect(Stripe.prototype.subscriptions.update).toHaveBeenCalledTimes(1);
        expect(Stripe.prototype.subscriptions.update).toHaveBeenCalledWith(
          'sub_123',
          {
            pause_collection: { behavior: 'keep_as_draft' },
            metadata: { ct_order_blocked: 'amount-mismatch', ct_order_blocked_invoice: expect.any(String) },
          },
          // The hold key keeps its exact format (ADR-027): hold-{cart}-{invoice}-{reason}.
          { idempotencyKey: 'hold-cart_123-in_123-amount-mismatch' },
        );
        expect(flag).toHaveBeenCalledWith(
          expect.anything(),
          'subscription_order_blocked',
          expect.stringContaining('amount-mismatch'),
        );
      });

      test('a drift block holds too, with its own reason', async () => {
        flagSpy();
        await runPaidEvent(guardedInvoice({ sealedTotal: 2000 }), guardedCart({ centAmount: 2500 }));

        expect(Stripe.prototype.subscriptions.update).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({ metadata: expect.objectContaining({ ct_order_blocked: 'cart-drift' }) }),
          expect.anything(),
        );
      });

      test('an unblocked first cycle is not held', async () => {
        const flag = flagSpy();
        const createOrderSpy = await runPaidEvent(guardedInvoice(), guardedCart({ centAmount: 2000 }));

        expect(createOrderSpy).toHaveBeenCalled();
        expect(Stripe.prototype.subscriptions.update).not.toHaveBeenCalled();
        expect(flag).not.toHaveBeenCalled();
      });

      // SB3-250: the money came from the subscription's Stripe customer; the order goes to the cart's commercetools
      // customer. A first cycle paid by someone else's Stripe customer (a shopper-written cus_ before the creation
      // check existed) is held, never turned into an order. The paying customer here is cus_SHX0WSoPAeiLqd (the
      // invoice and its subscription agree), and the cart belongs to OTHER_CUSTOMER.
      describe('customer-ownership guard (SB3-250)', () => {
        const OTHER_CUSTOMER = 'other-ct-customer-id';
        const PAYING_CUSTOMER = 'cus_SHX0WSoPAeiLqd';
        const otherCustomerCart = () => ({ ...guardedCart({ centAmount: 2000 }), customerId: OTHER_CUSTOMER });
        /** A first-cycle invoice paid by PAYING_CUSTOMER: the subscription's customer, and the invoice's unless given. */
        const paidInvoice = (invoiceCustomer: string = PAYING_CUSTOMER) => {
          const invoice = guardedInvoice({ customer: invoiceCustomer });
          (invoice.parent.subscription_details.subscription as Record<string, unknown>).customer = PAYING_CUSTOMER;
          return invoice;
        };
        const retrieve = () => Stripe.prototype.customers.retrieve as unknown as jest.Mock;
        const ownershipRefusals = () =>
          mockLog.error.mock.calls.filter(([m]) => String(m).includes('[STRIPE_SUBSCRIPTION_CUSTOMER_NOT_CART_OWNER]'));

        beforeEach(() => {
          // The real guard, not the stub the rest of this file runs with.
          (StripeSubscriptionService.prototype as unknown as { paidByOwner: jest.Mock }).paidByOwner.mockRestore();
          Stripe.prototype.customers = { retrieve: jest.fn() } as unknown as Stripe.CustomersResource;
        });

        test("the victim's Stripe customer paid for another customer's cart: no order, held as customer-mismatch", async () => {
          const flag = flagSpy();
          retrieve().mockResolvedValue({ id: PAYING_CUSTOMER, metadata: { ct_customer_id: 'victim-ct-customer-id' } });

          const createOrderSpy = await runPaidEvent(paidInvoice(), otherCustomerCart());

          expect(retrieve()).toHaveBeenCalledWith(PAYING_CUSTOMER);
          expect(createOrderSpy).not.toHaveBeenCalled();
          expect(ownershipRefusals()).toHaveLength(1);
          expect(Stripe.prototype.subscriptions.update).toHaveBeenCalledWith(
            'sub_123',
            {
              pause_collection: { behavior: 'keep_as_draft' },
              metadata: { ct_order_blocked: 'customer-mismatch', ct_order_blocked_invoice: expect.any(String) },
            },
            { idempotencyKey: 'hold-cart_123-in_123-customer-mismatch' },
          );
          expect(flag).toHaveBeenCalledWith(
            expect.anything(),
            'subscription_order_blocked',
            expect.stringContaining('customer-mismatch'),
          );
        });

        test.each([
          ['a Stripe customer with no ct_customer_id', { id: PAYING_CUSTOMER, metadata: {} }],
          ['a deleted Stripe customer', { id: PAYING_CUSTOMER, deleted: true }],
        ])('%s: no order, held', async (_, stripeCustomer) => {
          flagSpy();
          retrieve().mockResolvedValue(stripeCustomer);

          const createOrderSpy = await runPaidEvent(paidInvoice(), otherCustomerCart());

          expect(createOrderSpy).not.toHaveBeenCalled();
          expect(ownershipRefusals()).toHaveLength(1);
        });

        test('the invoice and the subscription name different Stripe customers: no order, nothing retrieved', async () => {
          flagSpy();
          const createOrderSpy = await runPaidEvent(paidInvoice('cus_Other'), otherCustomerCart());

          expect(retrieve()).not.toHaveBeenCalled();
          expect(createOrderSpy).not.toHaveBeenCalled();
          expect(ownershipRefusals()).toHaveLength(1);
        });

        test('a cart with no customer: no order', async () => {
          flagSpy();
          const createOrderSpy = await runPaidEvent(paidInvoice(), guardedCart({ centAmount: 2000 }));

          expect(createOrderSpy).not.toHaveBeenCalled();
          expect(ownershipRefusals()).toHaveLength(1);
        });

        test("control: the cart owner's own Stripe customer paid — the order is created, nothing held", async () => {
          const flag = flagSpy();
          retrieve().mockResolvedValue({ id: PAYING_CUSTOMER, metadata: { ct_customer_id: OTHER_CUSTOMER } });

          const createOrderSpy = await runPaidEvent(paidInvoice(), otherCustomerCart());

          expect(createOrderSpy).toHaveBeenCalledWith(expect.objectContaining({ paymentState: 'Paid' }));
          expect(Stripe.prototype.subscriptions.update).not.toHaveBeenCalled();
          expect(flag).not.toHaveBeenCalled();
          expect(ownershipRefusals()).toHaveLength(0);
        });

        test('a transient Stripe failure checking the customer: redelivered (non-2xx), nothing held, no order', async () => {
          const flag = flagSpy();
          retrieve().mockRejectedValue(Object.assign(new Error('socket hang up'), { type: 'StripeConnectionError' }));
          jest
            .spyOn(CtPaymentCreationService.prototype, 'getStripeInvoiceExpanded')
            .mockResolvedValue(paidInvoice() as any);
          jest.spyOn(paymentSDK.ctCartService, 'getCartByPaymentId').mockResolvedValue(otherCustomerCart() as any);
          const createOrderSpy = jest.spyOn(StripePaymentService.prototype, 'createOrder').mockResolvedValue(undefined);

          await expect(
            stripeSubscriptionService.processSubscriptionEventPaid(mockEvent__invoice_paid__simple),
          ).rejects.toThrow('Failed to check the subscription customer.');

          expect(createOrderSpy).not.toHaveBeenCalled();
          expect(Stripe.prototype.subscriptions.update).not.toHaveBeenCalled();
          expect(flag).not.toHaveBeenCalled();
        });

        // A first cycle whose payment had a pending charge (send_invoice, ACH still processing) and failed once:
        // invoice.payment_failed already minted a Failed order and the cart is Ordered. When a retry pays, the
        // ownership check must run before Charge Success is written — not where the order is minted, which this
        // cycle never reaches again ("Cart already ordered").
        describe('a first cycle paid by a retry after invoice.payment_failed ordered the cart', () => {
          const runRetriedFirstCycle = async () => {
            const updatePayment = jest
              .spyOn(DefaultPaymentService.prototype, 'updatePayment')
              .mockResolvedValue(mockPayment__subscription_success);
            const createOrderSpy = await runPaidEvent(paidInvoice(), { ...otherCustomerCart(), cartState: 'Ordered' });
            return { updatePayment, createOrderSpy };
          };

          test("paid by the victim's customer: no Charge written, no order, held and flagged", async () => {
            const flag = flagSpy();
            retrieve().mockResolvedValue({
              id: PAYING_CUSTOMER,
              metadata: { ct_customer_id: 'victim-ct-customer-id' },
            });

            const { updatePayment, createOrderSpy } = await runRetriedFirstCycle();

            expect(updatePayment).not.toHaveBeenCalled();
            expect(createOrderSpy).not.toHaveBeenCalled();
            expect(ownershipRefusals()).toHaveLength(1);
            expect(Stripe.prototype.subscriptions.update).toHaveBeenCalledWith(
              'sub_123',
              expect.objectContaining({ metadata: expect.objectContaining({ ct_order_blocked: 'customer-mismatch' }) }),
              { idempotencyKey: 'hold-cart_123-in_123-customer-mismatch' },
            );
            expect(flag).toHaveBeenCalledWith(
              expect.anything(),
              'subscription_order_blocked',
              expect.stringContaining('First cycle paid, no order (customer-mismatch)'),
            );
          });

          test("control: paid by the owner's customer — Charge Success written, checked once, nothing held", async () => {
            const flag = flagSpy();
            retrieve().mockResolvedValue({ id: PAYING_CUSTOMER, metadata: { ct_customer_id: OTHER_CUSTOMER } });

            const { updatePayment } = await runRetriedFirstCycle();

            expect(updatePayment).toHaveBeenCalled();
            expect(retrieve()).toHaveBeenCalledTimes(1);
            expect(Stripe.prototype.subscriptions.update).not.toHaveBeenCalled();
            expect(flag).not.toHaveBeenCalled();
          });
        });

        // Only a definitive answer about the customer may hold a cycle: a missing customer (Stripe's real
        // resource_missing shape) is one; a permission or authentication error says nothing about ownership.
        test('the paying customer no longer exists (resource_missing, 404): no order, held', async () => {
          flagSpy();
          retrieve().mockRejectedValue(
            Object.assign(new Error('No such customer: cus_SHX0WSoPAeiLqd'), {
              type: 'StripeInvalidRequestError',
              statusCode: 404,
              code: 'resource_missing',
            }),
          );

          const createOrderSpy = await runPaidEvent(paidInvoice(), otherCustomerCart());

          expect(createOrderSpy).not.toHaveBeenCalled();
          expect(ownershipRefusals()).toHaveLength(1);
          expect(Stripe.prototype.subscriptions.update).toHaveBeenCalledWith(
            'sub_123',
            expect.objectContaining({ metadata: expect.objectContaining({ ct_order_blocked: 'customer-mismatch' }) }),
            expect.anything(),
          );
        });

        test.each([
          ['a permission error (restricted key)', { type: 'StripePermissionError', statusCode: 403 }],
          ['an authentication error (revoked key)', { type: 'StripeAuthenticationError', statusCode: 401 }],
          [
            'another invalid request',
            { type: 'StripeInvalidRequestError', statusCode: 400, code: 'parameter_invalid' },
          ],
        ])('%s checking the customer: redelivered, nothing held, no order', async (_, shape) => {
          const flag = flagSpy();
          retrieve().mockRejectedValue(Object.assign(new Error('Stripe refused'), shape));

          await expect(runPaidEvent(paidInvoice(), otherCustomerCart())).rejects.toThrow(
            'Failed to check the subscription customer.',
          );

          expect(Stripe.prototype.subscriptions.update).not.toHaveBeenCalled();
          expect(flag).not.toHaveBeenCalled();
        });

        // AC-3: the guard is not limited to the first cycle. A subscription created on a victim's customer before
        // the creation check existed keeps renewing; each renewal's order would go to the subscription's
        // ct_customer_id (another customer). Every such cycle writes nothing and is held.
        describe('renewals (billing_reason subscription_cycle)', () => {
          const renewalInvoice = () => {
            const invoice = paidInvoice() as any;
            invoice.billing_reason = 'subscription_cycle';
            invoice.id = 'in_cycle_2';
            invoice.parent.subscription_details.metadata = {
              ...invoice.parent.subscription_details.metadata,
              ct_customer_id: OTHER_CUSTOMER,
              cart_id: 'cart_123',
            };
            return invoice;
          };
          let createNewOrder: jest.Mock;
          let addToOrder: jest.Mock;
          let updatePayment: jest.SpiedFunction<typeof DefaultPaymentService.prototype.updatePayment>;

          const runRenewal = async (mode: 'createOrder' | 'addPaymentToOrder') => {
            setupMockConfig({ subscriptionPaymentHandling: mode });
            jest.spyOn(DefaultPaymentService.prototype, 'hasTransactionInState').mockReturnValue(false);
            jest
              .spyOn(CtPaymentCreationService.prototype, 'getStripeInvoiceExpanded')
              .mockResolvedValue(renewalInvoice());
            return stripeSubscriptionService.processSubscriptionEventPaid(mockEvent__invoice_paid__simple);
          };

          beforeEach(() => {
            const internals = StripeSubscriptionService.prototype as any;
            createNewOrder = jest
              .spyOn(internals, 'handleSubscriptionPaymentCreateNewOrder')
              .mockResolvedValue('renewal-payment' as never) as unknown as jest.Mock;
            addToOrder = jest
              .spyOn(internals, 'handlePaidSubscriptionPaymentWithCart')
              .mockResolvedValue(true as never) as unknown as jest.Mock;
            updatePayment = jest
              .spyOn(DefaultPaymentService.prototype, 'updatePayment')
              .mockResolvedValue(mockPayment__subscription_success);
          });

          test.each(['createOrder', 'addPaymentToOrder'] as const)(
            "%s: a renewal paid by the victim's customer writes nothing and is held as customer-mismatch",
            async (mode) => {
              const flag = flagSpy();
              retrieve().mockResolvedValue({
                id: PAYING_CUSTOMER,
                metadata: { ct_customer_id: 'victim-ct-customer-id' },
              });

              await runRenewal(mode);

              expect(retrieve()).toHaveBeenCalledWith(PAYING_CUSTOMER);
              expect(createNewOrder).not.toHaveBeenCalled();
              expect(addToOrder).not.toHaveBeenCalled();
              expect(updatePayment).not.toHaveBeenCalled();
              expect(ownershipRefusals()).toHaveLength(1);
              expect(Stripe.prototype.subscriptions.update).toHaveBeenCalledWith(
                'sub_123',
                {
                  pause_collection: { behavior: 'keep_as_draft' },
                  metadata: { ct_order_blocked: 'customer-mismatch', ct_order_blocked_invoice: 'in_cycle_2' },
                },
                { idempotencyKey: 'hold-cart_123-in_cycle_2-customer-mismatch' },
              );
              expect(flag).toHaveBeenCalledWith(
                expect.anything(),
                'subscription_order_blocked',
                expect.stringContaining('Renewal paid, no order (customer-mismatch)'),
              );
            },
          );

          test.each(['createOrder', 'addPaymentToOrder'] as const)(
            "control, %s: the subscription owner's own customer paid — the renewal proceeds, nothing held",
            async (mode) => {
              const flag = flagSpy();
              retrieve().mockResolvedValue({ id: PAYING_CUSTOMER, metadata: { ct_customer_id: OTHER_CUSTOMER } });

              await runRenewal(mode);

              expect(mode === 'createOrder' ? createNewOrder : addToOrder).toHaveBeenCalled();
              expect(Stripe.prototype.subscriptions.update).not.toHaveBeenCalled();
              expect(flag).not.toHaveBeenCalled();
              expect(ownershipRefusals()).toHaveLength(0);
            },
          );

          // A renewal whose first attempt failed and a retry then paid: on a pre-Basil STRIPE_API_VERSION the invoice
          // carries its payment_intent, invoice.payment_failed already created the cycle's own CT payment, and this
          // invoice.paid resolves to it (isPaymentFailed). The guard must still run before any transaction is written.
          describe('a renewal paid by a retry after a failed attempt (pre-Basil API version)', () => {
            const cyclePayment = { ...mockPayment__subscription_success, id: 'ct_payment_cycle_2', version: 3 };
            const runRetriedRenewal = async (mode: 'createOrder' | 'addPaymentToOrder') => {
              setupMockConfig({ subscriptionPaymentHandling: mode });
              jest.spyOn(DefaultPaymentService.prototype, 'hasTransactionInState').mockReturnValue(false);
              jest
                .spyOn(DefaultPaymentService.prototype, 'findPaymentsByInterfaceId')
                .mockResolvedValue([cyclePayment]);
              jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(cyclePayment);
              const invoice = renewalInvoice();
              invoice.payment_intent = { id: 'pi_cycle_2', status: 'succeeded' };
              jest.spyOn(CtPaymentCreationService.prototype, 'getStripeInvoiceExpanded').mockResolvedValue(invoice);
              const createOrderSpy = jest
                .spyOn(StripePaymentService.prototype, 'createOrder')
                .mockResolvedValue(undefined);
              await stripeSubscriptionService.processSubscriptionEventPaid(mockEvent__invoice_paid__simple);
              return createOrderSpy;
            };

            test.each(['createOrder', 'addPaymentToOrder'] as const)(
              "%s: paid by the victim's customer — no Charge written, no order, held on the cycle's payment",
              async (mode) => {
                const flag = flagSpy();
                retrieve().mockResolvedValue({
                  id: PAYING_CUSTOMER,
                  metadata: { ct_customer_id: 'victim-ct-customer-id' },
                });

                const createOrderSpy = await runRetriedRenewal(mode);

                expect(updatePayment).not.toHaveBeenCalled();
                expect(createOrderSpy).not.toHaveBeenCalled();
                expect(createNewOrder).not.toHaveBeenCalled();
                expect(addToOrder).not.toHaveBeenCalled();
                expect(ownershipRefusals()).toHaveLength(1);
                expect(Stripe.prototype.subscriptions.update).toHaveBeenCalledWith(
                  'sub_123',
                  expect.objectContaining({
                    metadata: expect.objectContaining({ ct_order_blocked: 'customer-mismatch' }),
                  }),
                  { idempotencyKey: 'hold-cart_123-in_cycle_2-customer-mismatch' },
                );
                expect(flag).toHaveBeenCalledWith(
                  expect.objectContaining({ id: 'ct_payment_cycle_2' }),
                  'subscription_order_blocked',
                  expect.stringContaining('Renewal paid, no order (customer-mismatch)'),
                );
              },
            );

            test("control: paid by the owner's customer — the Charge is written as before, nothing held", async () => {
              const flag = flagSpy();
              retrieve().mockResolvedValue({ id: PAYING_CUSTOMER, metadata: { ct_customer_id: OTHER_CUSTOMER } });

              await runRetriedRenewal('createOrder');

              expect(updatePayment).toHaveBeenCalled();
              expect(Stripe.prototype.subscriptions.update).not.toHaveBeenCalled();
              expect(flag).not.toHaveBeenCalled();
            });
          });

          // The flag lands on the payment the subscription points at, which on a renewal already has its order and
          // may carry its own status. ADR-027 lets an ACH late return replace this flag; the same precedence holds the
          // other way round, so the hold never overwrites it (the Stripe metadata records the hold).
          test('the hold keeps a status the payment already carries (an ACH late return), and still pauses', async () => {
            const flag = flagSpy();
            retrieve().mockResolvedValue({
              id: PAYING_CUSTOMER,
              metadata: { ct_customer_id: 'victim-ct-customer-id' },
            });
            jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue({
              ...mockPayment__subscription_success,
              paymentStatus: { interfaceCode: 'ach_late_return', interfaceText: 'ACH late return after settlement' },
            } as any);

            await runRenewal('createOrder');

            expect(Stripe.prototype.subscriptions.update).toHaveBeenCalledTimes(1);
            expect(flag).not.toHaveBeenCalled();
            expect(mockLog.error).toHaveBeenCalledWith(
              expect.stringContaining('already carries another status, kept'),
              expect.objectContaining({ keptInterfaceCode: 'ach_late_return', reason: 'customer-mismatch' }),
            );
          });

          test('the hold re-flags a payment already flagged by an earlier hold', async () => {
            const flag = flagSpy();
            retrieve().mockResolvedValue({
              id: PAYING_CUSTOMER,
              metadata: { ct_customer_id: 'victim-ct-customer-id' },
            });
            jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue({
              ...mockPayment__subscription_success,
              paymentStatus: { interfaceCode: 'subscription_order_blocked' },
            } as any);

            await runRenewal('createOrder');

            expect(flag).toHaveBeenCalledWith(expect.anything(), 'subscription_order_blocked', expect.any(String));
          });

          test('a non-customer-mismatch reason is still never held on a renewal (ADR-027 unchanged)', async () => {
            flagSpy();
            const holder = (stripeSubscriptionService as any).holdBlockedFirstCycle.bind(stripeSubscriptionService);
            await holder({
              invoice: renewalInvoice(),
              subscription: { id: 'sub_123' },
              paymentId: 'ct_payment_123',
              cartId: 'cart_123',
              reason: 'amount-mismatch',
            });
            expect(Stripe.prototype.subscriptions.update).not.toHaveBeenCalled();
          });
        });
      });

      test('a mismatch the guard only logs (trial) is not held', async () => {
        flagSpy();
        await runPaidEvent(guardedInvoice({ trial_end: 1800000000 }), guardedCart({ centAmount: 7000 }));

        expect(Stripe.prototype.subscriptions.update).not.toHaveBeenCalled();
      });

      // A transient Stripe failure is redelivered (stripe-node may already have retried it — utils.ts isTransientStripeError).
      test.each([
        ['a connection error', { type: 'StripeConnectionError', message: 'socket hang up' }],
        ['a Stripe 5xx', { type: 'StripeAPIError', statusCode: 500, message: 'internal' }],
        ['a rate limit / lock timeout', { type: 'StripeRateLimitError', statusCode: 429, message: 'lock_timeout' }],
        ['a conflict', { type: 'StripeInvalidRequestError', statusCode: 409, message: 'concurrent request' }],
      ])('a transient pause failure (%s) makes the webhook fail, so Stripe redelivers', async (_case, stripeError) => {
        const flag = flagSpy();
        (Stripe.prototype.subscriptions.update as jest.Mock).mockImplementation(() =>
          Promise.reject(Object.assign(new Error(stripeError.message), stripeError)),
        );

        await expect(runPaidEvent(guardedInvoice(), guardedCart({ centAmount: 7000 }))).rejects.toMatchObject({
          name: 'SubscriptionHoldFailedError',
        });
        expect(flag).not.toHaveBeenCalled();
      });

      // A permanent refusal (measured: a canceled subscription answers invalid_request_error) cannot succeed on
      // redelivery: it is logged, the CT payment is still flagged, and the webhook does not fail.
      test('a permanent pause refusal is logged, still flags the CT payment, and does not fail the webhook', async () => {
        const flag = flagSpy();
        (Stripe.prototype.subscriptions.update as jest.Mock).mockImplementation(() =>
          Promise.reject(
            Object.assign(new Error('A canceled subscription can only update its cancellation_details and metadata.'), {
              type: 'StripeInvalidRequestError',
              statusCode: 400,
              code: 'invalid_canceled_subscription_fields',
            }),
          ),
        );

        await expect(runPaidEvent(guardedInvoice(), guardedCart({ centAmount: 7000 }))).resolves.toBeDefined();
        expect(flag).toHaveBeenCalledWith(
          expect.anything(),
          'subscription_order_blocked',
          expect.stringContaining('Stripe refused the pause'),
        );
        expect(mockLog.error).toHaveBeenCalledWith(
          expect.stringContaining('Stripe refused to pause collection (permanent)'),
          expect.anything(),
        );
      });

      // A transient CT failure on the flag is redelivered (ADR-015); the pause is idempotent, so repeating it is safe.
      // A real commercetools version conflict carries ConcurrentModification / 409 in `code` and `statusCode`, not in
      // its message (utils.ts isRetryableCtError) — so the test uses that shape, not a message that spells the words.
      test.each([
        [
          'a real commercetools 409 (structured fields only)',
          Object.assign(new Error('Object pay-1 has a different version than expected. Expected: 3 - Actual: 4.'), {
            code: 'ConcurrentModification',
            statusCode: 409,
          }),
        ],
        ['a 503', Object.assign(new Error('Service Unavailable'), { statusCode: 503 })],
      ])(
        'a transient failure of the CT flag (%s) makes the webhook fail, so Stripe redelivers',
        async (_case, ctError) => {
          jest.spyOn(PaymentClient, 'setPaymentStatusInterface').mockRejectedValue(ctError);

          await expect(runPaidEvent(guardedInvoice(), guardedCart({ centAmount: 7000 }))).rejects.toMatchObject({
            name: 'SubscriptionHoldFailedError',
          });
          expect(Stripe.prototype.subscriptions.update).toHaveBeenCalledTimes(1);
        },
      );

      // SB3-287: the shared classifier decides by status, so a 5xx or a request that got no answer on the flag is
      // redelivered too; a 404 stays permanent. setPaymentStatusInterface posts through the raw commercetools client
      // (payment-client.ts), not the payments SDK, so its rejections carry `statusCode` (never `httpErrorStatus`), and
      // a network failure is the client's plain `{ body: null, error }` object with status 0.
      test.each([
        [
          'a commercetools 500 (statusCode)',
          Object.assign(new Error('Internal Server Error'), { statusCode: 500 }),
          true,
        ],
        ['a commercetools 504 (statusCode)', Object.assign(new Error('Gateway Timeout'), { statusCode: 504 }), true],
        [
          "the commercetools client's network failure (plain object, status 0)",
          { body: null, error: { code: 'NetworkError', statusCode: 0, message: 'fetch failed' } },
          true,
        ],
        ['a commercetools 404 (statusCode)', Object.assign(new Error('Not found'), { statusCode: 404 }), false],
      ])('a failure of the CT flag: %s → redelivered %s', async (_case, ctError, redelivered) => {
        jest.spyOn(PaymentClient, 'setPaymentStatusInterface').mockRejectedValue(ctError);

        const outcome = runPaidEvent(guardedInvoice(), guardedCart({ centAmount: 7000 }));
        if (redelivered) {
          await expect(outcome).rejects.toMatchObject({ name: 'SubscriptionHoldFailedError' });
        } else {
          await expect(outcome).resolves.toBeDefined();
        }
        expect(Stripe.prototype.subscriptions.update).toHaveBeenCalledTimes(1);
      });

      test('a permanent failure of the CT flag is logged and does not fail the webhook (the Stripe metadata records the case)', async () => {
        jest.spyOn(PaymentClient, 'setPaymentStatusInterface').mockRejectedValue(new Error('ct down'));

        await expect(runPaidEvent(guardedInvoice(), guardedCart({ centAmount: 7000 }))).resolves.toBeDefined();
        expect(Stripe.prototype.subscriptions.update).toHaveBeenCalledTimes(1);
        expect(mockLog.error).toHaveBeenCalledWith(
          expect.stringContaining('flagging the commercetools payment failed'),
          expect.anything(),
        );
      });

      // When Stripe refused the pause, no metadata exists, so a failed flag leaves the log as the only record: it must
      // carry everything the runbook needs to find the subscription.
      test('a refused pause plus a failed CT flag logs the only record, with the cart, payment, invoice and subscription', async () => {
        (Stripe.prototype.subscriptions.update as jest.Mock).mockImplementation(() =>
          Promise.reject(Object.assign(new Error('canceled'), { type: 'StripeInvalidRequestError', statusCode: 400 })),
        );
        jest.spyOn(PaymentClient, 'setPaymentStatusInterface').mockRejectedValue(new Error('ct down'));

        await expect(runPaidEvent(guardedInvoice(), guardedCart({ centAmount: 7000 }))).resolves.toBeDefined();
        expect(mockLog.error).toHaveBeenCalledWith(
          expect.stringContaining('this log is the only record'),
          expect.objectContaining({
            ctCartId: expect.any(String),
            paymentId: expect.any(String),
            invoiceId: expect.any(String),
            stripeSubscriptionId: expect.any(String),
          }),
        );
      });
    });

    test('blocks the order when the currency does not match', async () => {
      const createOrderSpy = await runPaidEvent(guardedInvoice({ currency: 'eur' }), guardedCart({ centAmount: 2000 }));

      expect(createOrderSpy).not.toHaveBeenCalled();
    });

    // SB3-285: ISK is whole units in commercetools and two-decimal in Stripe — 50,000 ISK is a Stripe total of 5,000,000.
    // SB3-307 (R-159): Stripe rounds each MGA Price on its own and multiplies by the quantity, so the guard
    // compares the invoice with the sum Stripe bills, not with one round-up of the cart total.
    describe('MGA with a fraction of an ariary (SB3-307)', () => {
      const mga = (centAmount: number) => ({
        type: 'centPrecision',
        currencyCode: 'MGA',
        centAmount,
        fractionDigits: 2,
      });
      const mgaLine = (unit: number, quantity: number) => ({
        quantity,
        price: { value: mga(unit) },
        totalPrice: mga(unit * quantity),
      });
      const cartWith = (lines: ReturnType<typeof mgaLine>[]) => ({
        ...guardedCart({ centAmount: 0 }),
        lineItems: lines,
        totalPrice: mga(lines.reduce((sum, line) => sum + line.totalPrice.centAmount, 0)),
      });

      test('creates the order for 849.15 x 2 billed as 850 x 2 = 1700', async () => {
        const createOrderSpy = await runPaidEvent(
          guardedInvoice({ currency: 'mga', amount_paid: 1700 }),
          cartWith([mgaLine(84915, 2)]),
        );

        expect(createOrderSpy).toHaveBeenCalledWith(expect.objectContaining({ paymentState: 'Paid' }));
      });

      test('creates the order for two fractional lines billed 850 + 101 = 951', async () => {
        const createOrderSpy = await runPaidEvent(
          guardedInvoice({ currency: 'mga', amount_paid: 951 }),
          cartWith([mgaLine(84915, 1), mgaLine(10050, 1)]),
        );

        expect(createOrderSpy).toHaveBeenCalledWith(expect.objectContaining({ paymentState: 'Paid' }));
      });

      // R-231 (SB3-307): with a percentage cart code, Stripe discounts the subtotal of the Prices it bills, already
      // rounded line by line, once and half-up (measured in test mode 2026-12-14: 850 x 3 at 50% → 1275; 997 at
      // 50% → 498; 33.33% on 851 + 300 + 1 → 768). The guard expects S − roundHalfUp(S x p), never less than the
      // commercetools total.
      const mgaPercentCode = (permyriad: number, targetType = 'totalPrice') => ({
        state: 'MatchesCart',
        discountCode: {
          id: 'dc_mga',
          obj: {
            id: 'dc_mga',
            cartDiscounts: [{ obj: { target: { type: targetType }, value: { type: 'relative', permyriad } } }],
          },
        },
      });
      const discountedInvoice = (total: number) =>
        guardedInvoice({
          currency: 'mga',
          amount_paid: total,
          total_discount_amounts: [{ amount: 1, discount: 'di_1' }],
        });
      const withCode = (cart: ReturnType<typeof cartWith>, code: object, centAmount: number) => ({
        ...cart,
        discountCodes: [code],
        totalPrice: mga(centAmount),
      });

      test('R-231: an MGA invoice with a percentage cart code is expected as Stripe discounts it (849.15 x 3 at 50% → 1275)', async () => {
        // commercetools: 2547.45 at 50% = 1273.73; Stripe: 850 x 3 = 2550 at 50% = 1275.
        const createOrderSpy = await runPaidEvent(
          discountedInvoice(1275),
          withCode(cartWith([mgaLine(84915, 3)]), mgaPercentCode(5000), 127373),
        );

        expect(createOrderSpy).toHaveBeenCalledWith(expect.objectContaining({ paymentState: 'Paid' }));
      });

      test('R-231: the percentage is rounded half-up on the subtotal (997 at 50% → 498)', async () => {
        const createOrderSpy = await runPaidEvent(
          discountedInvoice(498),
          withCode(cartWith([mgaLine(99650, 1)]), mgaPercentCode(5000), 49825),
        );

        expect(createOrderSpy).toHaveBeenCalledWith(expect.objectContaining({ paymentState: 'Paid' }));
      });

      test('R-231: an unexpanded discount code is read from the expanded cart', async () => {
        const cartClient = require('../../src/services/commerce-tools/cart-client');
        const expanded = withCode(cartWith([mgaLine(84915, 3)]), mgaPercentCode(5000), 127373);
        cartClient.getCartExpanded.mockResolvedValue(expanded);
        const unexpanded = { ...expanded, discountCodes: [{ state: 'MatchesCart', discountCode: { id: 'dc_mga' } }] };

        const createOrderSpy = await runPaidEvent(discountedInvoice(1275), unexpanded);

        expect(cartClient.getCartExpanded).toHaveBeenCalledWith('cart_123');
        expect(createOrderSpy).toHaveBeenCalledWith(expect.objectContaining({ paymentState: 'Paid' }));
      });

      test('R-231: never expects less than the commercetools total, so a short payment is still blocked', async () => {
        // 1273.73 in commercetools → at least 1274 − 1 (tolerance) = 1273 must be collected.
        const createOrderSpy = await runPaidEvent(
          discountedInvoice(1272),
          withCode(cartWith([mgaLine(84915, 3)]), mgaPercentCode(5000), 127373),
        );

        expect(createOrderSpy).not.toHaveBeenCalled();
      });

      test('R-231: an invoice the percentage formula does not explain is still blocked (1277 for 1275)', async () => {
        const createOrderSpy = await runPaidEvent(
          discountedInvoice(1277),
          withCode(cartWith([mgaLine(84915, 3)]), mgaPercentCode(5000), 127373),
        );

        expect(createOrderSpy).not.toHaveBeenCalled();
      });

      test('R-231: custom line items and shipping are part of the subtotal Stripe discounts (849.15 + 100.50 + 50.25 at 50% → 501)', async () => {
        // Stripe bills 850 + 101 + 51 = 1002 and takes 501 off; commercetools: 1000.00 at 50% = 500.00.
        const cart = {
          ...withCode(cartWith([mgaLine(84915, 1)]), mgaPercentCode(5000), 50000),
          customLineItems: [{ totalPrice: mga(10050) }],
          shippingInfo: { price: mga(5025) },
        };

        const createOrderSpy = await runPaidEvent(discountedInvoice(501), cart);

        expect(createOrderSpy).toHaveBeenCalledWith(expect.objectContaining({ paymentState: 'Paid' }));
      });

      test('R-231: a single-line relative line-item code (ADR-026 base case) is expected as an invoice-wide coupon', async () => {
        const code = mgaPercentCode(5000, 'lineItems');
        const cartDiscountId = 'cd_mga';
        (code.discountCode.obj.cartDiscounts[0] as Record<string, unknown>).id = cartDiscountId;
        const line = {
          ...mgaLine(99650, 1),
          discountedPricePerQuantity: [
            { quantity: 1, discountedPrice: { includedDiscounts: [{ discount: { id: cartDiscountId } }] } },
          ],
        };

        const createOrderSpy = await runPaidEvent(
          discountedInvoice(498),
          withCode(cartWith([line] as ReturnType<typeof mgaLine>[]), code, 49825),
        );

        expect(createOrderSpy).toHaveBeenCalledWith(expect.objectContaining({ paymentState: 'Paid' }));
      });

      test('R-231: a code that cannot be read leaves the line-by-line expectation, with a warning', async () => {
        const cartClient = require('../../src/services/commerce-tools/cart-client');
        cartClient.getCartExpanded.mockRejectedValue(new Error('ct down'));
        const unexpanded = {
          ...withCode(cartWith([mgaLine(84915, 3)]), mgaPercentCode(5000), 127373),
          discountCodes: [{ state: 'MatchesCart', discountCode: { id: 'dc_mga' } }],
        };

        // Line by line: 127373 + 3 x 85 = 127628 → 1277. Stripe's 1275 is 2 off: blocked, as before R-231.
        const blocked = await runPaidEvent(discountedInvoice(1275), unexpanded);
        expect(blocked).not.toHaveBeenCalled();
        expect(mockLog.warn).toHaveBeenCalledWith(
          expect.stringContaining('could not be read'),
          expect.objectContaining({ ctCartId: 'cart_123' }),
        );
      });

      test('R-231: a code that is not invoice-wide does not change the expected total', async () => {
        // A line-item code on a cart of 3 units is refused at checkout (ADR-026); if such a cart reaches the
        // guard, the expected total stays the line-by-line sum, and Stripe's 1275 does not match it.
        const createOrderSpy = await runPaidEvent(
          discountedInvoice(1275),
          withCode(cartWith([mgaLine(84915, 3)]), mgaPercentCode(5000, 'lineItems'), 127373),
        );

        expect(createOrderSpy).not.toHaveBeenCalled();
      });

      test('still blocks an invoice that collected less than Stripe would bill (1699 for 1700)', async () => {
        const createOrderSpy = await runPaidEvent(
          guardedInvoice({ currency: 'mga', amount_paid: 1699 }),
          cartWith([mgaLine(84915, 2)]),
        );

        expect(createOrderSpy).not.toHaveBeenCalled();
      });
    });

    describe.each([
      ['ISK', 50000, 5000000],
      ['UGX', 500000, 50000000],
    ])('%s (SB3-285)', (currencyCode, centAmount, stripeAmount) => {
      const cartIn = () => ({
        ...guardedCart({ centAmount }),
        totalPrice: { type: 'centPrecision', currencyCode, centAmount, fractionDigits: 0 },
      });
      const currency = currencyCode.toLowerCase();

      test('blocks the order when the invoice collected 1% of the cart', async () => {
        const createOrderSpy = await runPaidEvent(guardedInvoice({ currency, amount_paid: centAmount }), cartIn());

        expect(createOrderSpy).not.toHaveBeenCalled();
      });

      test('creates the order when the invoice collected the full value', async () => {
        const createOrderSpy = await runPaidEvent(guardedInvoice({ currency, amount_paid: stripeAmount }), cartIn());

        expect(createOrderSpy).toHaveBeenCalledWith(expect.objectContaining({ paymentState: 'Paid' }));
      });
    });

    // The legitimate-divergence matrix. In each of these a first invoice may differ from the cart
    // total by design, so the guard must log and still create the order — blocking here would reject
    // honest business, which is the false-positive failure mode.
    test.each([
      ['a trial subscription', guardedInvoice({ trial_end: 1800000000 })],
      ['a recurring cycle', guardedInvoice({ billing_reason: 'subscription_cycle' })],
      ['send_invoice collection', guardedInvoice({ collection_method: 'send_invoice' })],
      ['a zero first invoice (free anchor days)', guardedInvoice({ amount_paid: 0 })],
    ])('logs but still creates the order for %s', async (_case, invoice) => {
      const createOrderSpy = await runPaidEvent(invoice, guardedCart({ centAmount: 7000 }));

      expect(createOrderSpy).toHaveBeenCalled();
      expect(mockLog.warn).toHaveBeenCalledWith(
        expect.stringContaining('flagged for reconciliation'),
        expect.anything(),
      );
    });

    // ADR-026: a discounted invoice no longer exempts the amount guard. The subscription rule refuses every
    // non-total-price discount upstream, so a discounted first invoice must still equal the cart total.
    test('blocks the order when a discounted invoice collected less than the cart total (ADR-026)', async () => {
      const createOrderSpy = await runPaidEvent(
        guardedInvoice({ total_discount_amounts: [{ amount: 500, discount: 'di_1' }] }),
        guardedCart({ centAmount: 7000 }),
      );

      expect(createOrderSpy).not.toHaveBeenCalled();
      expect(mockLog.error).toHaveBeenCalledWith(
        expect.stringContaining('order NOT created'),
        expect.objectContaining({ stripeAmountPaid: 2000, cartTotalCentAmount: 7000 }),
      );
    });

    test('creates the order when a discounted invoice matches the cart total', async () => {
      const createOrderSpy = await runPaidEvent(
        guardedInvoice({ total_discount_amounts: [{ amount: 500, discount: 'di_1' }] }),
        guardedCart({ centAmount: 2000 }),
      );

      expect(createOrderSpy).toHaveBeenCalledWith(expect.objectContaining({ paymentState: 'Paid' }));
    });

    // Stripe rounds a percentage coupon once, half-up, on the subtotal; commercetools rounds HalfEven by default.
    // They meet within one minor unit whatever the number of lines (measured in test mode), so the tolerance on
    // a discounted invoice is a constant 1 (ADR-026 addendum, A8).
    test('allows a 1-minor-unit rounding difference on a discounted invoice, and logs it', async () => {
      const createOrderSpy = await runPaidEvent(
        guardedInvoice({ amount_paid: 1999, discounts: ['di_1'], lines: { data: [{ id: 'il_1' }, { id: 'il_2' }] } }),
        guardedCart({ centAmount: 2000 }),
      );
      expect(createOrderSpy).toHaveBeenCalled();
      // The rounding cent is accepted but surfaced, never swallowed (a provider/platform divergence is logged).
      expect(mockLog.warn).toHaveBeenCalledWith(
        expect.stringContaining('within the rounding tolerance'),
        expect.objectContaining({ rawDifference: -1, toleranceMinorUnits: 1 }),
      );
    });

    test('blocks a 2-minor-unit difference on a discounted invoice, however many lines it has', async () => {
      const createOrderSpy = await runPaidEvent(
        guardedInvoice({
          amount_paid: 1998,
          discounts: ['di_1'],
          lines: { data: [{ id: 'il_1' }, { id: 'il_2' }, { id: 'il_3' }] },
        }),
        guardedCart({ centAmount: 2000 }),
      );
      expect(createOrderSpy).not.toHaveBeenCalled();
      expect(mockLog.error).toHaveBeenCalledWith(
        expect.stringContaining('order NOT created'),
        expect.objectContaining({ rawDifference: -2, toleranceMinorUnits: 1 }),
      );
    });

    test('allows no rounding difference on an undiscounted invoice', async () => {
      const createOrderSpy = await runPaidEvent(
        guardedInvoice({ amount_paid: 1999 }),
        guardedCart({ centAmount: 2000 }),
      );
      expect(createOrderSpy).not.toHaveBeenCalled();
    });

    test('an exact-match discounted invoice logs nothing about a rounding difference', async () => {
      await runPaidEvent(
        guardedInvoice({ amount_paid: 2000, discounts: ['di_1'], lines: { data: [{ id: 'il_1' }, { id: 'il_2' }] } }),
        guardedCart({ centAmount: 2000 }),
      );
      expect(mockLog.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('within the rounding tolerance'),
        expect.anything(),
      );
    });

    // A7: the guard compares the invoice total, not what the customer balance left to collect (measured in test
    // mode: a −500 credit leaves total 2000 and amount_paid 1500; a +300 debt, amount_paid 2300).
    test.each([
      ['a partial credit balance', 1500],
      ['a debt balance', 2300],
      ['a full credit balance (nothing collected)', 0],
    ])('creates the order when %s moves amount_paid but the total matches the cart', async (_case, amountPaid) => {
      const createOrderSpy = await runPaidEvent(
        guardedInvoice({ amount_paid: amountPaid, total: 2000, starting_balance: amountPaid - 2000 }),
        guardedCart({ centAmount: 2000 }),
      );
      expect(createOrderSpy).toHaveBeenCalled();
      expect(mockLog.warn).toHaveBeenCalledWith(
        expect.stringContaining('customer balance applied'),
        expect.objectContaining({ stripeTotal: 2000, stripeAmountPaid: amountPaid }),
      );
    });

    test('still blocks a fully-credited invoice whose total does not match the cart', async () => {
      const createOrderSpy = await runPaidEvent(
        guardedInvoice({ amount_paid: 0, total: 1000, starting_balance: -1000 }),
        guardedCart({ centAmount: 2000 }),
      );
      expect(createOrderSpy).not.toHaveBeenCalled();
    });

    // A3: a first invoice Stripe prorated up to a billing anchor is not the cart's full price by design.
    test.each([
      [
        'a line Stripe marks as a proration',
        guardedInvoice({
          amount_paid: 968,
          lines: { data: [{ id: 'il_1', parent: { subscription_item_details: { proration: true } } }] },
        }),
      ],
      [
        'an anchor that is not the start date',
        (() => {
          const invoice = guardedInvoice({ amount_paid: 968 });
          const subscription = invoice.parent.subscription_details.subscription as Record<string, unknown>;
          subscription.billing_cycle_anchor = 1800000000;
          subscription.start_date = 1799000000;
          return invoice;
        })(),
      ],
    ])('creates the order for a prorated first invoice (%s)', async (_case, invoice) => {
      const createOrderSpy = await runPaidEvent(invoice, guardedCart({ centAmount: 4000 }));
      expect(createOrderSpy).toHaveBeenCalled();
    });

    test('still blocks a non-prorated first invoice that does not match the cart', async () => {
      const invoice = guardedInvoice({ amount_paid: 968, lines: { data: [{ id: 'il_1', parent: null }] } });
      const subscription = invoice.parent.subscription_details.subscription as Record<string, unknown>;
      subscription.billing_cycle_anchor = 1799000000;
      subscription.start_date = 1799000000;
      const createOrderSpy = await runPaidEvent(invoice, guardedCart({ centAmount: 4000 }));
      expect(createOrderSpy).not.toHaveBeenCalled();
    });

    test('still blocks a gap larger than the rounding tolerance on a discounted invoice', async () => {
      const createOrderSpy = await runPaidEvent(
        guardedInvoice({ amount_paid: 1000, discounts: ['di_1'], lines: { data: [{ id: 'il_1' }, { id: 'il_2' }] } }),
        guardedCart({ centAmount: 2000 }),
      );
      expect(createOrderSpy).not.toHaveBeenCalled();
      expect(mockLog.error).toHaveBeenCalledWith(
        expect.stringContaining('order NOT created'),
        expect.objectContaining({ stripeAmountPaid: 1000, cartTotalCentAmount: 2000 }),
      );
    });

    // Regression: the discount exemption must be read from the invoice, never from the cart. Reading it
    // from `cart.discountCodes` was shopper-controlled at exactly the moment of the attack — the same
    // CT call that enlarges the unfrozen cart can add a discount code, which switched the guard off and
    // re-opened the hole. An undiscounted invoice must still block, whatever the cart now claims.
    test('still blocks when the cart gained a discount code but the invoice carries none', async () => {
      const createOrderSpy = await runPaidEvent(
        guardedInvoice(),
        guardedCart({ centAmount: 7000, discountCodes: [{ discountCode: { id: 'dc_1', typeId: 'discount-code' } }] }),
      );

      expect(createOrderSpy).not.toHaveBeenCalled();
      expect(mockLog.error).toHaveBeenCalledWith(
        expect.stringContaining('order NOT created'),
        expect.objectContaining({ stripeAmountPaid: 2000, cartTotalCentAmount: 7000 }),
      );
    });

    test('leaves the already-Ordered idempotency skip untouched (guard never runs)', async () => {
      const createOrderSpy = await runPaidEvent(
        guardedInvoice(),
        guardedCart({ centAmount: 7000, cartState: 'Ordered' }),
      );

      expect(createOrderSpy).not.toHaveBeenCalled();
      expect(mockLog.error).not.toHaveBeenCalledWith(
        expect.stringContaining('subscription underpayment guard'),
        expect.anything(),
      );
      expect(mockLog.info).toHaveBeenCalledWith('Cart already ordered, skipping subscription order creation', {
        ctCartId: 'cart_123',
        invoiceId: 'in_123',
      });
    });
  });

  describe('Cart drift guard — the discount exemption is not selectable by an untrusted caller', () => {
    beforeEach(() => {
      const cartClient = require('../../src/services/commerce-tools/cart-client');
      cartClient.isCartFrozen.mockReturnValue(false); // shopper released it via /shipping-methods/remove
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(mockPayment__subscription_success);
      jest.spyOn(DefaultPaymentService.prototype, 'findPaymentsByInterfaceId').mockResolvedValue([]);
      jest.spyOn(DefaultPaymentService.prototype, 'hasTransactionInState').mockReturnValue(true);
      jest.spyOn(DefaultPaymentService.prototype, 'updatePayment').mockResolvedValue(mockPayment__subscription_success);
    });

    const runPaidEvent = async (invoice: object, cart: object) => {
      jest.spyOn(CtPaymentCreationService.prototype, 'getStripeInvoiceExpanded').mockResolvedValue(invoice as any);
      jest.spyOn(paymentSDK.ctCartService, 'getCartByPaymentId').mockResolvedValue(cart as any);
      jest.spyOn(StripePaymentService.prototype, 'updateCartAddress').mockResolvedValue(cart as any);
      const createOrderSpy = jest.spyOn(StripePaymentService.prototype, 'createOrder').mockResolvedValue(undefined);
      await stripeSubscriptionService.processSubscriptionEventPaid(mockEvent__invoice_paid__simple);
      return createOrderSpy;
    };

    // The reported chain (CONNECTORS-3365), plus the one extra step that used to defeat it: apply any
    // valid discount code first, so the invoice carries `discounts` and the amount guard exempts it.
    // Priced at EUR 20.00, cart enlarged to EUR 70.00 — the reporter's own figures.
    test('BLOCKS the enlarged cart even though the invoice carries a discount', async () => {
      const createOrderSpy = await runPaidEvent(
        guardedInvoice({ discounts: ['di_legit_10pct'], sealedTotal: 2000 }),
        guardedCart({ centAmount: 7000 }),
      );

      expect(createOrderSpy).not.toHaveBeenCalled();
      expect(mockLog.error).toHaveBeenCalledWith(
        expect.stringContaining('cart drift guard'),
        expect.objectContaining({ pricedCartTotal: 2000, currentCartTotal: 7000, hasInvoiceDiscount: true }),
      );
    });

    test('BLOCKS an enlarged cart on a trial subscription, which the amount guard also exempts', async () => {
      const createOrderSpy = await runPaidEvent(
        guardedInvoice({ trial_end: 1800000000, sealedTotal: 2000 }),
        guardedCart({ centAmount: 7000 }),
      );

      expect(createOrderSpy).not.toHaveBeenCalled();
    });

    test('BLOCKS when the cart currency changed under an equal amount', async () => {
      const createOrderSpy = await runPaidEvent(
        guardedInvoice({ sealedTotal: 2000, sealedCurrency: 'EUR' }),
        guardedCart({ centAmount: 2000 }), // guardedCart is USD
      );

      expect(createOrderSpy).not.toHaveBeenCalled();
    });

    test('creates the order when the cart still matches what was priced', async () => {
      const createOrderSpy = await runPaidEvent(
        guardedInvoice({ sealedTotal: 2000 }),
        guardedCart({ centAmount: 2000 }),
      );

      expect(createOrderSpy).toHaveBeenCalledWith(expect.objectContaining({ paymentState: 'Paid' }));
    });

    // ADR-026: with the discounted-invoice exemption removed, the amount guard blocks a divergence even when
    // the cart has not moved (so the drift guard sees no drift). amount_paid 2000 vs cart total 7000.
    test('BLOCKS a discounted invoice that diverges in AMOUNT even when the cart has not moved (ADR-026)', async () => {
      const createOrderSpy = await runPaidEvent(
        guardedInvoice({ discounts: ['di_legit_10pct'], sealedTotal: 7000 }),
        guardedCart({ centAmount: 7000 }),
      );

      expect(createOrderSpy).not.toHaveBeenCalled();
      expect(mockLog.error).toHaveBeenCalledWith(
        expect.stringContaining('order NOT created'),
        expect.objectContaining({ stripeAmountPaid: 2000, cartTotalCentAmount: 7000 }),
      );
    });

    // An honest order whose shipping total moved on the address write. Stripe billed from the sealed,
    // pre-address cart (2000), so it collected 2000; after updateCartAddress the cart totals 2500. The drift
    // guard reads the PRE-address cart (2000 == seal 2000) and does NOT fire; the amount guard, now active on
    // discounted invoices (ADR-026), validates the POST-address total (2500) against what Stripe collected
    // (2000) and blocks. Decided 2026-11-04 (tech lead): block always, discounted or not — this was already
    // the behaviour for undiscounted invoices, and commercetools requires a shipping address before a method,
    // so the case is rare. The order is not created; the shopper's 2000 is a paid-without-order to reconcile.
    // A2: the first-cycle address write keeps a complete checkout shipping address, so the shipping rate cannot
    // move under the guard for such a cart. The test below remains for a cart that had no complete address.
    test('asks the first-cycle address write to keep a complete shipping address (A2)', async () => {
      jest
        .spyOn(CtPaymentCreationService.prototype, 'getStripeInvoiceExpanded')
        .mockResolvedValue(guardedInvoice() as any);
      jest
        .spyOn(paymentSDK.ctCartService, 'getCartByPaymentId')
        .mockResolvedValue(guardedCart({ centAmount: 2000 }) as any);
      const addressSpy = jest
        .spyOn(StripePaymentService.prototype, 'updateCartAddress')
        .mockResolvedValue(guardedCart({ centAmount: 2000 }) as any);
      jest.spyOn(StripePaymentService.prototype, 'createOrder').mockResolvedValue(undefined);

      await stripeSubscriptionService.processSubscriptionEventPaid(mockEvent__invoice_paid__simple);

      expect(addressSpy).toHaveBeenCalledWith(expect.anything(), expect.anything(), { preserveExistingAddress: true });
    });

    test('blocks an honest order whose shipping moved on the address write (amount guard, not drift)', async () => {
      const invoice = guardedInvoice({ discounts: ['di_legit_10pct'], sealedTotal: 2000, amount_paid: 2000 });
      jest.spyOn(CtPaymentCreationService.prototype, 'getStripeInvoiceExpanded').mockResolvedValue(invoice as any);
      jest
        .spyOn(paymentSDK.ctCartService, 'getCartByPaymentId')
        .mockResolvedValue(guardedCart({ centAmount: 2000 }) as any);
      jest
        .spyOn(StripePaymentService.prototype, 'updateCartAddress')
        .mockResolvedValue(guardedCart({ centAmount: 2500, version: 2 }) as any);
      const createOrderSpy = jest.spyOn(StripePaymentService.prototype, 'createOrder').mockResolvedValue(undefined);

      await stripeSubscriptionService.processSubscriptionEventPaid(mockEvent__invoice_paid__simple);

      // Drift guard silent (pre-address 2000 == seal 2000); amount guard blocks (paid 2000 != post-address 2500).
      expect(mockLog.error).not.toHaveBeenCalledWith(expect.stringContaining('cart drift guard'), expect.anything());
      expect(mockLog.error).toHaveBeenCalledWith(expect.stringContaining('order NOT created'), expect.anything());
      expect(createOrderSpy).not.toHaveBeenCalled();
    });

    // Subscriptions created before the seal shipped carry none. The drift guard must fall back (not block
    // on drift it cannot compute); the amount here matches the cart total so the amount guard — which now
    // runs on discounted invoices (ADR-026) — passes, isolating the no-seal drift fallback.
    test('falls back to the previous behaviour when the subscription carries no seal', async () => {
      const createOrderSpy = await runPaidEvent(
        guardedInvoice({ discounts: ['di_legit_10pct'] }),
        guardedCart({ centAmount: 2000 }),
      );

      expect(createOrderSpy).toHaveBeenCalled();
    });

    // amount_paid === 0 is one of the amount guard's exemptions (free anchor days). Drift is a
    // separate question and must still be asked, or the exemption list stays reachable by an untrusted caller.
    test('BLOCKS a drifted cart on a zero first invoice, which the amount guard exempts', async () => {
      const createOrderSpy = await runPaidEvent(
        guardedInvoice({ sealedTotal: 2000, amount_paid: 0 }),
        guardedCart({ centAmount: 7000 }),
      );

      expect(createOrderSpy).not.toHaveBeenCalled();
      expect(mockLog.error).toHaveBeenCalledWith(expect.stringContaining('cart drift guard'), expect.anything());
    });
  });

  describe('processSubscriptionEventPaid tail block guard', () => {
    test('should NOT run tail block when isPaymentChargePending is false and isPaymentFailed is false (recurring payment)', async () => {
      setupMockConfig({
        subscriptionPaymentHandling: 'addPaymentToOrder',
      });

      const mockEvent: Stripe.Event = mockEvent__invoice_paid__simple;
      const mockInvoiceWithCartId = {
        ...mockInvoiceExpanded__simple,
        parent: {
          subscription_details: {
            subscription: {
              ...mockInvoiceExpanded__simple.parent.subscription_details.subscription,
              metadata: {
                [METADATA_PAYMENT_ID_FIELD]: 'ct_payment_123',
              },
            },
            metadata: {
              [METADATA_CART_ID_FIELD]: 'cart_123',
            },
          },
        },
        amount_paid: 1000,
        currency: 'usd',
        charge: {
          id: 'ch_123',
          billing_details: {
            address: {
              city: 'Test City',
              country: 'US',
              line1: '123 Test St',
              postal_code: '12345',
              state: 'CA',
            },
          },
        },
      };

      jest
        .spyOn(CtPaymentCreationService.prototype, 'getStripeInvoiceExpanded')
        .mockResolvedValue(mockInvoiceWithCartId as any);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(mockPayment__subscription_success);
      jest.spyOn(DefaultPaymentService.prototype, 'findPaymentsByInterfaceId').mockResolvedValue([]);
      // Both false => recurring payment, config branching handles it
      jest.spyOn(DefaultPaymentService.prototype, 'hasTransactionInState').mockReturnValue(false);
      jest.spyOn(DefaultPaymentService.prototype, 'updatePayment').mockResolvedValue(mockPayment__subscription_success);

      jest.spyOn(paymentSDK.ctCartService, 'getCart').mockResolvedValue({
        id: 'cart_123',
        lineItems: [],
        totalPrice: { centAmount: 1000, currencyCode: 'USD', fractionDigits: 2 },
      } as any);
      jest.spyOn(CtPaymentCreationService.prototype, 'handleCtPaymentSubscription').mockResolvedValue('new_pay_123');
      jest.spyOn(StripePaymentService.prototype, 'updateCartAddress').mockResolvedValue({
        id: 'cart_123',
        version: 2,
      } as any);
      jest.spyOn(StripePaymentService.prototype, 'createOrder').mockResolvedValue(undefined);
      jest.spyOn(StripePaymentService.prototype, 'addPaymentToOrder').mockResolvedValue(undefined);

      // The tail block uses getCartByPaymentId - if it runs, it would call this
      const getCartByPaymentIdSpy = jest.spyOn(paymentSDK.ctCartService, 'getCartByPaymentId').mockResolvedValue({
        id: 'cart_123',
        cartState: 'Ordered',
        version: 3,
      } as any);

      await stripeSubscriptionService.processSubscriptionEventPaid(mockEvent);

      // Tail block should NOT have run because isPaymentChargePending=false and isPaymentFailed=false
      expect(getCartByPaymentIdSpy).not.toHaveBeenCalled();
    });
  });
});
