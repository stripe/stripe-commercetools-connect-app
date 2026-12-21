jest.mock('stripe', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => {}),
}));

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import Stripe from 'stripe';
import { StripeSubscriptionService } from '../../src/services/stripe-subscription.service';
import * as PriceClient from '../../src/services/commerce-tools/price-client';
import { paymentSDK } from '../../src/payment-sdk';

jest.mock('../../src/libs/logger');

/**
 * KI-072 / SB3-285 (review of 2026-12-17): price sync creates and finds the new Price under the SKU of the variant the
 * subscription was sold with, never under the product id. A renewal adds its line by that SKU, and no variant has the
 * product id as a SKU, so a Price keyed on it left paid renewals without an order. With SB3-285 every pre-fix ISK/UGX
 * subscription goes through the sync once (5000 is compared with 500000), so it applies to every currency.
 */
describe('stripe-subscription.service — price sync keeps the variant SKU (KI-072)', () => {
  const service = new StripeSubscriptionService({
    ctCartService: paymentSDK.ctCartService,
    ctPaymentService: paymentSDK.ctPaymentService,
    ctOrderService: paymentSDK.ctOrderService,
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const internals = service as any;

  const subscriptionOn = (currency: string, unitAmount: number, metadata: Record<string, string>) =>
    ({
      id: 'sub_1',
      metadata: { ct_price_id: 'ct-price-1' },
      items: {
        data: [
          {
            id: 'si_product',
            quantity: 1,
            price: {
              id: 'price_old',
              currency,
              unit_amount: unitAmount,
              product: 'prod_product',
              nickname: 'Monthly',
              recurring: { interval: 'month', interval_count: 1 },
              metadata,
            },
          },
        ],
      },
    }) as unknown as Stripe.Subscription;

  let search: jest.Mock;
  let create: jest.Mock;
  let subscriptionUpdate: jest.Mock;

  const masterPrice = (currencyCode: string, centAmount: number, priceId = 'ct-price-1') =>
    jest
      .spyOn(PriceClient, 'getProductMasterPrice')
      .mockResolvedValue({ centAmount, currencyCode, fractionDigits: currencyCode === 'USD' ? 2 : 0, priceId });

  const created = () => create.mock.calls[0][0] as Stripe.PriceCreateParams;
  const searchedQuery = () => (search.mock.calls[0][0] as { query: string }).query;

  beforeEach(() => {
    jest.resetAllMocks();
    search = jest.fn<() => Promise<unknown>>().mockResolvedValue({ data: [] });
    create = jest.fn<() => Promise<unknown>>().mockResolvedValue({ id: 'price_synced' });
    subscriptionUpdate = jest.fn<() => Promise<unknown>>().mockResolvedValue({});
    Stripe.prototype.prices = { search, create, update: jest.fn() } as unknown as Stripe.PricesResource;
    Stripe.prototype.subscriptions = { update: subscriptionUpdate } as unknown as Stripe.SubscriptionsResource;
    Stripe.prototype.products = {
      retrieve: jest
        .fn<() => Promise<unknown>>()
        .mockResolvedValue({ id: 'prod_product', metadata: { ct_product_id: 'product-1' } }),
      search: jest.fn<() => Promise<unknown>>().mockResolvedValue({ data: [{ id: 'prod_product' }] }),
    } as unknown as Stripe.ProductsResource;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('the same price: a pre-fix ISK subscription moves to a scaled Price of its own variant', async () => {
    masterPrice('ISK', 5000);

    await internals.synchronizeSubscriptionPrice(subscriptionOn('isk', 5000, { ct_variant_sku: 'sku-1' }));

    expect(searchedQuery()).toContain("metadata['ct_variant_sku']:'sku-1'");
    expect(created()).toEqual(
      expect.objectContaining({
        currency: 'isk',
        unit_amount: 500000,
        metadata: { ct_variant_sku: 'sku-1', ct_price_id: 'ct-price-1', ct_amount_scaled: 'true' },
      }),
    );
    expect((subscriptionUpdate.mock.calls[0][1] as Stripe.SubscriptionUpdateParams).items).toEqual([
      { id: 'si_product', price: 'price_synced', quantity: 1 },
    ]);
  });

  test('prices reloaded with new ids keep the variant SKU and record the new price id', async () => {
    masterPrice('ISK', 5000, 'ct-price-reloaded');

    await internals.synchronizeSubscriptionPrice(
      subscriptionOn('isk', 5000, { ct_variant_sku: 'sku-1', ct_price_id: 'ct-price-1' }),
    );

    expect(created().metadata).toEqual({
      ct_variant_sku: 'sku-1',
      ct_price_id: 'ct-price-reloaded',
      ct_amount_scaled: 'true',
    });
  });

  test('a real change of price in ISK keeps the variant SKU', async () => {
    masterPrice('ISK', 6000);

    await internals.synchronizeSubscriptionPrice(subscriptionOn('isk', 500000, { ct_variant_sku: 'sku-1' }));

    expect(created()).toEqual(
      expect.objectContaining({
        unit_amount: 600000,
        metadata: { ct_variant_sku: 'sku-1', ct_price_id: 'ct-price-1', ct_amount_scaled: 'true' },
      }),
    );
  });

  test('a real change of price in USD keeps the variant SKU and adds no new metadata', async () => {
    masterPrice('USD', 1500);

    await internals.synchronizeSubscriptionPrice(subscriptionOn('usd', 1000, { ct_variant_sku: 'sku-1' }));

    expect(searchedQuery()).toContain("metadata['ct_variant_sku']:'sku-1'");
    expect(created()).toEqual(
      expect.objectContaining({
        currency: 'usd',
        unit_amount: 1500,
        metadata: { ct_variant_sku: 'sku-1', ct_price_id: 'ct-price-1' },
      }),
    );
  });

  test('a Price already retired by a checkout is synced under the real SKU, not the retired one', async () => {
    masterPrice('ISK', 5000);

    await internals.synchronizeSubscriptionPrice(
      subscriptionOn('isk', 5000, { ct_variant_sku: 'deprecated_sku-1', ct_price_id: 'deprecated_ct-price-1' }),
    );

    expect(searchedQuery()).toContain("metadata['ct_variant_sku']:'sku-1'");
    expect(created().metadata).toEqual(expect.objectContaining({ ct_variant_sku: 'sku-1' }));
  });

  test('UGX is synced under the variant SKU, scaled and marked', async () => {
    masterPrice('UGX', 5000);

    await internals.synchronizeSubscriptionPrice(subscriptionOn('ugx', 5000, { ct_variant_sku: 'sku-1' }));

    expect(created()).toEqual(
      expect.objectContaining({
        currency: 'ugx',
        unit_amount: 500000,
        metadata: { ct_variant_sku: 'sku-1', ct_price_id: 'ct-price-1', ct_amount_scaled: 'true' },
      }),
    );
  });

  test('a subscription sold on a second variant keeps that variant SKU', async () => {
    masterPrice('USD', 1500);

    await internals.synchronizeSubscriptionPrice(subscriptionOn('usd', 1000, { ct_variant_sku: 'sku-2' }));

    expect(searchedQuery()).toContain("metadata['ct_variant_sku']:'sku-2'");
    expect(created().metadata).toEqual(expect.objectContaining({ ct_variant_sku: 'sku-2' }));
  });

  test('a Price with no SKU (made outside the connector) falls back to the product id, as before', async () => {
    masterPrice('USD', 1500);

    await internals.synchronizeSubscriptionPrice(subscriptionOn('usd', 1000, {}));

    expect(created().metadata).toEqual(expect.objectContaining({ ct_variant_sku: 'product-1' }));
  });

  test('a one-time Price with the same SKU and amount is not used for the subscription', async () => {
    masterPrice('USD', 1500);
    search.mockResolvedValue({
      data: [{ id: 'price_one_time', active: true, currency: 'usd', unit_amount: 1500, recurring: null }],
    });

    await internals.synchronizeSubscriptionPrice(subscriptionOn('usd', 1000, { ct_variant_sku: 'sku-1' }));

    expect(create).toHaveBeenCalledTimes(1);
    expect((subscriptionUpdate.mock.calls[0][1] as Stripe.SubscriptionUpdateParams).items).toEqual([
      { id: 'si_product', price: 'price_synced', quantity: 1 },
    ]);
  });

  test('a marked recurring ISK Price of the same variant and amount is reused; an unmarked one is not', async () => {
    masterPrice('ISK', 5000);
    const recurring = { interval: 'month', interval_count: 1 };
    search.mockResolvedValue({
      data: [
        { id: 'price_unmarked', active: true, currency: 'isk', unit_amount: 500000, recurring, metadata: {} },
        {
          id: 'price_marked',
          active: true,
          currency: 'isk',
          unit_amount: 500000,
          recurring,
          metadata: { ct_amount_scaled: 'true' },
        },
      ],
    });

    await internals.synchronizeSubscriptionPrice(subscriptionOn('isk', 5000, { ct_variant_sku: 'sku-1' }));

    expect(create).not.toHaveBeenCalled();
    expect((subscriptionUpdate.mock.calls[0][1] as Stripe.SubscriptionUpdateParams).items).toEqual([
      { id: 'si_product', price: 'price_marked', quantity: 1 },
    ]);
  });

  test('the renewal adds its line by the SKU the synced Price carries: the variant, not the product id', async () => {
    masterPrice('ISK', 5000);
    const subscription = subscriptionOn('isk', 5000, { ct_variant_sku: 'sku-2' });

    await internals.synchronizeSubscriptionPrice(subscription);
    const syncedPrice = { id: 'price_synced', metadata: created().metadata } as unknown as Stripe.Price;
    // SB3-292 (ADR-032): the renewal line is read from the invoice line that billed a period of the product item, at
    // the Price it billed — here, the Price price sync created.
    const invoice = {
      id: 'in_renewal',
      lines: {
        data: [
          {
            parent: { subscription_item_details: { subscription_item: 'si_product', proration: false } },
            pricing: { price_details: { price: syncedPrice } },
            quantity: 1,
          },
        ],
      },
    };

    expect(internals.resolveRenewalLine(subscription, invoice)).toEqual(
      expect.objectContaining({ sku: 'sku-2', quantity: 1 }),
    );
  });
});
