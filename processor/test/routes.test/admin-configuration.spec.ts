import Fastify, { FastifyInstance, RouteOptions } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { inspect } from 'util';
import {
  AuthorityAuthorizationHook,
  Oauth2Authentication,
  Oauth2AuthenticationHook,
} from '@commercetools/connect-payments-sdk';
import { requestContextPlugin, updateRequestContext } from '../../src/libs/fastify/context/context';
import { errorHandler } from '../../src/libs/fastify/error-handler';
import { getConfig } from '../../src/config/config';
import { adminConfigurationRoutes } from '../../src/routes/admin-configuration.route';
import * as Admin from '../../src/services/credentials/configuration-admin';
import * as Logger from '../../src/libs/logger/index';

jest.mock('../../src/services/credentials/configuration-admin');
jest.mock('../../src/libs/logger/index');

// The real hooks, through the real plugins, are covered by test/server/admin-configuration.wiring.spec.ts.
const authenticated = (scope: string) =>
  ({
    authenticate: () => async () => {
      updateRequestContext({ authentication: new Oauth2Authentication('token', { scope, clientId: 'admin-client' }) });
    },
  }) as unknown as Oauth2AuthenticationHook;
const allowAll = { authorize: () => async () => undefined } as unknown as AuthorityAuthorizationHook;

const SK = ['sk', 'test', 'q'.repeat(60)].join('_');
const WHSEC = ['whsec', 'r'.repeat(32)].join('_');
const PK = ['pk', 'test', 's'.repeat(60)].join('_');

const set = {
  ref: 'eu',
  version: 2,
  account: 'acct_1Platform',
  mode: 'platform',
  connectedAccounts: ['acct_1A'],
  publishableKey: PK,
  secretKeyLast4: 'qqqq',
  webhookSigningSecretLast4: 'rrrr',
  webhookEndpointId: 'we_1',
  capabilities: { multiOperations: false },
};

describe('admin configuration routes', () => {
  const app: FastifyInstance = Fastify({ logger: false });
  const schemas: unknown[] = [];

  beforeAll(async () => {
    app.addHook('onRoute', (route: RouteOptions) => {
      // The HEAD route fastify derives from a GET shares its schema: counted once.
      if (route.url.startsWith('/admin/') && route.method !== 'HEAD') schemas.push(route.schema);
    });
    app.setErrorHandler(errorHandler);
    await app.register(requestContextPlugin);
    await app.register(adminConfigurationRoutes, {
      oauth2AuthHook: authenticated(`manage_project:${getConfig().projectKey}`),
      authorizationHook: allowAll,
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jest.resetAllMocks();
  });

  const loggedAndAnswered = (response: { body: string }) =>
    [
      response.body,
      inspect(
        [Logger.log.error, Logger.log.warn, Logger.log.info, Logger.log.debug].flatMap(
          (fn) => (fn as jest.Mock).mock.calls,
        ),
        { depth: null },
      ),
    ].join('\n');

  test('GET /admin/configuration answers the view', async () => {
    jest.mocked(Admin.readConfigurationView).mockResolvedValue({
      documents: [{ key: 'set-eu', version: 2, verified: true }],
      sets: [set],
      routing: { stores: {} },
      rules: null,
      inForce: { refuseAll: null, defaultAccountForUnmappedStores: false, refusedStores: [] },
    });
    const response = await app.inject({ method: 'GET', url: '/admin/configuration' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ sets: [set], routing: { stores: {} }, rules: null });
  });

  test('PUT /admin/configuration/sets/:ref passes the ref, the body and the caller', async () => {
    jest.mocked(Admin.loadCredentialSet).mockResolvedValue({
      preview: false,
      set,
      webhookEndpoint: { id: 'we_1', status: 'created' },
      added: 1,
    });
    const body = {
      account: 'acct_1Platform',
      mode: 'platform',
      publishableKey: PK,
      secretKey: SK,
      connectedAccounts: ['acct_1A'],
    };
    const response = await app.inject({ method: 'PUT', url: '/admin/configuration/sets/eu', payload: body });
    expect(response.statusCode).toBe(200);
    expect(Admin.loadCredentialSet).toHaveBeenCalledWith('eu', body, 'admin-client');
    expect(response.json()).toEqual({
      preview: false,
      set,
      webhookEndpoint: { id: 'we_1', status: 'created' },
      added: 1,
    });
  });

  test('PUT /admin/configuration/sets/:ref/secret-key passes the new key', async () => {
    jest.mocked(Admin.rotateSecretKey).mockResolvedValue({ set, webhookEndpoint: { id: 'we_1', status: 'checked' } });
    const response = await app.inject({
      method: 'PUT',
      url: '/admin/configuration/sets/eu/secret-key',
      payload: { secretKey: SK },
    });
    expect(response.statusCode).toBe(200);
    expect(Admin.rotateSecretKey).toHaveBeenCalledWith('eu', { secretKey: SK }, 'admin-client');
  });

  test('PUT /admin/configuration/sets/:ref/webhook-signing-secret passes the new secret', async () => {
    jest.mocked(Admin.rotateWebhookSigningSecret).mockResolvedValue({ set });
    const response = await app.inject({
      method: 'PUT',
      url: '/admin/configuration/sets/eu/webhook-signing-secret',
      payload: { webhookSigningSecret: WHSEC },
    });
    expect(response.statusCode).toBe(200);
    expect(Admin.rotateWebhookSigningSecret).toHaveBeenCalledWith(
      'eu',
      { webhookSigningSecret: WHSEC },
      'admin-client',
    );
  });

  test('POST /admin/configuration/apply passes the mapping', async () => {
    const changes = {
      sets: [],
      routing: {
        added: ['store-de'],
        changed: [],
        unchanged: 0,
        defaultAccountForUnmappedStores: { before: null, after: null },
      },
      rules: { stores: { added: [], changed: [] }, countries: { added: [], changed: [] } },
      documentsCreated: [],
    };
    jest.mocked(Admin.applyConfiguration).mockResolvedValue({ preview: true, changes });
    const body = {
      stores: { 'store-de': { set: 'eu', account: 'acct_1A' } },
      rules: { countries: { DE: { captureMethod: 'manual' } } },
      preview: true,
    };
    const response = await app.inject({ method: 'POST', url: '/admin/configuration/apply', payload: body });
    expect(response.statusCode).toBe(200);
    expect(Admin.applyConfiguration).toHaveBeenCalledWith(body, 'admin-client');
    expect(response.json()).toEqual({ preview: true, changes });
  });

  test.each([['unknown'], [true], [false]] as const)(
    'the option before the write is answered as the service gives it (%p), never coerced',
    async (before) => {
      const changes = {
        sets: [],
        routing: { added: [], changed: [], unchanged: 0, defaultAccountForUnmappedStores: { before, after: null } },
        rules: { stores: { added: [], changed: [] }, countries: { added: [], changed: [] } },
        documentsCreated: [],
        storesLosingRouting: [],
      };
      jest.mocked(Admin.applyConfiguration).mockResolvedValue({ preview: true, changes });
      const response = await app.inject({
        method: 'POST',
        url: '/admin/configuration/apply',
        payload: { replaceUnverified: true, preview: true },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().changes.routing.defaultAccountForUnmappedStores).toEqual({ before, after: null });
    },
  );

  test('a rules replacement answers the rules it drops: the response schema keeps rulesLost', async () => {
    const changes = {
      sets: [],
      routing: { added: [], changed: [], unchanged: 0, defaultAccountForUnmappedStores: { before: true, after: true } },
      rules: { stores: { added: [], changed: [] }, countries: { added: ['MX'], changed: [] } },
      documentsCreated: [],
      rulesLost: { stores: ['store-mx'], countries: ['US'] },
    };
    jest.mocked(Admin.applyConfiguration).mockResolvedValue({ preview: true, changes });
    const response = await app.inject({
      method: 'POST',
      url: '/admin/configuration/apply',
      payload: { rules: { countries: { MX: { captureMethod: 'manual' } } }, replaceUnverified: true, preview: true },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().changes.rulesLost).toEqual({ stores: ['store-mx'], countries: ['US'] });
  });

  test('no admin schema uses the enum keyword, whose validation error echoes the submitted value', () => {
    expect(schemas.length).toBe(5);
    const keys = (value: unknown): string[] =>
      value && typeof value === 'object' ? Object.entries(value).flatMap(([k, v]) => [k, ...keys(v)]) : [];
    expect(schemas.flatMap(keys)).not.toContain('enum');
  });

  test.each([
    [
      'a set load with a wrong-typed secret key',
      '/admin/configuration/sets/eu',
      { account: 'acct_1A', mode: 'platform', publishableKey: PK, secretKey: { value: SK }, webhook: WHSEC },
    ],
    [
      'a set load with no secret key',
      '/admin/configuration/sets/eu',
      { account: 'acct_1A', mode: 'platform', publishableKey: PK, other: SK },
    ],
    [
      'a secret-key rotation with a wrong-typed key',
      '/admin/configuration/sets/eu/secret-key',
      { secretKey: { value: SK } },
    ],
    ['a secret-key rotation with no key', '/admin/configuration/sets/eu/secret-key', { other: SK }],
    [
      'a signing-secret rotation with a wrong-typed secret',
      '/admin/configuration/sets/eu/webhook-signing-secret',
      { webhookSigningSecret: { value: WHSEC } },
    ],
    [
      'a signing-secret rotation with no secret',
      '/admin/configuration/sets/eu/webhook-signing-secret',
      { other: WHSEC },
    ],
  ])('%s is a 400 that never shows the value', async (_, url, payload) => {
    const response = await app.inject({ method: 'PUT', url, payload });
    expect(response.statusCode).toBe(400);
    const output = loggedAndAnswered(response);
    expect(output).not.toContain(SK);
    expect(output).not.toContain(WHSEC);
  });

  test('an apply with a wrong-typed field is a 400 that never shows the value', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/admin/configuration/apply',
      payload: { stores: { 'store-de': { set: 'eu', account: { secret: SK } } } },
    });
    expect(response.statusCode).toBe(400);
    expect(loggedAndAnswered(response)).not.toContain(SK);
  });

  test('a field the service returns that the response schema does not declare is not sent', async () => {
    jest.mocked(Admin.rotateWebhookSigningSecret).mockResolvedValue({ set: { ...set, secretKey: SK } } as never);
    const response = await app.inject({
      method: 'PUT',
      url: '/admin/configuration/sets/eu/webhook-signing-secret',
      payload: { webhookSigningSecret: WHSEC },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain(SK);
  });
});
