/**
 * The cart-bound session guard, through the REAL plugins (ADR-028).
 *
 * Since connect-payments-sdk 1.5.0 the SDK session hook accepts a commercetools session that is not bound
 * to a cart. The connector rejects it itself, with a route-level preHandler that must run after the SDK hook
 * on every session route. The route specs inject a no-op in its place (they have no request context), so
 * this file is what proves the production wiring: the real plugins folder, loaded as server.ts loads it, the real
 * hook, the real error handler.
 * The route option types only force each route PLUGIN to receive the hook; a route inside it that lists the
 * SDK hook alone still type-checks. So the session routes are discovered here, not trusted to a list: every
 * route whose preHandler holds the SDK session hook must also hold the cart-bound hook after it, and must be
 * in the table below. The stubbed SDK hook always sets an authentication, so a request with NO
 * authentication is covered by test/libs/fastify/context/context.spec.ts, not here.
 * Several handlers catch every error and answer 400; asserting exactly 401 is what proves the guard ran first.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import autoLoad from '@fastify/autoload';
import Fastify, { FastifyInstance, RouteOptions } from 'fastify';
import { join } from 'path';
import {
  ErrorGeneral,
  SessionAuthentication,
  SessionHeaderAuthenticationHook,
  SessionPrincipal,
} from '@commercetools/connect-payments-sdk';
import {
  ACCEPTED_PAYMENT_INTERFACES_ENV,
  paymentInterfaceOfThisConnector,
  requestContextPlugin,
  updateRequestContext,
} from '../../src/libs/fastify/context/context';
import { errorHandler } from '../../src/libs/fastify/error-handler';
import { CartBoundSessionHook } from '../../src/libs/fastify/hooks/cart-bound-session.hook';
import {
  ACCEPTED_APPLICATION_KEYS_ENV,
  ACCEPTED_PROCESSOR_URLS_ENV,
} from '../../src/libs/fastify/hooks/session-audience';
import * as ApplicationKey from '../../src/services/commerce-tools/session-client';
import { StripePaymentService } from '../../src/services/stripe-payment.service';
import { StripeCustomerService } from '../../src/services/stripe-customer.service';
import { StripeSubscriptionService } from '../../src/services/stripe-subscription.service';
import { StripeShippingService } from '../../src/services/stripe-shipping.service';
import { log } from '../../src/libs/logger';

jest.mock('../../src/libs/logger/index');

// Each session route's handler method, on the prototype of the service that owns it
// (operation.plugin uses the instance built in app.ts; stripe-payment.plugin builds its own).
const handlers = {
  getCustomerSession: StripeCustomerService.prototype,
  createPaymentIntent: StripePaymentService.prototype,
  updatePaymentIntentStripeSuccessful: StripePaymentService.prototype,
  initializeCartPayment: StripePaymentService.prototype,
  config: StripePaymentService.prototype,
  createSetupIntent: StripeSubscriptionService.prototype,
  createSubscription: StripeSubscriptionService.prototype,
  createSubscriptionFromSetupIntent: StripeSubscriptionService.prototype,
  confirmSubscriptionPayment: StripeSubscriptionService.prototype,
  getShippingMethods: StripeShippingService.prototype,
  updateShippingRate: StripeShippingService.prototype,
  removeShippingRate: StripeShippingService.prototype,
};
type ServiceMethod = keyof typeof handlers;

type SessionRoute = { name: string; method: 'GET' | 'POST'; url: string; payload?: object; service: ServiceMethod };

// Bodies are valid on purpose: fastify validates them BEFORE preHandler, so an invalid one is a 400 that never
// reaches the guard.
const sessionRoutes: SessionRoute[] = [
  { name: 'GET /customer/session', method: 'GET', url: '/customer/session', service: 'getCustomerSession' },
  { name: 'GET /payments', method: 'GET', url: '/payments', service: 'createPaymentIntent' },
  { name: 'POST /payments', method: 'POST', url: '/payments', payload: {}, service: 'createPaymentIntent' },
  {
    name: 'POST /confirmPayments/:id',
    method: 'POST',
    url: '/confirmPayments/payment-ref-1',
    payload: { paymentIntent: 'pi_test' },
    service: 'updatePaymentIntentStripeSuccessful',
  },
  {
    name: 'GET /config-element/:payment',
    method: 'GET',
    url: '/config-element/payment',
    service: 'initializeCartPayment',
  },
  { name: 'POST /setupIntent', method: 'POST', url: '/setupIntent', service: 'createSetupIntent' },
  { name: 'POST /subscription', method: 'POST', url: '/subscription', service: 'createSubscription' },
  {
    name: 'POST /subscription/withSetupIntent',
    method: 'POST',
    url: '/subscription/withSetupIntent',
    payload: { setupIntentId: 'seti_test' },
    service: 'createSubscriptionFromSetupIntent',
  },
  {
    name: 'POST /subscription/confirm',
    method: 'POST',
    url: '/subscription/confirm',
    payload: { subscriptionId: 'sub_test', paymentReference: 'payment-ref-1' },
    service: 'confirmSubscriptionPayment',
  },
  {
    name: 'POST /shipping-methods',
    method: 'POST',
    url: '/shipping-methods',
    payload: { country: 'US' },
    service: 'getShippingMethods',
  },
  {
    name: 'POST /shipping-methods/update',
    method: 'POST',
    url: '/shipping-methods/update',
    payload: { id: 'rate-1' },
    service: 'updateShippingRate',
  },
  {
    name: 'GET /shipping-methods/remove',
    method: 'GET',
    url: '/shipping-methods/remove',
    service: 'removeShippingRate',
  },
  { name: 'GET /operations/config', method: 'GET', url: '/operations/config', service: 'config' },
];

const basePrincipal: SessionPrincipal = { allowedPaymentMethods: [], processorUrl: 'http://127.0.0.1' };

// The audience check reads these on every request; the shell running the tests (docker/ngrok stack) may set them.
const AUDIENCE_ENV = [
  'CONNECT_SERVICE_URL',
  ACCEPTED_PROCESSOR_URLS_ENV,
  ACCEPTED_APPLICATION_KEYS_ENV,
  ACCEPTED_PAYMENT_INTERFACES_ENV,
];
const savedAudienceEnv = Object.fromEntries(AUDIENCE_ENV.map((name) => [name, process.env[name]]));

describe('cart-bound session guard — real plugin wiring', () => {
  let app: FastifyInstance;
  let principal: SessionPrincipal = basePrincipal;
  const serviceSpies = {} as Record<ServiceMethod, ReturnType<typeof jest.spyOn>>;
  const sdkSessionHooks = new Set<unknown>();
  const cartBoundHooks = new Set<unknown>();
  const discoveredSessionRoutes = new Map<string, unknown[]>();

  beforeAll(async () => {
    AUDIENCE_ENV.forEach((name) => delete process.env[name]);
    // Stands in for the SDK session hook: puts the session into the request context, as the real one does.
    // Installed BEFORE the plugins register, because they call authenticate() when they define the routes.
    jest.spyOn(SessionHeaderAuthenticationHook.prototype, 'authenticate').mockImplementation(() => {
      const hook = async () => {
        updateRequestContext({ authentication: new SessionAuthentication('session-id', principal) });
      };
      sdkSessionHooks.add(hook);
      return hook;
    });
    // The real cart-bound hook, only recorded.
    const realCartBoundAuthenticate = CartBoundSessionHook.prototype.authenticate;
    jest.spyOn(CartBoundSessionHook.prototype, 'authenticate').mockImplementation(function (
      this: CartBoundSessionHook,
    ) {
      const hook = realCartBoundAuthenticate.call(this);
      cartBoundHooks.add(hook);
      return hook;
    });

    app = Fastify();
    app.addHook('onRoute', (route: RouteOptions) => {
      const preHandler = route.preHandler === undefined ? [] : [route.preHandler].flat();
      if (!preHandler.some((hook) => sdkSessionHooks.has(hook))) return;
      // HEAD routes fastify derives from a GET share its preHandler; the GET is what the table names.
      [route.method]
        .flat()
        .filter((m) => m !== 'HEAD')
        .forEach((m) => discoveredSessionRoutes.set(`${m} ${route.url}`, preHandler));
    });
    app.setErrorHandler(errorHandler);
    await app.register(requestContextPlugin);
    // The plugins folder, loaded as server.ts loads it: a session route in a new plugin file is discovered too.
    await app.register(autoLoad, { dir: join(__dirname, '../../src/server/plugins') });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    jest.restoreAllMocks();
    AUDIENCE_ENV.forEach((name) => {
      if (savedAudienceEnv[name] === undefined) delete process.env[name];
      else process.env[name] = savedAudienceEnv[name];
    });
  });

  beforeEach(() => {
    (Object.keys(handlers) as ServiceMethod[]).forEach((method) => {
      serviceSpies[method]?.mockRestore();
      // cast as needed: the prototypes have different method sets
      const owner = handlers[method] as unknown as Record<ServiceMethod, (...args: unknown[]) => Promise<unknown>>;
      serviceSpies[method] = jest.spyOn(owner, method).mockRejectedValue(new Error('handler reached'));
    });
  });

  test('the table lists exactly the routes that run the SDK session hook', () => {
    expect([...discoveredSessionRoutes.keys()].sort()).toEqual(sessionRoutes.map((r) => r.name).sort());
  });

  test('every route that runs the SDK session hook runs the cart-bound hook after it', () => {
    expect(discoveredSessionRoutes.size).toBe(13);
    discoveredSessionRoutes.forEach((preHandler, route) => {
      const sdkIndex = preHandler.findIndex((h) => sdkSessionHooks.has(h));
      const cartBoundIndex = preHandler.findIndex((h) => cartBoundHooks.has(h));
      expect({ route, cartBoundAfterSdk: cartBoundIndex > sdkIndex }).toEqual({ route, cartBoundAfterSdk: true });
    });
  });

  test.each(sessionRoutes)('$name rejects a session with no cart: exactly 401, handler never runs', async (route) => {
    principal = { ...basePrincipal, paymentId: 'payment-1' };
    const response = await app.inject({
      method: route.method,
      url: route.url,
      headers: { 'x-session-id': 'session-id' },
      payload: route.payload,
    });
    expect(response.statusCode).toBe(401);
    expect(response.json().message).toBe('Session is not active');
    expect(serviceSpies[route.service]).not.toHaveBeenCalled();
  });

  test.each(sessionRoutes)('$name lets a cart-bound session through to its handler', async (route) => {
    principal = { ...basePrincipal, cartId: 'cart-1' };
    const response = await app.inject({
      method: route.method,
      url: route.url,
      headers: { 'x-session-id': 'session-id' },
      payload: route.payload,
    });
    expect(response.statusCode).not.toBe(401);
    expect(serviceSpies[route.service]).toHaveBeenCalledTimes(1);
  });

  // ADR-033: the session audience check, three axes, before the handler (no PaymentIntent, no Payment on a 401).
  describe('session audience (ADR-033)', () => {
    const OWN_URL = 'http://127.0.0.1/';
    const FOREIGN_URL = 'https://adyen-processor.example.invalid';
    const MERCHANT_URL = 'https://payments.mitienda.com';
    const OUR_APP = 'stripe-composable-storefront';
    const OTHER_APP = 'checkout-app';
    const audienceWarns = () =>
      (log.warn as jest.Mock).mock.calls.filter(([message]) => String(message).includes('[SESSION_AUDIENCE_MISMATCH]'));
    const inject = (route: SessionRoute) =>
      app.inject({
        method: route.method,
        url: route.url,
        headers: { 'x-session-id': 'session-id' },
        payload: route.payload,
      });
    const PAYMENTS = sessionRoutes.find((route) => route.name === 'GET /payments') as SessionRoute;
    let readApplicationKey: ReturnType<typeof jest.spyOn>;

    beforeEach(() => {
      AUDIENCE_ENV.forEach((name) => delete process.env[name]);
      process.env.CONNECT_SERVICE_URL = OWN_URL;
      (log.warn as jest.Mock).mockClear();
      readApplicationKey?.mockRestore();
      readApplicationKey = jest.spyOn(ApplicationKey, 'getSessionApplicationKey').mockResolvedValue(undefined as never);
    });

    describe('processorUrl axis', () => {
      test.each(sessionRoutes)(
        '$name: a session issued for another processor is rejected with 401, handler never runs (SB3-289 PoC)',
        async (route) => {
          principal = { ...basePrincipal, cartId: 'cart-1', processorUrl: FOREIGN_URL, paymentInterface: 'adyen' };
          const response = await inject(route);
          expect(response.statusCode).toBe(401);
          expect(response.json().message).toBe('Session was not issued for this processor');
          expect(serviceSpies[route.service]).not.toHaveBeenCalled();
          expect(audienceWarns()).toHaveLength(1);
        },
      );

      test.each(sessionRoutes)(
        '$name: with the applicationKey axis off, a session with no processorUrl reaches the handler unread',
        async (route) => {
          principal = { allowedPaymentMethods: [], cartId: 'cart-1' } as unknown as SessionPrincipal;
          const response = await inject(route);
          expect(response.statusCode).not.toBe(401);
          expect(serviceSpies[route.service]).toHaveBeenCalledTimes(1);
          expect(audienceWarns()).toHaveLength(0);
          expect(readApplicationKey).not.toHaveBeenCalled();
        },
      );

      test.each(sessionRoutes)(
        '$name: a merchant domain listed in the allowlist reaches the handler',
        async (route) => {
          process.env[ACCEPTED_PROCESSOR_URLS_ENV] = `${MERCHANT_URL}/`;
          principal = { ...basePrincipal, cartId: 'cart-1', processorUrl: MERCHANT_URL };
          const response = await inject(route);
          expect(response.statusCode).not.toBe(401);
          expect(serviceSpies[route.service]).toHaveBeenCalledTimes(1);
          expect(audienceWarns()).toHaveLength(0);
        },
      );

      test('a session of this deployment reaches the handler', async () => {
        principal = { ...basePrincipal, cartId: 'cart-1', processorUrl: 'http://127.0.0.1' };
        const response = await inject(PAYMENTS);
        expect(response.statusCode).not.toBe(401);
        expect(serviceSpies.createPaymentIntent).toHaveBeenCalledTimes(1);
        expect(audienceWarns()).toHaveLength(0);
      });

      test('a merchant domain that is not allowlisted is rejected with 401', async () => {
        principal = { ...basePrincipal, cartId: 'cart-1', processorUrl: MERCHANT_URL };
        const response = await inject(PAYMENTS);
        expect(response.statusCode).toBe(401);
        expect(serviceSpies.createPaymentIntent).not.toHaveBeenCalled();
      });

      test('a session with no cart is still rejected as not active, before the audience check', async () => {
        principal = { ...basePrincipal, processorUrl: FOREIGN_URL };
        const response = await inject(PAYMENTS);
        expect(response.statusCode).toBe(401);
        expect(response.json().message).toBe('Session is not active');
        expect(audienceWarns()).toHaveLength(0);
      });
    });

    // AC-3: a session-supplied foreign paymentInterface never reaches a handler, so it is never written on a Payment.
    describe('paymentInterface axis', () => {
      // What payment creation would write (ct-payment-creation.service.ts), read inside the handler.
      const writtenBy = (route: SessionRoute) => {
        const written: string[] = [];
        serviceSpies[route.service].mockImplementation(async () => {
          written.push(paymentInterfaceOfThisConnector());
          throw new Error('handler reached');
        });
        return written;
      };

      test.each(sessionRoutes)(
        "$name: another connector's paymentInterface with no processorUrl is rejected with 401, handler never runs",
        async (route) => {
          principal = { allowedPaymentMethods: [], cartId: 'cart-1', paymentInterface: 'adyen' } as SessionPrincipal;
          const response = await inject(route);
          expect(response.statusCode).toBe(401);
          expect(response.json().message).toBe('Session was not issued for this processor');
          expect(serviceSpies[route.service]).not.toHaveBeenCalled();
          expect(audienceWarns()).toHaveLength(1);
        },
      );

      test.each(sessionRoutes)(
        '$name: a paymentInterface listed in the setting reaches the handler and is the one written',
        async (route) => {
          process.env[ACCEPTED_PAYMENT_INTERFACES_ENV] = 'stripe-eu';
          principal = {
            allowedPaymentMethods: [],
            cartId: 'cart-1',
            paymentInterface: 'stripe-eu',
          } as SessionPrincipal;
          const written = writtenBy(route);
          const response = await inject(route);
          expect(response.statusCode).not.toBe(401);
          expect(written).toEqual(['stripe-eu']);
          expect(audienceWarns()).toHaveLength(0);
        },
      );

      test.each([
        ["'stripe'", 'stripe'],
        ['no paymentInterface', undefined],
      ])('with the setting unset, a session with %s reaches the handler and writes stripe', async (_, value) => {
        principal = { allowedPaymentMethods: [], cartId: 'cart-1', paymentInterface: value } as SessionPrincipal;
        const written = writtenBy(PAYMENTS);
        const response = await inject(PAYMENTS);
        expect(response.statusCode).not.toBe(401);
        expect(written).toEqual(['stripe']);
        expect(audienceWarns()).toHaveLength(0);
      });
    });

    describe('applicationKey axis (STRIPE_ACCEPTED_APPLICATION_KEYS set)', () => {
      beforeEach(() => {
        process.env[ACCEPTED_APPLICATION_KEYS_ENV] = OUR_APP;
      });

      test.each(sessionRoutes)(
        "$name: another application's session with no processorUrl is rejected with 401, handler never runs (SB3-289 live repro)",
        async (route) => {
          principal = { allowedPaymentMethods: [], cartId: 'cart-1' } as unknown as SessionPrincipal;
          readApplicationKey.mockResolvedValue(OTHER_APP as never);
          const response = await inject(route);
          expect(response.statusCode).toBe(401);
          expect(response.json().message).toBe('Session was not issued for this processor');
          expect(serviceSpies[route.service]).not.toHaveBeenCalled();
          expect(readApplicationKey).toHaveBeenCalledWith('session-id');
          expect(audienceWarns()).toHaveLength(1);
        },
      );

      test.each(sessionRoutes)('$name: a session of our application reaches the handler', async (route) => {
        principal = { allowedPaymentMethods: [], cartId: 'cart-1' } as unknown as SessionPrincipal;
        readApplicationKey.mockResolvedValue(OUR_APP as never);
        const response = await inject(route);
        expect(response.statusCode).not.toBe(401);
        expect(serviceSpies[route.service]).toHaveBeenCalledTimes(1);
        expect(audienceWarns()).toHaveLength(0);
      });

      test("our application with another connector's paymentInterface is still rejected", async () => {
        principal = { allowedPaymentMethods: [], cartId: 'cart-1', paymentInterface: 'adyen' } as SessionPrincipal;
        readApplicationKey.mockResolvedValue(OUR_APP as never);
        const response = await inject(PAYMENTS);
        expect(response.statusCode).toBe(401);
        expect(serviceSpies.createPaymentIntent).not.toHaveBeenCalled();
      });

      test('our application with a foreign processorUrl is still rejected', async () => {
        principal = { ...basePrincipal, cartId: 'cart-1', processorUrl: FOREIGN_URL };
        readApplicationKey.mockResolvedValue(OUR_APP as never);
        const response = await inject(PAYMENTS);
        expect(response.statusCode).toBe(401);
        expect(serviceSpies.createPaymentIntent).not.toHaveBeenCalled();
      });

      test('an allowlisted merchant domain with our application reaches the handler', async () => {
        process.env[ACCEPTED_PROCESSOR_URLS_ENV] = MERCHANT_URL;
        principal = { ...basePrincipal, cartId: 'cart-1', processorUrl: MERCHANT_URL };
        readApplicationKey.mockResolvedValue(OUR_APP as never);
        const response = await inject(PAYMENTS);
        expect(response.statusCode).not.toBe(401);
        expect(serviceSpies.createPaymentIntent).toHaveBeenCalledTimes(1);
      });

      test('a session with neither an applicationKey nor a processorUrl is rejected', async () => {
        principal = { allowedPaymentMethods: [], cartId: 'cart-1' } as unknown as SessionPrincipal;
        readApplicationKey.mockResolvedValue(undefined as never);
        const response = await inject(PAYMENTS);
        expect(response.statusCode).toBe(401);
        expect(serviceSpies.createPaymentIntent).not.toHaveBeenCalled();
      });

      test('a failed session read fails closed: 500, handler never runs', async () => {
        principal = { allowedPaymentMethods: [], cartId: 'cart-1' } as unknown as SessionPrincipal;
        readApplicationKey.mockRejectedValue(new ErrorGeneral('Could not verify the commercetools session') as never);
        const response = await inject(PAYMENTS);
        expect(response.statusCode).toBe(500);
        expect(serviceSpies.createPaymentIntent).not.toHaveBeenCalled();
      });
    });
  });
});
