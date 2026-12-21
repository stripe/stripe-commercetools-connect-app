import {
  Oauth2AuthenticationHook,
  SessionHeaderAuthenticationHook,
  AuthorityAuthorizationHook,
} from '@commercetools/connect-payments-sdk';
import { FastifyInstance, FastifyPluginOptions } from 'fastify';
import { Type } from '@sinclair/typebox';
import { StripeSubscriptionService } from '../services/stripe-subscription.service';
import { CartBoundSessionHook } from '../libs/fastify/hooks/cart-bound-session.hook';
import {
  ConfirmSubscriptionRequestSchema,
  ConfirmSubscriptionRequestSchemaDTO,
  SetupIntentResponseSchemaDTO,
  SubscriptionFromSetupIntentResponseSchemaDTO,
  SubscriptionResponseSchemaDTO,
  SubscriptionListResponseSchema,
  SubscriptionListResponseSchemaDTO,
  SubscriptionModifyResponseSchemaDTO,
  SubscriptionModifyResponseSchema,
  SubscriptionOutcome,
  SubscriptionUpdateRequestSchemaDTO,
  SubscriptionUpdateRequestSchema,
  SubscriptionPatchRequestSchemaDTO,
  SubscriptionPatchRequestSchema,
} from '../dtos/stripe-payment.dto';
import { PaymentModificationStatus } from '../dtos/operations/payment-intents.dto';
import { log } from '../libs/logger';
import { inMultiAccountMode, requireThisProject } from './project-scope';

/** The optional store whose account is looked at first (a hint only; the customer's other accounts are walked after). */
const StoreKeyQuery = Type.Object({ storeKey: Type.Optional(Type.String()) });
type StoreKeyQueryDTO = { storeKey?: string };

/**
 * The hint the service gets: an empty storeKey names no store and is no hint. Accepted rather than refused, so a
 * request that sends one is answered as it was before the parameter existed.
 */
const storeKeyHint = (query: StoreKeyQueryDTO): string | undefined => query.storeKey || undefined;

type SubscriptionRoutesOptions = {
  subscriptionService: StripeSubscriptionService;
  sessionHeaderAuthHook: SessionHeaderAuthenticationHook;
  // Required, no default: a session route registered without it would accept a cart-less session (ADR-028).
  cartBoundSessionHook: CartBoundSessionHook;
  oauth2AuthHook: Oauth2AuthenticationHook;
  authorizationHook: AuthorityAuthorizationHook;
};

export const subscriptionRoutes = async (
  fastify: FastifyInstance,
  opts: FastifyPluginOptions & SubscriptionRoutesOptions,
) => {
  // The SDK hook ignores the project in a scope; this checks it. Refused in multi-account mode, where these routes
  // reach every account of the customer; logged and served otherwise, so an upgrade changes nothing.
  const subscriptionsOfThisProject = requireThisProject(['manage_project', 'manage_subscriptions'], inMultiAccountMode);

  fastify.post<{ Reply: SetupIntentResponseSchemaDTO }>(
    '/setupIntent',
    {
      preHandler: [opts.sessionHeaderAuthHook.authenticate(), opts.cartBoundSessionHook.authenticate()],
    },
    async (_, reply) => {
      const res = await opts.subscriptionService.createSetupIntent();
      return reply.status(200).send(res);
    },
  );
  fastify.post<{ Reply: SubscriptionResponseSchemaDTO }>(
    '/subscription',
    {
      preHandler: [opts.sessionHeaderAuthHook.authenticate(), opts.cartBoundSessionHook.authenticate()],
    },
    async (_, reply) => {
      const res = await opts.subscriptionService.createSubscription();
      return reply.status(200).send(res);
    },
  );
  fastify.post<{ Reply: SubscriptionFromSetupIntentResponseSchemaDTO; Body: { setupIntentId: string } }>(
    '/subscription/withSetupIntent',
    {
      preHandler: [opts.sessionHeaderAuthHook.authenticate(), opts.cartBoundSessionHook.authenticate()],
      schema: {
        body: {
          type: 'object',
          properties: {
            setupIntentId: Type.String(),
          },
          required: ['setupIntentId'],
        },
      },
    },
    async (req, reply) => {
      const { setupIntentId } = req.body;
      const res = await opts.subscriptionService.createSubscriptionFromSetupIntent(setupIntentId);
      return reply.status(200).send(res);
    },
  );
  fastify.post<{
    Reply: void;
    Body: ConfirmSubscriptionRequestSchemaDTO;
  }>(
    '/subscription/confirm',
    {
      preHandler: [opts.sessionHeaderAuthHook.authenticate(), opts.cartBoundSessionHook.authenticate()],
      schema: {
        body: {
          type: 'object',
          properties: ConfirmSubscriptionRequestSchema.properties,
          required: ['subscriptionId', 'paymentReference'],
        },
      },
    },
    async (req, reply) => {
      try {
        await opts.subscriptionService.confirmSubscriptionPayment(req.body);
        return reply.status(200).send({ outcome: PaymentModificationStatus.APPROVED });
      } catch (error) {
        // Return a safe message only — never serialize the raw error object, which can leak
        // Stripe error payloads to the client (project rule: never expose Stripe payloads).
        return reply.status(400).send({
          outcome: PaymentModificationStatus.REJECTED,
          error: error instanceof Error ? error.message : 'Subscription confirmation failed',
        });
      }
    },
  );

  fastify.get<{
    Reply: SubscriptionListResponseSchemaDTO;
    Params: { customerId: string };
    Querystring: StoreKeyQueryDTO;
  }>(
    '/subscription-api/:customerId',
    {
      // KI-064 (SB3-249): listing a customer's subscriptions takes the authority changing them does, in both modes.
      preHandler: [
        opts.oauth2AuthHook.authenticate(),
        opts.authorizationHook.authorize('manage_project', 'manage_subscriptions'),
        subscriptionsOfThisProject,
      ],
      schema: {
        params: {
          $id: 'paramsSchema',
          type: 'object',
          properties: {
            customerId: Type.String(),
          },
          required: ['customerId'],
        },
        querystring: StoreKeyQuery,
        response: {
          200: SubscriptionListResponseSchema,
        },
      },
    },
    async (request, reply) => {
      try {
        const { customerId: commerceToolsCustomerId } = request.params;

        if (!commerceToolsCustomerId) {
          return reply.status(401).send({
            subscriptions: [],
            error: 'No customer ID found in request parameters',
          });
        }

        const subscriptions = await opts.subscriptionService.getCustomerSubscriptions(
          commerceToolsCustomerId,
          storeKeyHint(request.query),
        );
        return reply.status(200).send({ subscriptions });
      } catch (error) {
        // One generic answer for every failure (SB3-249, AC-3): the message used to echo the customer id and told an
        // unknown customer from one with no Stripe link. The cause goes to the log only.
        log.warn('[STRIPE_SUBSCRIPTION_LIST_FAILED] Listing subscriptions failed; answered with a generic error.', {
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        return reply.status(400).send({
          subscriptions: [],
          error: 'Failed to retrieve subscriptions',
        });
      }
    },
  );

  fastify.delete<{
    Reply: SubscriptionModifyResponseSchemaDTO;
    Params: { customerId: string; subscriptionId: string };
    Querystring: StoreKeyQueryDTO;
  }>(
    '/subscription-api/:customerId/:subscriptionId',
    {
      preHandler: [
        opts.oauth2AuthHook.authenticate(),
        opts.authorizationHook.authorize('manage_project', 'manage_subscriptions'),
        subscriptionsOfThisProject,
      ],
      schema: {
        params: {
          $id: 'paramsSchema',
          type: 'object',
          properties: {
            customerId: Type.String(),
            subscriptionId: Type.String(),
          },
          required: ['customerId', 'subscriptionId'],
        },
        querystring: StoreKeyQuery,
        response: {
          200: SubscriptionModifyResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const { customerId, subscriptionId } = request.params;
      try {
        const result = await opts.subscriptionService.cancelSubscription({
          customerId,
          subscriptionId,
          storeKey: storeKeyHint(request.query),
        });
        return reply.status(200).send({
          id: result.id,
          status: result.status,
          outcome: result.outcome,
          message: result.message,
        });
      } catch (error) {
        return reply.status(400).send({
          id: subscriptionId,
          status: 'failed',
          message: error instanceof Error ? error.message : 'Unknown error',
          outcome: SubscriptionOutcome.ERROR,
        });
      }
    },
  );

  fastify.post<{
    Reply: SubscriptionModifyResponseSchemaDTO;
    Params: { customerId: string };
    Body: SubscriptionUpdateRequestSchemaDTO;
    Querystring: StoreKeyQueryDTO;
  }>(
    '/subscription-api/:customerId',
    {
      preHandler: [
        opts.oauth2AuthHook.authenticate(),
        opts.authorizationHook.authorize('manage_project', 'manage_subscriptions'),
        subscriptionsOfThisProject,
      ],
      schema: {
        params: {
          type: 'object',
          properties: {
            customerId: Type.String(),
          },
          required: ['customerId'],
        },
        body: SubscriptionUpdateRequestSchema,
        querystring: StoreKeyQuery,
        response: {
          200: SubscriptionModifyResponseSchema, // Reuse existing response schema
        },
      },
    },
    async (request, reply) => {
      const { customerId } = request.params;
      try {
        const result = await opts.subscriptionService.updateSubscription({
          customerId,
          subscriptionId: request.body.subscriptionId,
          newSubscriptionVariantId: request.body.newSubscriptionVariantId,
          newSubscriptionPriceId: request.body.newSubscriptionPriceId,
          newSubscriptionVariantPosition: Number(request.body.newSubscriptionVariantPosition),
          storeKey: storeKeyHint(request.query),
        });

        return reply.status(200).send({
          id: result.id,
          status: result.status,
          outcome: SubscriptionOutcome.UPDATED,
          message: `Subscription ${request.body.subscriptionId} has been successfully updated.`,
        });
      } catch (error) {
        return reply.status(400).send({
          id: request.body.subscriptionId,
          status: 'failed',
          message: error instanceof Error ? error.message : 'Unknown error',
          outcome: SubscriptionOutcome.ERROR,
        });
      }
    },
  );

  fastify.post<{
    Reply: SubscriptionModifyResponseSchemaDTO;
    Params: { customerId: string };
    Body: SubscriptionPatchRequestSchemaDTO;
    Querystring: StoreKeyQueryDTO;
  }>(
    '/subscription-api/advanced/:customerId',
    {
      preHandler: [
        opts.oauth2AuthHook.authenticate(),
        opts.authorizationHook.authorize('manage_project', 'manage_subscriptions'),
        subscriptionsOfThisProject,
      ],
      schema: {
        params: {
          type: 'object',
          properties: {
            customerId: Type.String(),
          },
          required: ['customerId'],
        },
        body: SubscriptionPatchRequestSchema,
        querystring: StoreKeyQuery,
        response: {
          200: SubscriptionModifyResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const { customerId } = request.params;
      try {
        const result = await opts.subscriptionService.patchSubscription({
          customerId,
          subscriptionId: request.body.id,
          params: request.body.params,
          options: request.body.options,
          storeKey: storeKeyHint(request.query),
        });

        return reply.status(200).send({
          id: result.id,
          status: result.status,
          outcome: SubscriptionOutcome.UPDATED,
          message: `Subscription ${request.body.id} has been successfully updated.`,
        });
      } catch (error) {
        return reply.status(400).send({
          id: request.body.id,
          status: 'failed',
          message: error instanceof Error ? error.message : 'Unknown error',
          outcome: SubscriptionOutcome.ERROR,
        });
      }
    },
  );
};
