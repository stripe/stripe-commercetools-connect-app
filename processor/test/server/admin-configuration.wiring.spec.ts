/**
 * The admin configuration routes through the REAL plugins (ADR-029): registered only with multi-account
 * mode on, and every one of them authenticated with OAuth2, authorized with manage_project only, and checked for this
 * project's scope, all in onRequest, so a body carrying a secret is never parsed for a caller with no authority.
 * The admin routes are discovered with onRoute, not listed by hand. The SDK's OAuth2 hook is stubbed (it would call
 * commercetools to introspect the token); the SDK's authorize hook is the real one, only recorded.
 */
import { afterAll, afterEach, beforeAll, describe, expect, jest, test } from '@jest/globals';
import autoLoad from '@fastify/autoload';
import Fastify, { FastifyInstance, RouteOptions } from 'fastify';
import { join } from 'path';
import {
  AuthorityAuthorizationHook,
  ErrorAuthErrorResponse,
  Oauth2Authentication,
  Oauth2AuthenticationHook,
} from '@commercetools/connect-payments-sdk';
import { requestContextPlugin, updateRequestContext } from '../../src/libs/fastify/context/context';
import { errorHandler } from '../../src/libs/fastify/error-handler';
import * as Config from '../../src/config/config';
import * as Admin from '../../src/services/credentials/configuration-admin';
import { StripeHeaderAuthHook } from '../../src/libs/fastify/hooks/stripe-header-auth.hook';

jest.mock('../../src/libs/logger/index');

type Route = { method: string; url: string; onRequest: unknown[] };
type WebhookRoute = { method: string; url: string; preHandler: unknown[]; rawBody: unknown };

const routes = [
  { method: 'GET', url: '/admin/configuration', payload: undefined, operation: 'readConfigurationView' },
  {
    method: 'PUT',
    url: '/admin/configuration/sets/eu',
    payload: { account: 'acct_1A', mode: 'platform', publishableKey: 'pk_test_x', secretKey: 'sk_test_x' },
    operation: 'loadCredentialSet',
  },
  {
    method: 'PUT',
    url: '/admin/configuration/sets/eu/secret-key',
    payload: { secretKey: 'sk_test_x' },
    operation: 'rotateSecretKey',
  },
  {
    method: 'PUT',
    url: '/admin/configuration/sets/eu/webhook-signing-secret',
    payload: { webhookSigningSecret: 'whsec_x' },
    operation: 'rotateWebhookSigningSecret',
  },
  { method: 'POST', url: '/admin/configuration/apply', payload: {}, operation: 'applyConfiguration' },
] as const;

const build = async (multiAccountEnabled: boolean) => {
  const discovered: Route[] = [];
  const webhooks: WebhookRoute[] = [];
  const config = Config.getConfig();
  const getConfig = jest.spyOn(Config, 'getConfig').mockReturnValue({ ...config, multiAccountEnabled });
  const app = Fastify();
  app.addHook('onRoute', (route: RouteOptions) => {
    if (route.url.startsWith('/stripe/webhooks')) {
      const preHandler = route.preHandler === undefined ? [] : [route.preHandler].flat();
      const rawBody = (route.config as { rawBody?: unknown } | undefined)?.rawBody;
      webhooks.push({ method: String(route.method), url: route.url, preHandler, rawBody });
    }
    if (!route.url.startsWith('/admin')) return;
    const onRequest = route.onRequest === undefined ? [] : [route.onRequest].flat();
    [route.method]
      .flat()
      .filter((m) => m !== 'HEAD')
      .forEach((method) => discovered.push({ method, url: route.url, onRequest }));
  });
  app.setErrorHandler(errorHandler);
  await app.register(requestContextPlugin);
  await app.register(autoLoad, { dir: join(__dirname, '../../src/server/plugins') });
  await app.ready();
  getConfig.mockRestore();
  return { app, discovered, webhooks };
};

describe('webhook routes per credential set — real plugin wiring', () => {
  const headerHooks = new Set<unknown>();

  beforeAll(() => {
    const realAuthenticate = StripeHeaderAuthHook.prototype.authenticate;
    jest.spyOn(StripeHeaderAuthHook.prototype, 'authenticate').mockImplementation(function (
      this: StripeHeaderAuthHook,
    ) {
      const hook = realAuthenticate.apply(this);
      headerHooks.add(hook);
      return hook;
    });
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  test('switch off: only /stripe/webhooks exists; /stripe/webhooks/:ref is a 404', async () => {
    const { app, webhooks } = await build(false);
    try {
      expect(webhooks.map(({ url }) => url)).toEqual(['/stripe/webhooks']);
      const response = await app.inject({
        method: 'POST',
        url: '/stripe/webhooks/eu',
        headers: { 'stripe-signature': 's' },
      });
      expect(response.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  test('switch on: /stripe/webhooks/:ref exists behind the Stripe header hook, with the raw body', async () => {
    const { app, webhooks } = await build(true);
    try {
      expect(webhooks.map(({ url }) => url).sort()).toEqual(['/stripe/webhooks', '/stripe/webhooks/:ref']);
      for (const route of webhooks) {
        expect(route.method).toBe('POST');
        expect(route.rawBody).toBe(true);
        expect(route.preHandler).toHaveLength(1);
        expect(headerHooks.has(route.preHandler[0])).toBe(true);
      }
      // No Stripe-Signature header: refused before the handler reads anything.
      const response = await app.inject({ method: 'POST', url: '/stripe/webhooks/eu' });
      expect(response.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});

describe('admin configuration routes — real plugin wiring', () => {
  let scope = '';
  const oauthHooks = new Set<unknown>();
  const authorizeHooks = new Map<unknown, string[]>();

  beforeAll(() => {
    // Stands in for the SDK OAuth2 hook: no header is a 401, otherwise the token's scopes become the authentication.
    jest.spyOn(Oauth2AuthenticationHook.prototype, 'authenticate').mockImplementation(() => {
      const hook = async (request: { headers: Record<string, unknown> }) => {
        if (!request.headers.authorization) throw new ErrorAuthErrorResponse('invalid_token', { skipLog: true });
        updateRequestContext({
          authentication: new Oauth2Authentication('token', { scope, clientId: 'admin-client' }),
        });
      };
      oauthHooks.add(hook);
      return hook;
    });
    const realAuthorize = AuthorityAuthorizationHook.prototype.authorize;
    jest.spyOn(AuthorityAuthorizationHook.prototype, 'authorize').mockImplementation(function (
      this: AuthorityAuthorizationHook,
      ...authorities: string[]
    ) {
      const hook = realAuthorize.apply(this, authorities);
      authorizeHooks.set(hook, authorities);
      return hook;
    });
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  describe('switch off', () => {
    let app: FastifyInstance;
    let discovered: Route[];
    beforeAll(async () => ({ app, discovered } = await build(false)));
    afterAll(async () => app.close());

    test('no admin route exists: every admin path is a 404', async () => {
      expect(discovered).toEqual([]);
      for (const route of routes) {
        const response = await app.inject({
          method: route.method,
          url: route.url,
          payload: route.payload,
          headers: { authorization: 'Bearer t' },
        });
        expect({ url: route.url, status: response.statusCode }).toEqual({ url: route.url, status: 404 });
      }
    });
  });

  describe('switch on', () => {
    let app: FastifyInstance;
    let discovered: Route[];
    const project = Config.getConfig().projectKey;

    beforeAll(async () => ({ app, discovered } = await build(true)));
    afterAll(async () => app.close());
    afterEach(() => {
      Object.values(Admin).forEach((fn) => jest.isMockFunction(fn) && fn.mockRestore());
    });

    const spyOperations = () =>
      routes.map((route) =>
        jest.spyOn(Admin, route.operation).mockRejectedValue(new Error('handler reached') as never),
      );

    test('the five admin routes exist, and no DELETE', () => {
      expect(discovered.map(({ method, url }) => `${method} ${url}`).sort()).toEqual(
        routes.map(({ method, url }) => `${method} ${url.replace('/sets/eu', '/sets/:ref')}`).sort(),
      );
      expect(discovered.some(({ method }) => method === 'DELETE')).toBe(false);
    });

    test('every admin route runs OAuth2, then authorize(manage_project) alone, then the project check, in onRequest', () => {
      for (const route of discovered) {
        expect(route.onRequest).toHaveLength(3);
        expect(oauthHooks.has(route.onRequest[0])).toBe(true);
        expect(authorizeHooks.get(route.onRequest[1])).toEqual(['manage_project']);
      }
    });

    test.each([
      ['only manage_subscriptions', () => `manage_subscriptions:${project}`],
      ['manage_project of another project', () => 'manage_project:other-project'],
    ])('a token with %s is refused on every route; the handler never runs', async (_, scopeOf) => {
      scope = scopeOf();
      const operations = spyOperations();
      for (const route of routes) {
        const response = await app.inject({
          method: route.method,
          url: route.url,
          payload: route.payload,
          headers: { authorization: 'Bearer t' },
        });
        expect({ url: route.url, status: response.statusCode }).toEqual({ url: route.url, status: 401 });
      }
      operations.forEach((operation) => expect(operation).not.toHaveBeenCalled());
    });

    test("a token with this project's manage_project reaches every handler", async () => {
      scope = `manage_project:${project} view_orders:${project}`;
      const operations = spyOperations();
      for (const route of routes) {
        await app.inject({
          method: route.method,
          url: route.url,
          payload: route.payload,
          headers: { authorization: 'Bearer t' },
        });
      }
      operations.forEach((operation) => expect(operation).toHaveBeenCalledTimes(1));
    });

    test('an unauthenticated request with an invalid body is refused by authentication, never by validation', async () => {
      const response = await app.inject({
        method: 'PUT',
        url: '/admin/configuration/sets/eu',
        payload: { secretKey: { value: 'x' } },
      });
      expect(response.statusCode).toBe(401);
    });
  });
});
