import { Authentication, ErrorAuthErrorResponse, SessionAuthentication } from '@commercetools/connect-payments-sdk';
import { fastifyRequestContext, requestContext } from '@fastify/request-context';
import { randomUUID } from 'crypto';
import { FastifyInstance, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';

export type ContextData = {
  anonymousId?: string;
  customerId?: string;
  path?: string;
  pathTemplate?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pathParams?: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  query?: any;
  correlationId: string;
  requestId: string;
  authentication?: Authentication;
};

export const getRequestContext = (): Partial<ContextData> => {
  return requestContext.get('request') ?? {};
};

export const setRequestContext = (ctx: ContextData) => {
  requestContext.set('request', ctx);
};

export const updateRequestContext = (ctx: Partial<ContextData>) => {
  const currentContext = getRequestContext();
  setRequestContext({
    ...(currentContext as ContextData),
    ...ctx,
  });
};

export const getCtSessionIdFromContext = (): string => {
  const authentication = getRequestContext().authentication as SessionAuthentication;
  return authentication?.getCredentials();
};

/**
 * The cart this commercetools session is bound to. Since connect-payments-sdk 1.5.0 the SDK session
 * hook also accepts sessions with no cart (`cartId` optional), so the connector enforces the binding
 * itself (ADR-028). Fails closed: no authentication or an empty cartId is the 401 the SDK returned up to 1.2.2.
 */
export const getCartIdFromContext = (): string => {
  const authentication = getRequestContext().authentication as SessionAuthentication | undefined;
  const cartId = authentication?.getPrincipal().cartId;
  if (!cartId) {
    throw new ErrorAuthErrorResponse('Session is not active', {
      privateMessage: 'cart not bound to commercetools session',
    });
  }
  return cartId;
};

export const getAllowedPaymentMethodsFromContext = (): string[] => {
  const authentication = getRequestContext().authentication as SessionAuthentication;
  return authentication?.getPrincipal().allowedPaymentMethods;
};

export const getPaymentInterfaceFromContext = (): string | undefined => {
  const authentication = getRequestContext().authentication as SessionAuthentication;
  return authentication?.getPrincipal().paymentInterface;
};

/** The env var that lists the paymentInterface names this connector's sessions may carry, besides 'stripe'. ADR-033. */
export const ACCEPTED_PAYMENT_INTERFACES_ENV = 'STRIPE_ACCEPTED_PAYMENT_INTERFACES';
/** The paymentInterface this connector writes when the session names none, as it always has. */
export const DEFAULT_PAYMENT_INTERFACE = 'stripe';

/**
 * The paymentInterface names that are this connector's (ADR-033): 'stripe', plus every comma-separated entry of
 * STRIPE_ACCEPTED_PAYMENT_INTERFACES (a merchant whose sessions carry a custom name). Exact, trimmed, blanks ignored.
 * Read on every call. A session naming any other one is rejected before its handler (session-audience.ts), and a
 * Payment counts as this connector's only under one of these (account-resolver.ts).
 */
export const acceptedPaymentInterfaces = (
  raw: string | undefined = process.env[ACCEPTED_PAYMENT_INTERFACES_ENV],
): string[] => [
  ...new Set([
    DEFAULT_PAYMENT_INTERFACE,
    ...(raw ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry !== ''),
  ]),
];

/**
 * The paymentInterface this connector writes on the Payments it creates: the session's when it is one of this
 * connector's names (acceptedPaymentInterfaces), else 'stripe'. Never a name the session supplies that is not listed:
 * the audience hook rejects such a session first, and this holds even where the hook did not run.
 */
export const paymentInterfaceOfThisConnector = (): string => {
  const declared = getPaymentInterfaceFromContext();
  return typeof declared === 'string' && acceptedPaymentInterfaces().includes(declared)
    ? declared
    : DEFAULT_PAYMENT_INTERFACE;
};

export const getProcessorUrlFromContext = (): string => {
  const authentication = getRequestContext().authentication as SessionAuthentication;
  return authentication?.getPrincipal().processorUrl;
};

export const getMerchantReturnUrlFromContext = (): string | undefined => {
  const authentication = getRequestContext().authentication as SessionAuthentication;
  return authentication?.getPrincipal().merchantReturnUrl;
};

export const requestContextPlugin = fp(async (fastify: FastifyInstance) => {
  // Enhance the request object with a correlationId property
  fastify.decorateRequest('correlationId', '');

  // Propagate the correlationId from the request header to the request object
  fastify.addHook('onRequest', (req, reply, done) => {
    req.correlationId = req.headers['x-correlation-id'] ? (req.headers['x-correlation-id'] as string) : undefined;
    done();
  });

  // Register the request context
  await fastify.register(fastifyRequestContext, {
    defaultStoreValues: (req: FastifyRequest) => ({
      request: {
        path: req.url,
        pathTemplate: req.routeOptions.url,
        pathParams: req.params,
        query: req.query,
        correlationId: req.correlationId || randomUUID().toString(),
        requestId: req.id,
      },
    }),
    hook: 'onRequest',
  });
});
