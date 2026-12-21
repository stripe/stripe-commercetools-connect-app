import fastify, { FastifyInstance } from 'fastify';
import { describe, beforeAll, afterAll, afterEach, test, expect, jest } from '@jest/globals';
import {
  AuthorityAuthorizationHook,
  AuthorityAuthorizationManager,
  Oauth2Authentication,
  Oauth2AuthenticationHook,
  SessionHeaderAuthenticationHook,
} from '@commercetools/connect-payments-sdk';
import { subscriptionRoutes } from '../../src/routes/stripe-subscription.route';
import { StripeSubscriptionService } from '../../src/services/stripe-subscription.service';
import { CartBoundSessionHook } from '../../src/libs/fastify/hooks/cart-bound-session.hook';
import { errorHandler } from '../../src/libs/fastify/error-handler';
import * as Config from '../../src/config/config';
import * as Context from '../../src/libs/fastify/context/context';

/**
 * SB3-249 / KI-064 regression. Listing a customer's subscriptions takes the authority changing them does,
 * manage_project or manage_subscriptions, in both modes. The SDK's own authorization hook and manager
 * (connect-payments-sdk 1.5.0) decide here; only authentication is stubbed, as a token the SDK already accepted for
 * this project. Before the fix, single-account mode served a view-only token another customer's subscriptions.
 */
describe('GET /subscription-api/:customerId requires the subscription authority (SB3-249, KI-064)', () => {
  const app: FastifyInstance = fastify({ logger: false });
  const OTHER_CUSTOMER = 'customer-not-bound-to-caller';
  const VIEW_ONLY = 'view_products:proj-1 view_orders:proj-1';
  let scope = '';

  const authn = () =>
    new Oauth2Authentication('token', { clientId: 'storefront-client', scope } as unknown as ConstructorParameters<
      typeof Oauth2Authentication
    >[1]);
  const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
  const authorizationHook = new AuthorityAuthorizationHook({
    authorizationManager: new AuthorityAuthorizationManager({ logger }),
    contextProvider: { getContextData: () => ({ authentication: authn() }) },
    logger,
  } as unknown as ConstructorParameters<typeof AuthorityAuthorizationHook>[0]);
  const pass = { authenticate: () => async () => {} };

  const getCustomerSubscriptions = jest.fn(async () => [
    { id: 'sub_other', default_payment_method: { card: { last4: '4242' } } },
  ]);

  let spies: { mockRestore: () => void }[] = [];
  const withToken = (multiAccountEnabled: boolean, tokenScope: string) => {
    scope = tokenScope;
    spies = [
      jest
        .spyOn(Config, 'getConfig')
        .mockReturnValue({ multiAccountEnabled, projectKey: 'proj-1' } as unknown as ReturnType<
          typeof Config.getConfig
        >),
      jest
        .spyOn(Context, 'getRequestContext')
        .mockImplementation(
          () => ({ authentication: authn() }) as unknown as ReturnType<typeof Context.getRequestContext>,
        ),
    ];
  };
  const list = () =>
    app.inject({
      method: 'GET',
      url: `/subscription-api/${OTHER_CUSTOMER}`,
      headers: { authorization: 'Bearer token' },
    });

  beforeAll(async () => {
    app.setErrorHandler(errorHandler);
    await app.register(subscriptionRoutes, {
      prefix: '/',
      authorizationHook,
      oauth2AuthHook: pass as unknown as Oauth2AuthenticationHook,
      sessionHeaderAuthHook: pass as unknown as SessionHeaderAuthenticationHook,
      cartBoundSessionHook: pass as unknown as CartBoundSessionHook,
      subscriptionService: { getCustomerSubscriptions } as unknown as StripeSubscriptionService,
    });
    await app.ready();
  });
  afterAll(async () => app.close());
  afterEach(() => {
    spies.forEach((spy) => spy.mockRestore());
    getCustomerSubscriptions.mockClear();
  });

  test.each([false, true])(
    'a view-only token is refused before the service runs (multi-account %p)',
    async (multiAccountEnabled) => {
      withToken(multiAccountEnabled, VIEW_ONLY);

      const response = await list();

      expect(response.statusCode).toEqual(401);
      expect(response.body).not.toContain('4242');
      expect(getCustomerSubscriptions).not.toHaveBeenCalled();
    },
  );

  test.each([
    [false, 'manage_subscriptions:proj-1'],
    [true, 'manage_subscriptions:proj-1'],
    [false, 'manage_project:proj-1'],
    [true, 'manage_project:proj-1'],
  ])('multi-account %p, %s is served', async (multiAccountEnabled, tokenScope) => {
    withToken(multiAccountEnabled, tokenScope);

    expect((await list()).statusCode).toEqual(200);
    expect(getCustomerSubscriptions).toHaveBeenCalledWith(OTHER_CUSTOMER, undefined);
  });

  // AC-3: no answer may echo the customer id or tell an unknown customer from one with no Stripe link.
  test('a refused GET does not echo the customer id', async () => {
    withToken(false, VIEW_ONLY);

    const response = await list();

    expect(response.statusCode).toEqual(401);
    expect(response.body).not.toContain(OTHER_CUSTOMER);
  });

  test('an authorized GET that fails answers one generic body, whatever the cause', async () => {
    const causes = [
      new Error(`No Stripe customer ID found for customer ${OTHER_CUSTOMER}`),
      new Error(`The Resource with ID '${OTHER_CUSTOMER}' was not found.`),
      new Error('Stripe API error: connection reset'),
    ];
    const bodies: unknown[] = [];
    for (const cause of causes) {
      withToken(false, 'manage_subscriptions:proj-1');
      getCustomerSubscriptions.mockRejectedValueOnce(cause);

      const response = await list();

      expect(response.statusCode).toEqual(400);
      expect(response.body).not.toContain(OTHER_CUSTOMER);
      bodies.push(response.json());
      spies.forEach((spy) => spy.mockRestore());
    }

    expect(bodies).toEqual(causes.map(() => ({ subscriptions: [], error: 'Failed to retrieve subscriptions' })));
  });

  test('the view-only token gets the same answer from GET as from the sibling DELETE', async () => {
    withToken(false, VIEW_ONLY);

    const listed = await list();
    const cancelled = await app.inject({
      method: 'DELETE',
      url: `/subscription-api/${OTHER_CUSTOMER}/sub_other`,
      headers: { authorization: 'Bearer token' },
    });

    expect(listed.statusCode).toEqual(cancelled.statusCode);
    expect(listed.json()).toEqual(cancelled.json());
  });
});
