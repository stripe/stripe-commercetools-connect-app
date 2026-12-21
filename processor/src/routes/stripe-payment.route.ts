import Stripe from 'stripe';
import { SessionHeaderAuthenticationHook } from '@commercetools/connect-payments-sdk';
import { FastifyInstance, FastifyPluginOptions, FastifyReply, FastifyRequest } from 'fastify';
import {
  ConfigElementResponseSchema,
  ConfigElementResponseSchemaDTO,
  PaymentMethodOptionsSchema,
  PaymentMethodOptionsSchemaDTO,
  PaymentResponseSchema,
  PaymentResponseSchemaDTO,
} from '../dtos/stripe-payment.dto';
import { log } from '../libs/logger';
import { stripeApi } from '../clients/stripe.client';
import { StripePaymentService } from '../services/stripe-payment.service';
import { StripeHeaderAuthHook } from '../libs/fastify/hooks/stripe-header-auth.hook';
import { CartBoundSessionHook } from '../libs/fastify/hooks/cart-bound-session.hook';
import { Type } from '@sinclair/typebox';
import { getConfig } from '../config/config';
import {
  PaymentIntentConfirmRequestSchemaDTO,
  PaymentIntentConfirmRequestSchema,
  PaymentIntentConfirmResponseSchemaDTO,
  PaymentIntentResponseSchema,
  PaymentModificationStatus,
} from '../dtos/operations/payment-intents.dto';
import { StripeEvent, StripeSubscriptionEvent } from '../services/types/stripe-payment.type';
import { isBankTransferNextAction, isMicrodepositNextAction, isFromSubscriptionInvoice } from '../utils';
import { StripeSubscriptionService } from '../services/stripe-subscription.service';
import { loadConfiguration } from '../services/credentials/configuration-store';
import { isValidSetRef } from '../services/credentials/credentials-crypto';
import {
  multiOperationsFor,
  Resolution,
  resolveEventOnSet,
  resolveForEvent,
  StripeTarget,
} from '../services/credentials/account-resolver';

type PaymentRoutesOptions = {
  paymentService: StripePaymentService;
  subscriptionService: StripeSubscriptionService;
  sessionHeaderAuthHook: SessionHeaderAuthenticationHook;
  // Required, no default: a session route registered without it would accept a cart-less session (ADR-028).
  cartBoundSessionHook: CartBoundSessionHook;
};

type StripeRoutesOptions = {
  paymentService: StripePaymentService;
  subscriptionService: StripeSubscriptionService;
  stripeHeaderAuthHook: StripeHeaderAuthHook;
};

export const paymentRoutes = async (fastify: FastifyInstance, opts: FastifyPluginOptions & PaymentRoutesOptions) => {
  // GET /payments - Backward compatible endpoint (no payment method options)
  fastify.get<{ Reply: PaymentResponseSchemaDTO }>(
    '/payments',
    {
      preHandler: [opts.sessionHeaderAuthHook.authenticate(), opts.cartBoundSessionHook.authenticate()],
      schema: {
        response: {
          200: PaymentResponseSchema,
        },
      },
    },
    async (_, reply) => {
      const resp = await opts.paymentService.createPaymentIntent();
      return reply.status(200).send(resp);
    },
  );

  // POST /payments - New endpoint with payment method options support
  fastify.post<{ Body: PaymentMethodOptionsSchemaDTO; Reply: PaymentResponseSchemaDTO }>(
    '/payments',
    {
      preHandler: [opts.sessionHeaderAuthHook.authenticate(), opts.cartBoundSessionHook.authenticate()],
      schema: {
        body: PaymentMethodOptionsSchema,
        response: {
          200: PaymentResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const resp = await opts.paymentService.createPaymentIntent(request.body);
      return reply.status(200).send(resp);
    },
  );

  fastify.post<{
    Body: PaymentIntentConfirmRequestSchemaDTO;
    Reply: PaymentIntentConfirmResponseSchemaDTO;
    Params: { id: string };
  }>(
    '/confirmPayments/:id',
    {
      preHandler: [opts.sessionHeaderAuthHook.authenticate(), opts.cartBoundSessionHook.authenticate()],
      schema: {
        params: {
          $id: 'paramsSchema',
          type: 'object',
          properties: {
            id: Type.String(),
          },
          required: ['id'],
        },
        body: PaymentIntentConfirmRequestSchema,
        response: {
          200: PaymentIntentResponseSchema,
          202: PaymentIntentResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const { id } = request.params; // paymentReference
      try {
        const outcome = await opts.paymentService.updatePaymentIntentStripeSuccessful(request.body.paymentIntent, id);

        const statusCode = outcome === PaymentModificationStatus.PENDING ? 202 : 200;
        return reply.status(statusCode).send({ outcome });
      } catch (error) {
        // Log before rejecting. This catch used to swallow the error entirely, so a 400 reached the
        // browser with no trace of WHY on the server — and the storefront renders that as a stuck
        // spinner, which is indistinguishable from a hang. Diagnosing one cost a full round trip of
        // "is it hanging or failing?" that the log line below answers immediately.
        log.error('confirmPayments rejected the confirmation.', {
          paymentReference: id,
          paymentIntentId: request.body.paymentIntent,
          // Log the message, not the raw error object — defense-in-depth parity with the
          // webhook catch below, so a Stripe error's own-enumerable props never reach the log.
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        return reply.status(400).send({ outcome: PaymentModificationStatus.REJECTED });
      }
    },
  );
};

/**
 * Records a customer cash balance transaction. Observability only — this event is never
 * routed to processStripeEvent.
 *
 * The event object is customer-scoped: it carries no `ct_payment_id`, and deciding which
 * commercetools transaction a reversal should write when the order may already have shipped
 * is a design of its own (deferred past v1). `funding_reversed` and `adjusted_for_overdraft`
 * are nonetheless the only signal that money was withdrawn after we credited the payment, so
 * they are raised at error level to be alertable.
 *
 * The log payload is built field by field on purpose: the raw event carries `sender_name`,
 * `iban_last4`, `account_number_last4` and `sort_code`. Never log the event or
 * `event.data.object` here.
 */
const logCustomerCashBalanceTransaction = (event: Stripe.Event): void => {
  const cashTransaction = event.data.object as Stripe.CustomerCashBalanceTransaction;
  // `applied_to_payment` is populated only on transactions of type `applied_to_payment`.
  // Neither alertable type carries a PaymentIntent: `funding_reversed` has no sub-object at
  // all, and `adjusted_for_overdraft` carries only balance_transaction / linked_transaction.
  // The cash balance transaction id and the linked transaction are therefore logged too —
  // without them an alert has nothing but a customer id to trace which order lost its money.
  const appliedPaymentIntent = cashTransaction.applied_to_payment?.payment_intent;
  const linkedTransaction = cashTransaction.adjusted_for_overdraft?.linked_transaction;
  const details = {
    eventId: event.id,
    eventType: event.type,
    cashBalanceTransactionId: cashTransaction.id,
    transactionType: cashTransaction.type,
    customerId: typeof cashTransaction.customer === 'string' ? cashTransaction.customer : cashTransaction.customer?.id,
    centAmount: cashTransaction.net_amount,
    currencyCode: cashTransaction.currency?.toUpperCase(),
    paymentIntentId: typeof appliedPaymentIntent === 'string' ? appliedPaymentIntent : appliedPaymentIntent?.id,
    linkedTransactionId: typeof linkedTransaction === 'string' ? linkedTransaction : linkedTransaction?.id,
  };

  if (cashTransaction.type === 'funding_reversed' || cashTransaction.type === 'adjusted_for_overdraft') {
    log.error('Cash balance funds withdrawn after the payment was credited — commercetools is not updated', details);
    return;
  }
  log.info('Received customer cash balance transaction', details);
};

/**
 * `payment_intent.requires_action` / `payment_intent.partially_funded` — the async-settlement pending
 * rails (bank transfer and ACH micro-deposits). Extracted from the webhook switch so its two guards,
 * and the reasoning below, do not sit three levels deep inside it.
 *
 * Subscription-driven money is skipped here, and "out of scope" is a decision of OURS rather than a
 * Stripe restriction — Stripe supports bank transfer for recurring payments and lists Subscriptions
 * among the products that can enable it from the Dashboard. Bank transfer does NOT support
 * subscriptions here — see ADR-011. Not a gap awaiting work: a renewal debits a cash balance the
 * shopper must keep pre-funded, and positioning that as a saved auto-charging payment method is the
 * wrong fit. The enabler's paymentMode guard is the other half of the same boundary. Stripe supports
 * the capability; this connector does not expose it. Both statements are true and the distinction
 * matters if anyone revisits this.
 *
 * NOTE the subscription skip only became live on 2026-08-05. isFromSubscriptionInvoice was reading
 * `paymentIntent.invoice`, removed by Stripe in Basil, so it silently returned false and nothing was
 * ever skipped here.
 */
const handleBankTransferPendingEvent = async (
  event: Stripe.Event,
  paymentService: StripePaymentService,
  target: StripeTarget,
): Promise<void> => {
  if (isFromSubscriptionInvoice(event)) {
    log.info(`${event.type} from subscription invoice — skipped (bank transfer for subscriptions not built)`);
    return;
  }
  // Cast once: both events this handles carry a PaymentIntent, but the parameter is the general
  // Stripe.Event union, which the caller's `case` labels used to narrow.
  const paymentIntent = event.data.object as Stripe.PaymentIntent;
  // Async-settlement rails that must freeze the cart: bank transfer (customer_balance) and ACH
  // micro-deposits (us_bank_account). Both confirm to requires_action and never reach the confirm
  // gate, so this is the only place that can lock the cart before their funds settle days later.
  // Card 3DS (use_stripe_sdk) and Boleto (boleto_display_details) also emit requires_action but must
  // keep the pre-existing log-only behavior — routing them would write an Authorization/Pending for
  // every 3DS payment. The two predicates are deliberately narrow (not one broadened check) so the
  // 3DS/Boleto release-gate tests stay green.
  if (!isBankTransferNextAction(paymentIntent) && !isMicrodepositNextAction(paymentIntent)) {
    log.info(`Received: ${event.type} event of ${paymentIntent.id}`);
    return;
  }
  log.info(`Processing Stripe payment event: ${event.type}`);
  await paymentService.processStripeEvent(event, target);
  // Commitment point for the async-settlement rails. The shopper now holds wire instructions (bank
  // transfer) or has an ACH debit in flight (micro-deposits) and the funds are days away, so the cart
  // must stop moving — and this is the only place that can do it, since the confirm gate never sees
  // requires_action. Deliberately after processStripeEvent: the payment record matters more than the
  // cart lock if only one succeeds. See freezeCartForBankTransfer and KI-044. Each of the two checks the event's
  // account against the payment on its own, so a mismatched event logs one line per handler.
  await paymentService.freezeCartForBankTransfer(event, target);
};

/**
 * `refund.created` / `refund.updated` / `refund.failed` — the owners of the Refund transaction (ADR-034), for every
 * status: each event names one refund, and the handler records that refund's current state (pending, succeeded, or
 * failed / canceled), so a bank-transfer refund reads Pending until it settles. Supersedes the stopgap of 2026-08-05,
 * which acted on the failed outcome only while charge.refunded wrote every refund as succeeded at creation.
 * Multi-operations does not apply: every refund is its own transaction whatever the flag.
 */
const handleRefundEvent = async (
  event: Stripe.Event,
  paymentService: StripePaymentService,
  target: StripeTarget,
): Promise<void> => {
  log.info(`Processing Stripe refund event: ${event.type}`);
  await paymentService.processStripeRefundEvent(event, target);
};

/**
 * `charge.updated` — multicapture tracking, only when multi-operations is enabled: the credential set's own
 * capability in multi-account mode, STRIPE_ENABLE_MULTI_OPERATIONS for the default set.
 */
const handleMulticaptureEvent = async (
  event: Stripe.Event,
  paymentService: StripePaymentService,
  target: StripeTarget,
): Promise<void> => {
  if (!multiOperationsFor(target)) {
    log.info(`Multi-operations disabled, skipping multicapture: ${event.type}`);
    return;
  }
  log.info(`Processing Stripe multicapture event: ${event.type}`);
  await paymentService.processStripeEventMultipleCaptured(event, target);
};

/**
 * The 400 body of a delivery that could not be verified, whatever the cause: a set's endpoint answers a missing
 * secret and a failed signature alike, so its answers do not tell an outsider which sets are configured.
 */
const VERIFICATION_FAILED_BODY = 'Webhook Error: the signature could not be verified.';

/**
 * Lines that anyone can trigger again by sending a delivery are written once per subject until what they report
 * ends, as the configuration store alerts: a flood of forged deliveries can neither bury a genuine alert nor
 * inflate the logs. Every subject here names the default endpoint or a set in force, so the set stays small.
 */
const openEpisodes = new Set<string>();

/** True when this subject starts an episode, i.e. its line is to be written now. */
const opensEpisode = (subject: string): boolean => {
  if (openEpisodes.has(subject)) return false;
  openEpisodes.add(subject);
  return true;
};

/**
 * Unknown refs already reported. Anyone can name a new ref, so the list is bounded, and it never latches: it starts
 * over when the sets in force change and once a window has passed since it started, so a genuine unknown ref is
 * warned again however many forged ones came before it. Past the bound a new unknown ref is answered the same and only
 * its warn line is left out, after one line that says so (a count and the window, never a ref). A ref is reported
 * again once it has named a set.
 */
const UNKNOWN_REFS_MAX = 100;
const UNKNOWN_REFS_WINDOW_MS = 15 * 60 * 1000;
const unknownRefs = { reported: new Set<string>(), since: 0, setsInForce: '', boundReported: false };

/** `setsInForce` is absent when the configuration was not read (a ref outside the charset): only the window applies. */
const followUnknownRefWindow = (setsInForce: string | undefined): void => {
  const setsChanged = setsInForce !== undefined && setsInForce !== unknownRefs.setsInForce;
  if (!setsChanged && Date.now() - unknownRefs.since < UNKNOWN_REFS_WINDOW_MS) return;
  unknownRefs.reported.clear();
  unknownRefs.boundReported = false;
  unknownRefs.since = Date.now();
  if (setsInForce !== undefined) unknownRefs.setsInForce = setsInForce;
};

const setsInForceOf = (sets: ReadonlyMap<string, unknown>): string => [...sets.keys()].sort().join(' ');

/** A ref outside the charset is never logged, being whatever the caller sent; all of them share one line. */
const warnUnknownSet = (ref: string, validRef: boolean, setsInForce: string | undefined): void => {
  followUnknownRefWindow(setsInForce);
  const subject = validRef ? ref : '';
  if (unknownRefs.reported.has(subject)) return;
  if (unknownRefs.reported.size >= UNKNOWN_REFS_MAX) {
    if (!unknownRefs.boundReported) {
      unknownRefs.boundReported = true;
      log.warn(
        '[STRIPE_WEBHOOK_UNKNOWN_SET] More unknown refs than are reported: further ones are answered 404 with no line until the sets in force change or the window ends.',
        { reported: UNKNOWN_REFS_MAX, windowMinutes: UNKNOWN_REFS_WINDOW_MS / 60_000 },
      );
    }
    return;
  }
  unknownRefs.reported.add(subject);
  log.warn(
    '[STRIPE_WEBHOOK_UNKNOWN_SET] A webhook delivery names no credential set in force. Answered 404.',
    validRef ? { set: ref } : {},
  );
};

/** For tests only: forgets every line already written once, so no test depends on the ones before it. */
export const resetWebhookLogStateForTesting = (): void => {
  openEpisodes.clear();
  unknownRefs.reported.clear();
  unknownRefs.since = 0;
  unknownRefs.setsInForce = '';
  unknownRefs.boundReported = false;
};

type Verification = { ok: true; event: Stripe.Event } | { ok: false; signatureError?: string };

/**
 * Verifies one delivery with one signing secret. Without a usable secret (empty, or only whitespace) nothing is
 * verified and constructEvent is never called: an HMAC under an empty key is one anyone can compute. Such a delivery
 * is refused like a failed signature, so Stripe retries it while the secret is restored; the alert is written once
 * until a usable secret is back. On a failed signature, Stripe's message is returned for the caller to answer with.
 */
const verifyStripeEvent = (
  request: FastifyRequest,
  secret: string | undefined,
  source: { set?: string },
): Verification => {
  const missingSecret = source.set === undefined ? 'secret-missing' : `secret-missing:${source.set}`;
  if (!secret?.trim()) {
    if (opensEpisode(missingSecret)) {
      log.error(
        '[STRIPE_WEBHOOK_SECRET_MISSING] No usable webhook signing secret: deliveries are refused unverified.',
        source,
      );
    }
    return { ok: false };
  }
  if (openEpisodes.delete(missingSecret))
    log.info('[STRIPE_WEBHOOK_SECRET_RECOVERED] Deliveries are verified again.', source);
  try {
    const event = stripeApi().webhooks.constructEvent(
      request.rawBody as string,
      request.headers['stripe-signature'] as string,
      secret,
    );
    return { ok: true, event };
  } catch (error) {
    const err = error as Error;
    // Log only the diagnostic fields — never JSON.stringify the error. On a signature
    // failure the thrown StripeSignatureVerificationError carries the raw request body as
    // an own-enumerable `payload` (and the signature header as `header`), so serializing it
    // would write the unredacted webhook body — a live client_secret, and IBAN/BIC on a
    // bank-transfer event — into the Connect application logs, bypassing the redaction
    // choke point in StripeEventConverter. err.message is the diagnostic string and carries
    // no payload. (Ported from the checkout sibling connector.)
    log.error('Stripe webhook signature verification failed', {
      ...source,
      errorType: (err as { type?: string }).type ?? err.name,
      errorMessage: err.message,
    });
    return { ok: false, signatureError: err.message };
  }
};

/**
 * Routes a verified event to its handler. `target` is the credential set and account the event was verified for;
 * with multi-account mode off it is the default set and names no account.
 */
const dispatchStripeEvent = async (
  event: Stripe.Event,
  target: StripeTarget,
  opts: StripeRoutesOptions,
): Promise<void> => {
  if (target.account) {
    log.info('Stripe webhook event verified for a credential set.', {
      eventId: event.id,
      eventType: event.type,
      set: target.set?.ref,
      account: target.account,
    });
  }
  switch (event.type) {
    case StripeEvent.CHARGE__CAPTURED:
      log.info(`Received: ${event.type} event of ${event.data.object.id}`);
      break;
    case StripeEvent.PAYMENT_INTENT__REQUIRED_ACTION:
    case StripeEvent.PAYMENT_INTENT__PARTIALLY_FUNDED:
      await handleBankTransferPendingEvent(event, opts.paymentService, target);
      break;
    case StripeEvent.CUSTOMER_CASH_BALANCE_TRANSACTION__CREATED:
      logCustomerCashBalanceTransaction(event);
      break;
    case StripeEvent.PAYMENT_INTENT__SUCCEEDED:
    case StripeEvent.PAYMENT_INTENT__CANCELED:
    case StripeEvent.PAYMENT_INTENT__PAYMENT_FAILED:
    case StripeEvent.CHARGE__SUCCEEDED:
      if (!isFromSubscriptionInvoice(event)) {
        log.info(`Processing Stripe payment event: ${event.type}`);
        await opts.paymentService.processStripeEvent(event, target);
      } else if (event.type === StripeEvent.PAYMENT_INTENT__PAYMENT_FAILED) {
        // A subscription-invoice payment_intent.payment_failed AFTER the invoice was paid is an ACH
        // late return (Stripe does not re-fire invoice.payment_failed); flag the payment for review.
        log.info(`Subscription-invoice PI failure — checking for a late ACH return: ${event.type}`);
        await opts.subscriptionService.processSubscriptionEventLateReturn(event, target);
      }
      // Subscription-invoice charge/PI events are ignored on purpose:
      // invoice.paid / invoice.payment_failed are the single source of truth for
      // subscription payments. Stripe emits charge.succeeded + payment_intent.succeeded +
      // invoice.paid for one subscription charge; routing the charge/PI here would create
      // duplicate CT payments and orders. See processSubscriptionEventPaid / processSubscriptionEventFailed.
      break;
    case StripeEvent.PAYMENT_INTENT__PROCESSING:
      if (!isFromSubscriptionInvoice(event)) {
        log.info(`Processing Stripe payment event: ${event.type}`);
        await opts.paymentService.processStripeEvent(event, target);
      } else {
        log.info(`payment_intent.processing from subscription invoice — skipped (out of scope): ${event.type}`);
      }
      // Subscription-invoice charge/PI events are ignored on purpose:
      // invoice.paid / invoice.payment_failed are the single source of truth for
      // subscription payments. Stripe emits charge.succeeded + payment_intent.succeeded +
      // invoice.paid for one subscription charge; routing the charge/PI here would create
      // duplicate CT payments and orders. See processSubscriptionEventPaid / processSubscriptionEventFailed.
      break;
    case StripeEvent.CHARGE__UPDATED:
      await handleMulticaptureEvent(event, opts.paymentService, target);
      break;
    case StripeEvent.CHARGE__REFUNDED:
      // Answered, nothing written: the refund.* events below record each refund (ADR-034).
      log.info(`Received: ${event.type} — refunds are recorded from the refund events, nothing written.`);
      break;
    case StripeEvent.REFUND__CREATED:
    case StripeEvent.REFUND__UPDATED:
    case StripeEvent.REFUND__FAILED:
      await handleRefundEvent(event, opts.paymentService, target);
      break;
    case StripeSubscriptionEvent.INVOICE_PAID:
      log.info(`Processing Stripe Subscription event: ${event.type}`);
      await opts.subscriptionService.processSubscriptionEventPaid(event, target);
      break;
    case StripeSubscriptionEvent.INVOICE_PAYMENT_FAILED:
      log.info(`Processing Stripe Subscription event: ${event.type}`);
      await opts.subscriptionService.processSubscriptionEventFailed(event, target);
      break;
    case StripeSubscriptionEvent.INVOICE_UPCOMING:
      log.info(`Processing Stripe Subscription event: ${event.type}`);
      await opts.subscriptionService.processSubscriptionEventUpcoming(event, target);
      break;
    case StripeSubscriptionEvent.CUSTOMER_SUBSCRIPTION_DELETED:
      log.info(`Processing Stripe Subscription event: ${event.type}`);
      await opts.subscriptionService.processSubscriptionEventDeleted(event, target);
      break;
    default:
      log.info(`--->>> This Stripe event is not supported: ${event.type}`);
      break;
  }
};

/**
 * A verified event: processed in the account it was verified for or, when that account is not configured for this
 * endpoint, answered 200 and discarded, so Stripe does not retry what this connector never processes. The line
 * carries the event id, its type and the account, never the payload.
 */
const answerVerifiedEvent = async (
  event: Stripe.Event,
  resolution: Resolution,
  opts: StripeRoutesOptions,
  reply: FastifyReply,
) => {
  if (!resolution.ok) {
    log.warn('[STRIPE_ACCOUNT_IGNORED] A webhook event names an account not configured for this endpoint. Discarded.', {
      eventId: event.id,
      eventType: event.type,
      account: event.account ?? null,
    });
    return reply.status(200).send();
  }
  await dispatchStripeEvent(event, resolution.target, opts);
  return reply.status(200).send();
};

export const stripeWebhooksRoutes = async (fastify: FastifyInstance, opts: StripeRoutesOptions) => {
  fastify.post<{ Body: string }>(
    '/stripe/webhooks',
    {
      preHandler: [opts.stripeHeaderAuthHook.authenticate()],
      config: { rawBody: true },
    },
    async (request, reply) => {
      const verified = verifyStripeEvent(request, getConfig().stripeWebhookSigningSecret, {});
      // A failed signature keeps today's answer, Stripe's message included.
      if (!verified.ok) {
        const body = verified.signatureError ? `Webhook Error: ${verified.signatureError}` : VERIFICATION_FAILED_BODY;
        return reply.status(400).send(body);
      }
      // The default set's endpoint. With multi-account mode on, an event that names an account is not the default
      // account's: connected and standalone accounts have endpoints of their own.
      return answerVerifiedEvent(verified.event, await resolveForEvent(undefined, verified.event.account), opts, reply);
    },
  );
};

/**
 * One endpoint per credential set, registered only in multi-account mode. The ref chooses which signing secret to
 * verify with and nothing else: trust comes from the signature. The set is read on every delivery, so a rotated secret
 * replaces the old one on every instance within the configuration cache's lifetime, and the secret and the account
 * check come from the same read. Sets are used whether or not routing is in force: events about existing payments
 * keep arriving. A ref is a label, not a credential: an unknown one gets the server's own not-found answer, the one a
 * deployment without this route gives, and every verification failure gets the same 400 body.
 */
export const setWebhooksRoutes = async (fastify: FastifyInstance, opts: StripeRoutesOptions) => {
  fastify.post<{ Body: string; Params: { ref: string } }>(
    '/stripe/webhooks/:ref',
    {
      preHandler: [opts.stripeHeaderAuthHook.authenticate()],
      config: { rawBody: true },
    },
    async (request, reply) => {
      const { ref } = request.params;
      const validRef = isValidSetRef(ref);
      const sets = validRef ? (await loadConfiguration()).sets : undefined;
      const set = sets?.get(ref);
      if (!set) {
        warnUnknownSet(ref, validRef, sets && setsInForceOf(sets));
        reply.callNotFound();
        return reply;
      }
      unknownRefs.reported.delete(ref);
      const verified = verifyStripeEvent(request, set.webhookSigningSecret?.(), { set: ref });
      if (!verified.ok) return reply.status(400).send(VERIFICATION_FAILED_BODY);
      return answerVerifiedEvent(verified.event, resolveEventOnSet(set, verified.event.account), opts, reply);
    },
  );
};

export const configElementRoutes = async (
  fastify: FastifyInstance,
  opts: FastifyPluginOptions & PaymentRoutesOptions,
) => {
  fastify.get<{ Reply: ConfigElementResponseSchemaDTO; Params: { payment: string } }>(
    '/config-element/:payment',
    {
      preHandler: [opts.sessionHeaderAuthHook.authenticate(), opts.cartBoundSessionHook.authenticate()],
      schema: {
        params: {
          $id: 'paramsSchema',
          type: 'object',
          properties: {
            payment: Type.String(),
          },
          required: ['payment'],
        },
        response: {
          200: ConfigElementResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const { payment } = request.params; // paymentReference
      const resp = await opts.paymentService.initializeCartPayment(payment);

      return reply.status(200).send(resp);
    },
  );
  fastify.get<{ Reply: string }>('/applePayConfig', async (request, reply) => {
    const resp = opts.paymentService.applePayConfig();
    return reply.status(200).send(resp);
  });
};
