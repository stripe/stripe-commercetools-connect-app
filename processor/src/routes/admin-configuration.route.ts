import { AuthorityAuthorizationHook, Oauth2AuthenticationHook } from '@commercetools/connect-payments-sdk';
import { FastifyInstance, FastifyPluginOptions } from 'fastify';
import { Static, TSchema, Type } from '@sinclair/typebox';
import { callerClientId, requireThisProject } from './project-scope';
import {
  applyConfiguration,
  ApplyBody,
  loadCredentialSet,
  readConfigurationView,
  rotateSecretKey,
  rotateWebhookSigningSecret,
  SetBody,
} from '../services/credentials/configuration-admin';

/*
 * The admin endpoint of the multi-account configuration (ADR-029): the only writer of the credential sets,
 * routing and rules. Registered only with multi-account mode on (stripe-payment.plugin.ts).
 */

type AdminConfigurationRoutesOptions = {
  oauth2AuthHook: Oauth2AuthenticationHook;
  authorizationHook: AuthorityAuthorizationHook;
};

/**
 * The SDK compares scopes without their project (manage_project:other-project counts as manage_project), so the
 * project is checked too, always: this endpoint decides which Stripe account receives every store's money (ADR-029).
 */
const requireManageThisProject = requireThisProject(['manage_project']);

const callerOf = callerClientId;

// No `enum` anywhere in these schemas: the shared error handler copies an enum field's submitted value into the
// response and the log (error-handler.ts), and these bodies carry secrets. Formats are checked by the service.
const Nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
const Strings = Type.Array(Type.String());

const RefParams = Type.Object({ ref: Type.String() });
type RefParamsDTO = Static<typeof RefParams>;

const SetBodySchema = Type.Object({
  account: Type.String(),
  mode: Type.String(),
  publishableKey: Type.String(),
  secretKey: Type.String(),
  connectedAccounts: Type.Optional(Strings),
  capabilities: Type.Optional(Type.Object({ multiOperations: Type.Optional(Type.Boolean()) })),
  replaceUnverified: Type.Optional(Type.Boolean()),
  preview: Type.Optional(Type.Boolean()),
});
const SecretKeyBody = Type.Object({ secretKey: Type.String() });
const SigningSecretBody = Type.Object({ webhookSigningSecret: Type.String() });
const ApplyBodySchema = Type.Object({
  stores: Type.Optional(Type.Record(Type.String(), Type.Object({ set: Type.String(), account: Type.String() }))),
  rules: Type.Optional(
    Type.Object({
      stores: Type.Optional(Type.Record(Type.String(), Type.Record(Type.String(), Type.Unknown()))),
      countries: Type.Optional(Type.Record(Type.String(), Type.Record(Type.String(), Type.Unknown()))),
    }),
  ),
  defaultAccountForUnmappedStores: Type.Optional(Type.Boolean()),
  preview: Type.Optional(Type.Boolean()),
  replaceUnverified: Type.Optional(Type.Boolean()),
});

// Responses: every field declared, so nothing the service returns beyond them is ever serialized.
const SetViewSchema = Type.Object({
  ref: Type.String(),
  version: Type.Number(),
  account: Type.String(),
  mode: Type.String(),
  connectedAccounts: Strings,
  publishableKey: Type.String(),
  secretKeyLast4: Nullable(Type.String()),
  webhookSigningSecretLast4: Nullable(Type.String()),
  webhookEndpointId: Nullable(Type.String()),
  capabilities: Type.Object({ multiOperations: Type.Boolean() }),
});
const ReplacementFields = {
  removedFromList: Type.Optional(Type.Number()),
  storesRoutedToRemoved: Type.Optional(Strings),
  lastValid: Type.Optional(Type.String()),
};
const ConfigurationViewSchema = Type.Object({
  documents: Type.Array(
    Type.Object({
      key: Type.String(),
      version: Type.Number(),
      verified: Type.Boolean(),
      reason: Type.Optional(Type.String()),
    }),
  ),
  sets: Type.Array(SetViewSchema),
  routing: Type.Unknown(),
  rules: Type.Unknown(),
  inForce: Type.Object({
    refuseAll: Nullable(Type.String()),
    defaultAccountForUnmappedStores: Type.Boolean(),
    refusedStores: Type.Array(Type.Object({ store: Type.String(), reason: Type.String() })),
  }),
});
const SetLoadResultSchema = Type.Object({
  preview: Type.Boolean(),
  set: Type.Optional(SetViewSchema),
  webhookEndpoint: Type.Optional(Type.Object({ id: Nullable(Type.String()), status: Type.String() })),
  added: Type.Optional(Type.Number()),
  changes: Type.Optional(
    Type.Object({
      ref: Type.String(),
      operation: Type.String(),
      added: Type.Number(),
      webhookEndpoint: Type.String(),
      ...ReplacementFields,
    }),
  ),
  ...ReplacementFields,
});
const RotationResultSchema = Type.Object({
  set: SetViewSchema,
  webhookEndpoint: Type.Optional(Type.Object({ id: Nullable(Type.String()), status: Type.String() })),
});
const KeyChanges = Type.Object({ added: Strings, changed: Strings });
const ApplyResultSchema = Type.Object({
  preview: Type.Boolean(),
  changes: Type.Object({
    sets: Type.Array(Type.Object({ ref: Type.String(), added: Type.Number() })),
    routing: Type.Object({
      added: Strings,
      changed: Strings,
      unchanged: Type.Number(),
      defaultAccountForUnmappedStores: Type.Object({
        // 'unknown' when an unverified routing is replaced and this instance holds no valid one to read it from
        before: Type.Union([Type.Boolean(), Type.Null(), Type.Literal('unknown')]),
        after: Nullable(Type.Boolean()),
      }),
    }),
    rules: Type.Object({ stores: KeyChanges, countries: KeyChanges }),
    documentsCreated: Strings,
    storesLosingRouting: Type.Optional(Strings),
    // A replaced rules document's dropped rules: the preview must show them, or the guard reaches no operator.
    rulesLost: Type.Optional(Type.Object({ stores: Strings, countries: Strings })),
  }),
  written: Type.Optional(Type.Array(Type.Object({ key: Type.String(), version: Type.Number() }))),
});

export const adminConfigurationRoutes = async (
  fastify: FastifyInstance,
  opts: FastifyPluginOptions & AdminConfigurationRoutesOptions,
) => {
  // onRequest, not preHandler: fastify validates the body before preHandler, so a caller with no authority would
  // otherwise have a body carrying a secret parsed and validated before being refused.
  const onRequest = [
    opts.oauth2AuthHook.authenticate(),
    opts.authorizationHook.authorize('manage_project'),
    requireManageThisProject,
  ];

  fastify.get(
    '/admin/configuration',
    { onRequest, schema: { response: { 200: ConfigurationViewSchema } } },
    async (_, reply) => reply.status(200).send(await readConfigurationView()),
  );

  fastify.put<{ Params: RefParamsDTO; Body: SetBody }>(
    '/admin/configuration/sets/:ref',
    { onRequest, schema: { params: RefParams, body: SetBodySchema, response: { 200: SetLoadResultSchema } } },
    async (request, reply) =>
      reply.status(200).send(await loadCredentialSet(request.params.ref, request.body, callerOf())),
  );

  fastify.put<{ Params: RefParamsDTO; Body: Static<typeof SecretKeyBody> }>(
    '/admin/configuration/sets/:ref/secret-key',
    { onRequest, schema: { params: RefParams, body: SecretKeyBody, response: { 200: RotationResultSchema } } },
    async (request, reply) =>
      reply.status(200).send(await rotateSecretKey(request.params.ref, request.body, callerOf())),
  );

  fastify.put<{ Params: RefParamsDTO; Body: Static<typeof SigningSecretBody> }>(
    '/admin/configuration/sets/:ref/webhook-signing-secret',
    { onRequest, schema: { params: RefParams, body: SigningSecretBody, response: { 200: RotationResultSchema } } },
    async (request, reply) =>
      reply.status(200).send(await rotateWebhookSigningSecret(request.params.ref, request.body, callerOf())),
  );

  fastify.post<{ Body: ApplyBody }>(
    '/admin/configuration/apply',
    { onRequest, schema: { body: ApplyBodySchema, response: { 200: ApplyResultSchema } } },
    async (request, reply) => reply.status(200).send(await applyConfiguration(request.body, callerOf())),
  );
};
