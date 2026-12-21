import { FastifyInstance } from 'fastify';
import { paymentSDK } from '../../payment-sdk';
import {
  configElementRoutes,
  paymentRoutes,
  setWebhooksRoutes,
  stripeWebhooksRoutes,
} from '../../routes/stripe-payment.route';
import { StripePaymentService } from '../../services/stripe-payment.service';
import { StripeHeaderAuthHook } from '../../libs/fastify/hooks/stripe-header-auth.hook';
import { CartBoundSessionHook } from '../../libs/fastify/hooks/cart-bound-session.hook';
import { StripeCustomerService } from '../../services/stripe-customer.service';
import { customerRoutes } from '../../routes/stripe-customer.route';
import { subscriptionRoutes } from '../../routes/stripe-subscription.route';
import { StripeSubscriptionService } from '../../services/stripe-subscription.service';
import { StripeShippingService } from '../../services/stripe-shipping.service';
import { stripeShippingRoute } from '../../routes/stripe-shipping.route';
import { getConfig } from '../../config/config';
import { adminConfigurationRoutes } from '../../routes/admin-configuration.route';

export default async function (server: FastifyInstance) {
  const stripeCustomerService = new StripeCustomerService(paymentSDK.ctCartService, paymentSDK.ctPaymentService);

  const stripeSubscriptionService = new StripeSubscriptionService({
    ctCartService: paymentSDK.ctCartService,
    ctPaymentService: paymentSDK.ctPaymentService,
    ctOrderService: paymentSDK.ctOrderService,
  });

  const stripePaymentService = new StripePaymentService({
    ctCartService: paymentSDK.ctCartService,
    ctPaymentService: paymentSDK.ctPaymentService,
    ctOrderService: paymentSDK.ctOrderService,
  });

  const stripeShippingService = new StripeShippingService({
    ctCartService: paymentSDK.ctCartService,
  });

  const cartBoundSessionHook = new CartBoundSessionHook();

  await server.register(customerRoutes, {
    customerService: stripeCustomerService,
    sessionHeaderAuthHook: paymentSDK.sessionHeaderAuthHookFn,
    cartBoundSessionHook,
  });

  await server.register(subscriptionRoutes, {
    subscriptionService: stripeSubscriptionService,
    sessionHeaderAuthHook: paymentSDK.sessionHeaderAuthHookFn,
    cartBoundSessionHook,
    oauth2AuthHook: paymentSDK.oauth2AuthHookFn,
    authorizationHook: paymentSDK.authorityAuthorizationHookFn,
  });

  await server.register(paymentRoutes, {
    paymentService: stripePaymentService,
    subscriptionService: stripeSubscriptionService,
    sessionHeaderAuthHook: paymentSDK.sessionHeaderAuthHookFn,
    cartBoundSessionHook,
  });

  const stripeHeaderAuthHook = new StripeHeaderAuthHook();
  await server.register(stripeWebhooksRoutes, {
    paymentService: stripePaymentService,
    subscriptionService: stripeSubscriptionService,
    stripeHeaderAuthHook: stripeHeaderAuthHook,
  });

  await server.register(configElementRoutes, {
    paymentService: stripePaymentService,
    subscriptionService: stripeSubscriptionService,
    sessionHeaderAuthHook: paymentSDK.sessionHeaderAuthHookFn,
    cartBoundSessionHook,
  });

  await server.register(stripeShippingRoute, {
    shippingMethodsService: stripeShippingService,
    sessionHeaderAuthHook: paymentSDK.sessionHeaderAuthHookFn,
    cartBoundSessionHook,
  });

  // Multi-account mode only (ADR-029): with the switch off these routes do not exist.
  if (getConfig().multiAccountEnabled) {
    await server.register(adminConfigurationRoutes, {
      oauth2AuthHook: paymentSDK.oauth2AuthHookFn,
      authorizationHook: paymentSDK.authorityAuthorizationHookFn,
    });
    await server.register(setWebhooksRoutes, {
      paymentService: stripePaymentService,
      subscriptionService: stripeSubscriptionService,
      stripeHeaderAuthHook,
    });
  }
}
