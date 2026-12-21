import Stripe from 'stripe';

/*
 * What every Stripe webhook endpoint of the connector is made of, shared by the deploy scripts (connectors/actions.ts,
 * the default account's endpoint) and the multi-account admin endpoint (services/credentials/configuration-admin.ts,
 * each credential set's endpoint). It imports nothing of either side, so neither depends on the other.
 */

/**
 * The events every webhook endpoint of the connector subscribes to: the default set's (post-deploy) and each
 * credential set's (created by the admin endpoint), so every account sends the same events. Keep in sync with the
 * dispatcher in stripe-payment.route.ts.
 */
export const WEBHOOK_ENABLED_EVENTS: readonly Stripe.WebhookEndpointUpdateParams.EnabledEvent[] = [
  'charge.succeeded',
  'charge.captured',
  'payment_intent.succeeded',
  'charge.refunded',
  // The owners of the Refund transaction (ADR-034): each names one refund, with its own id, amount and status.
  // charge.refunded only reports the charge's running total when a refund is CREATED — on a delayed rail that is not
  // the same as succeeded (a bank transfer refund is created 'pending', measured 2026-08-05). The default endpoint
  // is brought up to this list on every deploy, and the deploy fails if it cannot be (KI-042).
  'refund.created',
  'refund.updated',
  'refund.failed',
  'payment_intent.canceled',
  'payment_intent.payment_failed',
  'payment_intent.requires_action',
  'payment_intent.processing',
  'payment_intent.partially_funded',
  'customer_cash_balance_transaction.created',
  'invoice.paid',
  'invoice.payment_failed',
  'customer.subscription.deleted',
  'invoice.upcoming',
];

/**
 * The URL of a credential set's webhook endpoint, {CONNECT_SERVICE_URL}stripe/webhooks/{ref}. Undefined without a
 * service URL, so nothing is ever created at a placeholder host, which would receive that account's signed events.
 */
export const setWebhookUrl = (serviceUrl: string | undefined, ref: string): string | undefined => {
  const base = serviceUrl?.trim();
  if (!base) return undefined;
  return `${base.endsWith('/') ? base : `${base}/`}stripe/webhooks/${ref}`;
};
