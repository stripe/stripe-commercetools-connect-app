jest.mock('stripe', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => {}),
}));

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import Stripe from 'stripe';
import { Cart } from '@commercetools/connect-payments-sdk';
import { StripeSubscriptionService } from '../../src/services/stripe-subscription.service';
import { StripePaymentService } from '../../src/services/stripe-payment.service';
import * as CartClient from '../../src/services/commerce-tools/cart-client';
import * as PriceClient from '../../src/services/commerce-tools/price-client';
import { log } from '../../src/libs/logger';
import { paymentSDK } from '../../src/payment-sdk';
import { mockGetSubscriptionCartWithVariant } from '../utils/mock-cart-data';

jest.mock('../../src/libs/logger');

/**
 * SB3-285 (review of 2026-12-08): the scale-only correction of subscriptions created before ISK/UGX amounts were
 * scaled. It re-prices only an item whose Price still carries the unscaled amount (shipping by its
 * ct_shipping_price_amount metadata, product by its own commercetools price), in both payment-handling modes, and never
 * applies a changed commercetools price.
 */
describe('stripe-subscription.service — scale-only correction of pre-fix ISK/UGX subscriptions (SB3-285)', () => {
  const service = new StripeSubscriptionService({
    ctCartService: paymentSDK.ctCartService,
    ctPaymentService: paymentSDK.ctPaymentService,
    ctOrderService: paymentSDK.ctOrderService,
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const internals = service as any;

  const cartIn = (currencyCode: string, centAmount: number): Cart => {
    const cart = mockGetSubscriptionCartWithVariant(1);
    const line = cart.lineItems[0];
    return {
      ...cart,
      lineItems: [
        {
          ...line,
          quantity: 1,
          price: {
            ...line.price,
            discounted: undefined,
            value: {
              type: 'centPrecision',
              currencyCode,
              centAmount,
              fractionDigits: currencyCode === 'USD' ? 2 : 0,
            },
          },
        },
      ],
    } as Cart;
  };

  /** A subscription with a product item and a recurring shipping item whose metadata amount is 300. */
  const subscriptionIn = (currency: string, productUnitAmount: number, shippingUnitAmount: number) =>
    ({
      id: 'sub_1',
      metadata: {},
      items: {
        data: [
          {
            id: 'si_product',
            quantity: 1,
            price: {
              id: 'price_product_old',
              currency,
              unit_amount: productUnitAmount,
              product: 'prod_product',
              metadata: { ct_variant_sku: 'sku-1', ct_price_id: 'ct-price-1' },
            },
          },
          {
            id: 'si_shipping',
            quantity: 1,
            price: {
              id: 'price_shipping_old',
              currency,
              unit_amount: shippingUnitAmount,
              product: 'prod_shipping',
              nickname: 'Standard',
              recurring: { interval: 'month', interval_count: 1 },
              metadata: { ct_variant_sku: 'method-1', ct_shipping_price_amount: '300' },
            },
          },
        ],
      },
    }) as unknown as Stripe.Subscription;

  let update: jest.Mock;
  let search: jest.Mock;
  let create: jest.Mock;

  beforeEach(() => {
    jest.resetAllMocks();
    update = jest.fn<() => Promise<unknown>>().mockResolvedValue({});
    search = jest.fn<() => Promise<unknown>>().mockResolvedValue({ data: [] });
    create = jest.fn<() => Promise<unknown>>().mockResolvedValue({ id: 'price_shipping_scaled' });
    Stripe.prototype.subscriptions = { update } as unknown as Stripe.SubscriptionsResource;
    Stripe.prototype.prices = { search, create, update: jest.fn() } as unknown as Stripe.PricesResource;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const itemsSent = () => (update.mock.calls[0][1] as Stripe.SubscriptionUpdateParams).items;

  describe('createOrder renewal (updateSubscriptionPriceIfNeeded)', () => {
    test('a pre-fix ISK subscription whose product is already scaled gets its shipping item re-priced', async () => {
      const cart = cartIn('ISK', 5000);
      const updateCart = jest.spyOn(CartClient, 'updateCartById');

      const result = await internals.updateSubscriptionPriceIfNeeded(cart, subscriptionIn('isk', 500000, 300));

      expect(result).toBe(cart);
      expect(updateCart).not.toHaveBeenCalled();
      expect(create.mock.calls[0][0]).toEqual(
        expect.objectContaining({
          currency: 'isk',
          unit_amount: 30000,
          product: 'prod_shipping',
          recurring: { interval: 'month', interval_count: 1 },
          metadata: { ct_variant_sku: 'method-1', ct_shipping_price_amount: '300' },
        }),
      );
      expect(update).toHaveBeenCalledTimes(1);
      expect(update.mock.calls[0][1]).toEqual(
        expect.objectContaining({
          items: [{ id: 'si_shipping', price: 'price_shipping_scaled', quantity: 1 }],
          proration_behavior: 'none',
        }),
      );
    });

    test('an already scaled shipping Price of the same method is reused instead of created', async () => {
      search.mockResolvedValue({
        data: [
          {
            id: 'price_shipping_existing',
            active: true,
            currency: 'isk',
            unit_amount: 30000,
            recurring: { interval: 'month', interval_count: 1 },
          },
        ],
      });

      await internals.updateSubscriptionPriceIfNeeded(cartIn('ISK', 5000), subscriptionIn('isk', 500000, 300));

      expect(create).not.toHaveBeenCalled();
      expect(itemsSent()).toEqual([{ id: 'si_shipping', price: 'price_shipping_existing', quantity: 1 }]);
    });

    test('a pre-fix ISK subscription gets product and shipping in the same update', async () => {
      const cart = cartIn('ISK', 5000);
      jest.spyOn(CartClient, 'updateCartById').mockResolvedValue(cart);
      jest.spyOn(CartClient, 'getCartExpanded').mockResolvedValue(cart);
      jest.spyOn(service, 'getCreateSubscriptionPriceId').mockResolvedValue('price_product_scaled');

      await internals.updateSubscriptionPriceIfNeeded(cart, subscriptionIn('isk', 5000, 300));

      expect(update).toHaveBeenCalledTimes(1);
      expect(itemsSent()).toEqual([
        { id: 'si_product', price: 'price_product_scaled', quantity: 1 },
        { id: 'si_shipping', price: 'price_shipping_scaled', quantity: 1 },
      ]);
    });

    test('a post-fix ISK subscription is left alone', async () => {
      await internals.updateSubscriptionPriceIfNeeded(cartIn('ISK', 5000), subscriptionIn('isk', 500000, 30000));

      expect(update).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    });

    test('a USD subscription is left alone', async () => {
      await internals.updateSubscriptionPriceIfNeeded(cartIn('USD', 5000), subscriptionIn('usd', 5000, 300));

      expect(update).not.toHaveBeenCalled();
      expect(search).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    });

    test('a Stripe failure is logged and the renewal cart is still returned', async () => {
      const cart = cartIn('ISK', 5000);
      create.mockRejectedValue(new Error('stripe down'));

      await expect(internals.updateSubscriptionPriceIfNeeded(cart, subscriptionIn('isk', 500000, 300))).resolves.toBe(
        cart,
      );
      expect(update).not.toHaveBeenCalled();
    });

    test('a variant change in the draft window: priced at the billed Price AND shipping is rescaled', async () => {
      const cart = cartIn('ISK', 5000);
      jest.spyOn(CartClient, 'updateCartById').mockResolvedValue(cart);
      jest.spyOn(CartClient, 'getCartExpanded').mockResolvedValue(cart);
      const priceSync = jest.spyOn(service, 'getCreateSubscriptionPriceId');
      const billed = { id: 'price_billed_old', currency: 'isk', unit_amount: 450000, metadata: {} } as Stripe.Price;

      await internals.updateSubscriptionPriceIfNeeded(cart, subscriptionIn('isk', 500000, 300), undefined, billed);

      expect(priceSync).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledTimes(1);
      expect(itemsSent()).toEqual([{ id: 'si_shipping', price: 'price_shipping_scaled', quantity: 1 }]);
    });
  });

  describe('addPaymentToOrder renewal (handlePaidSubscriptionPaymentWithCart)', () => {
    const invoice = {
      id: 'in_1',
      currency: 'isk',
      amount_paid: 5300,
      parent: { subscription_details: { metadata: { cart_id: 'cart-1' } } },
    };
    let addPayment: jest.SpiedFunction<StripePaymentService['addPaymentToOrder']>;
    let priceFor: jest.SpiedFunction<StripeSubscriptionService['getCreateSubscriptionPriceId']>;

    const renew = async (cart: Cart, subscription: Stripe.Subscription, currency = 'isk') => {
      jest.spyOn(internals.ctCartService, 'getCart').mockResolvedValue(cart as never);
      jest
        .spyOn(internals.paymentCreationService, 'handleCtPaymentSubscription')
        .mockResolvedValue('payment-new' as never);
      return internals.handlePaidSubscriptionPaymentWithCart(
        { ...invoice, currency },
        subscription,
        { id: 'payment-original' },
        { id: 'payment-original', pspReference: 'pi_1' },
      );
    };

    beforeEach(() => {
      addPayment = jest
        .spyOn(StripePaymentService.prototype, 'addPaymentToOrder')
        .mockResolvedValue(undefined as never);
      jest.spyOn(service.ctPaymentService, 'findPaymentsByInterfaceId').mockResolvedValue([] as never);
      priceFor = jest.spyOn(service, 'getCreateSubscriptionPriceId').mockResolvedValue('price_from_original_cart');
      // The product item's own commercetools price: product-1's master price ct-price-1, ISK 5000.
      Stripe.prototype.products = {
        retrieve: jest
          .fn<() => Promise<unknown>>()
          .mockResolvedValue({ id: 'prod_product', metadata: { ct_product_id: 'product-1' } }),
      } as unknown as Stripe.ProductsResource;
      jest.spyOn(PriceClient, 'getProductById').mockResolvedValue({
        id: 'product-1',
        masterData: {
          current: {
            masterVariant: {
              sku: 'sku-1',
              prices: [{ id: 'ct-price-1', value: { currencyCode: 'ISK', centAmount: 5000, fractionDigits: 0 } }],
            },
            variants: [],
          },
        },
      } as never);
      create
        .mockResolvedValueOnce({ id: 'price_product_scaled' })
        .mockResolvedValueOnce({ id: 'price_shipping_scaled' });
    });

    test('a pre-fix ISK subscription gets product and shipping rescaled after the payment is recorded', async () => {
      const cart = cartIn('ISK', 5000);

      await expect(renew(cart, subscriptionIn('isk', 5000, 300))).resolves.toBe(true);

      expect(addPayment).toHaveBeenCalledWith('payment-original', 'payment-new');
      expect(priceFor).not.toHaveBeenCalled();
      expect(create.mock.calls[0][0]).toEqual(
        expect.objectContaining({
          product: 'prod_product',
          unit_amount: 500000,
          metadata: { ct_variant_sku: 'sku-1', ct_price_id: 'ct-price-1', ct_amount_scaled: 'true' },
        }),
      );
      expect(update).toHaveBeenCalledTimes(1);
      expect(update.mock.calls[0][1]).toEqual(
        expect.objectContaining({
          items: [
            { id: 'si_product', price: 'price_product_scaled', quantity: 1 },
            { id: 'si_shipping', price: 'price_shipping_scaled', quantity: 1 },
          ],
          proration_behavior: 'none',
        }),
      );
    });

    test('a post-fix ISK subscription is left alone', async () => {
      await renew(cartIn('ISK', 5000), subscriptionIn('isk', 500000, 30000));

      expect(update).not.toHaveBeenCalled();
      expect(priceFor).not.toHaveBeenCalled();
    });

    test('an ISK product whose Price matches neither its commercetools price scaled nor unscaled is left alone', async () => {
      await renew(cartIn('ISK', 5000), subscriptionIn('isk', 450000, 30000));

      expect(update).not.toHaveBeenCalled();
      expect(priceFor).not.toHaveBeenCalled();
    });

    test('a USD subscription is left alone', async () => {
      await renew(cartIn('USD', 5000), subscriptionIn('usd', 5000, 300), 'usd');

      expect(update).not.toHaveBeenCalled();
      expect(priceFor).not.toHaveBeenCalled();
    });

    test('a USD subscription whose commercetools price changed is left alone (that is price sync)', async () => {
      await renew(cartIn('USD', 6000), subscriptionIn('usd', 5000, 300), 'usd');

      expect(update).not.toHaveBeenCalled();
      expect(priceFor).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    });

    test('a Stripe failure never blocks recording the payment', async () => {
      update.mockRejectedValue(new Error('stripe down'));

      await expect(renew(cartIn('ISK', 5000), subscriptionIn('isk', 5000, 300))).resolves.toBe(true);
      expect(addPayment).toHaveBeenCalledWith('payment-original', 'payment-new');
    });
  });
  describe('the scaled shipping Price (review of 2026-12-11)', () => {
    const retiredShipping = (currency = 'isk') =>
      ({
        id: 'sub_retired',
        metadata: {},
        items: {
          data: [
            {
              id: 'si_shipping',
              quantity: 1,
              price: {
                id: 'price_shipping_old',
                active: false,
                currency,
                unit_amount: 300,
                product: 'prod_shipping',
                nickname: 'DEPRECATED - Standard',
                recurring: { interval: 'month', interval_count: 1 },
                metadata: { ct_variant_sku: 'deprecated_method-1', ct_shipping_price_amount: '300' },
              },
            },
          ],
        },
      }) as unknown as Stripe.Subscription;

    test('a retired unscaled Price is searched and copied under the real method id, with a clean nickname', async () => {
      await internals.applyItemCorrections(
        retiredShipping(),
        await internals.unscaledItemCorrections(retiredShipping()),
      );

      expect((search.mock.calls[0][0] as { query: string }).query).toContain("metadata['ct_variant_sku']:'method-1'");
      expect(create.mock.calls[0][0]).toEqual(
        expect.objectContaining({
          unit_amount: 30000,
          nickname: 'Standard',
          metadata: { ct_variant_sku: 'method-1', ct_shipping_price_amount: '300' },
        }),
      );
      expect(itemsSent()).toEqual([{ id: 'si_shipping', price: 'price_shipping_scaled', quantity: 1 }]);
    });

    test('a retired unscaled Price reuses the scaled Price the checkout created under the real method id', async () => {
      const checkoutPrice = {
        id: 'price_shipping_checkout',
        active: true,
        currency: 'isk',
        unit_amount: 30000,
        recurring: { interval: 'month', interval_count: 1 },
      };
      search.mockImplementation((async (params: { query: string }) => ({
        data: params.query.includes("'method-1'") ? [checkoutPrice] : [],
      })) as never);

      expect(await internals.unscaledItemCorrections(retiredShipping())).toEqual([
        { id: 'si_shipping', price: 'price_shipping_checkout', quantity: 1 },
      ]);
      expect(create).not.toHaveBeenCalled();
    });

    test('a retired Price that had no nickname gets none, never the DEPRECATED label', async () => {
      const subscription = retiredShipping();
      subscription.items.data[0].price.nickname = 'DEPRECATED PRICE';

      await internals.unscaledItemCorrections(subscription);

      expect(create.mock.calls[0][0]).not.toHaveProperty('nickname');
    });

    test('a scaled Price of another interval with the same method and amount is not reused', async () => {
      search.mockResolvedValue({
        data: [
          {
            id: 'price_shipping_yearly',
            active: true,
            currency: 'isk',
            unit_amount: 30000,
            recurring: { interval: 'year', interval_count: 1 },
          },
          {
            id: 'price_shipping_every_2_months',
            active: true,
            currency: 'isk',
            unit_amount: 30000,
            recurring: { interval: 'month', interval_count: 2 },
          },
        ],
      });

      expect(await internals.unscaledItemCorrections(subscriptionIn('isk', 500000, 300))).toEqual([
        { id: 'si_shipping', price: 'price_shipping_scaled', quantity: 1 },
      ]);
      expect(create.mock.calls[0][0]).toEqual(
        expect.objectContaining({ recurring: { interval: 'month', interval_count: 1 } }),
      );
    });
  });

  describe('addPaymentToOrder: the product item is judged against its own commercetools price (review of 2026-12-11)', () => {
    const invoice = {
      id: 'in_1',
      currency: 'isk',
      amount_paid: 5300,
      parent: { subscription_details: { metadata: { cart_id: 'cart-1' } } },
    };
    let retrieveProduct: jest.Mock;
    let priceFor: jest.SpiedFunction<StripeSubscriptionService['getCreateSubscriptionPriceId']>;

    /** A commercetools product whose master variant has `ct-price-1` and a second variant `ct-price-2`. */
    const ctProduct = (master: number, other = 5000) => ({
      id: 'product-1',
      masterData: {
        current: {
          masterVariant: {
            sku: 'sku-1',
            prices: [{ id: 'ct-price-1', value: { currencyCode: 'ISK', centAmount: master, fractionDigits: 0 } }],
          },
          variants: [
            {
              sku: 'sku-2',
              prices: [{ id: 'ct-price-2', value: { currencyCode: 'ISK', centAmount: other, fractionDigits: 0 } }],
            },
          ],
        },
      },
    });

    const productOnly = (unitAmount: number, metadata: Record<string, string>, nickname = 'Monthly') =>
      ({
        id: 'sub_1',
        metadata: { cart_id: 'cart-1' },
        items: {
          data: [
            {
              id: 'si_product',
              quantity: 1,
              price: {
                id: 'price_product_old',
                active: true,
                currency: 'isk',
                unit_amount: unitAmount,
                product: 'prod_product',
                nickname,
                tax_behavior: 'exclusive',
                recurring: { interval: 'month', interval_count: 1 },
                metadata,
              },
            },
          ],
        },
      }) as unknown as Stripe.Subscription;

    const renew = async (subscription: Stripe.Subscription, originalCart: Cart = cartIn('ISK', 5000)) => {
      jest.spyOn(internals.ctCartService, 'getCart').mockResolvedValue(originalCart as never);
      jest
        .spyOn(internals.paymentCreationService, 'handleCtPaymentSubscription')
        .mockResolvedValue('payment-new' as never);
      return internals.handlePaidSubscriptionPaymentWithCart(
        invoice,
        subscription,
        { id: 'payment-original' },
        {
          id: 'payment-original',
          pspReference: 'pi_1',
        },
      );
    };

    beforeEach(() => {
      jest.spyOn(StripePaymentService.prototype, 'addPaymentToOrder').mockResolvedValue(undefined as never);
      jest.spyOn(service.ctPaymentService, 'findPaymentsByInterfaceId').mockResolvedValue([] as never);
      priceFor = jest.spyOn(service, 'getCreateSubscriptionPriceId').mockResolvedValue('price_from_original_cart');
      retrieveProduct = jest
        .fn<() => Promise<unknown>>()
        .mockResolvedValue({ id: 'prod_product', metadata: { ct_product_id: 'product-1' } });
      Stripe.prototype.products = { retrieve: retrieveProduct } as unknown as Stripe.ProductsResource;
      create.mockResolvedValue({ id: 'price_product_scaled' });
    });

    test('(a) an item moved to another variant at the same price is rescaled on its own variant, not the original', async () => {
      jest.spyOn(PriceClient, 'getProductById').mockResolvedValue(ctProduct(5000) as never);

      await renew(productOnly(5000, { ct_variant_sku: 'sku-2', ct_price_id: 'ct-price-2' }));

      expect(priceFor).not.toHaveBeenCalled();
      expect(create.mock.calls[0][0]).toEqual({
        currency: 'isk',
        product: 'prod_product',
        unit_amount: 500000,
        recurring: { interval: 'month', interval_count: 1 },
        metadata: { ct_variant_sku: 'sku-2', ct_price_id: 'ct-price-2', ct_amount_scaled: 'true' },
        nickname: 'Monthly',
        tax_behavior: 'exclusive',
      });
      expect(itemsSent()).toEqual([{ id: 'si_product', price: 'price_product_scaled', quantity: 1 }]);
    });

    test('(b) an item on a plan at original / 100, already scaled, is left alone', async () => {
      jest.spyOn(PriceClient, 'getProductById').mockResolvedValue(ctProduct(5000, 50) as never);

      await renew(productOnly(5000, { ct_variant_sku: 'sku-2', ct_price_id: 'ct-price-2' }));

      expect(priceFor).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    });

    test('a price-sync Price (product id as sku) is judged against the master variant price', async () => {
      jest.spyOn(PriceClient, 'getProductById').mockResolvedValue(ctProduct(5000) as never);
      jest
        .spyOn(PriceClient, 'getProductMasterPrice')
        .mockResolvedValue({ centAmount: 5000, currencyCode: 'ISK', fractionDigits: 0, priceId: 'ct-price-1' });

      await renew(productOnly(5000, { ct_variant_sku: 'product-1', ct_price_id: '1700000000000' }));

      expect(create.mock.calls[0][0]).toEqual(
        expect.objectContaining({
          unit_amount: 500000,
          metadata: { ct_variant_sku: 'product-1', ct_price_id: '1700000000000', ct_amount_scaled: 'true' },
        }),
      );
      expect(itemsSent()).toEqual([{ id: 'si_product', price: 'price_product_scaled', quantity: 1 }]);
    });

    test('a retired Price is copied under its real identity, without the DEPRECATED label', async () => {
      jest.spyOn(PriceClient, 'getProductById').mockResolvedValue(ctProduct(5000) as never);

      await renew(
        productOnly(
          5000,
          { ct_variant_sku: 'deprecated_sku-1', ct_price_id: 'deprecated_ct-price-1' },
          'DEPRECATED - Monthly',
        ),
      );

      expect((search.mock.calls[0][0] as { query: string }).query).toContain("metadata['ct_price_id']:'ct-price-1'");
      expect(create.mock.calls[0][0]).toEqual(
        expect.objectContaining({
          nickname: 'Monthly',
          metadata: { ct_variant_sku: 'sku-1', ct_price_id: 'ct-price-1', ct_amount_scaled: 'true' },
        }),
      );
    });

    test('an active scaled Price with the same identity, Product and interval is reused', async () => {
      jest.spyOn(PriceClient, 'getProductById').mockResolvedValue(ctProduct(5000) as never);
      search.mockResolvedValue({
        data: [
          {
            id: 'price_other_interval',
            active: true,
            currency: 'isk',
            unit_amount: 500000,
            product: 'prod_product',
            recurring: { interval: 'year', interval_count: 1 },
          },
          {
            id: 'price_checkout',
            active: true,
            currency: 'isk',
            unit_amount: 500000,
            product: 'prod_product',
            recurring: { interval: 'month', interval_count: 1 },
            metadata: { ct_amount_scaled: 'true' },
          },
        ],
      });

      await renew(productOnly(5000, { ct_variant_sku: 'sku-1', ct_price_id: 'ct-price-1' }));

      expect(create).not.toHaveBeenCalled();
      expect(itemsSent()).toEqual([{ id: 'si_product', price: 'price_checkout', quantity: 1 }]);
    });

    test('an old Price whose commercetools price changed since is scaled on its own amount', async () => {
      jest.spyOn(PriceClient, 'getProductById').mockResolvedValue(ctProduct(6000) as never);

      await renew(productOnly(5000, { ct_variant_sku: 'sku-1', ct_price_id: 'ct-price-1' }));

      expect(create.mock.calls[0][0]).toEqual(expect.objectContaining({ unit_amount: 500000 }));
      expect(itemsSent()).toEqual([{ id: 'si_product', price: 'price_product_scaled', quantity: 1 }]);
      expect(log.warn).not.toHaveBeenCalled();
    });

    test('a product item that cannot be judged does not cost the shipping item its correction', async () => {
      jest.spyOn(PriceClient, 'getProductById').mockResolvedValue(ctProduct(5000) as never);
      retrieveProduct.mockRejectedValue(new Error('stripe down'));
      create.mockResolvedValue({ id: 'price_shipping_scaled' });

      await renew(subscriptionIn('isk', 5000, 300));

      expect(itemsSent()).toEqual([{ id: 'si_shipping', price: 'price_shipping_scaled', quantity: 1 }]);
    });

    // Review of 2026-12-17: nothing but the marker proves a Price was created after amounts were scaled.
    const scaled = { ct_amount_scaled: 'true' };
    // The original cart's line has the SKU of variant 1 of the mock cart.
    const originalSku = 'variant-sku-1';
    const warned = (text: string) =>
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining(text),
        expect.objectContaining({ subscriptionId: 'sub_1', itemId: 'si_product', stripePriceId: 'price_product_old' }),
      );

    test('a Price created after the deploy (marked) is left alone, with no read and no warning, whatever its amount', async () => {
      // 50 ISK after a 99% discount (5000), now that the commercetools price is 5000 again.
      jest.spyOn(PriceClient, 'getProductById').mockResolvedValue(ctProduct(5000) as never);

      await renew(productOnly(5000, { ct_variant_sku: 'sku-1', ct_price_id: 'ct-price-1', ...scaled }));

      expect(retrieveProduct).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      expect(log.warn).not.toHaveBeenCalled();
    });

    test('a healthy marked subscription after a price change logs no warning', async () => {
      jest.spyOn(PriceClient, 'getProductById').mockResolvedValue(ctProduct(6000) as never);

      await renew(productOnly(500000, { ct_variant_sku: 'sku-1', ct_price_id: 'ct-price-1', ...scaled }));

      expect(update).not.toHaveBeenCalled();
      expect(log.warn).not.toHaveBeenCalled();
    });

    test('an old Price whose commercetools price id is gone is scaled, judged against the original cart line', async () => {
      // The merchant reloaded the prices, or the product uses Standalone prices: ct-price-gone is not in the product.
      jest.spyOn(PriceClient, 'getProductById').mockResolvedValue(ctProduct(5000) as never);

      await renew(productOnly(5000, { ct_variant_sku: originalSku, ct_price_id: 'ct-price-gone' }));

      expect(create.mock.calls[0][0]).toEqual(
        expect.objectContaining({
          unit_amount: 500000,
          metadata: { ct_variant_sku: originalSku, ct_price_id: 'ct-price-gone', ct_amount_scaled: 'true' },
        }),
      );
      expect(itemsSent()).toEqual([{ id: 'si_product', price: 'price_product_scaled', quantity: 1 }]);
    });

    test('an unmarked Price corrected by hand (already scaled) is left alone, with a warning', async () => {
      jest.spyOn(PriceClient, 'getProductById').mockResolvedValue(ctProduct(5000) as never);

      await renew(productOnly(500000, { ct_variant_sku: 'sku-1', ct_price_id: 'ct-price-1' }));

      expect(create).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      warned('already looks scaled');
    });

    test('an unmarked Price corrected by hand whose price id is gone is left alone too (original cart line)', async () => {
      jest.spyOn(PriceClient, 'getProductById').mockResolvedValue(ctProduct(5000) as never);

      await renew(productOnly(500000, { ct_variant_sku: originalSku, ct_price_id: 'ct-price-gone' }));

      expect(create).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      warned('already looks scaled');
    });

    test('a Price with no connector metadata is left alone before any read, with a warning', async () => {
      jest.spyOn(PriceClient, 'getProductById').mockResolvedValue(ctProduct(5000) as never);

      await renew(productOnly(5000, {}));

      expect(retrieveProduct).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      warned('not created by this connector');
    });

    test('with no commercetools amount at all to compare with, the Price is left alone, with a warning', async () => {
      jest.spyOn(PriceClient, 'getProductById').mockResolvedValue(ctProduct(5000) as never);

      await renew(productOnly(5000, { ct_variant_sku: 'sku-9', ct_price_id: 'ct-price-gone' }));

      expect(create).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      warned('no commercetools amount');
    });

    test('an active scaled Price without the marker is not reused: a marked copy is created', async () => {
      jest.spyOn(PriceClient, 'getProductById').mockResolvedValue(ctProduct(5000) as never);
      search.mockResolvedValue({
        data: [
          {
            id: 'price_unmarked',
            active: true,
            currency: 'isk',
            unit_amount: 500000,
            product: 'prod_product',
            recurring: { interval: 'month', interval_count: 1 },
            metadata: {},
          },
        ],
      });

      await renew(productOnly(5000, { ct_variant_sku: 'sku-1', ct_price_id: 'ct-price-1' }));

      expect(create).toHaveBeenCalledTimes(1);
      expect(itemsSent()).toEqual([{ id: 'si_product', price: 'price_product_scaled', quantity: 1 }]);
    });

    test('a shipping item that cannot be judged does not cost the product item its correction', async () => {
      jest.spyOn(PriceClient, 'getProductById').mockResolvedValue(ctProduct(5000) as never);
      create.mockImplementation((async (params: Stripe.PriceCreateParams) => {
        if (params.metadata?.ct_shipping_price_amount !== undefined) throw new Error('stripe down');
        return { id: 'price_product_scaled' };
      }) as never);

      await renew(subscriptionIn('isk', 5000, 300));

      expect(itemsSent()).toEqual([{ id: 'si_product', price: 'price_product_scaled', quantity: 1 }]);
      expect(log.error).toHaveBeenCalledWith(
        expect.stringContaining('amount rescale'),
        expect.objectContaining({ itemId: 'si_shipping', stripePriceId: 'price_shipping_old' }),
      );
    });
  });

  describe('the checkout and the marker (review of 2026-12-17)', () => {
    const recurring = { interval: 'month', interval_count: 1 };
    let priceUpdate: jest.Mock;

    beforeEach(() => {
      priceUpdate = jest.fn<() => Promise<unknown>>().mockResolvedValue({});
      Stripe.prototype.prices = { search, create, update: priceUpdate } as unknown as Stripe.PricesResource;
      jest.spyOn(service, 'getStripeProduct').mockResolvedValue('prod_product' as never);
      create.mockResolvedValue({ id: 'price_new' });
    });

    test('an unmarked ISK Price equal to a later amount scaled is retired, not reused; the new one is marked', async () => {
      // A pre-fix Price of 5000 (sold at 5000 ISK, billed at 1%) and a product now at 50 ISK, which is 5000 scaled.
      search.mockResolvedValue({
        data: [{ id: 'price_old', active: true, currency: 'isk', unit_amount: 5000, recurring, metadata: {} }],
      });
      const cart = mockGetSubscriptionCartWithVariant(1);

      const priceId = await service.getCreateSubscriptionPriceId(cart, {
        centAmount: 50,
        currencyCode: 'ISK',
        fractionDigits: 0,
      });

      expect(priceId).toBe('price_new');
      expect(priceUpdate).toHaveBeenCalledWith(
        'price_old',
        expect.objectContaining({ active: false }),
        expect.anything(),
      );
      expect(create.mock.calls[0][0]).toEqual(
        expect.objectContaining({
          unit_amount: 5000,
          metadata: expect.objectContaining({ ct_amount_scaled: 'true' }),
        }),
      );
    });

    test('a marked ISK Price of the same amount and interval is reused', async () => {
      search.mockResolvedValue({
        data: [
          {
            id: 'price_marked',
            active: true,
            currency: 'isk',
            unit_amount: 5000,
            recurring,
            metadata: { ct_amount_scaled: 'true' },
          },
        ],
      });

      const priceId = await service.getCreateSubscriptionPriceId(mockGetSubscriptionCartWithVariant(1), {
        centAmount: 50,
        currencyCode: 'ISK',
        fractionDigits: 0,
      });

      expect(priceId).toBe('price_marked');
      expect(create).not.toHaveBeenCalled();
    });

    test('USD gets no new metadata, and an unmarked USD Price is still reused', async () => {
      const cart = mockGetSubscriptionCartWithVariant(1);
      const usd = { centAmount: 999, currencyCode: 'USD', fractionDigits: 2 };

      await service.getCreateSubscriptionPriceId(cart, usd);
      expect((create.mock.calls[0][0] as Stripe.PriceCreateParams).metadata).toEqual({
        ct_variant_sku: cart.lineItems[0].variant.sku,
        ct_price_id: cart.lineItems[0].price.id,
      });

      search.mockResolvedValue({
        data: [{ id: 'price_usd', active: true, currency: 'usd', unit_amount: 999, recurring, metadata: {} }],
      });
      expect(await service.getCreateSubscriptionPriceId(cart, usd)).toBe('price_usd');
      expect(create).toHaveBeenCalledTimes(1);
    });
  });
});
