/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { RenewalCartIntegrityError, StripeSubscriptionService } from '../../src/services/stripe-subscription.service';
import { paymentSDK } from '../../src/payment-sdk';
import { CtPaymentCreationService } from '../../src/services/ct-payment-creation.service';
import { StripePaymentService } from '../../src/services/stripe-payment.service';
import { mockGetSubscriptionCartWithVariant } from '../utils/mock-cart-data';
import {
  METADATA_CART_ID_FIELD,
  METADATA_PAYMENT_ID_FIELD,
  METADATA_CUSTOMER_ID_FIELD,
  METADATA_VARIANT_SKU_FIELD,
  METADATA_PRICE_ID_FIELD,
  METADATA_SHIPPING_PRICE_AMOUNT,
} from '../../src/constants';
import { lineItemStripeSubscriptionIdField, productTypeSubscription } from '../../src/custom-types/custom-types';
import { log } from '../../src/libs/logger';
import * as CartClient from '../../src/services/commerce-tools/cart-client';
import * as CustomerClient from '../../src/services/commerce-tools/customer-client';
import * as ConfigModule from '../../src/config/config';

// Mock the payment SDK
jest.mock('../../src/payment-sdk', () => ({
  paymentSDK: {
    ctCartService: {
      getCart: jest.fn(),
      getCartByPaymentId: jest.fn(),
    },
    ctPaymentService: {
      getPayment: jest.fn(),
      findPaymentsByInterfaceId: jest.fn(),
      hasTransactionInState: jest.fn(),
      updatePayment: jest.fn(),
      addPaymentToOrder: jest.fn(),
    },
    ctOrderService: {
      getOrderByPaymentId: jest.fn(),
    },
    ctAPI: {
      client: {
        carts: jest.fn(() => ({
          post: jest.fn(() => ({
            execute: jest.fn(),
          })),
        })),
      },
    },
  },
}));

// Mock other services
jest.mock('../../src/services/ct-payment-creation.service');
jest.mock('../../src/services/stripe-payment.service');
jest.mock('../../src/services/commerce-tools/customer-client');
jest.mock('../../src/services/commerce-tools/cart-client');
jest.mock('../../src/mappers/subscription-mapper');
jest.mock('../../src/libs/logger');

describe('StripeSubscriptionService - Private Methods', () => {
  let stripeSubscriptionService: StripeSubscriptionService;

  beforeEach(() => {
    stripeSubscriptionService = new StripeSubscriptionService({
      ctCartService: {
        getCart: jest.fn(),
        getCartByPaymentId: jest.fn(),
      } as any,
      ctOrderService: {
        getOrderByPaymentId: jest.fn(),
      } as any,
      ctPaymentService: {
        getPayment: jest.fn(),
        // Default: no existing payment for the cycle PI, so the idempotency guard proceeds to clone.
        findPaymentsByInterfaceId: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
        hasTransactionInState: jest.fn(),
        updatePayment: jest.fn(),
      } as any,
    });
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('handleSubscriptionPaymentAddToOrder', () => {
    test('should add subscription payment to existing order successfully', async () => {
      const mockCart = mockGetSubscriptionCartWithVariant(1);
      const mockCreatedPayment = 'payment_123';
      const mockSubscription = {
        id: 'sub_123',
        items: { data: [{ price: { metadata: {} } }] },
      };
      const mockPayment = {
        id: 'ct_payment_123',
        amountPlanned: { centAmount: 1000, currencyCode: 'USD', fractionDigits: 2 },
      };
      const mockUpdateData = {
        id: 'update_123',
        pspReference: 'psp_123',
      };

      jest.spyOn(StripePaymentService.prototype, 'addPaymentToOrder').mockResolvedValue(undefined);

      await (stripeSubscriptionService as any).handleSubscriptionPaymentAddToOrder(
        mockCart,
        mockCreatedPayment,
        mockSubscription,
        mockPayment,
        mockUpdateData,
      );

      expect(StripePaymentService.prototype.addPaymentToOrder).toHaveBeenCalledWith(mockPayment.id, mockCreatedPayment);

      expect(mockUpdateData.id).toBe(mockCreatedPayment);
    });

    test('should handle errors when adding payment to order', async () => {
      const mockCart = mockGetSubscriptionCartWithVariant(1);
      const mockCreatedPayment = 'payment_123';
      const mockSubscription = {
        id: 'sub_123',
        items: { data: [{ price: { metadata: {} } }] },
      };
      const mockPayment = {
        id: 'ct_payment_123',
        amountPlanned: { centAmount: 1000, currencyCode: 'USD', fractionDigits: 2 },
      };
      const mockUpdateData = {
        id: 'update_123',
        pspReference: 'psp_123',
      };

      jest
        .spyOn(StripePaymentService.prototype, 'addPaymentToOrder')
        .mockRejectedValue(new Error('Failed to add payment to order'));

      await expect(
        (stripeSubscriptionService as any).handleSubscriptionPaymentAddToOrder(
          mockCart,
          mockCreatedPayment,
          mockSubscription,
          mockPayment,
          mockUpdateData,
        ),
      ).rejects.toThrow('Failed to add payment to order');
    });
  });

  describe('handleSubscriptionPaymentCreateNewOrder', () => {
    test('should create new order for subscription payment successfully', async () => {
      const mockSubscription = {
        id: 'sub_123',
        items: { data: [{ id: 'si_1', quantity: 1, price: { metadata: { [METADATA_VARIANT_SKU_FIELD]: 'SKU123' } } }] },
      };
      const mockInvoiceExpanded = {
        id: 'in_123',
        parent: {
          subscription_details: {
            metadata: {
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
        total: 1500,
        lines: {
          data: [
            { quantity: 1, parent: { subscription_item_details: { subscription_item: 'si_1', proration: false } } },
          ],
        },
      };
      const mockUpdateData = {
        id: 'update_123',
        pspReference: 'psp_123',
      };

      const mockOrder = {
        id: 'order_123',
        lineItems: [
          {
            id: 'line_1',
            productId: 'product_123',
            variant: { id: 'variant_1', sku: 'SKU123' },
            price: { id: 'price_123' },
            quantity: 1,
          },
        ],
        totalPrice: { centAmount: 1000, currencyCode: 'USD', fractionDigits: 2 },
        shippingAddress: {
          city: 'Test City',
          country: 'US',
          streetName: '123 Test St',
          postalCode: '12345',
          state: 'CA',
        },
        billingAddress: {
          city: 'Test City',
          country: 'US',
          streetName: '123 Test St',
          postalCode: '12345',
          state: 'CA',
        },
      };

      const mockCustomer = {
        id: 'ct_customer_123',
        email: 'test@example.com',
      };

      const mockCart = {
        id: 'cart_123',
        lineItems: [{ id: 'cl_1', variant: { sku: 'SKU123' }, quantity: 1 }],
        totalPrice: { centAmount: 1000, currencyCode: 'USD', fractionDigits: 2 },
      };

      const mockUpdatedCart = {
        ...mockCart,
        shippingAddress: mockOrder.shippingAddress,
        billingAddress: mockOrder.billingAddress,
      };
      const mockFrozenCart = { ...mockUpdatedCart, cartState: 'Frozen' };
      jest.spyOn(CartClient, 'freezeCart').mockResolvedValue(mockFrozenCart as any);
      // SB3-292: the order is created from a post-payment read of the frozen cart.
      jest.spyOn(stripeSubscriptionService['ctCartService'], 'getCart').mockResolvedValue(mockFrozenCart as any);

      jest
        .spyOn(stripeSubscriptionService['ctOrderService'], 'getOrderByPaymentId')
        .mockResolvedValue(mockOrder as any);

      jest.spyOn(CustomerClient, 'getCustomerById').mockResolvedValue(mockCustomer as any);

      jest.spyOn(stripeSubscriptionService as any, 'createCartFromOrder').mockResolvedValue(mockCart as any);

      jest.spyOn(StripePaymentService.prototype, 'updateCartAddress').mockResolvedValue(mockUpdatedCart as any);

      jest.spyOn(CtPaymentCreationService.prototype, 'handleCtPaymentCreation').mockResolvedValue('new_payment_123');

      jest.spyOn(paymentSDK.ctCartService, 'getCart').mockResolvedValue(mockUpdatedCart as any);

      jest.spyOn(StripePaymentService.prototype, 'createOrder').mockResolvedValue(undefined);

      jest.spyOn(stripeSubscriptionService, 'updateSubscriptionMetadata').mockResolvedValue(undefined);

      const result = await (stripeSubscriptionService as any).handleSubscriptionPaymentCreateNewOrder(
        mockSubscription,
        mockInvoiceExpanded,
        mockUpdateData,
      );

      expect(result).toBe('new_payment_123');

      expect(stripeSubscriptionService['ctOrderService'].getOrderByPaymentId).toHaveBeenCalledWith({
        paymentId: 'update_123',
      });
      expect(CustomerClient.getCustomerById).toHaveBeenCalledWith('ct_customer_123');
      expect((stripeSubscriptionService as any).createCartFromOrder).toHaveBeenCalledWith(
        mockOrder,
        mockCustomer,
        mockSubscription,
        expect.objectContaining({ sku: 'SKU123', quantity: 1 }),
        {},
      );
      // SB3-292: the renewal cart is frozen before the payment is recorded.
      expect(CartClient.freezeCart).toHaveBeenCalledWith(mockUpdatedCart);
      // A2: the renewal keeps the original order's shipping address instead of the card's billing address.
      expect(StripePaymentService.prototype.updateCartAddress).toHaveBeenCalledWith(
        mockInvoiceExpanded.charge as any,
        mockCart as any,
        { preserveExistingAddress: true },
      );
      expect(CtPaymentCreationService.prototype.handleCtPaymentCreation).toHaveBeenCalled();
      expect(StripePaymentService.prototype.createOrder).toHaveBeenCalled();
      expect(stripeSubscriptionService.updateSubscriptionMetadata).toHaveBeenCalledWith({
        subscriptionId: mockSubscription.id,
        ctPaymentId: 'new_payment_123',
        customerId: mockCustomer.id,
        target: {},
      });
    });

    test('should throw error when customer ID not found in invoice metadata', async () => {
      const mockSubscription = {
        id: 'sub_123',
        items: { data: [{ price: { metadata: {} } }] },
      };
      const mockInvoiceExpanded = {
        id: 'in_123',
        parent: {
          subscription_details: {
            metadata: {},
          },
        },
      };
      const mockUpdateData = {
        id: 'update_123',
        pspReference: 'psp_123',
      };

      const mockOrder = { id: 'order_123' };

      jest.spyOn(paymentSDK.ctOrderService, 'getOrderByPaymentId').mockResolvedValue(mockOrder as any);

      await expect(
        (stripeSubscriptionService as any).handleSubscriptionPaymentCreateNewOrder(
          mockSubscription,
          mockInvoiceExpanded,
          mockUpdateData,
        ),
      ).rejects.toThrow('Customer ID not found in invoice metadata');
    });

    test('should throw error when customer not found', async () => {
      const mockSubscription = {
        id: 'sub_123',
        items: { data: [{ price: { metadata: {} } }] },
      };
      const mockInvoiceExpanded = {
        id: 'in_123',
        parent: {
          subscription_details: {
            metadata: {
              [METADATA_CUSTOMER_ID_FIELD]: 'ct_customer_123',
            },
          },
        },
      };
      const mockUpdateData = {
        id: 'update_123',
        pspReference: 'psp_123',
      };

      const mockOrder = { id: 'order_123' };

      jest.spyOn(paymentSDK.ctOrderService, 'getOrderByPaymentId').mockResolvedValue(mockOrder as any);

      jest.spyOn(CustomerClient, 'getCustomerById').mockResolvedValue(null as any); // Customer not found

      await expect(
        (stripeSubscriptionService as any).handleSubscriptionPaymentCreateNewOrder(
          mockSubscription,
          mockInvoiceExpanded,
          mockUpdateData,
        ),
      ).rejects.toThrow('Customer not found');
    });

    test('should base the recurring payment amount on the invoice total, not the cloned cart total', async () => {
      // Repro of the mixed / multi-quantity recurring bug: the cloned cart totals $225 (qty 3 x $75)
      // but Stripe only charges the $75 recurring invoice. The payment must reflect Stripe ($75).
      const mockSubscription = {
        id: 'sub_123',
        items: { data: [{ id: 'si_1', quantity: 1, price: { metadata: { [METADATA_VARIANT_SKU_FIELD]: 'SUBSKU' } } }] },
      };
      const mockInvoiceExpanded = {
        id: 'in_123',
        total: 7500, // Stripe recurring charge this cycle
        parent: { subscription_details: { metadata: { [METADATA_CUSTOMER_ID_FIELD]: 'ct_customer_123' } } },
        charge: { id: 'ch_123', billing_details: { address: { country: 'US' } } },
        lines: {
          data: [
            { quantity: 1, parent: { subscription_item_details: { subscription_item: 'si_1', proration: false } } },
          ],
        },
      };
      const mockUpdateData = { id: 'update_123', pspReference: 'pi_recurring_123' };
      const mockOrder = { id: 'order_123', lineItems: [{ id: 'li_1' }] };
      const mockClonedCart = {
        id: 'cart_cloned',
        cartState: 'Frozen',
        lineItems: [{ id: 'cl_1', variant: { sku: 'SUBSKU' }, quantity: 1 }],
        totalPrice: { centAmount: 22500, currencyCode: 'USD', fractionDigits: 2 }, // $225 cart
      };
      jest.spyOn(CartClient, 'freezeCart').mockResolvedValue(mockClonedCart as any);
      jest.spyOn(stripeSubscriptionService['ctCartService'], 'getCart').mockResolvedValue(mockClonedCart as any);

      jest.spyOn(paymentSDK.ctOrderService, 'getOrderByPaymentId').mockResolvedValue(mockOrder as any);
      jest.spyOn(CustomerClient, 'getCustomerById').mockResolvedValue({ id: 'ct_customer_123' } as any);
      jest.spyOn(stripeSubscriptionService as any, 'createCartFromOrder').mockResolvedValue(mockClonedCart as any);
      jest.spyOn(StripePaymentService.prototype, 'updateCartAddress').mockResolvedValue(mockClonedCart as any);
      const spiedCreatePayment = jest
        .spyOn(CtPaymentCreationService.prototype, 'handleCtPaymentCreation')
        .mockResolvedValue('new_payment_123');
      jest.spyOn(paymentSDK.ctCartService, 'getCart').mockResolvedValue(mockClonedCart as any);
      jest.spyOn(StripePaymentService.prototype, 'createOrder').mockResolvedValue(undefined);
      jest.spyOn(stripeSubscriptionService, 'updateSubscriptionMetadata').mockResolvedValue(undefined);

      await (stripeSubscriptionService as any).handleSubscriptionPaymentCreateNewOrder(
        mockSubscription,
        mockInvoiceExpanded,
        mockUpdateData,
      );

      const amountPlanned = (spiedCreatePayment.mock.calls[0][0] as any).amountPlanned;
      expect(amountPlanned.centAmount).toBe(7500); // invoice total, NOT the $225 cloned cart
    });
  });

  describe('createCartFromOrder', () => {
    test('should create cart from order successfully', async () => {
      const mockOrder = {
        id: 'order_123',
        lineItems: [
          {
            id: 'line_1',
            productId: 'product_123',
            variant: { id: 'variant_1', sku: 'SKU123' },
            price: { id: 'price_123' },
            quantity: 1,
          },
        ],
        totalPrice: { centAmount: 1000, currencyCode: 'USD', fractionDigits: 2 },
        shippingAddress: {
          city: 'Test City',
          country: 'US',
          streetName: '123 Test St',
          postalCode: '12345',
          state: 'CA',
        },
        billingAddress: {
          city: 'Test City',
          country: 'US',
          streetName: '123 Test St',
          postalCode: '12345',
          state: 'CA',
        },
      };

      const mockCustomer = {
        id: 'ct_customer_123',
        email: 'test@example.com',
      };

      const mockSubscription = {
        id: 'sub_123',
        items: { data: [{ price: { metadata: {} } }] },
      };

      const mockCart = {
        id: 'cart_123',
        lineItems: [],
        totalPrice: { centAmount: 1000, currencyCode: 'USD', fractionDigits: 2 },
      };

      jest.spyOn(stripeSubscriptionService as any, 'createNewCartFromOrder').mockResolvedValue(mockCart as any);

      const result = await (stripeSubscriptionService as any).createCartFromOrder(
        mockOrder,
        mockCustomer,
        mockSubscription,
        { sku: 'SKU123', quantity: 1 },
      );

      expect(result).toBe(mockCart);

      expect((stripeSubscriptionService as any).createNewCartFromOrder).toHaveBeenCalledWith(
        mockOrder,
        mockCustomer,
        mockSubscription,
        { sku: 'SKU123', quantity: 1 },
        {},
      );
    });

    test('should handle errors when creating cart from order', async () => {
      const mockOrder = {
        id: 'order_123',
        lineItems: [],
        totalPrice: { centAmount: 1000, currencyCode: 'USD', fractionDigits: 2 },
      };

      const mockCustomer = {
        id: 'ct_customer_123',
        email: 'test@example.com',
      };

      const mockSubscription = {
        id: 'sub_123',
        items: { data: [{ price: { metadata: {} } }] },
      };

      jest
        .spyOn(stripeSubscriptionService as any, 'createNewCartFromOrder')
        .mockRejectedValue(new Error('Failed to create cart') as any);

      await expect(
        (stripeSubscriptionService as any).createCartFromOrder(mockOrder, mockCustomer, mockSubscription, {
          sku: 'SKU123',
          quantity: 1,
        }),
      ).rejects.toThrow('Failed to create cart');
    });
  });

  describe('createNewCartFromOrder', () => {
    test('should create new cart using commercetools API successfully', async () => {
      const mockOrder = {
        id: 'order_123',
        lineItems: [
          {
            id: 'line_1',
            productId: 'product_123',
            variant: { id: 'variant_1', sku: 'SKU123' },
            price: { id: 'price_123' },
            quantity: 1,
          },
        ],
        totalPrice: { centAmount: 1000, currencyCode: 'USD', fractionDigits: 2 },
        shippingAddress: {
          city: 'Test City',
          country: 'US',
          streetName: '123 Test St',
          postalCode: '12345',
          state: 'CA',
        },
        billingAddress: {
          city: 'Test City',
          country: 'US',
          streetName: '123 Test St',
          postalCode: '12345',
          state: 'CA',
        },
      };

      const mockCustomer = {
        id: 'ct_customer_123',
        email: 'test@example.com',
      };

      const mockSubscription = {
        id: 'sub_123',
        items: {
          data: [
            {
              id: 'item_1',
              price: {
                metadata: {
                  [METADATA_VARIANT_SKU_FIELD]: 'SKU123',
                },
                unit_amount: 1000,
                currency: 'usd',
              },
            },
          ],
        },
        metadata: {
          [METADATA_PRICE_ID_FIELD]: 'price_123',
        },
      };

      const mockCart = {
        id: 'cart_123',
        lineItems: [],
        totalPrice: { centAmount: 1000, currencyCode: 'USD', fractionDigits: 2 },
      };

      const mockUpdatedCart = {
        ...mockCart,
        lineItems: [
          {
            id: 'line_1',
            price: { value: { centAmount: 1000, currencyCode: 'USD', fractionDigits: 2 } },
            quantity: 1,
          },
        ],
      };

      jest.spyOn(CartClient, 'createCartFromDraft').mockResolvedValue(mockCart as any);
      jest.spyOn(CartClient, 'updateCartById').mockResolvedValue(mockUpdatedCart as any);
      jest.spyOn(CartClient, 'getCartExpanded').mockResolvedValue(mockUpdatedCart as any);

      (stripeSubscriptionService as any).findSubscriptionLineItem = jest.fn().mockReturnValue({
        id: 'line_1',
        price: { value: { centAmount: 1000, currencyCode: 'USD', fractionDigits: 2 } },
        quantity: 1,
      });

      jest.spyOn(stripeSubscriptionService, 'getCreateSubscriptionPriceId').mockResolvedValue('new_price_123');

      const result = await (stripeSubscriptionService as any).createNewCartFromOrder(
        mockOrder,
        mockCustomer,
        mockSubscription,
        { sku: 'SKU123', quantity: 1 },
      );

      expect(result).toBe(mockUpdatedCart);

      expect(CartClient.createCartFromDraft).toHaveBeenCalledWith({
        currency: 'USD',
        customerId: mockCustomer.id,
        customerEmail: mockCustomer.email,
        country: 'US',
        taxMode: 'Platform',
        taxRoundingMode: 'HalfEven',
        taxCalculationMode: 'LineItemLevel',
        priceRoundingMode: 'HalfEven',
      });
      expect(CartClient.updateCartById).toHaveBeenCalled();
      expect(CartClient.getCartExpanded).toHaveBeenCalled();
    });

    test('should clone ONLY the subscription line item from a mixed order (exclude one-time items)', async () => {
      // Mixed order: 2 one-time items + 1 subscription item. The subscription item is identified by
      // its subscription-id custom field even when SKU/price differ (e.g. after price-sync). One-time
      // items must NOT be cloned into the recurring cart (that produced the qty-3 / $225 inflation).
      const mockOrder = {
        id: 'order_mixed',
        lineItems: [
          {
            id: 'li_candle',
            productId: 'p_candle',
            variant: { id: 'v1', sku: 'CANDLE' },
            price: { id: 'price_candle' },
            quantity: 1,
            custom: { fields: {} },
          },
          {
            id: 'li_cup',
            productId: 'p_cup',
            variant: { id: 'v2', sku: 'CUP' },
            price: { id: 'price_cup' },
            quantity: 1,
            custom: { fields: {} },
          },
          {
            id: 'li_sub',
            productId: 'p_sub',
            variant: { id: 'v3', sku: 'DIFFERENT-AFTER-SYNC' },
            price: { id: 'price_changed' },
            quantity: 1,
            custom: { fields: { [lineItemStripeSubscriptionIdField]: 'sub_mixed' } },
          },
        ],
        totalPrice: { centAmount: 8498, currencyCode: 'USD', fractionDigits: 2 },
      };
      const mockCustomer = { id: 'ct_customer_123', email: 'test@example.com' };
      const mockSubscription = {
        id: 'sub_mixed',
        items: {
          data: [{ id: 'item_1', price: { metadata: { [METADATA_VARIANT_SKU_FIELD]: 'SUBSKU' }, unit_amount: 7500 } }],
        },
        metadata: { [METADATA_PRICE_ID_FIELD]: 'price_sub' },
      };
      const mockCart = { id: 'cart_new', lineItems: [] };

      jest.spyOn(CartClient, 'createCartFromDraft').mockResolvedValue(mockCart as any);
      const spiedUpdate = jest.spyOn(CartClient, 'updateCartById').mockResolvedValue({ id: 'cart_new' } as any);
      jest.spyOn(CartClient, 'getCartExpanded').mockResolvedValue(mockCart as any);
      jest.spyOn(stripeSubscriptionService as any, 'updateSubscriptionPriceIfNeeded').mockResolvedValue(mockCart);
      jest.spyOn(stripeSubscriptionService as any, 'setCartAddresses').mockResolvedValue(mockCart);

      await (stripeSubscriptionService as any).createNewCartFromOrder(mockOrder, mockCustomer, mockSubscription, {
        sku: 'SUBSKU',
        quantity: 1,
      });

      // First updateCartById call carries the line-item actions: exactly ONE, the subscription's current variant.
      const actions = spiedUpdate.mock.calls[0][1] as any[];
      expect(actions).toHaveLength(1);
      expect(actions[0]).toMatchObject({ action: 'addLineItem', sku: 'SUBSKU', quantity: 1 });
    });

    test('SB3-292: a subscription price without a variant identity is not rebuilt (no cart, throws)', async () => {
      const mockOrder = { id: 'order_123', lineItems: [], totalPrice: { currencyCode: 'USD' } };
      const mockCustomer = { id: 'ct_customer_123', email: 'test@example.com' };
      const mockSubscription = { id: 'sub_123', items: { data: [] } };

      await expect(
        (stripeSubscriptionService as any).createNewCartFromOrder(mockOrder, mockCustomer, mockSubscription, {
          sku: undefined,
          quantity: 1,
        }),
      ).rejects.toThrow('no price identity');
      expect(CartClient.createCartFromDraft).not.toHaveBeenCalled();
    });
  });

  // SB3-292 (ADR-032): the renewal is rebuilt from what Stripe billed, frozen, and checked to hold exactly that line.
  // These run the REAL handleSubscriptionPaymentCreateNewOrder → buildFrozenRenewalCart → createNewCartFromOrder,
  // against an in-memory commercetools cart that applies addLineItem / freezeCart like the API does (an unknown SKU
  // is a 400; a price-affecting edit on a Frozen cart is a 400 — both observed on the test project, 2026-12-04).
  describe('SB3-292: renewal rebuilt from Stripe, frozen and verified', () => {
    type FakeLine = { id: string; productId: string; variant: { id: number; sku: string }; quantity: number };
    const CATALOG: Record<string, { productId: string; variantId: number; centAmount: number }> = {
      SUBSKU: { productId: 'p_sub', variantId: 1, centAmount: 2000 },
      SUBSKU_NEW: { productId: 'p_sub', variantId: 2, centAmount: 2500 },
      CANDLE: { productId: 'p_candle', variantId: 1, centAmount: 699 },
      GIFT: { productId: 'p_gift', variantId: 1, centAmount: 0 },
    };
    let carts: Record<string, any>;
    let seq: number;
    let beforeFreeze: ((cart: any) => void) | undefined;
    // A shopper (or a session still bound to the cart) writing after the freeze, before the order — lands with the
    // connector's addPayment, which the payments SDK retries on a version conflict.
    let afterFreeze: ((cart: any) => void) | undefined;
    // A write that lands after the connector's post-payment read, before the order is created.
    let afterRead: ((cart: any) => void) | undefined;
    // commercetools does not raise a cart's version by exactly one per update: +2 per update was measured on the test
    // project (freeze 1→3, addPayment 3→5). A fake that adds 1 hid a pin computed as `version + 1` (SB3-292 live run).
    const BUMP = 2;
    // A merchant's automatic cart discount that adds a free gift line whenever a line is added.
    let autoGift: boolean;
    // What commercetools actually turned into an order: the stored cart at the version the order was created from.
    let ordered: any;
    // The currency of every fake cart (commercetools units).
    let cartCurrency: string;

    const ctError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
    const lineFor = (sku: string, quantity: number, lineItemMode = 'Standard'): FakeLine & Record<string, unknown> => {
      const entry = CATALOG[sku];
      if (!entry) {
        throw ctError(400, `A product with the SKU '${sku}' was not found.`);
      }
      return {
        id: `line_${++seq}`,
        productId: entry.productId,
        variant: { id: entry.variantId, sku },
        quantity,
        lineItemMode,
        price: { value: { centAmount: entry.centAmount, currencyCode: 'USD', fractionDigits: 2 } },
        productType: { obj: { name: productTypeSubscription.name } },
      };
    };
    const total = (cart: any) =>
      cart.lineItems.reduce((sum: number, li: any) => sum + li.price.value.centAmount * li.quantity, 0) +
      (cart.shippingInfo?.price?.centAmount ?? 0);
    const snapshot = (cart: any) => {
      const copy = JSON.parse(JSON.stringify(cart));
      copy.totalPrice = { centAmount: total(cart), currencyCode: cartCurrency, fractionDigits: 2 };
      return copy;
    };

    const order = {
      id: 'order_prev',
      lineItems: [
        // Shopper-written tag on a one-time candle, qty 2 — the case under test.
        {
          id: 'li_candle',
          productId: 'p_candle',
          variant: { id: 1, sku: 'CANDLE' },
          price: { id: 'price_candle' },
          quantity: 2,
          custom: { fields: { [lineItemStripeSubscriptionIdField]: 'sub_292' } },
        },
        {
          id: 'li_sub',
          productId: 'p_sub',
          variant: { id: 1, sku: 'SUBSKU' },
          price: { id: 'price_sub' },
          quantity: 1,
          custom: { fields: { [lineItemStripeSubscriptionIdField]: 'sub_292' } },
        },
      ],
      totalPrice: { centAmount: 3398, currencyCode: 'USD', fractionDigits: 2 },
    };
    const subscription = (identity = 'SUBSKU', quantity = 1, unitAmount = 2000) => ({
      id: 'sub_292',
      items: {
        data: [
          {
            id: 'si_product',
            quantity,
            price: {
              id: 'price_stripe',
              unit_amount: unitAmount,
              currency: 'usd',
              metadata: { [METADATA_VARIANT_SKU_FIELD]: identity },
            },
          },
        ],
      },
      metadata: { [METADATA_PRICE_ID_FIELD]: 'price_sub' },
    });
    const invoice = (overrides: Record<string, unknown> = {}, lines: unknown[] = []) => ({
      id: 'in_cycle2',
      total: 2000,
      amount_paid: 2000,
      currency: 'usd',
      parent: {
        subscription_details: {
          metadata: { [METADATA_CUSTOMER_ID_FIELD]: 'cust_1', [METADATA_CART_ID_FIELD]: 'cart_orig' },
        },
      },
      charge: { id: 'ch_1' },
      lines: {
        data: lines.length
          ? lines
          : [
              {
                amount: 2000,
                quantity: 1,
                parent: { subscription_item_details: { subscription_item: 'si_product', proration: false } },
              },
            ],
      },
      ...overrides,
    });
    const run = (sub: any, inv: any, paymentState?: any) =>
      (stripeSubscriptionService as any).handleSubscriptionPaymentCreateNewOrder(
        sub,
        inv,
        { id: 'pay_prev', pspReference: 'pi_cycle2' },
        paymentState,
      );
    const orderedCart = () => ordered;

    beforeEach(() => {
      carts = {};
      seq = 0;
      beforeFreeze = undefined;
      afterFreeze = undefined;
      afterRead = undefined;
      autoGift = false;
      ordered = undefined;
      cartCurrency = 'USD';
      jest.spyOn(stripeSubscriptionService['ctOrderService'], 'getOrderByPaymentId').mockResolvedValue(order as any);
      jest.spyOn(CustomerClient, 'getCustomerById').mockResolvedValue({ id: 'cust_1', email: 'c@example.com' } as any);
      jest.spyOn(CartClient, 'createCartFromDraft').mockImplementation(async () => {
        const id = `cart_${++seq}`;
        carts[id] = { id, version: 1, cartState: 'Active', lineItems: [], customLineItems: [] };
        return snapshot(carts[id]);
      });
      jest.spyOn(CartClient, 'updateCartById').mockImplementation(async (cart: any, actions: any[]) => {
        const stored = carts[cart.id];
        for (const action of actions) {
          if (action.action === 'addLineItem') {
            if (stored.cartState === 'Frozen') {
              throw ctError(400, 'The cart is frozen.');
            }
            const sku =
              action.sku ??
              Object.keys(CATALOG).find(
                (k) => CATALOG[k].productId === action.productId && CATALOG[k].variantId === action.variantId,
              );
            stored.lineItems.push(lineFor(sku, action.quantity));
            if (autoGift && !stored.lineItems.some((li: any) => li.lineItemMode === 'GiftLineItem')) {
              stored.lineItems.push(lineFor('GIFT', 1, 'GiftLineItem'));
            }
          }
          if (action.action === 'setLineItemPrice') {
            const line = stored.lineItems.find((li: any) => li.id === action.lineItemId);
            line.price = { value: { ...action.externalPrice } };
          }
        }
        stored.version += BUMP;
        return snapshot(stored);
      });
      jest.spyOn(CartClient, 'getCartExpanded').mockImplementation(async (id: any) => snapshot(carts[id]));
      jest.spyOn(CartClient, 'freezeCart').mockImplementation(async (cart: any) => {
        beforeFreeze?.(carts[cart.id]);
        carts[cart.id].cartState = 'Frozen';
        carts[cart.id].version += BUMP;
        return snapshot(carts[cart.id]);
      });
      jest
        .spyOn(StripePaymentService.prototype, 'updateCartAddress')
        .mockImplementation(async (_charge: any, cart: any) => cart);
      jest
        .spyOn(CtPaymentCreationService.prototype, 'handleCtPaymentCreation')
        .mockImplementation(async ({ cart }: any) => {
          afterFreeze?.(carts[cart.id]);
          carts[cart.id].version += BUMP; // addPayment
          return 'pay_renewal';
        });
      jest.spyOn(stripeSubscriptionService['ctCartService'], 'getCart').mockImplementation(async ({ id }: any) => {
        const read = snapshot(carts[id]);
        if (afterRead) {
          afterRead(carts[id]);
          carts[id].version += BUMP;
        }
        return read;
      });
      jest
        .spyOn(StripePaymentService.prototype, 'createOrder')
        .mockImplementation(async ({ cart, expectedVersion }: any) => {
          const stored = carts[cart.id];
          const version = expectedVersion ?? stored.version; // createOrderFromCart re-reads when unpinned
          if (version !== stored.version) {
            throw ctError(409, `Object ${cart.id} has a different version than expected.`);
          }
          ordered = snapshot(stored);
        });
      jest.spyOn(stripeSubscriptionService, 'updateSubscriptionMetadata').mockResolvedValue(undefined);
    });

    test('a one-time item tagged with the subscription id is NOT added — order = what Stripe charged', async () => {
      // Before the fix the tagged candle was re-added as the subscription SKU x 2: a Paid order of 3 x $20 = $60
      // while Stripe charged $20. Now the renewal holds the one line Stripe billed.
      await run(subscription(), invoice());

      const cart = orderedCart();
      expect(cart.lineItems).toHaveLength(1);
      expect(cart.lineItems[0]).toMatchObject({ productId: 'p_sub', variant: { sku: 'SUBSKU' }, quantity: 1 });
      expect(cart.totalPrice.centAmount).toBe(2000);
      expect(cart.cartState).toBe('Frozen');
    });

    test('the cart is frozen BEFORE the renewal payment is recorded', async () => {
      await run(subscription(), invoice());

      const freezeOrder = (CartClient.freezeCart as jest.Mock).mock.invocationCallOrder[0];
      const paymentOrder = (CtPaymentCreationService.prototype.handleCtPaymentCreation as jest.Mock).mock
        .invocationCallOrder[0];
      expect(freezeOrder).toBeLessThan(paymentOrder);
    });

    test('the quantity is what THIS invoice billed, not the subscription item now', async () => {
      // The subscription item was raised to 3 after the invoice was drafted; the invoice billed 2.
      const lines = [
        {
          amount: 4000,
          quantity: 2,
          parent: { subscription_item_details: { subscription_item: 'si_product', proration: false } },
        },
      ];
      await run(subscription('SUBSKU', 3), invoice({ total: 4000 }, lines));

      expect(orderedCart().lineItems[0].quantity).toBe(2);
    });

    test('after a variant change the renewal carries the CURRENT variant, added by its SKU', async () => {
      await run(subscription('SUBSKU_NEW', 1, 2500), invoice({ total: 2500 }));

      const cart = orderedCart();
      expect(cart.lineItems).toHaveLength(1);
      expect(cart.lineItems[0].variant.sku).toBe('SUBSKU_NEW');
    });

    test('a deprecated_ price identity is stripped before the lookup', async () => {
      await run(subscription('deprecated_SUBSKU'), invoice());

      expect(orderedCart().lineItems[0].variant.sku).toBe('SUBSKU');
    });

    test.each([
      ['a commercetools discount (cart below the invoice)', invoice({ total: 2000 }), 2000],
      ['a trial + discount code (invoice total 0)', invoice({ total: 0 }), 0],
      [
        'a downgrade with proration lines on the invoice',
        invoice({ total: 1200 }, [
          {
            amount: -800,
            quantity: 1,
            parent: { subscription_item_details: { subscription_item: 'si_product', proration: true } },
          },
          {
            amount: 2000,
            quantity: 1,
            parent: { subscription_item_details: { subscription_item: 'si_product', proration: false } },
          },
        ]),
        1200,
      ],
      [
        'recurring shipping billed as a second subscription item',
        invoice({ total: 2500 }, [
          {
            amount: 2000,
            quantity: 1,
            parent: { subscription_item_details: { subscription_item: 'si_product', proration: false } },
          },
          {
            amount: 500,
            quantity: 1,
            parent: { subscription_item_details: { subscription_item: 'si_shipping', proration: false } },
          },
        ]),
        2500,
      ],
    ])(
      'a legitimate renewal with %s creates its order — no amount comparison, no hold',
      async (_label, inv, planned) => {
        await run(subscription(), inv);

        expect(StripePaymentService.prototype.createOrder).toHaveBeenCalledTimes(1);
        expect(orderedCart().lineItems).toHaveLength(1);
        const amountPlanned = (CtPaymentCreationService.prototype.handleCtPaymentCreation as jest.Mock).mock
          .calls[0][0] as any;
        // The payment records what Stripe charged (base behaviour); a 0 total falls back to the cart total.
        expect(amountPlanned.amountPlanned.centAmount).toBe(planned || 2000);
      },
    );

    test('an extra line already in the connector read: that cart stays frozen and a clean one is built', async () => {
      let first = true;
      beforeFreeze = (cart) => {
        if (first) {
          first = false;
          // An edit the connector's own read already included (a versioned edit between two connector writes 409s
          // instead — KI-063 — and never reaches this branch).
          cart.lineItems.push(lineFor('CANDLE', 5));
        }
      };

      await run(subscription(), invoice());

      expect(CartClient.createCartFromDraft).toHaveBeenCalledTimes(2);
      expect(carts.cart_1.cartState).toBe('Frozen'); // the contaminated cart is not left editable
      const cart = orderedCart();
      expect(cart.id).not.toBe('cart_1');
      expect(cart.lineItems).toHaveLength(1);
      expect(CtPaymentCreationService.prototype.handleCtPaymentCreation).toHaveBeenCalledTimes(1);
    });

    test('a cart that never holds exactly the expected line records nothing (RenewalCartIntegrityError)', async () => {
      beforeFreeze = (cart) => cart.lineItems.push(lineFor('CANDLE', 1));

      await expect(run(subscription(), invoice())).rejects.toBeInstanceOf(RenewalCartIntegrityError);
      expect(CartClient.createCartFromDraft).toHaveBeenCalledTimes(3);
      expect(CtPaymentCreationService.prototype.handleCtPaymentCreation).not.toHaveBeenCalled();
      expect(StripePaymentService.prototype.createOrder).not.toHaveBeenCalled();
    });

    test('real version steps (+2 per update): a legitimate renewal creates its order, pinned to the version it read', async () => {
      // Live run 2026-12-04: every renewal 409ed because the order was pinned to `frozen.version + 1` while
      // commercetools moved the cart by 2 per update. The pin must be the version the connector read, never computed.
      await run(subscription(), invoice());

      const createOrderArgs = (StripePaymentService.prototype.createOrder as jest.Mock).mock.calls[0][0] as any;
      expect(createOrderArgs.expectedVersion).toBe(createOrderArgs.cart.version);
      expect(createOrderArgs.cart.cartState).toBe('Frozen');
      expect(orderedCart().totalPrice.centAmount).toBe(2000);
    });

    test('a write after the freeze (absorbed by the SDK addPayment retry) is caught by the post-payment re-check', async () => {
      // A paid shipping method set after the freeze, e.g. through a session still bound to the cart. The payments SDK
      // re-reads and retries addPayment on a 409, so the write is not refused there; the re-check refuses the cart.
      afterFreeze = (cart) => {
        cart.shippingInfo = { price: { centAmount: 999, currencyCode: 'USD', fractionDigits: 2 } };
        cart.version += BUMP;
      };

      await expect(run(subscription(), invoice())).rejects.toBeInstanceOf(RenewalCartIntegrityError);

      expect(StripePaymentService.prototype.createOrder).not.toHaveBeenCalled();
      expect(orderedCart()).toBeUndefined();
      expect(log.error).toHaveBeenCalledWith(
        expect.stringContaining('changed after it was frozen and checked'),
        expect.objectContaining({ followUp: expect.stringContaining('a payment without an order') }),
      );
    });

    test('a cart unfrozen after the check (still one line) is refused by the post-payment re-check: no order', async () => {
      // e.g. an unfreeze through a session still bound to the cart: nothing else changed, but a cart that is no longer
      // Frozen can take price-affecting edits, so it is never ordered.
      afterFreeze = (cart) => {
        cart.cartState = 'Active';
        cart.version += BUMP;
      };

      await expect(run(subscription(), invoice())).rejects.toBeInstanceOf(RenewalCartIntegrityError);

      expect(StripePaymentService.prototype.createOrder).not.toHaveBeenCalled();
      expect(log.error).toHaveBeenCalledWith(
        expect.stringContaining('changed after it was frozen and checked'),
        expect.objectContaining({ cartState: 'Active' }),
      );
    });

    test('a write after the post-payment read is refused by the version pin (OCC): nothing unseen is ordered', async () => {
      afterRead = (cart) => {
        cart.shippingInfo = { price: { centAmount: 999, currencyCode: 'USD', fractionDigits: 2 } };
      };

      await expect(run(subscription(), invoice())).rejects.toThrow('different version than expected');
      expect(orderedCart()).toBeUndefined();
    });

    test('a legitimate renewal with an automatic gift line (cart discount) creates its order on the first build', async () => {
      autoGift = true;

      await run(subscription(), invoice());

      expect(CartClient.createCartFromDraft).toHaveBeenCalledTimes(1);
      const cart = orderedCart();
      expect(cart.lineItems).toHaveLength(2);
      expect(cart.lineItems.filter((li: any) => li.lineItemMode === 'Standard')).toEqual([
        expect.objectContaining({ variant: expect.objectContaining({ sku: 'SUBSKU' }), quantity: 1 }),
      ]);
      expect(cart.lineItems.find((li: any) => li.lineItemMode === 'GiftLineItem').variant.sku).toBe('GIFT');
      expect(cart.totalPrice.centAmount).toBe(2000);
    });

    test('a gift line does not reopen that case: an extra standard line still fails the check', async () => {
      autoGift = true;
      beforeFreeze = (cart) => cart.lineItems.push(lineFor('CANDLE', 2));

      await expect(run(subscription(), invoice())).rejects.toBeInstanceOf(RenewalCartIntegrityError);
      expect(StripePaymentService.prototype.createOrder).not.toHaveBeenCalled();
    });

    test('a paid shipping method absorbed by a pre-freeze re-read is refused: that cart is never ordered', async () => {
      // setShippingMethod lands between the connector's addLineItem and its unversioned re-read: the re-read takes it
      // in, the freeze and the version pin then carry it. The connector never sets shipping on a renewal cart, so the
      // check refuses that cart (left frozen) and a clean one is built — the order is what Stripe charged.
      let first = true;
      beforeFreeze = (cart) => {
        if (first) {
          first = false;
          cart.shippingInfo = { price: { centAmount: 999, currencyCode: 'USD', fractionDigits: 2 } };
        }
      };

      await run(subscription(), invoice());

      expect(carts.cart_1.cartState).toBe('Frozen');
      expect(carts.cart_1.shippingInfo).toBeDefined();
      const cart = orderedCart();
      expect(cart.id).not.toBe('cart_1');
      expect(cart.shippingInfo).toBeUndefined();
      expect(cart.totalPrice.centAmount).toBe(2000);
    });

    test('a shipping method or discount code on every build refuses the renewal (nothing recorded)', async () => {
      let build = 0;
      beforeFreeze = (cart) => {
        build += 1;
        if (build % 2) {
          cart.shippingInfo = { price: { centAmount: 999, currencyCode: 'USD', fractionDigits: 2 } };
        } else {
          cart.discountCodes = [{ discountCode: { typeId: 'discount-code', id: 'dc_1' }, state: 'MatchesCart' }];
        }
      };

      await expect(run(subscription(), invoice())).rejects.toBeInstanceOf(RenewalCartIntegrityError);
      expect(CtPaymentCreationService.prototype.handleCtPaymentCreation).not.toHaveBeenCalled();
      expect(StripePaymentService.prototype.createOrder).not.toHaveBeenCalled();
    });

    test('price sync (identity = product id, SB3-308): base behaviour — no order — logged at error level', async () => {
      await expect(run(subscription('p_sub'), invoice())).rejects.toThrow("SKU 'p_sub' was not found");

      expect(log.error).toHaveBeenCalledWith(
        expect.stringContaining('does not resolve to a variant'),
        expect.objectContaining({ priceIdentity: 'p_sub', followUp: expect.stringContaining('price sync writes the product id') }),
      );
      expect(CtPaymentCreationService.prototype.handleCtPaymentCreation).not.toHaveBeenCalled();
      expect(StripePaymentService.prototype.createOrder).not.toHaveBeenCalled();
    });

    // ---- Review of 2026-12-10: the renewal's goods and price come from the line THIS invoice billed.
    const billedLine = (
      sku: string | undefined,
      unitAmount: number,
      { quantity = 1, proration = false, priceId = 'price_billed' } = {},
    ) => ({
      amount: unitAmount * quantity,
      quantity,
      parent: { subscription_item_details: { subscription_item: 'si_product', proration } },
      pricing: {
        type: 'price_details',
        price_details: {
          product: 'prod_sub',
          price: {
            id: priceId,
            unit_amount: unitAmount,
            currency: 'usd',
            metadata: sku ? { [METADATA_VARIANT_SKU_FIELD]: sku } : {},
          },
        },
      },
    });

    test('a variant change while the invoice is a draft ships the BILLED variant at the billed amount', async () => {
      // Stripe drafted the cycle on SKU-A ($20); the subscription moved to SKU-B ($25, proration none) before
      // invoice.paid was processed. The invoice collected $20 for SKU-A.
      await run(subscription('SUBSKU_NEW', 1, 2500), invoice({ total: 2000 }, [billedLine('SUBSKU', 2000)]));

      const cart = orderedCart();
      expect(cart.lineItems).toHaveLength(1);
      expect(cart.lineItems[0].variant.sku).toBe('SUBSKU');
      expect(cart.totalPrice.centAmount).toBe(2000);
    });

    test('the billed price, not the current one, prices the line — and a moved subscription is not re-synced', async () => {
      // The cycle billed SKU-A at an older $18 Price; commercetools now prices SKU-A at $20, and the subscription
      // already moved to SKU-B. The line is priced at what was billed, and the subscription is left on SKU-B.
      const priceSync = jest.spyOn(stripeSubscriptionService as any, 'getCreateSubscriptionPriceId');
      await run(
        subscription('SUBSKU_NEW', 1, 2500),
        invoice({ total: 1800 }, [billedLine('SUBSKU', 1800, { priceId: 'price_old' })]),
      );

      const cart = orderedCart();
      expect(cart.lineItems[0].variant.sku).toBe('SUBSKU');
      expect(cart.lineItems[0].price.value.centAmount).toBe(1800);
      expect(priceSync).not.toHaveBeenCalled();
    });

    test('a legacy billed Price without a variant identity falls back to the subscription price, logged', async () => {
      await run(subscription(), invoice({}, [billedLine(undefined, 2000)]));

      expect(orderedCart().lineItems[0].variant.sku).toBe('SUBSKU');
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining('billed Price carries no variant identity'),
        expect.objectContaining({ invoiceId: 'in_cycle2' }),
      );
    });

    describe('an invoice that billed no period of the product (createOrder mode)', () => {
      const paidEvent = (inv: any) =>
        (stripeSubscriptionService as any).handleOrderProcessingForPaidEvent(
          subscription(),
          inv,
          { id: 'pay_prev' },
          { id: 'pay_prev', pspReference: inv.payment_intent ?? 'pi_proration', transactions: [] },
          false,
          false,
          false,
        );
      const prorationOnly = (total: number, quantity = 1) =>
        invoice({ total, amount_paid: Math.max(total, 0), billing_reason: 'subscription_update' }, [
          billedLine('SUBSKU', total, { quantity, proration: true }),
        ]);

      beforeEach(() => {
        jest.spyOn(ConfigModule, 'getConfig').mockReturnValue({
          ...jest.requireActual<typeof ConfigModule>('../../src/config/config').getConfig(),
          subscriptionPaymentHandling: 'createOrder',
        });
        carts.cart_orig = { id: 'cart_orig', version: 1, cartState: 'Frozen', lineItems: [], customLineItems: [] };
        jest
          .spyOn(CtPaymentCreationService.prototype, 'handleCtPaymentSubscription')
          .mockResolvedValue('pay_proration');
        jest.spyOn(StripePaymentService.prototype, 'addPaymentToOrder').mockResolvedValue(undefined as never);
      });

      test.each([
        ['an upgrade (proration only, $10)', 1000, 1],
        ['a quantity change (proration only, $20)', 2000, 2],
      ])('%s creates no order; its payment lands on the existing order', async (_label, total, quantity) => {
        const ok = await paidEvent(prorationOnly(total, quantity));

        expect(ok).toBe(true);
        expect(CartClient.createCartFromDraft).not.toHaveBeenCalled();
        expect(StripePaymentService.prototype.createOrder).not.toHaveBeenCalled();
        const created = (CtPaymentCreationService.prototype.handleCtPaymentSubscription as jest.Mock).mock
          .calls[0][0] as any;
        expect(created.amountPlanned.centAmount).toBe(total);
        expect(StripePaymentService.prototype.addPaymentToOrder).toHaveBeenCalledWith('pay_prev', 'pay_proration');
      });

      test('a downgrade credit ($0 paid) creates no order and records no payment — only a log', async () => {
        const ok = await paidEvent(prorationOnly(-1000));

        expect(ok).toBe(false);
        expect(CartClient.createCartFromDraft).not.toHaveBeenCalled();
        expect(StripePaymentService.prototype.createOrder).not.toHaveBeenCalled();
        expect(CtPaymentCreationService.prototype.handleCtPaymentSubscription).not.toHaveBeenCalled();
        expect(log.info).toHaveBeenCalledWith(
          expect.stringContaining('billed no period of the subscription product'),
          expect.objectContaining({ invoiceId: 'in_cycle2' }),
        );
      });

      test('a redelivered proration invoice.paid records its payment once', async () => {
        (stripeSubscriptionService['ctPaymentService'].findPaymentsByInterfaceId as jest.Mock).mockResolvedValueOnce([
          { id: 'pay_proration' },
        ] as never);
        const updateData = { id: 'pay_prev', pspReference: 'pi_proration', transactions: [] };

        const ok = await (stripeSubscriptionService as any).handleOrderProcessingForPaidEvent(
          subscription(),
          prorationOnly(1000),
          { id: 'pay_prev' },
          updateData,
          false,
          false,
          false,
        );

        expect(ok).toBe(true);
        expect(updateData.id).toBe('pay_proration');
        expect(CtPaymentCreationService.prototype.handleCtPaymentSubscription).not.toHaveBeenCalled();
        expect(StripePaymentService.prototype.addPaymentToOrder).not.toHaveBeenCalled();
      });

      test('a cycle invoice with pending prorations still creates the renewal order from its period line', async () => {
        const inv = invoice({ total: 2800, billing_reason: 'subscription_cycle' }, [
          billedLine('SUBSKU', 800, { proration: true }),
          billedLine('SUBSKU', 2000),
        ]);
        jest
          .spyOn(StripeSubscriptionService.prototype as any, 'updateSubscriptionMetadata')
          .mockResolvedValue(undefined);

        await paidEvent(inv);

        expect(StripePaymentService.prototype.createOrder).toHaveBeenCalledTimes(1);
        expect(orderedCart().lineItems).toEqual([
          expect.objectContaining({ variant: expect.objectContaining({ sku: 'SUBSKU' }), quantity: 1 }),
        ]);
      });

      // ---- Review of 2026-12-11: the product item and its period line are read from the invoice, and
      // a declined proration-only invoice lands on the existing order. Shapes measured in the sandbox (test clock, API
      // 2025-12-15.clover).
      const shippingLine = (itemId = 'si_ship') => ({
        amount: 500,
        quantity: 1,
        parent: { subscription_item_details: { subscription_item: itemId, proration: false } },
        pricing: {
          type: 'price_details',
          price_details: {
            product: 'prod_ship',
            price: {
              id: 'price_ship',
              unit_amount: 500,
              currency: 'usd',
              // A shipping Price carries a variant identity too: its shipping method id.
              metadata: { [METADATA_VARIANT_SKU_FIELD]: 'shipping-method-1', [METADATA_SHIPPING_PRICE_AMOUNT]: 500 },
            },
          },
        },
      });
      const withItemId = (line: any, itemId: string) => ({
        ...line,
        parent: { subscription_item_details: { ...line.parent.subscription_item_details, subscription_item: itemId } },
      });

      test('a product item replaced while the invoice was a draft: the renewal ships the billed line, not shipping', async () => {
        // Measured: after items[0] deleted + a new price added, the subscription lists [shipping, new item]; the
        // invoice, drafted before, still bills the old item id.
        const replaced: any = subscription('SUBSKU_NEW', 1, 2500);
        replaced.items.data = [
          { id: 'si_ship', quantity: 1, price: shippingLine().pricing.price_details.price },
          { ...replaced.items.data[0], id: 'si_new' },
        ];
        const inv = invoice({ total: 2500, billing_reason: 'subscription_cycle' }, [
          withItemId(billedLine('SUBSKU', 2000), 'si_old'),
          shippingLine(),
        ]);
        jest
          .spyOn(StripeSubscriptionService.prototype as any, 'updateSubscriptionMetadata')
          .mockResolvedValue(undefined);

        await (stripeSubscriptionService as any).handleOrderProcessingForPaidEvent(
          replaced,
          inv,
          { id: 'pay_prev' },
          { id: 'pay_prev', pspReference: 'in_cycle2', transactions: [] },
          false,
          false,
          false,
        );

        expect(StripePaymentService.prototype.createOrder).toHaveBeenCalledTimes(1);
        expect(orderedCart().lineItems).toEqual([
          expect.objectContaining({ variant: expect.objectContaining({ sku: 'SUBSKU' }), quantity: 1 }),
        ]);
      });

      test('the shipping period line alone is not a product period: proration-only + shipping routes to the existing order', async () => {
        const inv = invoice({ total: 1500, amount_paid: 1500, billing_reason: 'subscription_update' }, [
          billedLine('SUBSKU', 1000, { proration: true }),
          shippingLine(),
        ]);
        const sub: any = subscription();
        sub.items.data.push({ id: 'si_ship', quantity: 1, price: shippingLine().pricing.price_details.price });

        const ok = await (stripeSubscriptionService as any).handleOrderProcessingForPaidEvent(
          sub,
          inv,
          { id: 'pay_prev' },
          { id: 'pay_prev', pspReference: 'in_upd', transactions: [] },
          false,
          false,
          false,
        );

        expect(ok).toBe(true);
        expect(StripePaymentService.prototype.createOrder).not.toHaveBeenCalled();
        expect(StripePaymentService.prototype.addPaymentToOrder).toHaveBeenCalledWith('pay_prev', 'pay_proration');
      });

      describe('invoice.payment_failed (createOrder mode)', () => {
        const failedEvent = (inv: any, updateData: any = { id: 'pay_prev', pspReference: inv.id, transactions: [] }) =>
          (stripeSubscriptionService as any).handleFailedEventOrder(
            subscription(),
            inv,
            { id: 'pay_prev' },
            updateData,
          );
        const failedProration = (amountDue: number) =>
          invoice(
            {
              id: 'in_upd',
              total: amountDue,
              amount_paid: 0,
              amount_due: amountDue,
              billing_reason: 'subscription_update',
            },
            [billedLine('SUBSKU', amountDue, { proration: true })],
          );

        test('a declined upgrade charge is recorded on the existing order — no order, no throw', async () => {
          const updateData = { id: 'pay_prev', pspReference: 'in_upd', transactions: [] };

          const ok = await failedEvent(failedProration(1000), updateData);

          expect(ok).toBe(true);
          expect(CartClient.createCartFromDraft).not.toHaveBeenCalled();
          expect(StripePaymentService.prototype.createOrder).not.toHaveBeenCalled();
          const created = (CtPaymentCreationService.prototype.handleCtPaymentSubscription as jest.Mock).mock
            .calls[0][0] as any;
          expect(created.amountPlanned.centAmount).toBe(1000);
          expect(created.interactionId).toBe('in_upd');
          expect(StripePaymentService.prototype.addPaymentToOrder).toHaveBeenCalledWith('pay_prev', 'pay_proration');
          // The caller writes the failure transactions to the payment just added to the order.
          expect(updateData.id).toBe('pay_proration');
        });

        test("Stripe's retry of the same invoice writes to the same payment, adding none", async () => {
          (stripeSubscriptionService['ctPaymentService'].findPaymentsByInterfaceId as jest.Mock).mockResolvedValueOnce([
            { id: 'pay_proration' },
          ] as never);
          const updateData = { id: 'pay_prev', pspReference: 'in_upd', transactions: [] };

          const ok = await failedEvent(failedProration(1000), updateData);

          expect(ok).toBe(true);
          expect(updateData.id).toBe('pay_proration');
          expect(CtPaymentCreationService.prototype.handleCtPaymentSubscription).not.toHaveBeenCalled();
          expect(StripePaymentService.prototype.addPaymentToOrder).not.toHaveBeenCalled();
        });

        test('nothing due: nothing recorded, the caller writes nothing', async () => {
          const ok = await failedEvent(failedProration(0));

          expect(ok).toBe(false);
          expect(CtPaymentCreationService.prototype.handleCtPaymentSubscription).not.toHaveBeenCalled();
        });

        test('a failed full cycle still mints its FAILED renewal order (unchanged)', async () => {
          jest
            .spyOn(StripeSubscriptionService.prototype as any, 'updateSubscriptionMetadata')
            .mockResolvedValue(undefined);

          const ok = await failedEvent(invoice({ billing_reason: 'subscription_cycle' }));

          expect(ok).toBe(true);
          expect(StripePaymentService.prototype.createOrder).toHaveBeenCalledTimes(1);
          expect(StripePaymentService.prototype.addPaymentToOrder).not.toHaveBeenCalled();
        });

        // ---- Review of 2026-12-17: Stripe delivers events late and out of order, and redelivers for
        // up to three days, so the failure of a first attempt can arrive after a retry collected the invoice and its
        // invoice.paid was recorded. A late failure must not turn a collected charge into a failed one (ADR-003,
        // ADR-015). These go through processSubscriptionEventFailed: the invoice-status check sits there.
        describe('a late invoice.payment_failed', () => {
          const ctPayments = () => stripeSubscriptionService['ctPaymentService'] as any;
          const tx = (type: string, state: string, interactionId: string) => ({
            type,
            state,
            interactionId,
            amount: { centAmount: 1000, currencyCode: 'USD', fractionDigits: 2 },
          });
          const collected = (id: string, interactionId: string) => ({
            id,
            transactions: [tx('Authorization', 'Success', interactionId), tx('Charge', 'Success', interactionId)],
          });
          const lateFailure = (invoiceId: string) =>
            ({ id: 'evt_late', type: 'invoice.payment_failed', data: { object: { id: invoiceId } } }) as any;
          // The invoice as Stripe returns it when the event is processed, with the subscription expanded.
          const read = (inv: any, status: string, currentPaymentId = 'pay_prev') => ({
            ...inv,
            status,
            parent: {
              subscription_details: {
                ...inv.parent.subscription_details,
                subscription: { ...subscription(), metadata: { [METADATA_PAYMENT_ID_FIELD]: currentPaymentId } },
              },
            },
          });
          const process = async (inv: any, current: any = { id: 'pay_prev', transactions: [] }) => {
            jest.spyOn(CtPaymentCreationService.prototype, 'getStripeInvoiceExpanded').mockResolvedValue(inv);
            ctPayments().getPayment.mockResolvedValue(current);
            await stripeSubscriptionService.processSubscriptionEventFailed(lateFailure(inv.id));
          };
          const written = () =>
            (ctPayments().updatePayment.mock.calls as any[]).map(([u]) => [
              u.id,
              u.transaction.type,
              u.transaction.state,
            ]);

          beforeEach(() => {
            // Answered from the payment's own transactions, as the payments SDK does.
            ctPayments().hasTransactionInState.mockImplementation(({ payment, transactionType, states }: any) =>
              (payment?.transactions ?? []).some((t: any) => t.type === transactionType && states.includes(t.state)),
            );
            ctPayments().updatePayment.mockImplementation(async (u: any) => ({ id: u.id, version: 2 }));
            jest
              .spyOn(StripeSubscriptionService.prototype as any, 'updateSubscriptionMetadata')
              .mockResolvedValue(undefined);
          });

          test('proration only, payment already recorded: no Failure is written to the collected payment', async () => {
            ctPayments().findPaymentsByInterfaceId.mockResolvedValue([collected('pay_proration', 'in_upd')]);

            await process(read(failedProration(1000), 'paid'));

            expect(written()).toEqual([]);
          });

          test('proration only, payment not recorded yet: no payment is created for the failure', async () => {
            await process(read(failedProration(1000), 'paid'));

            expect(CtPaymentCreationService.prototype.handleCtPaymentSubscription).not.toHaveBeenCalled();
            expect(StripePaymentService.prototype.addPaymentToOrder).not.toHaveBeenCalled();
            expect(written()).toEqual([]);
          });

          test("renewal (createOrder): no Failure is written to the renewal's collected payment", async () => {
            // invoice.paid made the renewal's payment the subscription's current one; the cycle guard finds it too.
            const renewalPayment = collected('pay_renewal', 'in_cycle2');
            ctPayments().findPaymentsByInterfaceId.mockResolvedValue([renewalPayment]);

            await process(
              read(invoice({ billing_reason: 'subscription_cycle' }), 'paid', 'pay_renewal'),
              renewalPayment,
            );

            expect(written()).toEqual([]);
            expect(StripePaymentService.prototype.createOrder).not.toHaveBeenCalled();
          });

          test('renewal (addPaymentToOrder): no second, failed payment is added to the order', async () => {
            jest.spyOn(ConfigModule, 'getConfig').mockReturnValue({
              ...jest.requireActual<typeof ConfigModule>('../../src/config/config').getConfig(),
              subscriptionPaymentHandling: 'addPaymentToOrder',
            });

            await process(read(invoice({ billing_reason: 'subscription_cycle' }), 'paid'));

            expect(CtPaymentCreationService.prototype.handleCtPaymentSubscription).not.toHaveBeenCalled();
            expect(StripePaymentService.prototype.addPaymentToOrder).not.toHaveBeenCalled();
            expect(written()).toEqual([]);
          });

          test('proration read as open whose collected payment was recorded in between: no Failure written', async () => {
            // Read just before Stripe collected it; its invoice.paid was recorded before this failure was processed.
            ctPayments().findPaymentsByInterfaceId.mockResolvedValue([collected('pay_proration', 'in_upd')]);

            await process(read(failedProration(1000), 'open'));

            expect(written()).toEqual([]);
          });

          test('a genuinely declined proration is still recorded as failed on its payment', async () => {
            const declined = {
              id: 'pay_proration',
              transactions: [tx('Authorization', 'Failure', 'in_upd'), tx('Charge', 'Failure', 'in_upd')],
            };
            ctPayments().findPaymentsByInterfaceId.mockResolvedValue([declined]);

            await process(read(failedProration(1000), 'open'));

            expect(written()).toEqual([
              ['pay_proration', 'Authorization', 'Failure'],
              ['pay_proration', 'Charge', 'Failure'],
            ]);
          });

          test('a first ACH payment that was pending is still recorded as failed, with its FAILED order', async () => {
            const pending = { id: 'pay_first', transactions: [tx('Charge', 'Pending', 'in_first')] };
            jest.spyOn(StripeSubscriptionService.prototype as any, 'handleFailedEventOrder').mockResolvedValue(true);
            const failedOrder = jest
              .spyOn(StripeSubscriptionService.prototype as any, 'createSubscriptionOrderFromCart')
              .mockResolvedValue(undefined);
            const first = invoice({
              id: 'in_first',
              amount_paid: 0,
              amount_due: 2000,
              billing_reason: 'subscription_create',
            });

            await process(read(first, 'open', 'pay_first'), pending);

            expect(written()).toEqual([['pay_first', 'Charge', 'Failure']]);
            expect(failedOrder).toHaveBeenCalledWith(
              expect.objectContaining({ paymentId: 'pay_first', paymentState: 'Failed' }),
            );
          });
        });
      });
    });

    test('a renewal whose cart total differs from invoice.total is logged with a fixed tag — and still ordered', async () => {
      // e.g. a commercetools automatic discount, tax-on-top (KI-056), a hand-set Stripe discount: logged, never refused.
      await run(subscription(), invoice({ total: 1800 }));

      expect(StripePaymentService.prototype.createOrder).toHaveBeenCalledTimes(1);
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining('RENEWAL_TOTAL_DIVERGENCE'),
        expect.objectContaining({
          invoiceId: 'in_cycle2',
          ctCartId: orderedCart().id,
          invoiceTotalCentAmount: 1800,
          cartTotalCentAmount: 2000,
          direction: 'order_above_invoice',
        }),
      );
    });

    test('a renewal whose cart total equals invoice.total logs no divergence', async () => {
      await run(subscription(), invoice());

      expect(log.warn).not.toHaveBeenCalledWith(expect.stringContaining('RENEWAL_TOTAL_DIVERGENCE'), expect.anything());
    });

    test('the comparison is in commercetools units (ISK: Stripe 200000 = 2000 ISK, no false gap)', async () => {
      cartCurrency = 'ISK';
      await run(subscription(), invoice({ total: 200000, currency: 'isk' }));

      expect(log.warn).not.toHaveBeenCalledWith(expect.stringContaining('RENEWAL_TOTAL_DIVERGENCE'), expect.anything());
    });
  });
});
