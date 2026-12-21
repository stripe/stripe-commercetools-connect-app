import Stripe from 'stripe';
import fastify from 'fastify';
import { describe, beforeAll, afterAll, test, expect, jest, afterEach, beforeEach } from '@jest/globals';
import {
  CommercetoolsCartService,
  CommercetoolsOrderService,
  CommercetoolsPaymentService,
  ContextProvider,
  JWTAuthenticationHook,
  Oauth2AuthenticationHook,
  RequestContextData,
  SessionHeaderAuthenticationHook,
  SessionHeaderAuthenticationManager,
} from '@commercetools/connect-payments-sdk';
import { IncomingHttpHeaders } from 'node:http';
import {
  configElementRoutes,
  paymentRoutes,
  resetWebhookLogStateForTesting,
  setWebhooksRoutes,
  stripeWebhooksRoutes,
} from '../../src/routes/stripe-payment.route';
import * as ConfigurationStore from '../../src/services/credentials/configuration-store';
import type { ConfigurationSnapshot, CredentialSet } from '../../src/services/credentials/configuration-store';
import { StripePaymentService } from '../../src/services/stripe-payment.service';
import { PaymentModificationStatus } from '../../src/dtos/operations/payment-intents.dto';
import { StripeEvent, StripeSubscriptionEvent } from '../../src/services/types/stripe-payment.type';
import {
  mockEvent__paymentIntent_processing,
  mockEvent__paymentIntent_paymentFailed,
  mockEvent__paymentIntent_succeeded_captureMethodManual,
  mockEvent__charge_refund_captured,
  mockEvent__paymentIntent_canceled,
  mockRoute__payments_succeed,
  mockRoute__get_config_element_succeed,
  mockEvent__paymentIntent_requiresAction,
  mockRoute__well_know__succeed,
  mockEvent__charge_succeeded_captured,
  mockEvent__charge_capture_succeeded_notCaptured,
  mockEvent__paymentIntent_requiresAction_bankTransfer,
  mockEvent__paymentIntent_requiresAction_3ds,
  mockEvent__paymentIntent_requiresAction_boleto,
  mockEvent__paymentIntent_requiresAction_microdeposits,
  mockEvent__paymentIntent_partiallyFunded_bankTransfer,
  mockEvent__customerCashBalanceTransaction_funded,
  mockEvent__customerCashBalanceTransaction_fundingReversed,
  mockEvent__customerCashBalanceTransaction_adjustedForOverdraft,
  // mockRoute__customer_session_succeed,
} from '../utils/mock-routes-data';
import * as Config from '../../src/config/config';
import * as Logger from '../../src/libs/logger/index';
import { StripeHeaderAuthHook } from '../../src/libs/fastify/hooks/stripe-header-auth.hook';
import { appLogger } from '../../src/payment-sdk';
// import { StripeCustomerService } from '../../src/services/stripe-customer.service';
import {
  mockEvent__invoice_paid__Expanded_noPaymnet_intent__amount_paid,
  mockEvent__invoice_payment_failed__simple,
} from '../utils/mock-subscription-data';
import { StripeSubscriptionService } from '../../src/services/stripe-subscription.service';
import { CartBoundSessionHook } from '../../src/libs/fastify/hooks/cart-bound-session.hook';

// No request context here; the real hook, through the real plugins, is covered by test/server/cart-bound-session.wiring.spec.ts.
const noopCartBoundSessionHook = { authenticate: () => async () => undefined } as unknown as CartBoundSessionHook;

jest.mock('stripe', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    webhooks: {
      constructEvent: jest
        .fn<() => Stripe.Event>()
        .mockImplementation(() => mockEvent__charge_capture_succeeded_notCaptured),
    },
  })),
}));
jest.mock('../../src/services/stripe-payment.service');
jest.mock('../../src/services/stripe-subscription.service');
jest.mock('../../src/libs/logger/index');

interface FlexibleConfig {
  [key: string]: string | number | boolean | Config.PaymentFeatures;
}
function setupMockConfig(keysAndValues: Record<string, string | boolean>) {
  const mockConfig: FlexibleConfig = {};
  Object.keys(keysAndValues).forEach((key) => {
    mockConfig[key] = keysAndValues[key];
  });

  jest.spyOn(Config, 'getConfig').mockReturnValue(mockConfig as ReturnType<typeof Config.getConfig>);
}

describe('Stripe Payment APIs', () => {
  const fastifyApp = fastify({ logger: false });
  const token = 'token';
  const jwtToken = 'jwtToken';
  const sessionId = 'session-id';

  const spyAuthenticateJWT = jest
    .spyOn(JWTAuthenticationHook.prototype, 'authenticate')
    .mockImplementationOnce(() => async (request: { headers: IncomingHttpHeaders }) => {
      expect(request.headers['authorization']).toContain(`Bearer ${jwtToken}`);
    });

  const spyAuthenticateOauth2 = jest
    .spyOn(Oauth2AuthenticationHook.prototype, 'authenticate')
    .mockImplementationOnce(() => async (request: { headers: IncomingHttpHeaders }) => {
      expect(request.headers['authorization']).toContain(`Bearer ${token}`);
    });

  const spyAuthenticateSession = jest
    .spyOn(SessionHeaderAuthenticationHook.prototype, 'authenticate')
    .mockImplementation(() => async (request: { headers: IncomingHttpHeaders }) => {
      expect(request.headers['x-session-id']).toContain('session-id');
    });

  const spyStripeHeaderAuthHook = jest
    .spyOn(SessionHeaderAuthenticationHook.prototype, 'authenticate')
    .mockImplementation(() => async () => {
      expect('stripe-signature').toEqual('stripe-signature');
    });

  const spiedSessionHeaderAuthenticationHook = new SessionHeaderAuthenticationHook({
    logger: appLogger,
    authenticationManager: jest.fn() as unknown as SessionHeaderAuthenticationManager,
    contextProvider: jest.fn() as unknown as ContextProvider<RequestContextData>,
  });

  const spiedPaymentService = new StripePaymentService({
    ctCartService: jest.fn() as unknown as CommercetoolsCartService,
    ctPaymentService: jest.fn() as unknown as CommercetoolsPaymentService,
    ctOrderService: jest.fn() as unknown as CommercetoolsOrderService,
  });

  const spiedSubscriptionService = new StripeSubscriptionService({
    ctCartService: jest.fn() as unknown as CommercetoolsCartService,
    ctPaymentService: jest.fn() as unknown as CommercetoolsPaymentService,
    ctOrderService: jest.fn() as unknown as CommercetoolsOrderService,
  });

  // const spiedCustomerService = new StripeCustomerService(jest.fn() as unknown as CommercetoolsCartService);

  const spiedStripeHeaderAuthHook = new StripeHeaderAuthHook();

  const originalEnv = process.env;

  beforeAll(async () => {
    await fastifyApp.register(stripeWebhooksRoutes, {
      stripeHeaderAuthHook: spiedStripeHeaderAuthHook,
      paymentService: spiedPaymentService,
      subscriptionService: spiedSubscriptionService,
    });

    await fastifyApp.register(setWebhooksRoutes, {
      stripeHeaderAuthHook: spiedStripeHeaderAuthHook,
      paymentService: spiedPaymentService,
      subscriptionService: spiedSubscriptionService,
    });

    await fastifyApp.register(paymentRoutes, {
      prefix: '/',
      sessionHeaderAuthHook: spiedSessionHeaderAuthenticationHook,
      cartBoundSessionHook: noopCartBoundSessionHook,
      paymentService: spiedPaymentService,
      subscriptionService: spiedSubscriptionService,
    });

    await fastifyApp.register(configElementRoutes, {
      prefix: '/',
      sessionHeaderAuthHook: spiedSessionHeaderAuthenticationHook,
      cartBoundSessionHook: noopCartBoundSessionHook,
      paymentService: spiedPaymentService,
      subscriptionService: spiedSubscriptionService,
    });

    // await fastifyApp.register(customerRoutes, {
    //   prefix: '/',
    //   sessionHeaderAuthHook: spiedSessionHeaderAuthenticationHook,
    //   customerService: spiedCustomerService,
    // });
  });

  beforeEach(() => {
    jest.setTimeout(10000);
    jest.resetAllMocks();
    resetWebhookLogStateForTesting();
    process.env = { ...originalEnv };
    process.env.STRIPE_WEBHOOK_SIGNING_SECRET = 'STRIPE_WEBHOOK_SIGNING_SECRET';
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    spyAuthenticateJWT.mockClear();
    spyAuthenticateOauth2.mockClear();
    spyAuthenticateSession.mockClear();
    spyStripeHeaderAuthHook.mockClear();
    await fastifyApp.ready();
    process.env = originalEnv;
  });

  afterAll(async () => {
    await fastifyApp.close();
  });

  describe('POST /stripe/webhooks', () => {
    test('it should handle a payment_intent.succeeded event gracefully.', async () => {
      setupMockConfig({
        stripeSecretKey: 'stripeSecretKey',
        stripeWebhookSigningSecret: 'stripeWebhookSigningSecret',
        authUrl: 'https://auth.europe-west1.gcp.commercetools.com',
      });

      // Set mocked functions to Stripe and spyOn to set the result expected
      Stripe.prototype.webhooks = { constructEvent: jest.fn() } as unknown as Stripe.Webhooks;
      jest
        .spyOn(Stripe.prototype.webhooks, 'constructEvent')
        .mockReturnValue(mockEvent__paymentIntent_succeeded_captureMethodManual);

      jest.spyOn(StripePaymentService.prototype, 'processStripeEvent').mockReturnValue(Promise.resolve());
      //When
      const response = await fastifyApp.inject({
        method: 'POST',
        url: `/stripe/webhooks`,
        headers: {
          'stripe-signature': 't=123123123,v1=gk2j34gk2j34g2k3j4',
        },
      });

      //Then
      expect(response.statusCode).toEqual(200);
      expect(spiedPaymentService.processStripeEvent).toHaveBeenCalled();
      expect(spiedPaymentService.processStripeEvent).toHaveBeenCalledTimes(1);
    });

    test('it must NOT log the raw webhook body when signature verification fails (CWE-532).', async () => {
      setupMockConfig({
        stripeSecretKey: 'stripeSecretKey',
        stripeWebhookSigningSecret: 'stripeWebhookSigningSecret',
        authUrl: 'https://auth.europe-west1.gcp.commercetools.com',
      });

      // A real StripeSignatureVerificationError carries the raw request body as an own-enumerable
      // `payload` (and the signature header as `header`). Reproduce that exact shape so the test
      // fails if the handler ever serializes the error object back into the logs.
      const SENTINEL_SECRET = 'pi_SENTINEL_secret_DO_NOT_LOG';
      const SENTINEL_HEADER = 't=1,v1=SENTINEL_SIGNATURE';
      const rawBody = JSON.stringify({ data: { object: { client_secret: SENTINEL_SECRET } } });
      const sigError = Object.assign(new Error('No signatures found matching the expected signature for payload.'), {
        type: 'StripeSignatureVerificationError',
        payload: rawBody,
        header: SENTINEL_HEADER,
      });

      Stripe.prototype.webhooks = { constructEvent: jest.fn() } as unknown as Stripe.Webhooks;
      jest.spyOn(Stripe.prototype.webhooks, 'constructEvent').mockImplementation(() => {
        throw sigError;
      });

      // When
      const response = await fastifyApp.inject({
        method: 'POST',
        url: `/stripe/webhooks`,
        headers: {
          'stripe-signature': SENTINEL_HEADER,
        },
      });

      // Then — the request is rejected...
      expect(response.statusCode).toEqual(400);
      // ...the failure is still logged (so it stays diagnosable)...
      expect(Logger.log.error).toHaveBeenCalled();
      // ...but NO log call may carry the client_secret or the signature header. (The raw body
      // appears only JSON-escaped in the serialized calls, so these quote-free sentinels are the
      // reliable detectors — a revert to JSON.stringify(err) still fails on SENTINEL_SECRET.)
      const loggedBlob = (Logger.log.error as jest.Mock).mock.calls.map((args) => JSON.stringify(args)).join('\n');
      expect(loggedBlob).not.toContain(SENTINEL_SECRET);
      expect(loggedBlob).not.toContain(SENTINEL_HEADER);
      // ...and only the safe diagnostic shape is used.
      expect(Logger.log.error).toHaveBeenCalledWith(
        'Stripe webhook signature verification failed',
        expect.objectContaining({
          errorType: 'StripeSignatureVerificationError',
          errorMessage: expect.stringContaining('No signatures found'),
        }),
      );
    });

    test.each([true, false])(
      'charge.refunded is answered 200 and writes nothing, whatever multi-operations (%s) — refunds are recorded from the refund events (ADR-034)',
      async (multiOperations) => {
        setupMockConfig({
          stripeSecretKey: 'stripeSecretKey',
          stripeWebhookSigningSecret: 'stripeWebhookSigningSecret',
          authUrl: 'https://auth.europe-west1.gcp.commercetools.com',
          stripeEnableMultiOperations: multiOperations,
        });
        Stripe.prototype.webhooks = { constructEvent: jest.fn() } as unknown as Stripe.Webhooks;
        jest.spyOn(Stripe.prototype.webhooks, 'constructEvent').mockReturnValue(mockEvent__charge_refund_captured);
        jest.spyOn(StripePaymentService.prototype, 'processStripeEvent').mockReturnValue(Promise.resolve());
        jest.spyOn(StripePaymentService.prototype, 'processStripeRefundEvent').mockReturnValue(Promise.resolve());

        const response = await fastifyApp.inject({
          method: 'POST',
          url: `/stripe/webhooks`,
          headers: { 'stripe-signature': 't=123123123,v1=gk2j34gk2j34g2k3j4' },
        });

        expect(response.statusCode).toEqual(200);
        expect(spiedPaymentService.processStripeEvent).not.toHaveBeenCalled();
        expect(spiedPaymentService.processStripeRefundEvent).not.toHaveBeenCalled();
      },
    );

    test.each(['refund.created', 'refund.updated', 'refund.failed'])(
      '%s reaches the refund handler, for every status (ADR-034)',
      async (type) => {
        setupMockConfig({
          stripeSecretKey: 'stripeSecretKey',
          stripeWebhookSigningSecret: 'stripeWebhookSigningSecret',
          authUrl: 'https://auth.europe-west1.gcp.commercetools.com',
        });
        const refundEvent = {
          id: 'evt_refund',
          object: 'event',
          type,
          data: { object: { id: 're_11111', object: 'refund', status: 'pending', amount: 2000, currency: 'usd' } },
        } as unknown as Stripe.Event;
        Stripe.prototype.webhooks = { constructEvent: jest.fn() } as unknown as Stripe.Webhooks;
        jest.spyOn(Stripe.prototype.webhooks, 'constructEvent').mockReturnValue(refundEvent);
        jest.spyOn(StripePaymentService.prototype, 'processStripeRefundEvent').mockReturnValue(Promise.resolve());

        const response = await fastifyApp.inject({
          method: 'POST',
          url: `/stripe/webhooks`,
          headers: { 'stripe-signature': 't=123123123,v1=gk2j34gk2j34g2k3j4' },
        });

        expect(response.statusCode).toEqual(200);
        expect(spiedPaymentService.processStripeRefundEvent).toHaveBeenCalledWith(refundEvent, {});
      },
    );

    test('a refund that cannot be recorded is not answered 2xx, so Stripe redelivers it', async () => {
      setupMockConfig({ stripeSecretKey: 'stripeSecretKey', stripeWebhookSigningSecret: 'stripeWebhookSigningSecret' });
      Stripe.prototype.webhooks = { constructEvent: jest.fn() } as unknown as Stripe.Webhooks;
      jest.spyOn(Stripe.prototype.webhooks, 'constructEvent').mockReturnValue({
        id: 'evt_refund',
        object: 'event',
        type: 'refund.updated',
        data: { object: { id: 're_11111', object: 'refund', status: 'succeeded' } },
      } as unknown as Stripe.Event);
      jest
        .spyOn(StripePaymentService.prototype, 'processStripeRefundEvent')
        .mockRejectedValue(new Error('commercetools unavailable'));

      const response = await fastifyApp.inject({
        method: 'POST',
        url: `/stripe/webhooks`,
        headers: { 'stripe-signature': 't=123123123,v1=gk2j34gk2j34g2k3j4' },
      });

      expect(response.statusCode).toEqual(500);
    });

    test('it should handle a charge.updated event and route to multicapture handler when enabled.', async () => {
      setupMockConfig({
        stripeSecretKey: 'stripeSecretKey',
        stripeWebhookSigningSecret: 'stripeWebhookSigningSecret',
        authUrl: 'https://auth.europe-west1.gcp.commercetools.com',
        stripeEnableMultiOperations: true,
      });

      const mockChargeUpdatedEvent: Stripe.Event = {
        id: 'evt_charge_updated',
        object: 'event',
        type: 'charge.updated',
        created: Date.now(),
        api_version: '2024-04-10',
        livemode: false,
        pending_webhooks: 0,
        request: null,
        data: {
          object: {
            id: 'ch_123',
            object: 'charge',
            amount_captured: 50000,
            captured: true,
            currency: 'usd',
            balance_transaction: 'txn_123',
            payment_intent: 'pi_123',
          } as Stripe.Charge,
          previous_attributes: {
            amount_captured: 30000,
          } as Partial<Stripe.Charge>,
        },
      } as Stripe.Event;

      // Set mocked functions to Stripe and spyOn to set the result expected
      Stripe.prototype.webhooks = { constructEvent: jest.fn() } as unknown as Stripe.Webhooks;
      jest.spyOn(Stripe.prototype.webhooks, 'constructEvent').mockReturnValue(mockChargeUpdatedEvent);
      jest
        .spyOn(StripePaymentService.prototype, 'processStripeEventMultipleCaptured')
        .mockReturnValue(Promise.resolve());

      //When
      const response = await fastifyApp.inject({
        method: 'POST',
        url: `/stripe/webhooks`,
        headers: {
          'stripe-signature': 't=123123123,v1=gk2j34gk2j34g2k3j4',
        },
      });

      //Then
      expect(response.statusCode).toEqual(200);
      expect(spiedPaymentService.processStripeEventMultipleCaptured).toHaveBeenCalled();
    });

    test('it should skip charge.updated event when multi-operations disabled.', async () => {
      setupMockConfig({
        stripeSecretKey: 'stripeSecretKey',
        stripeWebhookSigningSecret: 'stripeWebhookSigningSecret',
        authUrl: 'https://auth.europe-west1.gcp.commercetools.com',
        stripeEnableMultiOperations: false,
      });

      const mockChargeUpdatedEvent: Stripe.Event = {
        id: 'evt_charge_updated',
        object: 'event',
        type: 'charge.updated',
        created: Date.now(),
        api_version: '2024-04-10',
        livemode: false,
        pending_webhooks: 0,
        request: null,
        data: {
          object: {
            id: 'ch_123',
            object: 'charge',
            amount_captured: 50000,
            captured: true,
            currency: 'usd',
            balance_transaction: 'txn_123',
            payment_intent: 'pi_123',
          } as Stripe.Charge,
          previous_attributes: {
            amount_captured: 30000,
          } as Partial<Stripe.Charge>,
        },
      } as Stripe.Event;

      // Set mocked functions to Stripe and spyOn to set the result expected
      Stripe.prototype.webhooks = { constructEvent: jest.fn() } as unknown as Stripe.Webhooks;
      jest.spyOn(Stripe.prototype.webhooks, 'constructEvent').mockReturnValue(mockChargeUpdatedEvent);
      jest
        .spyOn(StripePaymentService.prototype, 'processStripeEventMultipleCaptured')
        .mockReturnValue(Promise.resolve());

      //When
      const response = await fastifyApp.inject({
        method: 'POST',
        url: `/stripe/webhooks`,
        headers: {
          'stripe-signature': 't=123123123,v1=gk2j34gk2j34g2k3j4',
        },
      });

      //Then
      expect(response.statusCode).toEqual(200);
      expect(spiedPaymentService.processStripeEventMultipleCaptured).not.toHaveBeenCalled();
    });

    test('it should handle a payment_intent.canceled event gracefully.', async () => {
      setupMockConfig({
        stripeSecretKey: 'stripeSecretKey',
        stripeWebhookSigningSecret: 'stripeWebhookSigningSecret',
        authUrl: 'https://auth.europe-west1.gcp.commercetools.com',
      });

      // Set mocked functions to Stripe and spyOn to set the result expected
      Stripe.prototype.webhooks = { constructEvent: jest.fn() } as unknown as Stripe.Webhooks;
      jest.spyOn(Stripe.prototype.webhooks, 'constructEvent').mockReturnValue(mockEvent__paymentIntent_canceled);
      jest.spyOn(StripePaymentService.prototype, 'processStripeEvent').mockReturnValue(Promise.resolve());

      //When
      const response = await fastifyApp.inject({
        method: 'POST',
        url: `/stripe/webhooks`,
        headers: {
          'stripe-signature': 't=123123123,v1=gk2j34gk2j34g2k3j4',
        },
      });

      //Then
      expect(response.statusCode).toEqual(200);
      expect(spiedPaymentService.processStripeEvent).toHaveBeenCalled();
    });

    test('it should handle a payment_intent.payment_failed event gracefully.', async () => {
      setupMockConfig({
        stripeSecretKey: 'stripeSecretKey',
        stripeWebhookSigningSecret: 'stripeWebhookSigningSecret',
        authUrl: 'https://auth.europe-west1.gcp.commercetools.com',
      });

      // Set mocked functions to Stripe and spyOn to set the result expected
      Stripe.prototype.webhooks = { constructEvent: jest.fn() } as unknown as Stripe.Webhooks;
      jest.spyOn(Stripe.prototype.webhooks, 'constructEvent').mockReturnValue(mockEvent__paymentIntent_paymentFailed);

      //When
      const response = await fastifyApp.inject({
        method: 'POST',
        url: `/stripe/webhooks`,
        headers: {
          'stripe-signature': 't=123123123,v1=gk2j34gk2j34g2k3j4',
        },
      });

      //Then
      expect(response.statusCode).toEqual(200);
      expect(Logger.log.info).toHaveBeenCalled();
    });

    test('it should handle a payment_intent.requires_action event gracefully.', async () => {
      setupMockConfig({
        stripeSecretKey: 'stripeSecretKey',
        stripeWebhookSigningSecret: 'stripeWebhookSigningSecret',
        authUrl: 'https://auth.europe-west1.gcp.commercetools.com',
      });

      // Set mocked functions to Stripe and spyOn to set the result expected
      Stripe.prototype.webhooks = { constructEvent: jest.fn() } as unknown as Stripe.Webhooks;
      jest.spyOn(Stripe.prototype.webhooks, 'constructEvent').mockReturnValue(mockEvent__paymentIntent_requiresAction);

      //When
      const response = await fastifyApp.inject({
        method: 'POST',
        url: `/stripe/webhooks`,
        headers: {
          'stripe-signature': 't=123123123,v1=gk2j34gk2j34g2k3j4',
        },
      });

      //Then
      expect(response.statusCode).toEqual(200);
      expect(Logger.log.info).toHaveBeenCalled();
    });

    test('it should handle a charge.captured event gracefully.', async () => {
      setupMockConfig({
        stripeSecretKey: 'stripeSecretKey',
        stripeWebhookSigningSecret: 'stripeWebhookSigningSecret',
        authUrl: 'https://auth.europe-west1.gcp.commercetools.com',
      });

      Stripe.prototype.webhooks = { constructEvent: jest.fn() } as unknown as Stripe.Webhooks;
      jest.spyOn(Stripe.prototype.webhooks, 'constructEvent').mockReturnValue(mockEvent__charge_succeeded_captured);

      const response = await fastifyApp.inject({
        method: 'POST',
        url: `/stripe/webhooks`,
        headers: {
          'stripe-signature': 't=123123123,v1=gk2j34gk2j34g2k3j4',
        },
      });

      expect(response.statusCode).toEqual(200);
      expect(Logger.log.info).toHaveBeenCalled();
    });

    test('it should ignore a charge.succeeded event that comes from a subscription invoice (no duplicate processing).', async () => {
      setupMockConfig({
        stripeSecretKey: 'stripeSecretKey',
        stripeWebhookSigningSecret: 'stripeWebhookSigningSecret',
        authUrl: 'https://auth.europe-west1.gcp.commercetools.com',
      });

      // charge.succeeded carrying a subscription invoice -> isFromSubscriptionInvoice() === true
      const chargeFromSubscriptionInvoice: Stripe.Event = {
        ...mockEvent__charge_succeeded_captured,
        data: {
          object: {
            ...(mockEvent__charge_succeeded_captured.data.object as Stripe.Charge),
            invoice: 'in_subscription_11111',
          },
        },
      } as Stripe.Event;

      Stripe.prototype.webhooks = { constructEvent: jest.fn() } as unknown as Stripe.Webhooks;
      jest.spyOn(Stripe.prototype.webhooks, 'constructEvent').mockReturnValue(chargeFromSubscriptionInvoice);

      const response = await fastifyApp.inject({
        method: 'POST',
        url: `/stripe/webhooks`,
        headers: {
          'stripe-signature': 't=123123123,v1=gk2j34gk2j34g2k3j4',
        },
      });

      // invoice.paid / invoice.payment_failed are the single source of truth for subscription
      // payments, so the charge/PI events from a subscription invoice must be ignored here.
      expect(response.statusCode).toEqual(200);
      expect(spiedSubscriptionService.processSubscriptionEventCharged).not.toHaveBeenCalled();
      expect(spiedPaymentService.processStripeEvent).not.toHaveBeenCalled();
    });

    test('it should ignore a payment_intent.succeeded event that comes from a subscription invoice (no duplicate processing).', async () => {
      setupMockConfig({
        stripeSecretKey: 'stripeSecretKey',
        stripeWebhookSigningSecret: 'stripeWebhookSigningSecret',
        authUrl: 'https://auth.europe-west1.gcp.commercetools.com',
      });

      // payment_intent.succeeded carrying a subscription invoice -> isFromSubscriptionInvoice() === true
      const paymentIntentFromSubscriptionInvoice: Stripe.Event = {
        ...mockEvent__paymentIntent_succeeded_captureMethodManual,
        data: {
          object: {
            ...(mockEvent__paymentIntent_succeeded_captureMethodManual.data.object as Stripe.PaymentIntent),
            invoice: 'in_subscription_11111',
          },
        },
      } as Stripe.Event;

      Stripe.prototype.webhooks = { constructEvent: jest.fn() } as unknown as Stripe.Webhooks;
      jest.spyOn(Stripe.prototype.webhooks, 'constructEvent').mockReturnValue(paymentIntentFromSubscriptionInvoice);

      const response = await fastifyApp.inject({
        method: 'POST',
        url: `/stripe/webhooks`,
        headers: {
          'stripe-signature': 't=123123123,v1=gk2j34gk2j34g2k3j4',
        },
      });

      expect(response.statusCode).toEqual(200);
      expect(spiedSubscriptionService.processSubscriptionEventCharged).not.toHaveBeenCalled();
      expect(spiedPaymentService.processStripeEvent).not.toHaveBeenCalled();
    });

    test('it should return a 400 status error when the request body is not a valid Stripe event.', async () => {
      setupMockConfig({
        stripeSecretKey: 'stripeSecretKey',
        stripeWebhookSigningSecret: 'stripeWebhookSigningSecret',
        authUrl: 'https://auth.europe-west1.gcp.commercetools.com',
      });

      // Set mocked functions to Stripe and spyOn to set the result expected
      Stripe.prototype.webhooks = { constructEvent: jest.fn() } as unknown as Stripe.Webhooks;
      jest.spyOn(Stripe.prototype.webhooks, 'constructEvent').mockImplementation(() => {
        throw new Error('Error creating Stripe Event from webhook payload');
      });

      //When
      const response = await fastifyApp.inject({
        method: 'POST',
        url: `/stripe/webhooks`,
        headers: {
          'stripe-signature': 't=123123123,v1=gk2j34gk2j34g2k3j4',
        },
      });

      //Then
      expect(response.statusCode).toEqual(400);
      expect(Logger.log.error).toHaveBeenCalled();
    });

    test('it should handle a payment_intent.processing event and route it to processStripeEvent.', async () => {
      setupMockConfig({
        stripeSecretKey: 'stripeSecretKey',
        stripeWebhookSigningSecret: 'stripeWebhookSigningSecret',
        authUrl: 'https://auth.europe-west1.gcp.commercetools.com',
      });

      Stripe.prototype.webhooks = { constructEvent: jest.fn() } as unknown as Stripe.Webhooks;
      jest.spyOn(Stripe.prototype.webhooks, 'constructEvent').mockReturnValue(mockEvent__paymentIntent_processing);
      jest.spyOn(StripePaymentService.prototype, 'processStripeEvent').mockReturnValue(Promise.resolve());

      const response = await fastifyApp.inject({
        method: 'POST',
        url: `/stripe/webhooks`,
        headers: {
          'stripe-signature': 't=123123123,v1=gk2j34gk2j34g2k3j4',
        },
      });

      expect(response.statusCode).toEqual(200);
      expect(spiedPaymentService.processStripeEvent).toHaveBeenCalledTimes(1);
      expect(spiedSubscriptionService.processSubscriptionEventCharged).not.toHaveBeenCalled();
    });

    // -----------------------------------------------------------------------
    // Bank transfers (customer_balance) — SB3-207 Etapa 2
    // -----------------------------------------------------------------------
    const postWebhook = () =>
      fastifyApp.inject({
        method: 'POST',
        url: `/stripe/webhooks`,
        headers: { 'stripe-signature': 't=123123123,v1=gk2j34gk2j34g2k3j4' },
      });

    const arrangeWebhook = (event: Stripe.Event) => {
      setupMockConfig({
        stripeSecretKey: 'stripeSecretKey',
        stripeWebhookSigningSecret: 'stripeWebhookSigningSecret',
        authUrl: 'https://auth.europe-west1.gcp.commercetools.com',
      });
      Stripe.prototype.webhooks = { constructEvent: jest.fn() } as unknown as Stripe.Webhooks;
      jest.spyOn(Stripe.prototype.webhooks, 'constructEvent').mockReturnValue(event);
      jest.spyOn(StripePaymentService.prototype, 'processStripeEvent').mockReturnValue(Promise.resolve());
    };

    // ***** RELEASE GATE *****
    // Card 3DS emits payment_intent.requires_action too. If the next_action predicate is
    // ever removed, every 3DS payment would get an Authorization/Pending written to
    // commercetools. This test must fail if that happens.
    test('RELEASE GATE: a card 3DS requires_action event is logged only and never processed', async () => {
      arrangeWebhook(mockEvent__paymentIntent_requiresAction_3ds);

      const response = await postWebhook();

      expect(response.statusCode).toEqual(200);
      expect(spiedPaymentService.processStripeEvent).not.toHaveBeenCalled();
      expect(Logger.log.info).toHaveBeenCalledWith('Received: payment_intent.requires_action event of pi_3ds_11111');
    });

    // ***** RELEASE GATE *****
    test('RELEASE GATE: a Boleto requires_action event is logged only and never processed', async () => {
      arrangeWebhook(mockEvent__paymentIntent_requiresAction_boleto);

      const response = await postWebhook();

      expect(response.statusCode).toEqual(200);
      expect(spiedPaymentService.processStripeEvent).not.toHaveBeenCalled();
      expect(Logger.log.info).toHaveBeenCalledWith('Received: payment_intent.requires_action event of pi_boleto_11111');
    });

    test('a bank transfer requires_action event is routed to processStripeEvent', async () => {
      arrangeWebhook(mockEvent__paymentIntent_requiresAction_bankTransfer);

      const response = await postWebhook();

      expect(response.statusCode).toEqual(200);
      expect(spiedPaymentService.processStripeEvent).toHaveBeenCalledTimes(1);
    });

    test('a bank transfer partially_funded event is routed to processStripeEvent', async () => {
      arrangeWebhook(mockEvent__paymentIntent_partiallyFunded_bankTransfer);

      const response = await postWebhook();

      expect(response.statusCode).toEqual(200);
      expect(spiedPaymentService.processStripeEvent).toHaveBeenCalledTimes(1);
    });

    test('an ACH micro-deposit requires_action event is routed and freezes the cart', async () => {
      arrangeWebhook(mockEvent__paymentIntent_requiresAction_microdeposits);
      const freezeSpy = jest
        .spyOn(StripePaymentService.prototype, 'freezeCartForBankTransfer')
        .mockReturnValue(Promise.resolve());

      const response = await postWebhook();

      expect(response.statusCode).toEqual(200);
      expect(spiedPaymentService.processStripeEvent).toHaveBeenCalledTimes(1);
      expect(freezeSpy).toHaveBeenCalledTimes(1);
    });

    // This used to fabricate `invoice` on the PaymentIntent, and the NOTE here used to say the
    // payload was unrepresentative because Stripe removed that field in Basil (2025-03-31) — the
    // test passed while the guard it covered returned false in production. That gap was closed on
    // 2026-08-05: isFromSubscriptionInvoice now reads the connector's own subscription_id metadata,
    // and this payload carries the real shape instead of the fabricated one.
    test('a bank transfer requires_action from a subscription invoice is skipped (out of v1 scope)', async () => {
      arrangeWebhook({
        ...mockEvent__paymentIntent_requiresAction_bankTransfer,
        data: {
          object: {
            ...(mockEvent__paymentIntent_requiresAction_bankTransfer.data.object as Stripe.PaymentIntent),
            metadata: { subscription_id: 'sub_1U1F83L2sIzjTVbdqn1rZSSz' },
          },
        },
      } as unknown as Stripe.Event);

      const response = await postWebhook();

      expect(response.statusCode).toEqual(200);
      expect(spiedPaymentService.processStripeEvent).not.toHaveBeenCalled();
    });

    test('customer_cash_balance_transaction.created with funding_reversed raises an alertable error and is never processed', async () => {
      arrangeWebhook(mockEvent__customerCashBalanceTransaction_fundingReversed);

      const response = await postWebhook();

      expect(response.statusCode).toEqual(200);
      expect(spiedPaymentService.processStripeEvent).not.toHaveBeenCalled();
      expect(Logger.log.error).toHaveBeenCalledWith(
        expect.stringContaining('Cash balance funds withdrawn'),
        expect.objectContaining({
          transactionType: 'funding_reversed',
          cashBalanceTransactionId: 'ccsbtxn_22222',
          customerId: 'cus_11111',
          centAmount: -12300,
          currencyCode: 'EUR',
          // No PaymentIntent is correlatable on this type — that gap is the point.
          paymentIntentId: undefined,
        }),
      );
    });

    test('customer_cash_balance_transaction.created with adjusted_for_overdraft is alertable and logs the linked transaction', async () => {
      arrangeWebhook(mockEvent__customerCashBalanceTransaction_adjustedForOverdraft);

      const response = await postWebhook();

      expect(response.statusCode).toEqual(200);
      expect(spiedPaymentService.processStripeEvent).not.toHaveBeenCalled();
      expect(Logger.log.error).toHaveBeenCalledWith(
        expect.stringContaining('Cash balance funds withdrawn'),
        expect.objectContaining({
          transactionType: 'adjusted_for_overdraft',
          cashBalanceTransactionId: 'ccsbtxn_33333',
          linkedTransactionId: 'ccsbtxn_22222',
        }),
      );
    });

    test('customer_cash_balance_transaction.created of any other type is logged at info', async () => {
      arrangeWebhook(mockEvent__customerCashBalanceTransaction_funded);

      const response = await postWebhook();

      expect(response.statusCode).toEqual(200);
      expect(spiedPaymentService.processStripeEvent).not.toHaveBeenCalled();
      expect(Logger.log.error).not.toHaveBeenCalled();
      expect(Logger.log.info).toHaveBeenCalledWith(
        'Received customer cash balance transaction',
        expect.objectContaining({ transactionType: 'funded' }),
      );
    });

    // The raw payload carries sender_name, iban_last4 and bic. None of it may be logged.
    test('the cash balance log payload carries no payer PII', async () => {
      arrangeWebhook(mockEvent__customerCashBalanceTransaction_fundingReversed);

      await postWebhook();

      const errorCalls = (Logger.log.error as jest.Mock).mock.calls;
      expect(errorCalls.length).toBeGreaterThan(0);
      const serialized = JSON.stringify(errorCalls);
      expect(serialized).not.toContain('Jane Shopper');
      expect(serialized).not.toContain('iban_last4');
      expect(serialized).not.toContain('BUKBGB22');
    });

    test('it should print a log when the Stripe event received is not supported.', async () => {
      setupMockConfig({
        stripeSecretKey: 'stripeSecretKey',
        stripeWebhookSigningSecret: 'stripeWebhookSigningSecret',
        authUrl: 'https://auth.europe-west1.gcp.commercetools.com',
      });

      // Set mocked functions to Stripe and spyOn to set the result expected
      Stripe.prototype.webhooks = { constructEvent: jest.fn() } as unknown as Stripe.Webhooks;
      jest.spyOn(Stripe.prototype.webhooks, 'constructEvent').mockReturnValue({
        ...mockEvent__paymentIntent_processing,
        type: 'account.application.deauthorized',
      } as unknown as Stripe.Event);

      //When
      const response = await fastifyApp.inject({
        method: 'POST',
        url: `/stripe/webhooks`,
        headers: {
          'stripe-signature': 't=123123123,v1=gk2j34gk2j34g2k3j4',
        },
      });

      //Then
      expect(response.statusCode).toEqual(200);
      expect(Logger.log.info).toHaveBeenCalled();
    });

    test('it should handle a invoice.paid event gracefully.', async () => {
      setupMockConfig({
        stripeSecretKey: 'stripeSecretKey',
        stripeWebhookSigningSecret: 'stripeWebhookSigningSecret',
        authUrl: 'https://auth.europe-west1.gcp.commercetools.com',
      });

      // Set mocked functions to Stripe and spyOn to set the result expected
      Stripe.prototype.webhooks = { constructEvent: jest.fn() } as unknown as Stripe.Webhooks;
      jest
        .spyOn(Stripe.prototype.webhooks, 'constructEvent')
        .mockReturnValue(mockEvent__invoice_paid__Expanded_noPaymnet_intent__amount_paid);
      jest
        .spyOn(StripeSubscriptionService.prototype, 'processSubscriptionEventPaid')
        .mockReturnValue(Promise.resolve());

      //When
      const response = await fastifyApp.inject({
        method: 'POST',
        url: `/stripe/webhooks`,
        headers: {
          'stripe-signature': 't=123123123,v1=gk2j34gk2j34g2k3j4',
        },
      });

      //Then
      expect(response.statusCode).toEqual(200);
      expect(spiedSubscriptionService.processSubscriptionEventPaid).toHaveBeenCalled();
    });

    test('it should handle a invoice.payment_failed event gracefully.', async () => {
      setupMockConfig({
        stripeSecretKey: 'stripeSecretKey',
        stripeWebhookSigningSecret: 'stripeWebhookSigningSecret',
        authUrl: 'https://auth.europe-west1.gcp.commercetools.com',
      });

      // Set mocked functions to Stripe and spyOn to set the result expected
      Stripe.prototype.webhooks = { constructEvent: jest.fn() } as unknown as Stripe.Webhooks;
      jest
        .spyOn(Stripe.prototype.webhooks, 'constructEvent')
        .mockReturnValue(mockEvent__invoice_payment_failed__simple);
      jest
        .spyOn(StripeSubscriptionService.prototype, 'processSubscriptionEventFailed')
        .mockReturnValue(Promise.resolve());

      //When
      const response = await fastifyApp.inject({
        method: 'POST',
        url: `/stripe/webhooks`,
        headers: {
          'stripe-signature': 't=123123123,v1=gk2j34gk2j34g2k3j4',
        },
      });

      //Then
      expect(response.statusCode).toEqual(200);
      expect(spiedSubscriptionService.processSubscriptionEventFailed).toHaveBeenCalled();
    });

    test('it should handle a invoice.upcoming event gracefully.', async () => {
      setupMockConfig({
        stripeSecretKey: 'stripeSecretKey',
        stripeWebhookSigningSecret: 'stripeWebhookSigningSecret',
        authUrl: 'https://auth.europe-west1.gcp.commercetools.com',
      });

      const mockInvoiceUpcomingEvent: Stripe.Event = {
        id: 'evt_upcoming_123',
        object: 'event',
        type: 'invoice.upcoming',
        data: {
          object: {
            id: 'in_upcoming_123',
            object: 'invoice',
            subscription: 'sub_123',
            amount_due: 1000,
            currency: 'usd',
          },
        },
        created: Date.now(),
        livemode: false,
        pending_webhooks: 1,
        request: { id: null, idempotency_key: null },
        api_version: '2024-12-18.acacia',
      } as Stripe.Event;

      Stripe.prototype.webhooks = { constructEvent: jest.fn() } as unknown as Stripe.Webhooks;
      jest.spyOn(Stripe.prototype.webhooks, 'constructEvent').mockReturnValue(mockInvoiceUpcomingEvent);

      const response = await fastifyApp.inject({
        method: 'POST',
        url: `/stripe/webhooks`,
        headers: {
          'stripe-signature': 't=123123123,v1=gk2j34gk2j34g2k3j4',
        },
      });

      expect(response.statusCode).toEqual(200);
    });
  });

  // -----------------------------------------------------------------------
  // Webhooks per credential set (ADR-029, SB3-208)
  // -----------------------------------------------------------------------
  const SIGNATURE = 't=123123123,v1=gk2j34gk2j34g2k3j4';
  const VERIFICATION_FAILED_BODY = 'Webhook Error: the signature could not be verified.';
  const postTo = (url: string, signature = SIGNATURE) =>
    fastifyApp.inject({ method: 'POST', url, headers: { 'stripe-signature': signature } });
  const eventOf = (account?: string): Stripe.Event =>
    ({
      ...mockEvent__paymentIntent_succeeded_captureMethodManual,
      ...(account ? { account } : {}),
    }) as Stripe.Event;
  const mockConstructEvent = () => {
    Stripe.prototype.webhooks = { constructEvent: jest.fn() } as unknown as Stripe.Webhooks;
    return jest.spyOn(Stripe.prototype.webhooks, 'constructEvent');
  };
  const credentialSet = (
    ref: string,
    account: string,
    mode: CredentialSet['mode'],
    connectedAccounts: string[] = [],
    webhookSigningSecret?: string,
    multiOperations = false,
  ): CredentialSet => ({
    ref,
    account,
    mode,
    connectedAccounts,
    publishableKey: 'pk_test_x',
    secretKey: () => 'sk_test_x',
    ...(webhookSigningSecret === undefined ? {} : { webhookSigningSecret: () => webhookSigningSecret }),
    capabilities: { multiOperations },
  });
  const snapshotOf = (sets: CredentialSet[], refuseAll?: string): ConfigurationSnapshot => ({
    refuseAll,
    stores: new Map(),
    sets: new Map(sets.map((set) => [set.ref, set])),
    defaultAccountForUnmappedStores: false,
    rules: { stores: {}, countries: {} },
  });
  // eu: a platform set listing one connected account. mx: a standalone set.
  const EU = credentialSet('eu', 'acct_1Platform', 'platform', ['acct_1Connected'], 'whsec_eu');
  const MX = credentialSet('mx', 'acct_1Merchant', 'standalone', [], 'whsec_mx');
  const allLogs = () =>
    JSON.stringify([Logger.log.error, Logger.log.warn, Logger.log.info].flatMap((fn) => (fn as jest.Mock).mock.calls));

  // The service is mocked in this file; here the real cart freeze runs behind the endpoint, so the answer Stripe gets
  // for a bank-transfer event whose account-check read fails transiently is pinned end to end.
  describe('POST /stripe/webhooks — bank-transfer cart freeze when the account check cannot read the payment', () => {
    const { StripePaymentService: ActualStripePaymentService } = jest.requireActual(
      '../../src/services/stripe-payment.service',
    ) as { StripePaymentService: typeof StripePaymentService };
    const bankTransferEvent = (base: Stripe.Event): Stripe.Event =>
      ({
        ...base,
        data: {
          object: {
            ...(base.data.object as Stripe.PaymentIntent),
            metadata: { ct_payment_id: 'ct_payment_bt_11111', cart_id: 'cart-bt-11111' },
          },
        },
      }) as unknown as Stripe.Event;
    const deliverWithTransientRead = async (event: Stripe.Event) => {
      setupMockConfig({
        stripeSecretKey: 'stripeSecretKey',
        stripeWebhookSigningSecret: 'stripeWebhookSigningSecret',
        multiAccountEnabled: true,
      });
      mockConstructEvent().mockReturnValue(event);
      jest.spyOn(StripePaymentService.prototype, 'processStripeEvent').mockReturnValue(Promise.resolve());
      const getPayment = jest
        .fn<() => Promise<never>>()
        .mockRejectedValue(Object.assign(new Error('Service Unavailable'), { httpErrorStatus: 503 }));
      const realService = new ActualStripePaymentService({
        ctCartService: {} as unknown as CommercetoolsCartService,
        ctPaymentService: { getPayment } as unknown as CommercetoolsPaymentService,
        ctOrderService: {} as unknown as CommercetoolsOrderService,
      });
      jest
        .spyOn(StripePaymentService.prototype, 'freezeCartForBankTransfer')
        .mockImplementation((e, target) => realService.freezeCartForBankTransfer(e, target));
      const response = await postTo('/stripe/webhooks');
      return { response, getPayment };
    };

    test('payment_intent.partially_funded keeps its exclusion from redelivery: answered 200', async () => {
      const { response, getPayment } = await deliverWithTransientRead(
        bankTransferEvent(mockEvent__paymentIntent_partiallyFunded_bankTransfer),
      );

      expect(getPayment).toHaveBeenCalledTimes(1);
      expect(response.statusCode).toEqual(200);
    });

    test('payment_intent.requires_action is redelivered: answered non-2xx', async () => {
      const { response, getPayment } = await deliverWithTransientRead(
        bankTransferEvent(mockEvent__paymentIntent_requiresAction_bankTransfer),
      );

      expect(getPayment).toHaveBeenCalledTimes(1);
      expect(response.statusCode).toEqual(500);
    });
  });

  describe('POST /stripe/webhooks — signing secret and account check', () => {
    test('an empty STRIPE_WEBHOOK_SIGNING_SECRET is a 400, and constructEvent is never called', async () => {
      setupMockConfig({ stripeSecretKey: 'stripeSecretKey', stripeWebhookSigningSecret: '' });
      const constructEvent = mockConstructEvent().mockReturnValue(eventOf());

      const response = await postTo('/stripe/webhooks');

      expect(response.statusCode).toEqual(400);
      expect(response.body).toEqual(VERIFICATION_FAILED_BODY);
      expect(constructEvent).not.toHaveBeenCalled();
      expect(spiedPaymentService.processStripeEvent).not.toHaveBeenCalled();
      expect(Logger.log.error).toHaveBeenCalledWith(expect.stringContaining('[STRIPE_WEBHOOK_SECRET_MISSING]'), {});
    });

    test('a STRIPE_WEBHOOK_SIGNING_SECRET of only whitespace is no secret: a 400, and constructEvent is never called', async () => {
      setupMockConfig({ stripeSecretKey: 'stripeSecretKey', stripeWebhookSigningSecret: ' \t ' });
      const constructEvent = mockConstructEvent().mockReturnValue(eventOf());

      const response = await postTo('/stripe/webhooks');

      expect(response.statusCode).toEqual(400);
      expect(response.body).toEqual(VERIFICATION_FAILED_BODY);
      expect(constructEvent).not.toHaveBeenCalled();
    });

    test('a missing secret is alerted once until a usable secret is back, however many deliveries arrive', async () => {
      const deliverWith = async (secret: string) => {
        setupMockConfig({ stripeSecretKey: 'stripeSecretKey', stripeWebhookSigningSecret: secret });
        mockConstructEvent().mockReturnValue({ ...eventOf(), type: 'charge.captured' } as Stripe.Event);
        return postTo('/stripe/webhooks');
      };
      const missingLines = () =>
        (Logger.log.error as jest.Mock).mock.calls.filter(([message]) =>
          String(message).includes('[STRIPE_WEBHOOK_SECRET_MISSING]'),
        ).length;
      const recoveredLines = () =>
        (Logger.log.info as jest.Mock).mock.calls.filter(([message]) =>
          String(message).includes('[STRIPE_WEBHOOK_SECRET_RECOVERED]'),
        );

      await deliverWith('stripeWebhookSigningSecret');
      expect(recoveredLines()).toHaveLength(0); // no episode was open

      await deliverWith('');
      await deliverWith('');
      await deliverWith('');
      expect(missingLines()).toBe(1);

      expect((await deliverWith('stripeWebhookSigningSecret')).statusCode).toEqual(200);
      await deliverWith('stripeWebhookSigningSecret');
      expect(recoveredLines()).toEqual([[expect.stringContaining('[STRIPE_WEBHOOK_SECRET_RECOVERED]'), {}]]);
      await deliverWith('');
      expect(missingLines()).toBe(2);
    });

    test('with multi-account mode off, the signature failure log keeps only errorType and errorMessage', async () => {
      setupMockConfig({ stripeSecretKey: 'stripeSecretKey', stripeWebhookSigningSecret: 'stripeWebhookSigningSecret' });
      mockConstructEvent().mockImplementation(() => {
        throw Object.assign(new Error('No signatures found'), { type: 'StripeSignatureVerificationError' });
      });

      const response = await postTo('/stripe/webhooks');

      expect(response.statusCode).toEqual(400);
      expect(response.body).toEqual('Webhook Error: No signatures found'); // today's answer, kept
      expect(Logger.log.error).toHaveBeenCalledWith('Stripe webhook signature verification failed', {
        errorType: 'StripeSignatureVerificationError',
        errorMessage: 'No signatures found',
      });
    });

    test('with multi-account mode on, an event naming an account is answered 200 and discarded', async () => {
      setupMockConfig({
        stripeSecretKey: 'stripeSecretKey',
        stripeWebhookSigningSecret: 'stripeWebhookSigningSecret',
        multiAccountEnabled: true,
      });
      const loadConfiguration = jest.spyOn(ConfigurationStore, 'loadConfiguration');
      mockConstructEvent().mockReturnValue(eventOf('acct_1Connected'));

      const response = await postTo('/stripe/webhooks');

      expect(response.statusCode).toEqual(200);
      expect(spiedPaymentService.processStripeEvent).not.toHaveBeenCalled();
      expect(loadConfiguration).not.toHaveBeenCalled();
      expect(Logger.log.warn).toHaveBeenCalledWith(expect.stringContaining('[STRIPE_ACCOUNT_IGNORED]'), {
        eventId: 'evt_11111',
        eventType: 'payment_intent.succeeded',
        account: 'acct_1Connected',
      });
    });

    test('with multi-account mode on, an event naming no account is the default account and is processed', async () => {
      setupMockConfig({
        stripeSecretKey: 'stripeSecretKey',
        stripeWebhookSigningSecret: 'stripeWebhookSigningSecret',
        multiAccountEnabled: true,
      });
      mockConstructEvent().mockReturnValue(eventOf());
      jest.spyOn(StripePaymentService.prototype, 'processStripeEvent').mockReturnValue(Promise.resolve());

      const response = await postTo('/stripe/webhooks');

      expect(response.statusCode).toEqual(200);
      expect(spiedPaymentService.processStripeEvent).toHaveBeenCalledTimes(1);
      // The default endpoint hands its handlers the default target, so they compare against no recorded account.
      expect(spiedPaymentService.processStripeEvent).toHaveBeenCalledWith(eventOf(), {});
    });

    test('a handler error is not answered 2xx, so Stripe retries', async () => {
      setupMockConfig({ stripeSecretKey: 'stripeSecretKey', stripeWebhookSigningSecret: 'stripeWebhookSigningSecret' });
      mockConstructEvent().mockReturnValue(eventOf());
      jest
        .spyOn(StripePaymentService.prototype, 'processStripeEvent')
        .mockRejectedValue(new Error('commercetools unavailable'));

      const response = await postTo('/stripe/webhooks');

      expect(response.statusCode).toEqual(500);
    });
  });

  describe('POST /stripe/webhooks/:ref', () => {
    let loadConfiguration: jest.SpiedFunction<typeof ConfigurationStore.loadConfiguration>;

    const arrange = (sets: CredentialSet[] = [EU, MX], refuseAll?: string) => {
      setupMockConfig({
        stripeSecretKey: 'stripeSecretKey',
        stripeWebhookSigningSecret: 'stripeWebhookSigningSecret',
        multiAccountEnabled: true,
      });
      loadConfiguration = jest
        .spyOn(ConfigurationStore, 'loadConfiguration')
        .mockResolvedValue(snapshotOf(sets, refuseAll));
      jest.spyOn(StripePaymentService.prototype, 'processStripeEvent').mockReturnValue(Promise.resolve());
    };

    test('a ref that names no set is a 404; nothing is verified', async () => {
      arrange();
      const constructEvent = mockConstructEvent().mockReturnValue(eventOf());

      const response = await postTo('/stripe/webhooks/zz');

      expect(response.statusCode).toEqual(404);
      expect(constructEvent).not.toHaveBeenCalled();
      expect(Logger.log.warn).toHaveBeenCalledWith(expect.stringContaining('[STRIPE_WEBHOOK_UNKNOWN_SET]'), {
        set: 'zz',
      });
    });

    test("an unknown ref gets the server's own not-found answer, the one a path no route serves gets", async () => {
      arrange();
      mockConstructEvent().mockReturnValue(eventOf());
      const notFound = (url: string) => ({
        message: `Route POST:${url} not found`,
        error: 'Not Found',
        statusCode: 404,
      });

      const unknownRef = await postTo('/stripe/webhooks/zz');
      const noRoute = await postTo('/stripe/webhooks/zz/none');

      expect(unknownRef.json()).toEqual(notFound('/stripe/webhooks/zz'));
      expect(noRoute.json()).toEqual(notFound('/stripe/webhooks/zz/none'));
      expect(unknownRef.headers['content-type']).toEqual(noRoute.headers['content-type']);
    });

    test('an unknown ref is warned once, however many deliveries name it; again once it has named a set', async () => {
      arrange([EU, MX]);
      mockConstructEvent().mockReturnValue({ ...eventOf(), account: 'acct_1Stranger' } as Stripe.Event);
      const unknownLines = () =>
        (Logger.log.warn as jest.Mock).mock.calls.filter(([message]) =>
          String(message).includes('[STRIPE_WEBHOOK_UNKNOWN_SET]'),
        ).length;

      await postTo('/stripe/webhooks/yy');
      await postTo('/stripe/webhooks/yy');
      await postTo('/stripe/webhooks/yy');
      expect(unknownLines()).toBe(1);

      loadConfiguration.mockResolvedValue(
        snapshotOf([EU, credentialSet('yy', 'acct_1Merchant', 'standalone', [], 'whsec_yy')]),
      );
      expect((await postTo('/stripe/webhooks/yy')).statusCode).toEqual(200); // an account it does not list
      loadConfiguration.mockResolvedValue(snapshotOf([EU]));
      await postTo('/stripe/webhooks/yy');
      expect(unknownLines()).toBe(2);
    });

    const unknownSetWarns = () =>
      (Logger.log.warn as jest.Mock).mock.calls.filter(([message]) =>
        String(message).includes('[STRIPE_WEBHOOK_UNKNOWN_SET]'),
      );
    const fillTheBound = async () => {
      const statuses = [];
      for (let index = 0; index < 120; index++) {
        statuses.push((await postTo(`/stripe/webhooks/bound-${index}`)).statusCode);
      }
      return statuses;
    };

    test('past the bound on reported refs, a new unknown ref is still a 404; one line says so, with no ref', async () => {
      arrange();

      const statuses = await fillTheBound();

      expect(new Set(statuses)).toEqual(new Set([404]));
      const warned = JSON.stringify((Logger.log.warn as jest.Mock).mock.calls);
      expect(warned).toContain('bound-0');
      expect(warned).toContain('bound-99');
      expect(warned).not.toContain('bound-100');
      expect(warned).not.toContain('bound-119');
      const warns = unknownSetWarns();
      expect(warns).toHaveLength(101);
      expect(warns[100]).toEqual([
        expect.stringContaining('More unknown refs than are reported'),
        { reported: 100, windowMinutes: 15 },
      ]);
    });

    test('the bound does not latch: once the sets in force change, a real unknown ref is warned again', async () => {
      arrange([EU, MX]);
      await fillTheBound();
      await postTo('/stripe/webhooks/gone');
      expect(JSON.stringify(unknownSetWarns())).not.toContain('gone');

      loadConfiguration.mockResolvedValue(snapshotOf([EU]));
      await postTo('/stripe/webhooks/gone');

      expect(unknownSetWarns()[101]).toEqual([expect.stringContaining('names no credential set'), { set: 'gone' }]);
    });

    test('the bound does not latch: once the window has passed, a real unknown ref is warned again', async () => {
      arrange([EU, MX]);
      await fillTheBound();
      await postTo('/stripe/webhooks/gone');
      expect(JSON.stringify(unknownSetWarns())).not.toContain('gone');

      const now = Date.now();
      jest.spyOn(Date, 'now').mockReturnValue(now + 15 * 60 * 1000 + 1);
      await postTo('/stripe/webhooks/gone');

      expect(unknownSetWarns()[101]).toEqual([expect.stringContaining('names no credential set'), { set: 'gone' }]);
    });

    test('a configuration refreshed with the same sets keeps the unknown refs already reported', async () => {
      arrange([EU, MX]);
      await postTo('/stripe/webhooks/gone');
      loadConfiguration.mockResolvedValue(snapshotOf([MX, EU]));
      await postTo('/stripe/webhooks/gone');

      expect(unknownSetWarns()).toHaveLength(1);
    });

    test('a ref outside the set-ref charset is a 404: the configuration is not read and the ref is never logged', async () => {
      arrange();
      const constructEvent = mockConstructEvent().mockReturnValue(eventOf());

      const response = await postTo('/stripe/webhooks/Not_A_Ref');

      expect(response.statusCode).toEqual(404);
      expect(loadConfiguration).not.toHaveBeenCalled();
      expect(constructEvent).not.toHaveBeenCalled();
      expect(allLogs()).not.toContain('Not_A_Ref');
    });

    test('a set with no signing secret stored is a 400, and constructEvent is never called', async () => {
      arrange([credentialSet('eu', 'acct_1Platform', 'platform', ['acct_1Connected'])]);
      const constructEvent = mockConstructEvent().mockReturnValue(eventOf());

      const response = await postTo('/stripe/webhooks/eu');

      expect(response.statusCode).toEqual(400);
      expect(response.body).toEqual(VERIFICATION_FAILED_BODY);
      expect(constructEvent).not.toHaveBeenCalled();
      expect(spiedPaymentService.processStripeEvent).not.toHaveBeenCalled();
      expect(Logger.log.error).toHaveBeenCalledWith(expect.stringContaining('[STRIPE_WEBHOOK_SECRET_MISSING]'), {
        set: 'eu',
      });
    });

    test("a set's missing secret is alerted once until the set has a usable secret again", async () => {
      const noSecret = credentialSet('ca', 'acct_1Platform', 'platform', []);
      const withSecret = credentialSet('ca', 'acct_1Platform', 'platform', [], 'whsec_ca');
      arrange([noSecret]);
      mockConstructEvent().mockReturnValue({ ...eventOf(), account: 'acct_1Stranger' } as Stripe.Event);
      const missingLines = () =>
        (Logger.log.error as jest.Mock).mock.calls.filter(([message]) =>
          String(message).includes('[STRIPE_WEBHOOK_SECRET_MISSING]'),
        ).length;

      await postTo('/stripe/webhooks/ca');
      await postTo('/stripe/webhooks/ca');
      expect(missingLines()).toBe(1);

      loadConfiguration.mockResolvedValue(snapshotOf([withSecret]));
      await postTo('/stripe/webhooks/ca');
      loadConfiguration.mockResolvedValue(snapshotOf([noSecret]));
      await postTo('/stripe/webhooks/ca');
      expect(missingLines()).toBe(2);
    });

    test('a missing secret and a failed signature get the same 400 body', async () => {
      arrange([
        credentialSet('eu', 'acct_1Platform', 'platform', [], 'whsec_eu'),
        credentialSet('us', 'acct_1Us', 'standalone'),
      ]);
      mockConstructEvent().mockImplementation(() => {
        throw Object.assign(new Error('No signatures found matching the expected signature for payload.'), {
          type: 'StripeSignatureVerificationError',
        });
      });

      const badSignature = await postTo('/stripe/webhooks/eu');
      const noSecret = await postTo('/stripe/webhooks/us');

      expect([badSignature.statusCode, noSecret.statusCode]).toEqual([400, 400]);
      expect(badSignature.body).toEqual(VERIFICATION_FAILED_BODY);
      expect(noSecret.body).toEqual(badSignature.body);
      expect(noSecret.headers['content-type']).toEqual(badSignature.headers['content-type']);
    });

    test("the delivery is verified with the set's signing secret", async () => {
      arrange();
      const constructEvent = mockConstructEvent().mockReturnValue(eventOf());

      await postTo('/stripe/webhooks/eu');

      expect(constructEvent).toHaveBeenCalledWith(undefined, SIGNATURE, 'whsec_eu');
    });

    test('a signature failure is a 400, logged with the set ref, errorType and errorMessage only', async () => {
      arrange();
      const SENTINEL_SECRET = 'pi_SENTINEL_secret_DO_NOT_LOG';
      mockConstructEvent().mockImplementation(() => {
        throw Object.assign(new Error('No signatures found matching the expected signature for payload.'), {
          type: 'StripeSignatureVerificationError',
          payload: JSON.stringify({ data: { object: { client_secret: SENTINEL_SECRET } } }),
          header: SIGNATURE,
        });
      });

      const response = await postTo('/stripe/webhooks/eu');

      expect(response.statusCode).toEqual(400);
      expect(Logger.log.error).toHaveBeenCalledWith('Stripe webhook signature verification failed', {
        set: 'eu',
        errorType: 'StripeSignatureVerificationError',
        errorMessage: 'No signatures found matching the expected signature for payload.',
      });
      expect(allLogs()).not.toContain(SENTINEL_SECRET);
      expect(allLogs()).not.toContain('whsec_eu');
    });

    test('a platform set: an event of an account it does not list is answered 200 and discarded', async () => {
      arrange();
      mockConstructEvent().mockReturnValue(eventOf('acct_1Stranger'));

      const response = await postTo('/stripe/webhooks/eu');

      expect(response.statusCode).toEqual(200);
      expect(spiedPaymentService.processStripeEvent).not.toHaveBeenCalled();
      expect(Logger.log.warn).toHaveBeenCalledWith(expect.stringContaining('[STRIPE_ACCOUNT_IGNORED]'), {
        eventId: 'evt_11111',
        eventType: 'payment_intent.succeeded',
        account: 'acct_1Stranger',
      });
    });

    // SB3-208: a one-time payment event that passes the signature and the set's account check is dispatched
    // with the set's target, and its handler checks it against the account recorded on the payment. The events whose
    // handlers are in the subscription service stay held (503) until those handlers run the same check.
    test.each([
      ['a platform set, an event of a listed account', 'eu', 'acct_1Connected', { stripeAccount: 'acct_1Connected' }],
      ["a platform set, an event naming no account (the platform's own)", 'eu', undefined, {}],
      ["a standalone set, an event naming no account (the set's own)", 'mx', undefined, {}],
    ])("%s is dispatched with the set's target", async (_, ref, account, header) => {
      arrange();
      const event = eventOf(account);
      mockConstructEvent().mockReturnValue(event);
      const set = ref === 'eu' ? EU : MX;

      const response = await postTo(`/stripe/webhooks/${ref}`);

      expect(response.statusCode).toEqual(200);
      expect(spiedPaymentService.processStripeEvent).toHaveBeenCalledWith(event, {
        set,
        account: account ?? set.account,
        ...header,
      });
    });

    const subscriptionInvoiceFailure = {
      ...eventOf('acct_1Connected'),
      type: 'payment_intent.payment_failed',
      data: { object: { id: 'pi_1', metadata: { subscription_id: 'sub_1' } } },
    } as unknown as Stripe.Event;
    const subscriptionBound: [string, Stripe.Event, keyof StripeSubscriptionService][] = [
      [
        'invoice.paid',
        { ...eventOf('acct_1Connected'), type: 'invoice.paid' } as Stripe.Event,
        'processSubscriptionEventPaid',
      ],
      [
        'invoice.payment_failed',
        { ...eventOf('acct_1Connected'), type: 'invoice.payment_failed' } as Stripe.Event,
        'processSubscriptionEventFailed',
      ],
      [
        'invoice.upcoming',
        { ...eventOf('acct_1Connected'), type: 'invoice.upcoming' } as Stripe.Event,
        'processSubscriptionEventUpcoming',
      ],
      [
        'customer.subscription.deleted',
        { ...eventOf('acct_1Connected'), type: 'customer.subscription.deleted' } as Stripe.Event,
        'processSubscriptionEventDeleted',
      ],
      [
        'payment_intent.payment_failed of a subscription invoice',
        subscriptionInvoiceFailure,
        'processSubscriptionEventLateReturn',
      ],
    ];
    const dispatchDisabledLines = () =>
      (Logger.log.error as jest.Mock).mock.calls.filter(([message]) =>
        String(message).includes('[STRIPE_SET_DISPATCH_DISABLED]'),
      );

    test('every subscription event type is one of the cases below', () => {
      expect(subscriptionBound.slice(0, 4).map(([type]) => type)).toEqual(
        expect.arrayContaining(Object.values(StripeSubscriptionEvent)),
      );
    });

    test.each(subscriptionBound)(
      "%s is dispatched to its subscription handler with the set's target: 200, nothing held",
      async (_, event, handlerName) => {
        arrange();
        mockConstructEvent().mockReturnValue(event);
        const handler = jest
          .spyOn(StripeSubscriptionService.prototype, handlerName as 'processSubscriptionEventPaid')
          .mockResolvedValue(undefined);

        expect((await postTo('/stripe/webhooks/eu')).statusCode).toEqual(200);

        expect(handler).toHaveBeenCalledWith(event, {
          set: EU,
          account: 'acct_1Connected',
          stripeAccount: 'acct_1Connected',
        });
        expect(spiedPaymentService.processStripeEvent).not.toHaveBeenCalled();
        expect(dispatchDisabledLines()).toEqual([]);
      },
    );

    test.each(subscriptionBound)(
      '%s on /stripe/webhooks (the switch off) reaches its handler with the default target',
      async (_, event, handlerName) => {
        setupMockConfig({
          stripeSecretKey: 'stripeSecretKey',
          stripeWebhookSigningSecret: 'stripeWebhookSigningSecret',
          multiAccountEnabled: false,
        });
        const defaultEvent = { ...event, account: undefined } as Stripe.Event;
        mockConstructEvent().mockReturnValue(defaultEvent);
        const handler = jest
          .spyOn(StripeSubscriptionService.prototype, handlerName as 'processSubscriptionEventPaid')
          .mockResolvedValue(undefined);

        expect((await postTo('/stripe/webhooks')).statusCode).toEqual(200);

        expect(handler).toHaveBeenCalledWith(defaultEvent, {});
      },
    );

    test('every one-time payment event type reaches its handler from a set endpoint', async () => {
      arrange();
      const oneTime = Object.values(StripeEvent);

      for (const type of oneTime) {
        mockConstructEvent().mockReturnValue({ ...eventOf('acct_1Connected'), type } as Stripe.Event);
        expect((await postTo('/stripe/webhooks/eu')).statusCode).toEqual(200);
      }

      expect(spiedSubscriptionService.processSubscriptionEventPaid).not.toHaveBeenCalled();
      expect(
        (Logger.log.error as jest.Mock).mock.calls.filter(([message]) =>
          String(message).includes('[STRIPE_SET_DISPATCH_DISABLED]'),
        ),
      ).toEqual([]);
    });

    test.each([
      ["the set's capability on, the environment flag off", true, false],
      ["the set's capability off, the environment flag on", false, true],
    ] as const)(
      'charge.refunded writes nothing with %s; the refund events record the refund',
      async (_, capability, envFlag) => {
        arrange([credentialSet('eu', 'acct_1Platform', 'platform', ['acct_1Connected'], 'whsec_eu', capability)]);
        setupMockConfig({
          stripeSecretKey: 'stripeSecretKey',
          stripeWebhookSigningSecret: 'stripeWebhookSigningSecret',
          multiAccountEnabled: true,
          stripeEnableMultiOperations: envFlag,
        });
        jest.spyOn(StripePaymentService.prototype, 'processStripeRefundEvent').mockReturnValue(Promise.resolve());
        mockConstructEvent().mockReturnValue({
          ...mockEvent__charge_refund_captured,
          account: 'acct_1Connected',
        } as Stripe.Event);

        expect((await postTo('/stripe/webhooks/eu')).statusCode).toEqual(200);
        expect(spiedPaymentService.processStripeEvent).not.toHaveBeenCalled();
        expect(spiedPaymentService.processStripeRefundEvent).not.toHaveBeenCalled();

        const refundEvent = {
          id: 'evt_refund',
          object: 'event',
          type: 'refund.created',
          account: 'acct_1Connected',
          data: { object: { id: 're_11111', object: 'refund', status: 'pending' } },
        } as unknown as Stripe.Event;
        mockConstructEvent().mockReturnValue(refundEvent);

        expect((await postTo('/stripe/webhooks/eu')).statusCode).toEqual(200);
        expect(spiedPaymentService.processStripeRefundEvent).toHaveBeenCalledWith(
          refundEvent,
          expect.objectContaining({ account: 'acct_1Connected' }),
        );
      },
    );

    test("charge.updated reaches multicapture only when the set's capability is on", async () => {
      arrange([credentialSet('eu', 'acct_1Platform', 'platform', ['acct_1Connected'], 'whsec_eu', true)]);
      mockConstructEvent().mockReturnValue({ ...eventOf('acct_1Connected'), type: 'charge.updated' } as Stripe.Event);

      await postTo('/stripe/webhooks/eu');
      expect(spiedPaymentService.processStripeEventMultipleCaptured).toHaveBeenCalledTimes(1);

      arrange([credentialSet('eu', 'acct_1Platform', 'platform', ['acct_1Connected'], 'whsec_eu', false)]);
      await postTo('/stripe/webhooks/eu');
      expect(spiedPaymentService.processStripeEventMultipleCaptured).toHaveBeenCalledTimes(1);
    });

    test('a standalone set: an event naming another account is discarded', async () => {
      arrange();
      mockConstructEvent().mockReturnValue(eventOf('acct_1Connected'));

      const response = await postTo('/stripe/webhooks/mx');

      expect(response.statusCode).toEqual(200);
      expect(spiedPaymentService.processStripeEvent).not.toHaveBeenCalled();
      expect(Logger.log.warn).toHaveBeenCalledWith(
        expect.stringContaining('[STRIPE_ACCOUNT_IGNORED]'),
        expect.objectContaining({ account: 'acct_1Connected' }),
      );
    });

    test('a rotated secret: the next delivery is verified with the new one, and one signed with the old is refused', async () => {
      arrange([credentialSet('eu', 'acct_1Platform', 'platform', [], 'whsec_new')]);
      loadConfiguration.mockResolvedValueOnce(
        snapshotOf([credentialSet('eu', 'acct_1Platform', 'platform', [], 'whsec_old')]),
      );
      // Stands in for Stripe's check: a delivery verifies only under the secret it was signed with.
      const constructEvent = mockConstructEvent().mockImplementation((_body, signature, secret) => {
        if (signature === `signed-with-${secret}`) return eventOf();
        throw Object.assign(new Error('No signatures found'), { type: 'StripeSignatureVerificationError' });
      });

      const beforeRotation = await postTo('/stripe/webhooks/eu', 'signed-with-whsec_old');
      const afterRotation = await postTo('/stripe/webhooks/eu', 'signed-with-whsec_new');
      const oldSignature = await postTo('/stripe/webhooks/eu', 'signed-with-whsec_old');

      expect(constructEvent.mock.calls.map(([, , secret]) => secret)).toEqual(['whsec_old', 'whsec_new', 'whsec_new']);
      // Verified (then processed) under the secret in force; refused (400) under the replaced one.
      expect(beforeRotation.statusCode).toEqual(200);
      expect(afterRotation.statusCode).toEqual(200);
      expect(oldSignature.statusCode).toEqual(400);
    });

    test('a set is used while routing is refused: events about existing payments are verified, checked and processed', async () => {
      arrange([EU, MX], 'routing-unverified');
      const event = eventOf('acct_1Connected');
      const constructEvent = mockConstructEvent().mockReturnValue(event);

      const response = await postTo('/stripe/webhooks/eu');

      expect(constructEvent).toHaveBeenCalledWith(undefined, SIGNATURE, 'whsec_eu');
      expect(response.statusCode).toEqual(200);
      expect(spiedPaymentService.processStripeEvent).toHaveBeenCalledWith(event, {
        set: EU,
        account: 'acct_1Connected',
        stripeAccount: 'acct_1Connected',
      });
    });
  });

  describe('GET /payment', () => {
    test('should call /payment and return valid information', async () => {
      //Given
      jest.spyOn(spiedPaymentService, 'createPaymentIntent').mockResolvedValue(mockRoute__payments_succeed);

      //When
      const responseGetConfig = await fastifyApp.inject({
        method: 'GET',
        url: `/payments`,
        headers: {
          'x-session-id': sessionId,
          'content-type': 'application/json',
        },
      });

      //Then
      expect(responseGetConfig.statusCode).toEqual(200);
      expect(responseGetConfig.json()).toEqual(mockRoute__payments_succeed);
      expect(spiedPaymentService.createPaymentIntent).toHaveBeenCalled();
    });
  });

  describe('POST /payments', () => {
    // SB3-312: options a storefront may not set are removed by the service, with a warning that names them. The route
    // must neither refuse the request nor drop them silently before the service can see and log them.
    test('should accept a body with card.capture_method and setup_future_usage and pass it to the service unchanged', async () => {
      //Given
      jest.spyOn(spiedPaymentService, 'createPaymentIntent').mockResolvedValue(mockRoute__payments_succeed);
      const body = {
        paymentMethodOptions: { card: { capture_method: 'manual', setup_future_usage: 'off_session' } },
      };

      //When
      const response = await fastifyApp.inject({
        method: 'POST',
        url: `/payments`,
        headers: {
          'x-session-id': sessionId,
          'content-type': 'application/json',
        },
        payload: body,
      });

      //Then
      expect(response.statusCode).toEqual(200);
      expect(spiedPaymentService.createPaymentIntent).toHaveBeenCalledWith(body);
    });

    // AC-2 (never reject): a method name with a line break escapes the schema's pattern, so its value is not
    // checked here. The route must still answer 200 and leave the value to the service, which removes it.
    test('should accept a method name with a line break whose value is not an object (200)', async () => {
      //Given
      jest.spyOn(spiedPaymentService, 'createPaymentIntent').mockResolvedValue(mockRoute__payments_succeed);
      const payload = '{"paymentMethodOptions":{"a\\nb":null}}';

      //When
      const response = await fastifyApp.inject({
        method: 'POST',
        url: `/payments`,
        headers: {
          'x-session-id': sessionId,
          'content-type': 'application/json',
        },
        payload,
      });

      //Then
      expect(response.statusCode).toEqual(200);
      expect(spiedPaymentService.createPaymentIntent).toHaveBeenCalledWith({ paymentMethodOptions: { 'a\nb': null } });
    });
  });

  describe('POST /confirmPayments/:id', () => {
    test('should return 200/approved when the confirmation resolves APPROVED', async () => {
      //Given
      jest
        .spyOn(spiedPaymentService, 'updatePaymentIntentStripeSuccessful')
        .mockResolvedValue(PaymentModificationStatus.APPROVED);

      //When
      const responseGetConfig = await fastifyApp.inject({
        method: 'POST',
        url: `/confirmPayments/id`,
        headers: {
          'x-session-id': sessionId,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ paymentIntent: 'paymentId' }),
      });

      //Then
      expect(responseGetConfig.statusCode).toEqual(200);
      expect(responseGetConfig.body).toEqual(JSON.stringify({ outcome: 'approved' }));
      expect(spiedPaymentService.updatePaymentIntentStripeSuccessful).toHaveBeenCalled();
    });

    test('should return 202/pending when the confirmation resolves PENDING (async settlement)', async () => {
      //Given
      jest
        .spyOn(spiedPaymentService, 'updatePaymentIntentStripeSuccessful')
        .mockResolvedValue(PaymentModificationStatus.PENDING);

      //When
      const responseGetConfig = await fastifyApp.inject({
        method: 'POST',
        url: `/confirmPayments/id`,
        headers: {
          'x-session-id': sessionId,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ paymentIntent: 'paymentId' }),
      });

      //Then
      expect(responseGetConfig.statusCode).toEqual(202);
      expect(responseGetConfig.body).toEqual(JSON.stringify({ outcome: 'pending' }));
      expect(spiedPaymentService.updatePaymentIntentStripeSuccessful).toHaveBeenCalled();
    });

    test('should return 400/rejected without leaking the raw error when the confirmation throws', async () => {
      //Given
      jest.spyOn(spiedPaymentService, 'updatePaymentIntentStripeSuccessful').mockImplementation(() => {
        throw new Error('sensitive stripe detail');
      });

      //When
      const responseGetConfig = await fastifyApp.inject({
        method: 'POST',
        url: `/confirmPayments/id`,
        headers: {
          'x-session-id': sessionId,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ paymentIntent: 'paymentId' }),
      });

      //Then
      expect(responseGetConfig.statusCode).toEqual(400);
      expect(responseGetConfig.body).toEqual(JSON.stringify({ outcome: 'rejected' }));
      expect(responseGetConfig.body).not.toContain('sensitive stripe detail');
      expect(spiedPaymentService.updatePaymentIntentStripeSuccessful).toHaveBeenCalled();

      // The raw error object must not reach the log — only a safe message field (defense-in-depth
      // parity with the webhook catch). A revert to logging `{ error }` must fail this assertion.
      expect(Logger.log.error).toHaveBeenCalledWith(
        'confirmPayments rejected the confirmation.',
        expect.objectContaining({ errorMessage: 'sensitive stripe detail' }),
      );
      const confirmLogArgs = (Logger.log.error as jest.Mock).mock.calls.find(
        (args) => args[0] === 'confirmPayments rejected the confirmation.',
      );
      expect(confirmLogArgs?.[1]).not.toHaveProperty('error');
    });
  });

  describe('GET /config-element', () => {
    test('should call /config-element', async () => {
      //Given
      jest.spyOn(spiedPaymentService, 'initializeCartPayment').mockResolvedValue(mockRoute__get_config_element_succeed);

      //When
      const responseGetConfig = await fastifyApp.inject({
        method: 'GET',
        url: `/config-element/paymentElement`,
        headers: {
          'x-session-id': sessionId,
          'content-type': 'application/json',
        },
      });

      //Then
      expect(responseGetConfig.statusCode).toEqual(200);
      expect(responseGetConfig.json()).toEqual(mockRoute__get_config_element_succeed);
      expect(spiedPaymentService.initializeCartPayment).toHaveBeenCalled();
    });
  });

  describe('GET /applePayConfig', () => {
    test('should call /applePayConfig', async () => {
      //Given
      jest.spyOn(spiedPaymentService, 'applePayConfig').mockReturnValue(mockRoute__well_know__succeed);

      //When
      const responseGetConfig = await fastifyApp.inject({
        method: 'GET',
        url: `/applePayConfig`,
      });

      //Then
      expect(responseGetConfig.statusCode).toEqual(200);
      expect(responseGetConfig.body).toEqual(mockRoute__well_know__succeed);
      expect(spiedPaymentService.applePayConfig).toHaveBeenCalled();
    });
  });

  // describe('GET /customer/session', () => {
  //   test('should call /customer/session and return valid information', async () => {
  //     //Given
  //     jest.spyOn(spiedCustomerService, 'getCustomerSession').mockResolvedValue(mockRoute__customer_session_succeed);

  //     //When
  //     const responseGetConfig = await fastifyApp.inject({
  //       method: 'GET',
  //       url: `/customer/session?customerId=customerId`,
  //       headers: {
  //         'x-session-id': sessionId,
  //         'content-type': 'application/json',
  //       },
  //     });

  //     //Then
  //     expect(responseGetConfig.statusCode).toEqual(200);
  //     expect(responseGetConfig.json()).toEqual(mockRoute__customer_session_succeed);
  //     expect(spiedCustomerService.getCustomerSession).toHaveBeenCalled();
  //   });

  //   test('should call /customer/session and return undefined', async () => {
  //     //Given
  //     jest.spyOn(spiedCustomerService, 'getCustomerSession').mockResolvedValue(undefined);

  //     //When
  //     const responseGetConfig = await fastifyApp.inject({
  //       method: 'GET',
  //       url: `/customer/session`,
  //       headers: {
  //         'x-session-id': sessionId,
  //         'content-type': 'application/json',
  //       },
  //     });

  //     //Then
  //     expect(responseGetConfig.statusCode).toEqual(204);
  //     expect(spiedCustomerService.getCustomerSession).toHaveBeenCalled();
  //   });
  // });
});
