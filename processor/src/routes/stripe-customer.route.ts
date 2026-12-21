import { SessionHeaderAuthenticationHook } from '@commercetools/connect-payments-sdk';
import { FastifyInstance, FastifyPluginOptions } from 'fastify';
import { CustomerResponseSchema, CustomerResponseSchemaDTO } from '../dtos/stripe-payment.dto';
import { Type } from '@sinclair/typebox';
import { StripeCustomerService } from '../services/stripe-customer.service';
import { CartBoundSessionHook } from '../libs/fastify/hooks/cart-bound-session.hook';

type CustomerRoutesOptions = {
  customerService: StripeCustomerService;
  sessionHeaderAuthHook: SessionHeaderAuthenticationHook;
  // Required, no default: a session route registered without it would accept a cart-less session (ADR-028).
  cartBoundSessionHook: CartBoundSessionHook;
};

export const customerRoutes = async (fastify: FastifyInstance, opts: FastifyPluginOptions & CustomerRoutesOptions) => {
  fastify.get<{ Querystring: { stripeCustomerId?: string }; Reply: CustomerResponseSchemaDTO | null }>(
    '/customer/session',
    {
      preHandler: [opts.sessionHeaderAuthHook.authenticate(), opts.cartBoundSessionHook.authenticate()],
      schema: {
        querystring: {
          type: 'object',
          properties: {
            stripeCustomerId: Type.Optional(Type.String()),
          },
        },
        response: {
          200: CustomerResponseSchema,
          204: Type.Null(),
        },
      },
    },
    async (request, reply) => {
      const { stripeCustomerId } = request.query;
      const resp = await opts.customerService.getCustomerSession(stripeCustomerId);
      if (!resp) {
        return reply.status(204).send(null);
      }
      return reply.status(200).send(resp);
    },
  );
};
