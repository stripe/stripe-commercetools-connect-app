import { describe, test, expect, afterEach, jest, beforeEach } from '@jest/globals';
import * as StripeClient from '../../src/clients/stripe.client';
import { mockCancelPaymentErrorResult } from '../utils/mock-payment-results';
import { StripeApiError } from '../../src/errors/stripe-api.error';
import * as Logger from '../../src/libs/logger';
import { getConfig } from '../../src/config/config';

jest.mock('../../src/libs/logger');

describe('wrapStripeError', () => {
  beforeEach(() => {
    jest.setTimeout(10000);
    jest.resetAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('should return the original error due to a general error', async () => {
    const error = new Error('Error');

    const result = StripeClient.wrapStripeError(error);

    expect(result.message).toBe('Error');
    expect(Logger.log.error).toHaveBeenCalledTimes(1);
  });

  test('should return a StripeApiError', async () => {
    const result = StripeClient.wrapStripeError(JSON.parse(JSON.stringify(mockCancelPaymentErrorResult)));

    const resultStripeApiError = result as StripeApiError;

    expect(result).toBeInstanceOf(StripeApiError);
    expect(resultStripeApiError.message).toBe('No such payment_intent: 07bd2613-8daf-4760-a5c4-21d6cca91276');
    expect(resultStripeApiError.code).toBe('resource_missing');
  });
});

describe('the client registry', () => {
  type Client = typeof import('../../src/clients/stripe.client');
  type Constructor = jest.Mock<(secretKey: string, options?: unknown) => { secretKey: string }>;

  /** A fresh process with the Stripe constructor replaced: each client it builds records its secret key. */
  const load = (...paths: string[]): { client: Client; Stripe: Constructor } => {
    const Stripe: Constructor = jest.fn((secretKey: string) => ({ secretKey }));
    let client: Client | undefined;
    jest.isolateModules(() => {
      jest.doMock('stripe', () => ({ __esModule: true, default: Stripe }));
      /* eslint-disable @typescript-eslint/no-require-imports */
      client = require('../../src/clients/stripe.client');
      for (const path of paths) require(path);
      /* eslint-enable @typescript-eslint/no-require-imports */
    });
    return { client: client as Client, Stripe };
  };

  const set = (ref: string, secretKey: string) => ({ ref, secretKey: () => secretKey });

  afterEach(() => {
    jest.dontMock('stripe');
  });

  test('builds no client at import', () => {
    const { Stripe } = load();
    expect(Stripe).not.toHaveBeenCalled();
  });

  test('builds the default client once, on first use, and reuses it', () => {
    const { client, Stripe } = load();
    const first = client.stripeApi();
    expect(client.stripeApi()).toBe(first);
    expect(Stripe).toHaveBeenCalledTimes(1);
  });

  const serviceUrl = process.env.CONNECT_SERVICE_URL;
  const restoreServiceUrl = () => {
    if (serviceUrl === undefined) delete process.env.CONNECT_SERVICE_URL;
    else process.env.CONNECT_SERVICE_URL = serviceUrl;
  };

  test('builds the default client with the same arguments as before the registry', () => {
    process.env.CONNECT_SERVICE_URL = 'https://service.example.test';
    try {
      const { client, Stripe } = load();
      client.stripeApi();
      expect(Stripe).toHaveBeenCalledWith(getConfig().stripeSecretKey, {
        apiVersion: getConfig().stripeApiVersion,
        appInfo: {
          name: 'Stripe app for Commercetools Connect',
          version: '1.0.00',
          url: 'https://service.example.test',
          partner_id: 'pp_partner_c0mmercet00lsc0NNect',
        },
      });
    } finally {
      restoreServiceUrl();
    }
  });

  test('without CONNECT_SERVICE_URL the default client names the same placeholder url as before', () => {
    delete process.env.CONNECT_SERVICE_URL;
    try {
      const { client, Stripe } = load();
      client.stripeApi();
      expect(Stripe.mock.calls[0][1]).toMatchObject({ appInfo: { url: 'https://example.com' } });
    } finally {
      restoreServiceUrl();
    }
  });

  test('reuses a set client for the same ref and secret key', () => {
    const { client, Stripe } = load();
    const first = client.stripeClientForSet(set('eu', 'sk_test_one'));
    expect(client.stripeClientForSet(set('eu', 'sk_test_one'))).toBe(first);
    expect(Stripe).toHaveBeenCalledTimes(1);
    expect(Stripe.mock.calls[0][0]).toBe('sk_test_one');
  });

  test('builds a new set client after the secret key is rotated', () => {
    const { client, Stripe } = load();
    const before = client.stripeClientForSet(set('eu', 'sk_test_one'));
    const after = client.stripeClientForSet(set('eu', 'sk_test_two'));
    expect(after).not.toBe(before);
    expect(after).toEqual({ secretKey: 'sk_test_two' });
    expect(client.stripeClientForSet(set('eu', 'sk_test_two'))).toBe(after);
    expect(Stripe).toHaveBeenCalledTimes(2);
  });

  test('gives two sets and the default set distinct clients', () => {
    const { client } = load();
    const eu = client.stripeClientForSet(set('eu', 'sk_test_same'));
    const us = client.stripeClientForSet(set('us', 'sk_test_same'));
    const fallback = client.stripeApi();
    expect(new Set([eu, us, fallback]).size).toBe(3);
  });

  test('importing the four services that once built a client at import builds none', () => {
    const { Stripe } = load(
      '../../src/services/stripe-customer.service',
      '../../src/services/stripe-subscription.service',
      '../../src/services/ct-payment-creation.service',
      '../../src/services/stripe-coupon.service',
    );
    expect(Stripe).not.toHaveBeenCalled();
  });
});
