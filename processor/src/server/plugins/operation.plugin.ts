import { FastifyInstance } from 'fastify';
import { paymentSDK } from '../../payment-sdk';
import { operationsRoute } from '../../routes/operation.route';
import { app } from '../app';
import { CartBoundSessionHook } from '../../libs/fastify/hooks/cart-bound-session.hook';

export default async function (server: FastifyInstance) {
  await server.register(operationsRoute, {
    prefix: '/operations',
    paymentService: app.services.paymentService,
    jwtAuthHook: paymentSDK.jwtAuthHookFn,
    oauth2AuthHook: paymentSDK.oauth2AuthHookFn,
    sessionHeaderAuthHook: paymentSDK.sessionHeaderAuthHookFn,
    cartBoundSessionHook: new CartBoundSessionHook(),
    authorizationHook: paymentSDK.authorityAuthorizationHookFn,
  });
}
