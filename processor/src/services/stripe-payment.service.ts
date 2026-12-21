import crypto from 'crypto';
import Stripe from 'stripe';
import {
  Cart,
  ErrorInvalidOperation,
  Errorx,
  healthCheckCommercetoolsPermissions,
  Payment,
  statusHandler,
  TransactionData,
} from '@commercetools/connect-payments-sdk';
import { PaymentAmount } from '@commercetools/connect-payments-sdk/dist/commercetools/types/payment.type';
import { EuBankTransferCountry, getBankTransferOptions } from '../mappers/bank-transfer-mapper';
import {
  CancelPaymentRequest,
  CapturePaymentRequest,
  ConfigResponse,
  PaymentProviderModificationResponse,
  RefundPaymentRequest,
  ReversePaymentRequest,
  StatusResponse,
} from './types/operation.type';
import { SupportedPaymentComponentsSchemaDTO } from '../dtos/operations/payment-componets.dto';
import { PaymentModificationStatus, PaymentTransactions } from '../dtos/operations/payment-intents.dto';
import packageJSON from '../../package.json';
import { AbstractPaymentService } from './abstract-payment.service';
import { getConfig } from '../config/config';
import { appLogger, paymentSDK } from '../payment-sdk';
import {
  CaptureMethod,
  CreateOrderProps,
  PaymentStatus,
  StripeEvent,
  StripeEventUpdatePayment,
  StripePaymentServiceOptions,
} from './types/stripe-payment.type';
import {
  CollectBillingAddressOptions,
  ConfigElementResponseSchemaDTO,
  PaymentOutcome,
  PaymentResponseSchemaDTO,
} from '../dtos/stripe-payment.dto';
import { getCartIdFromContext, getMerchantReturnUrlFromContext } from '../libs/fastify/context/context';
import { stripeApi, wrapStripeError } from '../clients/stripe.client';
import { log } from '../libs/logger';
import { StripeEventConverter } from './converters/stripeEventConverter';
import {
  authorizationFingerprint,
  convertPaymentResultCode,
  idempotencyKey,
  isConcurrentModificationError,
  isRetryableCtError,
  paidAmountMatchesTotal,
  paramsDigest,
  redactError,
} from '../utils';
import { fromStripeAmount, stripeAmountMayRound, toStripeAmount } from '../stripe-amount';
import { CtPaymentCreationService } from './ct-payment-creation.service';
import { StripeCustomerService } from './stripe-customer.service';
import { getCartExpanded, updateCartById, freezeCart, unfreezeCart, isCartFrozen } from './commerce-tools/cart-client';
import {
  METADATA_CART_ID_FIELD,
  METADATA_ORDER_ID_FIELD,
  METADATA_PAYMENT_ID_FIELD,
  METADATA_STORE_KEY_FIELD,
  CT_CUSTOM_FIELD_TAX_CALCULATIONS,
  STOREFRONT_PAYMENT_METHOD_OPTIONS,
} from '../constants';
import { addOrderPayment, createOrderFromCart } from './commerce-tools/order-client';
import { CartWithStore, PaymentBehaviorRule, resolveCartBehavior } from './payment-behavior-resolver';
import {
  DEFAULT_TARGET,
  confirmationStanding,
  createdByThisConnector,
  eventMayWriteToPayment,
  multiOperationsFor,
  notOfThisCart,
  recordedAccountOf,
  requestOptionsArgs,
  requestOptionsFor,
  resolveForPayment,
  stripeClientFor,
  StripeTarget,
  taxCalculationAccountNotSupported,
} from './credentials/account-resolver';
import { StripeSubscriptionService } from './stripe-subscription.service';
import { CartUpdateAction, TypedMoney } from '@commercetools/platform-sdk';

/**
 * Async settlement events that write a Pending authorization to commercetools.
 *
 * They share two behaviors: they are deduplicated on the way in (Stripe does not guarantee
 * ordering and may redeliver), and a commercetools write failure is re-thrown so Stripe
 * retries instead of the divergence being swallowed.
 *
 * `payment_intent.partially_funded` is deliberately NOT a member: it writes no transaction,
 * so a lost event costs an audit line rather than correctness, and re-throwing would cause a
 * retry storm on a frequent event.
 */
const ASYNC_PENDING_EVENTS: readonly StripeEvent[] = [
  StripeEvent.PAYMENT_INTENT__PROCESSING,
  StripeEvent.PAYMENT_INTENT__REQUIRED_ACTION,
];

/**
 * Events that must still persist their interface interaction when the converter produces no
 * transaction, so the event leaves an audit trail instead of being discarded.
 */
const ZERO_TRANSACTION_PERSIST_EVENTS: readonly StripeEvent[] = [
  StripeEvent.CHARGE__SUCCEEDED,
  StripeEvent.PAYMENT_INTENT__PARTIALLY_FUNDED,
];

/**
 * Raised on the `payment_intent.succeeded` path when the cart-address update or the order creation
 * fails. The payment is already captured at this point, so swallowing the failure (HTTP 200) would
 * leave money collected with no order and no retry — a silent paid-without-order state.
 *
 * `processStripeEvent` re-throws this out of its catch so the webhook responds non-2xx and Stripe
 * redelivers the event. The scope is deliberately narrow: only this specific failure escapes, so the
 * global catch behaviour for every other (non-async) event is unchanged and async settlement events —
 * which have their own re-throw rule — are unaffected. The intentional "order NOT created" guards
 * (amount shortfall / version pin) `return` rather than throw, so they never produce this error.
 */
class PaidWithoutOrderError extends Error {
  readonly originalError: unknown;

  constructor(message: string, originalError: unknown) {
    super(message);
    this.name = 'PaidWithoutOrderError';
    this.originalError = originalError;
  }
}

/**
 * Raised when the commercetools Payment a webhook event names cannot be read for the account check because of a
 * transient failure. The check cannot tell a match from a mismatch, so every handler that runs it lets this out of its
 * catch, including the ones that answer 200 for their other failures: the webhook responds non-2xx and Stripe
 * redelivers the event, instead of the event being dropped on a failure a redelivery can outlast. A Payment that does
 * not exist is not raised: redelivering cannot help (ADR-015), so the event is answered 200 with its own line. A real mismatch is not an error and is still answered 200.
 */
class AccountCheckReadError extends Error {
  readonly originalError: unknown;

  constructor(paymentId: string, originalError: unknown) {
    super(`The payment ${paymentId} could not be read for the webhook account check.`);
    this.name = 'AccountCheckReadError';
    this.originalError = originalError;
  }
}

/** For the catches that answer 200: lets an AccountCheckReadError out, so that event alone is redelivered. */
const rethrowIfAccountCheckUnread = (error: unknown): void => {
  if (error instanceof AccountCheckReadError) throw error;
};

/**
 * Whether a handler answers non-2xx for this failed account-check read: processStripeEvent, and the bank-transfer cart
 * freeze that runs after it for the same event. payment_intent.partially_funded keeps its exclusion from redelivery
 * even then: it writes no transaction, and it is frequent enough to cause a retry storm.
 */
const redeliversAccountCheckFailure = (error: unknown, eventType: string): boolean =>
  error instanceof AccountCheckReadError && eventType !== StripeEvent.PAYMENT_INTENT__PARTIALLY_FUNDED;

/** The numeric HTTP status a failed read carries, null when it carries none. A network error carries 0. */
const statusOfReadError = (error: unknown): number | null => {
  const { httpErrorStatus, statusCode, status } = (error ?? {}) as {
    httpErrorStatus?: unknown;
    statusCode?: unknown;
    status?: unknown;
  };
  const numeric = [httpErrorStatus, statusCode, status].find((value) => typeof value === 'number');
  return (numeric as number | undefined) ?? null;
};

/**
 * How a failed account-check read is treated, decided by the structured status and code, never by the message. Only a
 * read that can never succeed is terminal: the payment does not exist (404 or ResourceNotFound). The id taken from the
 * event's metadata is URI-encoded into the read's path, so even a malformed one is a 404. Every other failure is
 * transient, so the event is redelivered: a 5xx, a 409, a 429, a network error or timeout (status 0, or its code only
 * in `cause`), no status or an unknown one, and a 400, 401 or 403 — on this read a 400 is the token endpoint refusing
 * the credentials or their scope — a credential fault that is fixed for the whole deployment, after which a redelivery
 * succeeds. Retrying is the safe direction: a dropped payment_intent.succeeded is a charge with no record. The shared
 * isRetryableCtError is not used here because its policy is different on this read: it treats a 400, 401 or 403 as
 * terminal, where here they are a credential fault that a redelivery outlives. This second policy is set by ADR-029
 * (the account check of SB3-208); isRetryableCtError decides by the same structured status first since SB3-287.
 */
type AccountCheckReadFailure = 'transient' | 'not_found';

const accountCheckReadFailureOf = (error: unknown, status: number | null): AccountCheckReadFailure =>
  status === 404 || (error as { code?: unknown } | null)?.code === 'ResourceNotFound' ? 'not_found' : 'transient';

/** The PaymentIntent an event is about: the object itself, or the one a charge or refund belongs to; null when none. */
const paymentIntentIdOfEvent = (event: Stripe.Event): string | null => {
  const object = event.data.object as { id?: string; payment_intent?: string | { id: string } | null };
  if (event.type.startsWith('payment_intent.')) return object.id ?? null;
  const paymentIntent = object.payment_intent;
  return typeof paymentIntent === 'string' ? paymentIntent : (paymentIntent?.id ?? null);
};

/** The PaymentIntent a refund belongs to; null when it has none. */
const paymentIntentIdOfRefund = (refund: Stripe.Refund): string | null => {
  const paymentIntent = refund.payment_intent;
  return typeof paymentIntent === 'string' ? paymentIntent : (paymentIntent?.id ?? null);
};

/**
 * The commercetools state of a refund's transaction (ADR-034), from the refund's current Stripe status and the state
 * already recorded for it; undefined for a status this connector does not know.
 *
 * `pending` and `requires_action` (Stripe needs the customer's bank details, on rails with no instrument to return to)
 * are Pending: the money has not reached the customer. `succeeded` is Success; `failed` and `canceled` are Failure.
 * A refund recorded as Success that is back in `requires_action` was returned by the customer's bank: the money is with
 * the merchant again, so it is Failure. commercetools allows Success → Failure and Failure → Success, never back to
 * Pending, so a later success is still recorded.
 *
 * A `pending` read never changes a recorded Success or Failure. Stripe moves a succeeded refund the bank returned to
 * `requires_action`, never to `pending`, so a `pending` read after Success is stale — the `refunds.create` answer in
 * refundPayment, or a delivery that read the refund before another recorded its success — and writing Failure would be
 * permanent: Stripe sends no further event for a succeeded refund. After Failure, Pending cannot be written.
 */
export const refundTransactionState = (
  status: string | null | undefined,
  recorded: string | undefined,
): PaymentStatus | undefined => {
  switch (status) {
    case 'pending':
      if (recorded === PaymentStatus.SUCCESS) return PaymentStatus.SUCCESS;
      if (recorded === PaymentStatus.FAILURE) return PaymentStatus.FAILURE;
      return PaymentStatus.PENDING;
    case 'requires_action':
      if (recorded === PaymentStatus.SUCCESS || recorded === PaymentStatus.FAILURE) return PaymentStatus.FAILURE;
      return PaymentStatus.PENDING;
    case 'succeeded':
      return PaymentStatus.SUCCESS;
    case 'failed':
    case 'canceled':
      return PaymentStatus.FAILURE;
    default:
      return undefined;
  }
};

/** The fields of an account-check read failure line: where it happened and the status, never the error's message. */
const accountCheckReadFields = (
  event: Stripe.Event,
  target: StripeTarget,
  paymentId: string,
  status: number | null,
) => ({
  eventId: event.id,
  eventType: event.type,
  paymentId,
  stripePaymentIntentId: paymentIntentIdOfEvent(event),
  account: target.account ?? null,
  status,
});

/**
 * The line for an account-check read that a redelivery cannot fix. At error on payment_intent.succeeded, where it means
 * a charge taken with no commercetools Payment to record it, so an operator can alert on it; at warn otherwise.
 */
const logPaymentNotFoundForAccountCheck = (
  event: Stripe.Event,
  target: StripeTarget,
  paymentId: string,
  failure: Exclude<AccountCheckReadFailure, 'transient'>,
  status: number | null,
): void => {
  const message =
    '[STRIPE_PAYMENT_NOT_FOUND] The payment a webhook event names does not exist. Nothing written, not redelivered.';
  const fields = { ...accountCheckReadFields(event, target, paymentId, status), failure };
  if (event.type === StripeEvent.PAYMENT_INTENT__SUCCEEDED) {
    log.error(message, fields);
  } else {
    log.warn(message, fields);
  }
};

/**
 * The log fields naming where a call went: the account and, when given, the store key. Empty for the default account,
 * so a single-account deployment logs exactly what it logged before multi-account mode.
 */
const accountTrace = (target: StripeTarget, storeKey?: string): Record<string, string | undefined> =>
  target.account ? { ...(storeKey === undefined ? {} : { storeKey }), account: target.account } : {};

/** The store key in an event object's metadata, for the account-check log lines; null when absent. */
const storeKeyOfEvent = (event: Stripe.Event): string | null =>
  (event.data.object as { metadata?: Stripe.Metadata | null }).metadata?.[METADATA_STORE_KEY_FIELD] ?? null;

/** The Stripe Tax calculation references the Stripe Tax connector for commercetools wrote on the cart. Only exactly one is sent. */
const taxCalculationReferencesOf = (cart: Cart): string[] | undefined =>
  cart.custom?.fields?.[CT_CUSTOM_FIELD_TAX_CALCULATIONS] as string[] | undefined;

/**
 * The name of a removed payment method option as it may be logged. The name is written by the caller, so anything
 * but a plain lower-case method.option pair — too long, or with any other character — becomes a placeholder, and
 * nothing caller-written needs escaping. Stripe's longest option name today has 41 characters.
 */
const loggableOptionName = (name: string): string =>
  /^[a-z0-9_]{1,64}\.[a-z0-9_]{1,64}$/.test(name) ? name : '(unrecognised name)';

/**
 * Whether a capture exceeds what is still capturable by its fraction of the Stripe unit alone (MGA): its whole part fits,
 * only its rounding up does not — `down(amount) ≤ left < up(amount)` — so it may take exactly what is left (ADR-031 §2,
 * SB3-307 R-232). A whole amount has no fraction, so a whole-unit excess (102.00 against 101) is never absorbed: it is a
 * real excess, sent as asked for Stripe to refuse. Nothing left → never.
 */
const absorbsFraction = (centAmount: number, currencyCode: string, left: number): boolean =>
  left > 0 &&
  toStripeAmount(centAmount, currencyCode, 'down') <= left &&
  left < toStripeAmount(centAmount, currencyCode, 'up');

/**
 * Stripe refused an idempotency key reused with other parameters (`idempotency_error`, measured in test mode
 * 2026-12-14) — not a key still in use by another request (`invalid_request_error` / `idempotency_key_in_use`).
 */
const isIdempotencyMismatch = (error: unknown): boolean =>
  (error as { rawType?: string } | null)?.rawType === 'idempotency_error';

export class StripePaymentService extends AbstractPaymentService {
  private stripeEventConverter: StripeEventConverter;
  private customerService: StripeCustomerService;
  private paymentCreationService: CtPaymentCreationService;

  constructor(opts: StripePaymentServiceOptions) {
    super(opts.ctCartService, opts.ctPaymentService, opts.ctOrderService);
    this.stripeEventConverter = new StripeEventConverter();
    this.customerService = new StripeCustomerService(opts.ctCartService, opts.ctPaymentService);
    this.paymentCreationService = new CtPaymentCreationService({
      ctCartService: opts.ctCartService,
      ctPaymentService: opts.ctPaymentService,
    });
  }

  /**
   * Get configurations
   *
   * @remarks
   * Implementation to provide mocking configuration information
   *
   * @returns Promise with mocking object containing configuration information
   */
  public async config(): Promise<ConfigResponse> {
    const config = getConfig();
    if (!config.multiAccountEnabled) {
      return { environment: config.mockEnvironment, publishableKey: config.stripePublishableKey };
    }
    // Stripe.js must act on the account this cart pays into: the cart's account, not its store's current routing,
    // because a cart that already has a payment stays on that payment's account (ADR-029). A cart that cannot be
    // paid is refused here too, so the page never loads Stripe.js on another account.
    const cart = await this.ctCartService.getCart({ id: getCartIdFromContext() });
    const target = await this.customerService.resolveCartTarget(cart);
    return {
      environment: config.mockEnvironment,
      publishableKey: target.set?.publishableKey ?? config.stripePublishableKey,
      // Only where the server itself sends Stripe-Account: a connected account of a platform set.
      ...(target.stripeAccount && { stripeAccount: target.stripeAccount }),
    };
  }

  /**
   * Get status
   *
   * @remarks
   * Implementation to provide mocking status of external systems
   *
   * @returns Promise with mocking data containing a list of status from different external systems
   */
  public async status(): Promise<StatusResponse> {
    const handler = await statusHandler({
      timeout: getConfig().healthCheckTimeout,
      log: appLogger,
      checks: [
        healthCheckCommercetoolsPermissions({
          requiredPermissions: [
            'manage_payments',
            'view_sessions',
            'view_api_clients',
            'manage_orders',
            'introspect_oauth_tokens',
            'manage_checkout_payment_intents',
            'manage_types',
            // Multi-account mode reads and writes its configuration in Custom Objects (ADR-029).
            ...(getConfig().multiAccountEnabled ? ['manage_key_value_documents'] : []),
          ],
          ctAuthorizationService: paymentSDK.ctAuthorizationService,
          projectKey: getConfig().projectKey,
        }),
        async () => {
          try {
            const paymentMethods = await stripeApi().paymentMethods.list({
              limit: 3,
            });
            return {
              name: 'Stripe Status check',
              status: 'UP',
              message: 'Stripe api is working',
              details: {
                paymentMethods,
              },
            };
          } catch (e) {
            return {
              name: 'Stripe Status check',
              status: 'DOWN',
              message: 'The mock paymentAPI is down for some reason. Please check the logs for more details.',
              details: {
                error: redactError(e),
              },
            };
          }
        },
      ],
      metadataFn: async () => ({
        name: packageJSON.name,
        description: packageJSON.description,
        '@commercetools/connect-payments-sdk': packageJSON.dependencies['@commercetools/connect-payments-sdk'],
        stripe: packageJSON.dependencies['stripe'],
      }),
    })();

    return handler.body;
  }

  /**
   * Get supported payment components
   *
   * @remarks
   * Implementation to provide the mocking payment components supported by the processor.
   *
   * @returns Promise with mocking data containing a list of supported payment components
   */
  public async getSupportedPaymentComponents(): Promise<SupportedPaymentComponentsSchemaDTO> {
    return {
      dropins: [
        {
          type: 'embedded',
        },
      ],
      components: [],
    };
  }

  /**
   * Capture payment in Stripe, supporting multicapture (multiple partial captures).
   *
   * @remarks
   * Supports capturing the total or a partial amount multiple times, as allowed by Stripe.
   * Partial captures are only allowed when multi-operations is on: STRIPE_ENABLE_MULTI_OPERATIONS for the default
   * account, the credential set's own capability in multi-account mode. Runs on the account recorded on the payment.
   *
   * @param {CapturePaymentRequest} request - Information about the ct payment and the amount.
   * @returns Promise with data containing operation status and PSP reference
   */
  public async capturePayment(request: CapturePaymentRequest): Promise<PaymentProviderModificationResponse> {
    // What this attempt sent, for the warning below when Stripe refuses its key (SB3-307, R-234).
    let attempt: { stripeAmount: number; sequence: number; target: StripeTarget } | undefined;
    try {
      if (this.requestCurrencyDiffers(request, 'capture')) return this.rejectedModification(request.payment);
      const target = await this.targetForBackoffice(request.payment, 'capture');
      if (!target) return this.rejectedModification(request.payment);
      const multiOperations = multiOperationsFor(target);
      const paymentIntentId = request.payment.interfaceId as string;
      const amountToBeCaptured = request.amount.centAmount;
      // Stripe units for the PaymentIntent (SB3-285); the idempotency key below keeps the commercetools amount.
      // Scaled by the currency the payment is in, never the request's: request.amount.currencyCode is a free string
      // from the operations body, and a wrong one must not move the amount 100x.
      const paymentCurrency = request.payment.amountPlanned.currencyCode;
      const stripePaymentIntent: Stripe.PaymentIntent = await stripeClientFor(target).paymentIntents.retrieve(
        paymentIntentId,
        ...requestOptionsArgs(target),
      );
      // A capture is what the payer pays: a fraction of the Stripe unit (MGA) is rounded up. Partial captures that
      // each rounded up could then ask for more than the authorization holds (2 x 50.25 → 51 + 51 against 101), so a
      // capture whose fraction alone exceeds what is still capturable takes exactly the rest (ADR-031 §2, SB3-307
      // R-232). Any other excess, a whole-unit one included, is real: it goes to Stripe as asked and Stripe refuses it,
      // instead of being shrunk to fit and reported APPROVED.
      let amountToBeCapturedStripe = toStripeAmount(amountToBeCaptured, paymentCurrency);
      if (
        stripeAmountMayRound(paymentCurrency) &&
        absorbsFraction(amountToBeCaptured, paymentCurrency, stripePaymentIntent.amount_capturable)
      ) {
        amountToBeCapturedStripe = stripePaymentIntent.amount_capturable;
      }

      if (!request.payment.amountPlanned.centAmount) {
        throw new Error('Payment amount is not set');
      }

      const cartTotalAmount = request.payment.amountPlanned.centAmount;
      // Compared in Stripe units: amount_received is Stripe's, the other two are commercetools'.
      const isPartialCapture =
        stripePaymentIntent.amount_received + amountToBeCapturedStripe <
        toStripeAmount(cartTotalAmount, paymentCurrency);

      // Check if partial capture is attempted without multicapture enabled
      if (isPartialCapture && !multiOperations) {
        log.error('Partial capture attempted without STRIPE_ENABLE_MULTI_OPERATIONS enabled', {
          paymentId: paymentIntentId,
          amountToBeCaptured,
          amountReceived: stripePaymentIntent.amount_received,
          cartTotalAmount,
        });
        throw new Error(
          'Partial captures require STRIPE_ENABLE_MULTI_OPERATIONS=true and multicapture support in your Stripe account',
        );
      }

      // Same shape as the refund key: a retry sees the same number of recorded Charge transactions and
      // is deduplicated, while a later partial capture of the same amount is counted apart. If a retry's
      // parameters changed (the first capture went through and final_capture flipped), Stripe refuses the
      // reused key instead of capturing twice.
      //
      // Residual, the refund key's own: two captures of the same amount requested before the first one's
      // Charge is recorded (charge.updated records it, asynchronously) look like a retry and merge into
      // one. Under-capturing is the safe direction; ADR-030 states it.
      //
      // The authorization's state is in the key too: Stripe replays a refusal for the same key for 24 hours,
      // so a capture refused before the authorization completed must get a new key once its state moves.
      // Limit (ADR-030): a capture that went through but whose response was lost, retried after the
      // authorization's state moved and before its Charge is recorded, gets a new key. Today, with no key,
      // every retry does.
      const captureSequence = (request.payment.transactions ?? []).filter((tx) => tx.type === 'Charge').length;
      attempt = { stripeAmount: amountToBeCapturedStripe, sequence: captureSequence, target };
      const response = await stripeClientFor(target).paymentIntents.capture(
        paymentIntentId,
        {
          amount_to_capture: amountToBeCapturedStripe,
          // The same flag as the check above: a partial capture sent as final would release the rest of the
          // authorization, money the merchant could then no longer capture.
          ...(isPartialCapture &&
            multiOperations && {
              final_capture: false,
            }),
        },
        requestOptionsFor(target, {
          idempotencyKey: idempotencyKey(
            'capture',
            [
              request.payment.id,
              amountToBeCaptured,
              captureSequence,
              authorizationFingerprint(request.payment.transactions),
            ],
            target.account,
          ),
        }),
      );

      log.info(`Payment modification completed.`, {
        paymentId: paymentIntentId,
        action: PaymentTransactions.CHARGE,
        result: PaymentModificationStatus.APPROVED,
        trackingId: response.id,
        isPartialCapture: isPartialCapture,
        multiOperationsEnabled: multiOperations,
        ...accountTrace(target),
      });

      return {
        outcome: PaymentModificationStatus.APPROVED,
        pspReference: response.id,
      };
    } catch (error) {
      this.warnIfKeyReusedWithOtherAmount('capture', request, attempt, error);
      log.error('Error capturing payment in Stripe', this.backofficeErrorDetails(request.payment, error));
      return this.rejectedModification(request.payment);
    }
  }

  /**
   * The account an operation on an existing payment goes to: the one recorded on it, the default account when none
   * is (ADR-029). An account that is malformed or no longer configured is refused here, before any Stripe call, and
   * the operation is answered rejected; it is never sent to another account.
   */
  private async targetForBackoffice(payment: Payment, operation: string): Promise<StripeTarget | undefined> {
    const resolution = await resolveForPayment(payment);
    if (resolution.ok) return resolution.target;
    log.error('The account recorded on the payment cannot be used; the operation is rejected.', {
      operation,
      paymentId: payment.id,
      reason: resolution.reason,
      account: recordedAccountOf(payment) ?? null,
    });
    return undefined;
  }

  /**
   * SB3-307 (R-234, ADR-031 §6). Where the Stripe amount depends on the live state (MGA's fraction clamp and closing
   * refund), a retry after a lost response — or a distinct operation that shares the key (KI-051, KI-060) — can
   * compute another amount under the same key, and Stripe refuses the key. The operation is answered REJECTED, as
   * before: whether the first one went through cannot be told apart from another operation made under that key, so
   * nothing is recovered and nothing is executed twice. This warning says so, with what the operator needs to check
   * the payment in Stripe.
   */
  private warnIfKeyReusedWithOtherAmount(
    operation: 'capture' | 'refund',
    request: CapturePaymentRequest | RefundPaymentRequest,
    attempt: { stripeAmount: number; sequence: number; target: StripeTarget } | undefined,
    error: unknown,
  ): void {
    if (!attempt || !stripeAmountMayRound(request.payment.amountPlanned.currencyCode)) return;
    if (!isIdempotencyMismatch(error)) return;
    log.warn(
      `The ${operation} was refused: its idempotency key was already used with another amount. The earlier ${operation} under this key may have gone through — check the payment in Stripe before retrying.`,
      {
        paymentId: request.payment.id,
        paymentIntentId: request.payment.interfaceId,
        requestedCentAmount: request.amount.centAmount,
        stripeAmount: attempt.stripeAmount,
        sequence: attempt.sequence,
        ...accountTrace(attempt.target),
      },
    );
  }

  /**
   * The refund amount in Stripe units (SB3-285, ADR-031 §2). A refund goes back to the payer, so a fraction of the
   * Stripe unit (MGA) is rounded down: never more back than asked. Partial refunds rounded down could then leave a
   * fraction of an ariary that no request reaches (2 x 50.25 → 50 + 50 against 101), so a refund that, rounded up,
   * reaches what is still refundable on the charge is the closing one and refunds exactly that rest. Only currencies
   * whose conversion rounds read the charge; every other currency is converted as before, with no extra Stripe call.
   */
  private async refundStripeAmount(request: RefundPaymentRequest, target: StripeTarget): Promise<number> {
    const currency = request.payment.amountPlanned.currencyCode;
    const amount = request.amount.centAmount;
    if (!stripeAmountMayRound(currency)) return toStripeAmount(amount, currency);

    const paymentIntent = await stripeClientFor(target).paymentIntents.retrieve(
      request.payment.interfaceId as string,
      { expand: ['latest_charge'] },
      ...requestOptionsArgs(target),
    );
    const charge = paymentIntent.latest_charge as Stripe.Charge | null;
    const refundable = charge && typeof charge === 'object' ? charge.amount_captured - charge.amount_refunded : 0;
    const roundedUp = toStripeAmount(amount, currency, 'up');
    // The closing refund is the one that, rounded up, is exactly what is refundable (50.25 against 51 → 51): only its
    // fraction is absorbed (SB3-307 R-232). Any other request is rounded down and sent as asked; a real excess, a
    // whole-unit one included (51.00 against 50), is refused by Stripe instead of being shrunk to fit.
    if (roundedUp === refundable) return refundable;
    return toStripeAmount(amount, currency, 'down');
  }

  /**
   * SB3-285 (ADR-031 §5): a capture or refund must be in the currency of the payment it acts on. A commercetools payment
   * and its PaymentIntent have exactly one currency (split tender is separate payments), so a request naming another
   * one is a caller error; it is refused before Stripe is called. The amount is scaled by the payment's currency in any
   * case, so this check is defence in depth, not the only barrier.
   */
  private requestCurrencyDiffers(
    request: { payment: Payment; amount: { currencyCode: string } },
    operation: 'capture' | 'refund',
  ): boolean {
    const requested = (request.amount.currencyCode ?? '').toUpperCase();
    const paymentCurrency = (request.payment.amountPlanned.currencyCode ?? '').toUpperCase();
    // Fail-safe: a request or a payment with no currency cannot be scaled, so it is refused even when both are empty.
    if (requested && requested === paymentCurrency) return false;
    log.error(`${operation} rejected: the requested currency differs from the payment's currency.`, {
      paymentId: request.payment.id,
      requestedCurrency: request.amount.currencyCode,
      paymentCurrency: request.payment.amountPlanned.currencyCode,
    });
    return true;
  }

  private rejectedModification(payment: Payment): PaymentProviderModificationResponse {
    return { outcome: PaymentModificationStatus.REJECTED, pspReference: payment.interfaceId as string };
  }

  /**
   * What a failed backoffice call logs. In multi-account mode it also names the payment and the account it was sent
   * to, so a wrong account (Stripe answers resource_missing) is visible; with it off, exactly the line as before.
   */
  private backofficeErrorDetails(payment: Payment, error: unknown): Record<string, unknown> {
    if (!getConfig().multiAccountEnabled) return { error: redactError(error) };
    return { error: redactError(error), paymentId: payment.id, account: recordedAccountOf(payment) ?? null };
  }

  /**
   * Cancel payment in Stripe.
   *
   * @param {CancelPaymentRequest} request - contains amount and {@link https://docs.commercetools.com/api/projects/payments | Payment } defined in composable commerce
   * @returns Promise with mocking data containing operation status and PSP reference
   */
  public async cancelPayment(request: CancelPaymentRequest): Promise<PaymentProviderModificationResponse> {
    try {
      const target = await this.targetForBackoffice(request.payment, 'cancel');
      if (!target) return this.rejectedModification(request.payment);
      const paymentIntentId = request.payment.interfaceId as string;
      // A PaymentIntent is cancelled once, so the payment identifies the operation. The authorization's state
      // is in the key so that a cancel Stripe refused while the payment was mid-flight is retried, not
      // replayed as refused for 24 hours, once that state moves.
      const response = await stripeClientFor(target).paymentIntents.cancel(
        paymentIntentId,
        {},
        requestOptionsFor(target, {
          idempotencyKey: idempotencyKey(
            'cancel',
            [request.payment.id, authorizationFingerprint(request.payment.transactions)],
            target.account,
          ),
        }),
      );

      log.info(`Payment modification completed.`, {
        paymentId: paymentIntentId,
        action: PaymentTransactions.CANCEL_AUTHORIZATION,
        result: PaymentModificationStatus.APPROVED,
        trackingId: response.id,
        ...accountTrace(target),
      });

      return { outcome: PaymentModificationStatus.APPROVED, pspReference: response.id };
    } catch (error) {
      log.error('Error canceling payment in Stripe', this.backofficeErrorDetails(request.payment, error));
      return this.rejectedModification(request.payment);
    }
  }

  /**
   * Refund payment in Stripe.
   *
   * @remarks
   * Creates a refund in Stripe and records it in commercetools at once (ADR-034 §5); the refund events then keep its
   * state. Refunds, one or several, do not depend on STRIPE_ENABLE_MULTI_OPERATIONS.
   *
   * @param {RefundPaymentRequest} request - contains amount and {@link https://docs.commercetools.com/api/projects/payments | Payment } defined in composable commerce
   * @returns Promise with mocking data containing operation status and PSP reference
   */
  public async refundPayment(request: RefundPaymentRequest): Promise<PaymentProviderModificationResponse> {
    // What this attempt sent, for the warning below when Stripe refuses its key (SB3-307, R-234).
    let attempt: { stripeAmount: number; sequence: number; target: StripeTarget } | undefined;
    try {
      if (this.requestCurrencyDiffers(request, 'refund')) return this.rejectedModification(request.payment);
      const target = await this.targetForBackoffice(request.payment, 'refund');
      if (!target) return this.rejectedModification(request.payment);
      const paymentIntentId = request.payment.interfaceId as string;
      const amount = request.amount.centAmount;

      // metadata: the ONLY way a later refund event can find its commercetools payment.
      //
      // Measured 2026-08-05: a `refund.updated` event carries `metadata: {}`. The Refund object does
      // not inherit the PaymentIntent's metadata, so getCtPaymentId — which every other handler relies
      // on — returns undefined and the event is skipped. Stamping it here makes the refund
      // self-describing, matching what ct-payment-creation.service does for PaymentIntents.
      //
      // A refund issued from the Stripe Dashboard does not carry this; its events are routed through
      // its PaymentIntent's stamp instead (ctPaymentIdOfRefund, ADR-034 §3).
      //
      // idempotencyKey: without one, a retried commercetools refundPayment — a client retry, a proxy
      // replay, a redelivery — issued a SECOND real refund against the same payment. A random key only
      // dedupes the SDK's own internal retries and does nothing for a caller that retries; for refunds
      // that difference is money. This key is the model every other key in the connector follows.
      //
      // The sequence number is what makes a DETERMINISTIC key safe here. Keying on payment + amount
      // alone would collapse two legitimate partial refunds of the same value — a real
      // scenario, since this connector supports multi-refund — returning the first refund and leaving
      // the merchant believing both went out. Counting the Refund transactions already recorded on the
      // payment separates two refunds of the same value: a genuine second refund is issued after the
      // first is recorded and gets its own key.
      //
      // What the key does NOT cover (ADR-034 §5, accepted): a caller that retries after losing the response. The
      // refund is recorded in commercetools as soon as Stripe accepts it (below), so a retry that re-reads the
      // payment counts it and gets a new key: Stripe issues a SECOND real refund. A retry cannot be told apart from
      // a genuine second refund of the same amount from the payment alone; the base behaved the same once the
      // webhook had recorded the first. A key the caller supplies is the robust fix, left as a follow-up. Only a
      // retry that reuses the payment as read before the first attempt (same count) is deduplicated.
      //
      // Residual: two concurrent first-time refunds of equal amount collapse into one, the safe direction.
      const refundSequence = (request.payment.transactions ?? []).filter((tx) => tx.type === 'Refund').length;

      // A refund commercetools shows as Failure may still be on its way to the customer: after their bank returned it,
      // Stripe pays it out again once they give new details, and commercetools cannot go back to Pending (ADR-034 §1).
      // Issuing another refund then would refund the customer twice. Only Failure refunds are read, so the usual path
      // makes no extra call.
      const stillOpen = await this.refundStillOpenInStripe(request.payment, target);
      if (stillOpen) {
        log.error(
          '[STRIPE_REFUND_STILL_OPEN] A refund recorded as failed is still open in Stripe. New refund refused.',
          {
            paymentId: request.payment.id,
            refundId: stillOpen.id,
            status: stillOpen.status,
            ...accountTrace(target),
          },
        );
        return this.rejectedModification(request.payment);
      }
      // REFUND DESTINATION is deliberately not configurable. A bank-transfer refund can return to the
      // shopper's bank account or to their Stripe cash balance, and Stripe's default is used as-is.
      //
      // A per-market toggle is parked, not forgotten — worth revisiting only if a concrete
      // opportunity asks for it. Adding `origin` here without that demand would be config nobody
      // set and nobody tested. See ADR-011.
      const refundAmount = await this.refundStripeAmount(request, target);
      attempt = { stripeAmount: refundAmount, sequence: refundSequence, target };
      const response = await stripeClientFor(target).refunds.create(
        {
          payment_intent: paymentIntentId,
          // Stripe units (SB3-285), scaled by the payment's currency, not the request's (a free string in the
          // operations body); the idempotency key keeps the commercetools amount.
          amount: refundAmount,
          metadata: { [METADATA_PAYMENT_ID_FIELD]: request.payment.id },
        },
        requestOptionsFor(target, {
          idempotencyKey: idempotencyKey('refund', [request.payment.id, amount, refundSequence], target.account),
        }),
      );

      log.info(`Payment modification completed.`, {
        paymentId: request.payment.id,
        action: PaymentTransactions.REFUND,
        result: PaymentModificationStatus.APPROVED,
        trackingId: response.id,
        ...accountTrace(target),
      });

      // Recorded now, not only when refund.created arrives, so the next refund's sequence above counts this one even
      // if it is requested before the webhook is delivered: a stale count would give a genuine later refund of the
      // same amount this refund's key, and Stripe would replay this refund instead of issuing it (SB3-293 N-1). The
      // refund events then match this transaction by the refund's id. The money has moved either way, so a failure
      // here is logged and the refund still reported: the refund events record it.
      try {
        await this.recordRefund(await this.ctPaymentService.getPayment({ id: request.payment.id }), response);
      } catch (recordError) {
        log.warn('Refund issued in Stripe but not yet recorded in commercetools; the refund events will record it.', {
          paymentId: request.payment.id,
          refundId: response.id,
          error: redactError(recordError),
        });
      }

      return { outcome: PaymentModificationStatus.RECEIVED, pspReference: response.id };
    } catch (error) {
      this.warnIfKeyReusedWithOtherAmount('refund', request, attempt, error);
      log.error('Error refunding payment in Stripe', this.backofficeErrorDetails(request.payment, error));
      return this.rejectedModification(request.payment);
    }
  }

  /**
   * Reverse payment
   *
   * @remarks
   * Abstract method to execute payment reversals in support of automated reversals to be triggered by checkout api. The actual invocation to PSPs should be implemented in subclasses
   *
   * @param request
   * @returns Promise with outcome containing operation status and PSP reference
   */
  public async reversePayment(request: ReversePaymentRequest): Promise<PaymentProviderModificationResponse> {
    const hasCharge = this.ctPaymentService.hasTransactionInState({
      payment: request.payment,
      transactionType: 'Charge',
      states: ['Success'],
    });
    const hasRefund = this.ctPaymentService.hasTransactionInState({
      payment: request.payment,
      transactionType: 'Refund',
      states: ['Success', 'Pending'],
    });
    const hasCancelAuthorization = this.ctPaymentService.hasTransactionInState({
      payment: request.payment,
      transactionType: 'CancelAuthorization',
      states: ['Success', 'Pending'],
    });

    const wasPaymentReverted = hasRefund || hasCancelAuthorization;

    if (hasCharge && !wasPaymentReverted) {
      return this.refundPayment({
        payment: request.payment,
        merchantReference: request.merchantReference,
        amount: request.payment.amountPlanned,
      });
    }

    const hasAuthorization = this.ctPaymentService.hasTransactionInState({
      payment: request.payment,
      transactionType: 'Authorization',
      states: ['Success'],
    });
    if (hasAuthorization && !wasPaymentReverted) {
      return this.cancelPayment({ payment: request.payment });
    }

    throw new ErrorInvalidOperation('There is no successful payment transaction to reverse.');
  }

  /**
   * Creates a payment intent using the Stripe API and create commercetools payment with Initial transaction.
   *
   * @param options - Optional configuration including paymentMethodOptions from frontend
   * @return Promise<PaymentResponseSchemaDTO> A Promise that resolves to a PaymentResponseSchemaDTO object containing the client secret and payment reference.
   */
  public async createPaymentIntent(options?: {
    paymentMethodOptions?: Record<string, Record<string, unknown>>;
  }): Promise<PaymentResponseSchemaDTO> {
    try {
      const config = getConfig();
      const cart = await this.ctCartService.getCart({ id: getCartIdFromContext() });
      // The account this purchase goes to, resolved once: the customer, the PaymentIntent, its metadata and the
      // commercetools Payment all use it. A store that cannot take payments is refused here, before any Stripe call.
      const target = await this.customerService.resolveCartTarget(cart);
      this.refuseTaxCalculationOffDefaultAccount(cart, target);

      // Per-cart behavior rules: STRIPE_PAYMENT_BEHAVIOR_RULES with multi-account mode off, the rules document with
      // it on. With no rule matching, both are undefined and every value below falls back to the flat env vars,
      // which is what keeps the PaymentIntent params byte-identical.
      const behavior = await resolveCartBehavior(cart);
      const behaviorRule = behavior.bounded?.rule;
      if (behavior.bounded) {
        // Log the discriminator alongside the rule: without it an operator can see that some rule
        // matched but not which map entry produced it. Merchant config, never a Stripe payload.
        log.info('Resolved per-cart payment behavior rule.', {
          cartId: cart.id,
          discriminator: behavior.bounded.key,
          rule: behavior.bounded.rule,
        });
      }

      // The rule whose fields NAME A DESTINATION. TWO fields are read from it: `flowType` (drives
      // applyPiFirstOverride below) and `euBankTransferCountry` (chooses which of the merchant's bank
      // accounts a shopper wires funds to). A third, `bankTransfer`, was removed in a638d4b — whether
      // the rail exists at all is a Stripe Dashboard setting, not a connector flag.
      //
      // Contrast behaviorRule above. The distinction is NOT "changes PaymentIntent parameters" — the
      // capture method and the save mandate are PaymentIntent parameters too. It is bounded choice:
      // behaviorRule only lets a shopper SELECT AMONG policies the merchant already authored, while
      // these two name where money and instructions go. See extractCountry's docblock.
      //
      // The trusted half of resolveCartBehavior, NOT behaviorRule: all three must be
      // unselectable by a shopper-typed billing country, the two bank
      // transfer fields included. The two resolutions differ only for a cart with no
      // cart.country whose billing country happens to match a rule key.
      //
      // On flowType specifically: the enabler consumes the copy returned by initializeCartPayment, not
      // this one, and uses it to decide whether to create the PaymentIntent before mount.
      const trustedRule = behavior.trusted?.rule;
      const flowType = trustedRule?.flowType ?? config.stripePaymentFlow;
      // Where the resolved value came from, for the discard log only. This mirrors
      // resolveSetupFutureUsage's rule-wins branch exactly: ONLY 'off_session'/'on_session' from a
      // rule beat the global value, because the disabling spellings ('', 'none', 'null', 'undefined')
      // make it return undefined and then there is nothing left to discard. If that branch changes,
      // change this with it — a rule matching on flowType alone must report 'global', not its own key.
      const ruleSuppliedSetupFutureUsage =
        behaviorRule?.setupFutureUsage === 'off_session' || behaviorRule?.setupFutureUsage === 'on_session';
      const setupFutureUsage = this.applyPiFirstOverride(
        flowType,
        this.resolveSetupFutureUsage(behaviorRule, cart.id),
        {
          cartId: cart.id,
          valueSource: ruleSuppliedSetupFutureUsage ? 'rule' : 'global',
          ruleKey: ruleSuppliedSetupFutureUsage ? behavior.bounded?.key : undefined,
        },
      );
      // The rule's captureMethod is validated at startup, so it needs no cast. Only the flat env
      // var does — it is unvalidated legacy config.
      const captureMethod = behaviorRule?.captureMethod ?? (config.stripeCaptureMethod as CaptureMethod);
      const customer = await this.customerService.getCtCustomer(cart.customerId!);
      const amountPlanned = await this.ctCartService.getPaymentAmount({ cart });
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const shippingAddress = this.customerService.getStripeCustomerAddress(
        cart.shippingAddress,
        customer?.addresses[0],
      );
      const stripeCustomerId = await this.customerService.stripeCustomerIdForPurchase(cart, customer, target);

      // Tax calculation integration
      const taxCalculationReferences = taxCalculationReferencesOf(cart);
      const taxCalculationCount = taxCalculationReferences?.length ?? 0;
      const hasSingleTaxCalculation = taxCalculationCount === 1;
      const hasTaxCalculations = taxCalculationCount > 0;

      // Keep only the options a storefront request may set, merge them under the backend defaults, THEN
      // take back the one key the storefront must never own.
      //
      // paymentMethodOptions arrives as an unvalidated Record<string, Record<string, unknown>> on the
      // POST /payments body (dtos/stripe-payment.dto.ts), from whoever holds the shopper's session. At
      // Stripe a per-method value overrides the PaymentIntent's own setting — a card capture_method
      // 'manual' turns an automatic-capture merchant's payment into an authorisation nobody captures — so
      // storefrontPaymentMethodOptions keeps only the allowlisted pairs, and removes the rest without
      // refusing the request.
      //
      // customer_balance is the one key it passes on, because applyBankTransferOverride owns it. Applied
      // AFTER the merge, it stops a browser from setting funding_type, bank_transfer.type and
      // eu_bank_transfer.country itself — choosing the bank account the money is wired to, which is
      // exactly what payment-behavior-resolver.ts's trust boundary exists to keep away from shopper
      // input. The client's selection is a hint; the authority is the merchant's rule.
      //
      // NOTE this no longer gates the RAIL, only the IBAN. Bank transfer availability is a Stripe
      // Dashboard setting resolved through automatic_payment_methods, so there is nothing here to
      // enable — see applyBankTransferOverride and getBankTransferOptions.
      const storefrontOptions = this.storefrontPaymentMethodOptions(options?.paymentMethodOptions, cart.id);
      const paymentMethodOptions = this.applyBankTransferOverride(
        this.mergePaymentMethodOptions(storefrontOptions, target),
        {
          currencyCode: amountPlanned.currencyCode,
          euBankTransferCountry: trustedRule?.euBankTransferCountry,
          cartId: cart.id,
        },
      );

      // NOTHING is overridden here for bank transfer, and that absence replaces a block that used to
      // force capture_method 'automatic' and discard setup_future_usage whenever a cart was "eligible".
      //
      // Both forces existed to stop a global STRIPE_CAPTURE_METHOD / STRIPE_SAVED_PAYMENT_METHODS_CONFIG
      // from excluding customer_balance behind the merchant's back. Measured 2026-08-05, that exclusion
      // is Stripe's own and is perfectly informative: capture_method 'manual' or a setup_future_usage
      // mandate simply drops customer_balance out of payment_method_types, so the tab does not render
      // and every other method still works. Rewriting a merchant's capture policy to restore a
      // rail they never explicitly asked for was the more surprising behavior of the two — and it
      // changed capture for EVERY method on the cart, since capture_method is PaymentIntent-level.
      //
      // A merchant who wants bank transfer in one market now says so directly, with the fields that
      // already existed: {"DE":{"captureMethod":"automatic"}}. See validateBehaviorRule.
      const effectiveCaptureMethod: CaptureMethod = captureMethod;
      const effectiveSetupFutureUsage = setupFutureUsage;

      const paymentIntentParams = this.buildPaymentIntentCreateParams({
        cart,
        amountPlanned,
        stripeCustomerId,
        setupFutureUsage: effectiveSetupFutureUsage,
        captureMethod: effectiveCaptureMethod,
        paymentMethodOptions,
        taxCalculationReference: hasSingleTaxCalculation ? taxCalculationReferences![0] : undefined,
      });

      // The key is derived from the cart's id, its ended attempts and the params; see
      // paymentIntentIdempotency for why, and for the random-key fallback.
      const { cartPayments, key } = await this.paymentIntentIdempotency(cart, paymentIntentParams, target);

      const paymentIntent = await stripeClientFor(target).paymentIntents.create(
        paymentIntentParams,
        requestOptionsFor(target, { idempotencyKey: key }),
      );

      log.info(`Stripe PaymentIntent created.`, {
        ctCartId: cart.id,
        stripePaymentIntentId: paymentIntent.id,
        // Multi-account mode only: which store and account this payment belongs to.
        ...accountTrace(target, (cart as CartWithStore).store?.key),
        // Tax calculation integration
        ...(hasTaxCalculations && {
          hasTaxCalculations,
          taxCalculationCount,
        }),
        // The storefront methods that passed the filter; what was removed is in the warning logged before.
        // customer_balance is listed when it was sent, although applyBankTransferOverride discarded it.
        ...(storefrontOptions && {
          frontendPaymentMethodOptions: Object.keys(storefrontOptions),
        }),
      });

      const paymentReference = await this.keepOrCreateCtPayment({
        cart,
        cartPayments,
        paymentIntent,
        amountPlanned,
        target,
      });

      // THE CART IS NOT FROZEN HERE ANY MORE, and the removal is the point rather than an omission.
      //
      // Freezing on PaymentIntent creation was harmless under the deferred flow, where the
      // PaymentIntent was created when the shopper pressed pay. Under pi_first it is created when the
      // payment page MOUNTS — so the cart was frozen before the shopper picked a method, chose
      // shipping, or clicked anything, and nothing ever unfroze it. Measured in one session: 5 frozen
      // carts against 3 orders. The abandoned ones stay frozen for good, the storefront cannot add to
      // them, and the shopper has no way out.
      //
      // Freezing now happens at each rail's moment of COMMITMENT instead:
      //   - instant rails (card, wallets): updatePaymentIntentStripeSuccessful, on confirm
      //   - bank transfer: the payment_intent.requires_action handler, when Stripe issues funding
      //     instructions — the confirm endpoint is never called on that path, so it cannot own this
      //
      // This is only safe because the confirm gate now validates against the CURRENT cart total rather
      // than the snapshot taken at creation. Without that, moving the freeze later would trade a stuck
      // cart for an amount-shortfall window. The two changes ship together; do not revert one alone.
      //
      // With the derived key above, mounting again with an unchanged cart returns the same PaymentIntent
      // and payment instead of a new pair. A shopper who leaves still leaves one unpaid pair behind.

      return {
        cartId: cart.id,
        clientSecret: paymentIntent.client_secret!,
        paymentReference,
        merchantReturnUrl: getMerchantReturnUrlFromContext() || config.merchantReturnUrl,
        ...(config.stripeCollectBillingAddress !== 'auto' && {
          billingAddress: this.customerService.getBillingAddress(cart),
        }),
      };
    } catch (error) {
      // Let our own Errorx through untouched. wrapStripeError already returned non-Stripe errors
      // unchanged (it only wraps when `e.raw` is present), so this changes no HTTP response — what it
      // removes is the misleading `log.error('Unexpected error calling Stripe API')` that it emits on the
      // way past. That matters now: the bank transfer branch throws ErrorInvalidOperation for a config
      // problem (unsupported currency, missing euBankTransferCountry) or an ineligible request, and
      // logging those as Stripe faults sends an operator to the wrong system — the exact failure mode
      // validateBehaviorRule's docblock complains about. Real Stripe errors still go through
      // wrapStripeError and are still converted to StripeApiError.
      // This is the minimal shortcut, not the fix: wrapStripeError's own redaction and error-classification
      // problems are a separate queued change, and it is still the shared path for every other caller.
      if (error instanceof Errorx) {
        throw error;
      }
      throw wrapStripeError(error);
    }
  }

  /**
   * Stripe Tax through the Stripe Tax connector for commercetools works only for stores on the default account in this delivery: a
   * cart that would send its one tax calculation reference from a store on another account is refused here, before any
   * Stripe call (taxCalculationAccountNotSupported says why). With the switch off every target is the default one.
   */
  private refuseTaxCalculationOffDefaultAccount(cart: Cart, target: StripeTarget): void {
    const sendsTaxCalculation = taxCalculationReferencesOf(cart)?.length === 1;
    if (taxCalculationAccountNotSupported(target, (cart as CartWithStore).store?.key, sendsTaxCalculation)) {
      throw new ErrorInvalidOperation('Stripe Tax is not available for purchases from this store.');
    }
  }

  /**
   * Reads the commercetools payments the cart already carries and derives the idempotency key for
   * createPaymentIntent's PaymentIntent from them.
   *
   * @returns The cart's payments that could be read, and the idempotency key to send to Stripe.
   */
  private async paymentIntentIdempotency(
    cart: Cart,
    paymentIntentParams: Stripe.PaymentIntentCreateParams,
    target: StripeTarget,
  ): Promise<{ cartPayments: Payment[]; key: string }> {
    // The commercetools payments this cart already carries. An attempt that ended — cancelled or
    // failed, both recorded by the webhook as a failed Authorization — moves the key on, so the
    // shopper's next attempt gets a new PaymentIntent. The cart version is deliberately not in the
    // key: creating the commercetools payment below changes it, and a retry after that write would
    // otherwise mint a second PaymentIntent.
    //
    // If any of the cart's payments cannot be read, the count cannot be trusted: leaving that payment out
    // keeps or lowers the count, so the derived key would be the one just used or an earlier one, and Stripe
    // would replay a live attempt (a second commercetools payment for it) or an ended one (a payment that can
    // never be confirmed). That creation uses a random key instead, as before derived keys: it always creates
    // a new PaymentIntent, and is not deduplicated.
    const cartPaymentReads = await Promise.all(
      (cart.paymentInfo?.payments ?? []).map((reference) =>
        this.ctPaymentService.getPayment({ id: reference.id }).catch((error) => {
          log.warn(
            'A payment of the cart could not be read; this PaymentIntent is created with a random idempotency key, so deduplication is off for it.',
            {
              ctCartId: cart.id,
              ctPaymentId: reference.id,
              error: redactError(error),
            },
          );
          return undefined;
        }),
      ),
    );
    const cartPayments = cartPaymentReads.filter((payment): payment is Payment => payment !== undefined);
    const anyCartPaymentUnreadable = cartPayments.length < cartPaymentReads.length;
    const endedAttempts = cartPayments.filter((payment) =>
      this.ctPaymentService.hasTransactionInState({
        payment,
        transactionType: 'Authorization',
        states: ['Failure'],
      }),
    ).length;

    return {
      cartPayments,
      key: anyCartPaymentUnreadable
        ? crypto.randomUUID()
        : idempotencyKey('payment-intent', [cart.id, endedAttempts, paramsDigest(paymentIntentParams)], target.account),
    };
  }

  /**
   * Returns the commercetools payment for the PaymentIntent createPaymentIntent just got from Stripe:
   * the cart's existing one when Stripe replayed it, otherwise a newly created one.
   *
   * @returns The commercetools payment id.
   */
  private async keepOrCreateCtPayment({
    cart,
    cartPayments,
    paymentIntent,
    amountPlanned,
    target,
  }: {
    cart: Cart;
    cartPayments: Payment[];
    paymentIntent: Stripe.PaymentIntent;
    amountPlanned: PaymentAmount;
    target: StripeTarget;
  }): Promise<string> {
    // Stripe replays a PaymentIntent for the same key: a retry, or the payment page mounted again with
    // nothing changed. When the cart already has the payment for it, keep that payment instead of adding
    // a second one, and repeat the metadata write in case the first run stopped before it. That payment was
    // created for this same PaymentIntent, so it already records the same account.
    const existingPaymentId = cartPayments.find((payment) => payment.interfaceId === paymentIntent.id)?.id;
    if (existingPaymentId) {
      await this.paymentCreationService.updatePaymentMetadata({
        cart,
        ctPaymentId: existingPaymentId,
        paymentIntentId: paymentIntent.id,
        target,
      });
      log.info('Stripe PaymentIntent replayed; the cart already has its commercetools payment.', {
        ctCartId: cart.id,
        ctPaymentId: existingPaymentId,
        stripePaymentIntentId: paymentIntent.id,
      });
      return existingPaymentId;
    }
    return this.paymentCreationService.handleCtPaymentCreation({
      interactionId: paymentIntent.id,
      amountPlanned,
      cart,
      target,
    });
  }

  /**
   * Resolves the `setup_future_usage` value for the PaymentIntent.
   *
   * A per-cart behavior rule wins over the global STRIPE_SAVED_PAYMENT_METHODS_CONFIG value.
   * '', 'none', 'null' and 'undefined' all mean "do not send setup_future_usage" — the vocabulary
   * is checkout's, kept identical so one rules map can serve both connectors.
   *
   * Note the asymmetry, which is deliberate: when no rule supplies a value, the global value is
   * returned UNTOUCHED. That makes the pre-refactor behavior a structural property of this
   * function instead of something a test has to discover — an odd global value keeps flowing
   * exactly as it did before.
   *
   * A rule's value arrives already canonical (trimmed, lowercased, membership-checked) because
   * getPaymentBehaviorConfig validates it at startup, so there is no normalization or
   * invalid-value fallback here. An invalid value never gets this far: it aborts boot, where a
   * deploy check catches it, instead of degrading one country's checkout.
   *
   * Unlike checkout there is no STRIPE_PAYMENT_INTENT_SETUP_FUTURE_USAGE flat env var here; the
   * global default is payment_method_save_usage.
   *
   * @param rule - The resolved per-cart behavior rule, if any.
   * @param cartId - Included in the log so an operator can trace which cart a rule affected.
   * @returns The setup_future_usage value, or undefined to send no value.
   */
  private resolveSetupFutureUsage(
    rule?: PaymentBehaviorRule,
    cartId?: string,
  ): Stripe.PaymentIntentCreateParams.SetupFutureUsage | undefined {
    const globalValue = getConfig().stripeSavedPaymentMethodConfig?.payment_method_save_usage as
      | Stripe.PaymentIntentCreateParams.SetupFutureUsage
      | undefined;

    const ruleValue = rule?.setupFutureUsage;
    if (ruleValue === undefined) {
      return globalValue;
    }
    if (ruleValue === 'off_session' || ruleValue === 'on_session') {
      return ruleValue;
    }
    // '', 'none', 'null', 'undefined' — the merchant asked for no setup_future_usage on this cart.
    // Log the received value: the effect is invisible to the shopper, so this is the only signal.
    log.info('PaymentIntent setup_future_usage is disabled by a per-cart behavior rule.', {
      cartId,
      ruleValue,
    });
    return undefined;
  }

  /**
   * pi_first: suppress setup_future_usage on the PaymentIntent.
   *
   * Under pi_first the PaymentIntent is created before the Element mounts and its clientSecret is
   * handed to elements(). Stripe rejects { clientSecret } together with a setupFutureUsage on the
   * Elements instance, so the value would have to live on the PI alone — and the payment methods
   * pi_first exists for (bank transfers, BLIK) are excluded outright by a setup_future_usage.
   *
   * Reachability of THIS METHOD, verified rather than assumed: it is called only on the one-time
   * createPaymentIntent path. StripeSubscriptionService runs its own off_session / SetupIntent flow
   * and never calls resolveCartBehavior, so pi_first cannot strip an off-session mandate from a
   * recurring cart. Note this is a claim about the method, NOT about pi_first as a whole — the same
   * suppression is applied inline in initializeCartPayment for the /config-element response.
   *
   * What is and is not inert at HEAD — the distinction matters, they are two different sources:
   *   - the GLOBAL value is inert. STRIPE_SAVED_PAYMENT_METHODS_CONFIG carries no
   *     payment_method_save_usage key in any current environment, so there is nothing to suppress.
   *     It becomes real the day a merchant configures it.
   *   - a RULE value is NOT inert. resolveSetupFutureUsage returns a rule's own setupFutureUsage,
   *     validated and live since the behavior-rule change, independently of that env var. A rule
   *     carrying both flowType: 'pi_first' and setupFutureUsage today has the latter discarded.
   * Ported from checkout's stripe-payment.service.ts:628-633; the log below is an addition.
   *
   * @param flowType - The resolved Elements initialization strategy for this cart.
   * @param setupFutureUsage - The value that would be sent under the deferred flow.
   * @param context - Log-only provenance. `valueSource` says where the discarded value came from, and
   *                  `ruleKey` is set ONLY when that source is 'rule'. Reporting a rule key beside a
   *                  globally-sourced value would send an operator to inspect a rule that never
   *                  carried a setupFutureUsage — worse than not logging at all.
   * @returns The value to send, or undefined to send none.
   */
  private applyPiFirstOverride(
    flowType: 'deferred' | 'pi_first',
    setupFutureUsage: Stripe.PaymentIntentCreateParams.SetupFutureUsage | undefined,
    context?: { cartId?: string; valueSource: 'rule' | 'global'; ruleKey?: string },
  ): Stripe.PaymentIntentCreateParams.SetupFutureUsage | undefined {
    if (flowType !== 'pi_first') {
      return setupFutureUsage;
    }
    if (setupFutureUsage !== undefined) {
      // Same signal, and same reasoning, as resolveSetupFutureUsage: the effect is invisible to the
      // shopper, so this log is the only trace that a configured value was dropped. Without it a
      // merchant who set both flowType: 'pi_first' and setupFutureUsage on one rule sees the mandate
      // vanish.
      log.info('PaymentIntent setup_future_usage is discarded because the cart resolves to pi_first.', {
        cartId: context?.cartId,
        valueSource: context?.valueSource,
        ...(context?.valueSource === 'rule' && { ruleKey: context.ruleKey }),
        discardedValue: setupFutureUsage,
      });
    }
    return undefined;
  }

  /**
   * Builds the params object for Stripe PaymentIntent creation.
   *
   * Extracted from createPaymentIntent so that conditional fields stay in one place and the
   * method's cognitive complexity stays under the linter threshold as more payment methods gain
   * their own branches. Named to match the checkout connector's equivalent helper so that
   * porting checkout's refactor here is a rename rather than a rewrite.
   *
   * @param params - Cart, amount, config-derived values and optional customer/tax data.
   * @returns Stripe.PaymentIntentCreateParams to pass as first argument to paymentIntents.create().
   */
  private buildPaymentIntentCreateParams(params: {
    cart: Cart;
    amountPlanned: { centAmount: number; currencyCode: string };
    stripeCustomerId: string | undefined;
    setupFutureUsage: Stripe.PaymentIntentCreateParams.SetupFutureUsage | undefined;
    captureMethod: CaptureMethod;
    paymentMethodOptions: Stripe.PaymentIntentCreateParams.PaymentMethodOptions;
    /**
     * Set only when the cart carries exactly one tax calculation reference. Zero or multiple must
     * arrive here as undefined — "no tax data", never guessed.
     *
     * Deliberately the single source of truth for both the guard and the value. An earlier draft
     * passed a separate `hasSingleTaxCalculation` boolean alongside it, which split one fact into
     * two independent params and let a caller emit `calculation: undefined` to Stripe by passing
     * a true flag with an absent reference. At HEAD the invariant was structural because one
     * expression computed both; keep it that way.
     */
    taxCalculationReference: string | undefined;
  }): Stripe.PaymentIntentCreateParams {
    const {
      cart,
      amountPlanned,
      stripeCustomerId,
      setupFutureUsage,
      captureMethod,
      paymentMethodOptions,
      taxCalculationReference,
    } = params;

    return {
      // `setup_future_usage` is intentionally NOT guarded on its own: it stays present with an
      // undefined value whenever a Stripe customer exists. The checkout connector guards it
      // (`...(setupFutureUsage && { setup_future_usage })`). Aligning the two is a separate
      // decision — changing the shape here would alter the params for every existing payment
      // method, which is exactly what the release-gate tests in
      // test/services/stripe-payment.service.spec.ts exist to prevent.
      ...(stripeCustomerId && {
        customer: stripeCustomerId,
        setup_future_usage: setupFutureUsage,
      }),
      amount: toStripeAmount(amountPlanned.centAmount, amountPlanned.currencyCode),
      currency: amountPlanned.currencyCode,
      automatic_payment_methods: {
        enabled: true,
      },
      capture_method: captureMethod,
      metadata: this.paymentCreationService.getPaymentMetadata(cart),
      payment_method_options: paymentMethodOptions,
      // Tax calculation integration
      ...(taxCalculationReference !== undefined && {
        hooks: {
          inputs: {
            tax: {
              calculation: taxCalculationReference,
            },
          },
        },
      }),
      /*...(config.stripeCollectBillingAddress === 'auto' && {
        shipping: shippingAddress,
      }),*/
    };
  }

  /**
   * The payment method options a storefront request may set, out of what the POST /payments body carries.
   *
   * The body comes from whoever holds the shopper's session, so it is not trusted: only the pairs in
   * STOREFRONT_PAYMENT_METHOD_OPTIONS are kept, each only with a number as its value. Everything else is
   * removed and the request goes on — a host that sends more keeps working, and the PaymentIntent keeps
   * the merchant's capture policy. The removed names are logged, never their values.
   *
   * customer_balance is passed on as sent: applyBankTransferOverride always replaces it with the
   * merchant's rule and logs that itself.
   *
   * The allowlist is read through a Map, so a name such as constructor or __proto__ matches nothing, and
   * only allowlisted method names are written to the result. Kept options stay in the order they were
   * sent, and a method with nothing kept is left out, so a request that sends only allowed options gives
   * the same params — and the same idempotency key — as before.
   *
   * @returns The options to merge under the backend defaults, or undefined when the request sent none.
   */
  private storefrontPaymentMethodOptions(
    requested: Record<string, Record<string, unknown>> | undefined,
    cartId: string,
  ): Record<string, Record<string, unknown>> | undefined {
    if (!requested) {
      return undefined;
    }

    const kept: Record<string, Record<string, unknown>> = {};
    const removed: string[] = [];
    for (const [method, options] of Object.entries(requested)) {
      if (method === 'customer_balance') {
        kept[method] = options;
        continue;
      }
      // The route schema checks that a method's value is an object only for names its pattern matches. A
      // name with a line terminator (\n, \r, U+2028, U+2029) escapes it, so the value may be any JSON value.
      // null, a string, a number or a boolean is removed whole here; an array is an object, so it falls
      // through and each index is removed below as an option name that is not allowed.
      if (!(options instanceof Object)) {
        removed.push(method);
        continue;
      }
      const allowed = STOREFRONT_PAYMENT_METHOD_OPTIONS.get(method);
      for (const [option, value] of Object.entries(options)) {
        // Number.isFinite is false for anything that is not a number.
        if (allowed?.has(option) && Number.isFinite(value)) {
          kept[method] = { ...kept[method], [option]: value };
        } else {
          removed.push(`${method}.${option}`);
        }
      }
    }

    if (removed.length > 0) {
      // Names only, never values. How many there are comes from the caller, so at most 20 are logged.
      log.warn('Removed payment method options a storefront request may not set.', {
        cartId,
        removedCount: removed.length,
        removed: removed.slice(0, 20).map(loggableOptionName),
      });
    }

    return kept;
  }

  /**
   * Merges the backend's default payment method options with the ones a storefront request may set.
   * The backend's own value wins for the same option, so card.request_multicapture cannot be replaced.
   *
   * @param storefrontOptions - What storefrontPaymentMethodOptions kept of the request
   * @returns Merged payment method options
   */
  private mergePaymentMethodOptions(
    storefrontOptions?: Record<string, Record<string, unknown>>,
    target: StripeTarget = DEFAULT_TARGET,
  ): Stripe.PaymentIntentCreateParams.PaymentMethodOptions {
    const backendDefaults: Record<string, Record<string, unknown>> = {
      card: {
        ...(multiOperationsFor(target) && { request_multicapture: 'if_available' }),
      },
    };

    if (!storefrontOptions) {
      return backendDefaults as Stripe.PaymentIntentCreateParams.PaymentMethodOptions;
    }

    // Merge: backend defaults + storefront options (the backend's values win)
    return Object.entries(storefrontOptions).reduce(
      (merged, [method, options]) => ({
        ...merged,
        [method]: { ...options, ...merged[method] },
      }),
      backendDefaults,
    ) as Stripe.PaymentIntentCreateParams.PaymentMethodOptions;
  }

  /**
   * Takes the `customer_balance` key back from the client and sets it from merchant config, or removes
   * it entirely when this market has no configured IBAN country.
   *
   * Runs AFTER mergePaymentMethodOptions — see the comment at the call site for why that order is the
   * point of this method rather than an implementation detail.
   *
   * WHAT THIS IS NOT, since a previous version was exactly that: this is no longer an eligibility gate.
   * It used to refuse the whole request when a cart without a `bankTransfer: true` rule carried any
   * customer_balance option, on the belief that the connector decided which carts could use the rail.
   * It does not — Stripe does, through the Dashboard toggle and automatic_payment_methods — so there is
   * no "ineligible cart" to protect, and refusing was rejecting checkouts over a distinction that had
   * no meaning at Stripe's end.
   *
   * WHAT SURVIVES is the part that was always the real point: a browser holding a valid session must
   * not choose which of the merchant's bank accounts a shopper wires money to. So a client-supplied
   * customer_balance is DISCARDED rather than honoured, always, and replaced by whatever the merchant's
   * rule says — including by nothing at all, which lets Stripe apply its currency-derived default.
   *
   * Discarding rather than rejecting is safe here precisely because dropping the key changes no
   * outcome the shopper can see: the tab still renders, the confirm still produces funding
   * instructions, and only the IBAN country reverts to Stripe's default. There is no silent
   * substitution of payment rail to guard against, which was the argument for the old rejection.
   *
   * @param paymentMethodOptions - The merged options, with the client's values already applied.
   * @param context - The cart currency, the merchant-configured EUR country, and the cart id.
   * @returns The options to send to Stripe, with customer_balance under merchant control.
   */
  private applyBankTransferOverride(
    paymentMethodOptions: Stripe.PaymentIntentCreateParams.PaymentMethodOptions,
    context: {
      currencyCode: string;
      euBankTransferCountry?: EuBankTransferCountry;
      cartId: string;
    },
  ): Stripe.PaymentIntentCreateParams.PaymentMethodOptions {
    const { currencyCode, euBankTransferCountry, cartId } = context;
    const merchantOptions = getBankTransferOptions({ currencyCode, euBankTransferCountry });

    if (paymentMethodOptions.customer_balance !== undefined) {
      // Never log the options themselves: they are caller-supplied and this is a payment path.
      log.warn('Discarded a client-supplied customer_balance payment method option.', { cartId });
    }

    // REPLACE or REMOVE the whole customer_balance object, never a deep merge into it. A deep merge
    // would let a client-supplied requested_address_types survive and — the one that actually matters —
    // a nested eu_bank_transfer.country underneath our own bank_transfer.type, which is the
    // destination-of-funds choice this override exists to take away from the browser. Other methods'
    // keys (card, and anything a merchant legitimately configures for boleto, pix and so on) are
    // preserved untouched: this narrows exactly one key and leaves the rest of the merge intact.
    const rest = { ...paymentMethodOptions };
    delete rest.customer_balance;
    return merchantOptions ? { ...rest, customer_balance: merchantOptions } : rest;
  }

  /**
   * The account a confirmation reads its PaymentIntent from: the account recorded on the payment, not the store's
   * current routing. By now the payment exists, and a store reassigned between mount and confirm must not strand a
   * payment the shopper already authorised (ADR-029). With multi-account mode on, the payment must be this connector's
   * Payment of the session's cart: one moved from another cart is refused, never resolved through the account it
   * records. A legacy Payment (this connector's, with nothing recorded) is on the default account, and the caller checks
   * its cart against the PaymentIntent. A recorded account that cannot be used is refused too, like a failed retrieve.
   * Every refusal here comes before any Stripe call.
   *
   * With multi-account mode off, nothing is recorded on any Payment, so every Payment is tied to the session's cart the
   * way a legacy one is: it must be this connector's (refused here otherwise), and its PaymentIntent's cart_id must name
   * the cart (KI-076, SB3-283; ADR-008 Addendum). Without the cart_id tie, a session of one cart could confirm another
   * cart's Payment whose PaymentIntent had the same amount; without the creator check, a Payment another API client
   * created with the caller's PaymentIntent as its interfaceId would be authorised for its own amountPlanned.
   */
  private async confirmationTarget(
    ctPayment: Payment,
    trace: { ctCartId: string; paymentReference: string; paymentIntentId: string },
  ): Promise<{ target: StripeTarget; tiedByPaymentIntent: boolean }> {
    if (!getConfig().multiAccountEnabled) {
      // The PaymentIntent's cart_id ties the PaymentIntent, not the Payment, which only its interfaceId binds to it and
      // any back-end client of the merchant can write: the Payment must also be this connector's, as a legacy one is.
      if (!createdByThisConnector(ctPayment)) {
        throw notOfThisCart('Invalid PaymentIntent: the payment does not belong to this cart', trace);
      }
      return { target: DEFAULT_TARGET, tiedByPaymentIntent: true };
    }
    const standing = confirmationStanding(ctPayment, trace.ctCartId);
    if (standing === 'not-of-this-cart') {
      throw notOfThisCart('Invalid PaymentIntent: the payment does not belong to this cart', trace);
    }
    if (standing === 'legacy') return { target: DEFAULT_TARGET, tiedByPaymentIntent: true };
    const resolution = await resolveForPayment(ctPayment);
    if (resolution.ok) return { target: resolution.target, tiedByPaymentIntent: false };
    log.error('updatePaymentIntentStripeSuccessful: the account recorded on the payment cannot be used.', {
      paymentReference: trace.paymentReference,
      paymentIntentId: trace.paymentIntentId,
      reason: resolution.reason,
      account: recordedAccountOf(ctPayment) ?? null,
    });
    throw new Error('Invalid PaymentIntent: the payment account is not configured');
  }

  /**
   * The PaymentIntent a confirmation checks, retrieved from Stripe (source of truth) on the account confirmationTarget
   * gives. Fail-closed: any retrieve failure rejects the confirmation rather than trusting the client-supplied state.
   * For a Payment whose cart is recorded nowhere in commercetools (every Payment with multi-account mode off, a legacy
   * one with it on), the PaymentIntent's cart_id metadata, written at its creation and writable only with the secret key,
   * must name the session's cart; otherwise the confirmation is refused before anything is written.
   */
  private async retrieveForConfirmation(
    ctPayment: Payment,
    trace: { ctCartId: string; paymentReference: string; paymentIntentId: string },
  ): Promise<Stripe.PaymentIntent> {
    const { target, tiedByPaymentIntent } = await this.confirmationTarget(ctPayment, trace);
    let stripePaymentIntent: Stripe.PaymentIntent;
    try {
      stripePaymentIntent = await stripeClientFor(target).paymentIntents.retrieve(
        trace.paymentIntentId,
        ...requestOptionsArgs(target),
      );
    } catch {
      log.warn('updatePaymentIntentStripeSuccessful: failed to retrieve PaymentIntent from Stripe', {
        paymentIntentId: trace.paymentIntentId,
        paymentReference: trace.paymentReference,
      });
      throw new Error('Invalid PaymentIntent: could not retrieve from Stripe');
    }
    if (tiedByPaymentIntent && stripePaymentIntent.metadata?.[METADATA_CART_ID_FIELD] !== trace.ctCartId) {
      throw notOfThisCart('Invalid PaymentIntent: the payment does not belong to this cart', trace);
    }
    return stripePaymentIntent;
  }

  /**
   * Update the PaymentIntent in Stripe to mark the Authorization in commercetools as successful.
   *
   * @param {string} paymentIntentId - The Intent id created in Stripe.
   * @param {string} paymentReference - The identifier of the payment associated with the PaymentIntent in Stripe.
   * @return {Promise<void>} - A Promise that resolves when the PaymentIntent is successfully updated.
   */
  public async updatePaymentIntentStripeSuccessful(
    paymentIntentId: string,
    paymentReference: string,
  ): Promise<PaymentModificationStatus> {
    const ctCart = await this.ctCartService.getCart({ id: getCartIdFromContext() });
    const ctPayment = await this.ctPaymentService.getPayment({ id: paymentReference });

    // (1) Identity binding: the stored CT payment's interfaceId must be the PaymentIntent the caller named. With
    // multi-account mode off (and for a legacy Payment), the cart tie in retrieveForConfirmation binds only the
    // PaymentIntent to the session's cart; this equality is what binds the named payment to it. Do not remove it
    // as redundant: without it, a caller's own PaymentIntent confirms another cart's payment (KI-076, ADR-008 Addendum).
    if (ctPayment.interfaceId !== paymentIntentId) {
      log.error(
        'PaymentIntent ID does not match CT Payment interfaceId — rejecting update to avoid wrong PI to wrong CT payment.',
        {
          paymentReference,
          requestPaymentIntentId: paymentIntentId,
          ctPaymentInterfaceId: ctPayment.interfaceId,
          ctCartId: ctCart.id,
        },
      );
      throw new Error(
        `PaymentIntent mismatch: request paymentIntentId (${paymentIntentId}) does not match CT payment interfaceId (${ctPayment.interfaceId})`,
      );
    }

    const amountPlanned = ctPayment.amountPlanned;

    // (2) Retrieve the PaymentIntent from Stripe (source of truth), on the payment's account. Fail-closed.
    const stripePaymentIntent = await this.retrieveForConfirmation(ctPayment, {
      ctCartId: ctCart.id,
      paymentReference,
      paymentIntentId,
    });

    // (3) Status allowlist — synchronous success/capture, or async settlement (processing).
    const allowedStatuses = ['succeeded', 'requires_capture', 'processing'];
    if (!allowedStatuses.includes(stripePaymentIntent.status)) {
      log.warn('updatePaymentIntentStripeSuccessful: PaymentIntent status not allowed', {
        paymentIntentId,
        paymentReference,
        status: stripePaymentIntent.status,
        allowedStatuses,
      });
      throw new Error(`Invalid PaymentIntent: status "${stripePaymentIntent.status}" is not allowed`);
    }

    // (3b) A held authorisation counts as a success only where the merchant asked for one. requires_capture
    // means the money is authorised but not collected; on a PaymentIntent whose own capture_method is not
    // manual it can only come from a per-method option overriding the merchant's policy — possible for
    // PaymentIntents created before storefront options were restricted — and nobody would capture it.
    // Refused here, before the cart is frozen or anything is written.
    if (stripePaymentIntent.status === 'requires_capture' && stripePaymentIntent.capture_method !== 'manual') {
      log.warn('updatePaymentIntentStripeSuccessful: requires_capture on a PaymentIntent without manual capture', {
        paymentIntentId,
        paymentReference,
        captureMethod: stripePaymentIntent.capture_method,
      });
      throw new Error('Invalid PaymentIntent: requires_capture without manual capture');
    }

    // (4) Validate amount/currency against the CART'S CURRENT TOTAL — not against
    // ctPayment.amountPlanned, which is a snapshot taken when the PaymentIntent was created.
    //
    // WHY THIS CHANGED. Under the deferred flow the two were the same thing: the PaymentIntent was
    // created at submit, so the snapshot was seconds old. Under pi_first it is created when the page
    // mounts, and the gap is the whole page lifetime — during which the shipping-method endpoints can
    // change the total. Comparing Stripe's amount against the snapshot then compares two copies of the
    // same stale number and agrees, so a cart worth more than the PaymentIntent passes and is paid
    // short.
    //
    // This is also what makes removing the mount-time cart freeze safe. The freeze used to prevent the
    // divergence by making the cart immutable from the moment the page opened; now the cart stays
    // editable until the shopper commits, and a divergence is caught HERE and rejected. Failing the
    // payment is the correct outcome — the alternative is collecting less than the order is worth.
    //
    // Stripe remains the source of truth for the amount itself; we never recompute it, only compare.
    const stripeAmount = stripePaymentIntent.amount;
    const stripeCurrency = (stripePaymentIntent.currency ?? '').toLowerCase();
    // Read the cart's own total, NOT ctCartService.getPaymentAmount.
    //
    // getPaymentAmount looks like "what does this cart cost" and is not: it also validates that the
    // cart is still payable and throws InvalidOperation once it is fully paid. That makes it wrong
    // here by construction, because this endpoint races the payment_intent.succeeded webhook — and
    // when the webhook wins, the cart IS already paid. Observed 2026-08-06: cartAmount 12300 and
    // paidAmount 12300, identical, rejected anyway, and the browser showed a stuck spinner.
    //
    // taxedPrice.totalGross when tax has been calculated, totalPrice otherwise — the commercetools
    // convention for the amount actually charged, and the same figure createPaymentIntent used.
    const currentCartTotal = ctCart.taxedPrice?.totalGross ?? ctCart.totalPrice;
    // In Stripe units (SB3-285): ISK/UGX are whole units in commercetools and two-decimal in Stripe.
    const expectedCentAmount = toStripeAmount(currentCartTotal.centAmount, currentCartTotal.currencyCode);
    const expectedCurrency = (currentCartTotal.currencyCode ?? '').toLowerCase();
    if (stripeAmount !== expectedCentAmount || stripeCurrency !== expectedCurrency) {
      log.warn('updatePaymentIntentStripeSuccessful: amount or currency mismatch', {
        paymentIntentId,
        paymentReference,
        stripeAmount,
        stripeCurrency,
        expectedCentAmount,
        expectedCurrency,
      });
      throw new Error('Invalid PaymentIntent: amount/currency mismatch');
    }

    // Commitment point for the instant rails. The shopper has confirmed and the amount has just been
    // checked against the live cart, so from here the cart must not move — an edit after this would
    // desynchronise the order from what was actually paid.
    //
    // Bank transfer does NOT pass through here: its confirm returns requires_action, which is not in
    // the status allowlist above, and the enabler does not call this endpoint on that path. It freezes
    // in the payment_intent.requires_action handler instead.
    //
    // A freeze failure is logged and swallowed on purpose, matching the previous behaviour at
    // creation: refusing a payment the shopper already authorised, over a cart-state write, would be
    // the worse outcome. The amount was validated a few lines above, so the window this leaves open is
    // narrow and does not affect what was charged.
    try {
      await freezeCart(await this.ctCartService.getCart({ id: ctCart.id }));
      log.info('Cart frozen at payment confirmation.', {
        ctCartId: ctCart.id,
        stripePaymentIntentId: paymentIntentId,
      });
    } catch (error) {
      log.error('Error freezing cart at payment confirmation.', {
        error: redactError(error),
        ctCartId: ctCart.id,
        stripePaymentIntentId: paymentIntentId,
      });
    }

    log.info(`PaymentIntent confirmed.`, {
      ctCartId: ctCart.id,
      stripePaymentIntentId: ctPayment.interfaceId,
      amountPlanned: JSON.stringify(amountPlanned),
    });

    // (5) Async settlement (e.g. crypto/stablecoin, deferred bank debits): the PaymentIntent is
    // still `processing`. Write a Pending authorization ONLY — never Success — guarded against a
    // Pending/Charge-Success that the payment_intent.processing webhook may already have written.
    // The order is created later by the payment_intent.succeeded webhook. Return PENDING so the
    // route responds 202 and the buyer is not shown a confirmed order.
    if (stripePaymentIntent.status === 'processing') {
      const hasAuthPending = this.ctPaymentService.hasTransactionInState({
        payment: ctPayment,
        transactionType: PaymentTransactions.AUTHORIZATION,
        states: [PaymentStatus.PENDING],
      });
      const hasChargeSuccess = this.ctPaymentService.hasTransactionInState({
        payment: ctPayment,
        transactionType: PaymentTransactions.CHARGE,
        states: [PaymentStatus.SUCCESS],
      });
      if (!hasAuthPending && !hasChargeSuccess) {
        await this.ctPaymentService.updatePayment({
          id: ctPayment.id,
          pspReference: paymentIntentId,
          transaction: {
            interactionId: paymentIntentId,
            type: PaymentTransactions.AUTHORIZATION,
            amount: amountPlanned,
            state: PaymentStatus.PENDING,
          },
        });
      }
      return PaymentModificationStatus.PENDING;
    }

    // (6) Synchronous success (succeeded / requires_capture): write Authorization/Success as before.
    await this.ctPaymentService.updatePayment({
      id: ctPayment.id,
      pspReference: paymentIntentId,
      transaction: {
        interactionId: paymentIntentId,
        type: PaymentTransactions.AUTHORIZATION,
        amount: amountPlanned,
        state: convertPaymentResultCode(PaymentOutcome.AUTHORIZED as PaymentOutcome),
      },
    });

    return PaymentModificationStatus.APPROVED;
  }

  /**
   * Return the Stripe payment configuration and the cart amount planed information.
   *
   * @return {Promise<ConfigElementResponseSchemaDTO>} Returns a promise that resolves with the cart information, appearance, and capture method.
   */
  public async initializeCartPayment(paymentType: string): Promise<ConfigElementResponseSchemaDTO> {
    const {
      stripePaymentElementAppearance,
      stripeExpressCheckoutAppearance,
      stripeCaptureMethod,
      stripeSavedPaymentMethodConfig,
      stripeLayout,
      stripeCollectBillingAddress,
      stripePaymentFlow,
    } = getConfig();
    const webElement = paymentType;
    const cart = await getCartExpanded();
    // Two fields come from the cart's rule here, each from the same half of resolveCartBehavior that
    // createPaymentIntent reads it from, so this response and the PaymentIntent can never disagree:
    //
    // - flowType from the trusted half: it changes PaymentIntent parameters, so a shopper-typed billing
    //   country must not select it. If the two diverged, the widget would mount for one strategy
    //   while the PaymentIntent was built for the other.
    // - captureMethod from the bounded half, with the same fallback as createPaymentIntent. Stripe.js
    //   rejects a confirmation whose Elements capture_method differs from the PaymentIntent's, so a rule
    //   setting a capture method other than STRIPE_CAPTURE_METHOD could not be paid from the form while
    //   this response returned the flat env var. The log below reports the same value.
    //
    // collectBillingAddress stays the flat env var: this connector ignores it in a rule (config.ts,
    // RULE_FIELDS_IGNORED_HERE).
    const behavior = await resolveCartBehavior(cart);
    const behaviorRule = behavior.trusted?.rule;
    const flowType = behaviorRule?.flowType ?? stripePaymentFlow;
    const captureRule = behavior.bounded?.rule;
    const captureMethod = captureRule?.captureMethod ?? (stripeCaptureMethod as CaptureMethod);
    const amountPlanned = await this.ctCartService.getPaymentAmount({ cart });
    const appearance =
      webElement === 'paymentElement' ? stripePaymentElementAppearance : stripeExpressCheckoutAppearance;
    // pi_first suppresses setup_future_usage HERE TOO, not just on the PaymentIntent. Same RULE as
    // applyPiFirstOverride above — one decision expressed twice, not two independent ones — but read
    // config.stripePaymentFlow's docblock with one difference in mind: its LIVE-vs-MOOT breakdown of
    // the cost covers both a global and a rule-supplied value, because the helper can receive either.
    // This path can only ever receive the global one, for the reason given four lines down. Kept as an
    // inline ternary rather than a call to that helper to stay faithful to the checkout connector,
    // whose two paths are likewise separate; the types differ too, since this value flows to a DTO
    // string rather than to a Stripe param.
    //
    // Under pi_first the value reaches NEITHER Stripe nor elements(), and since the enabler port both
    // reasons are now verifiable rather than asserted: Stripe's StripeElementsOptionsClientSecret does
    // not declare setupFutureUsage, so the enabler's clientSecret branch could not forward it even if
    // this returned one — and that branch does not read it in any case. Suppressing it here is
    // therefore redundant for the widget rather than load-bearing on it; it is kept so the response
    // never advertises a save mandate the shopper will not get. Independently, the payment methods
    // pi_first exists for are excluded outright by a setup_future_usage.
    // No dedicated log here, unlike the helper, and for a stronger reason than the log below already
    // reporting both fields: this path can only ever suppress the GLOBAL value. A rule's own
    // setupFutureUsage never reaches it — initializeCartPayment resolves the rule for flowType and
    // captureMethod only (see the note above) — so no merchant-configured per-cart mandate can be lost
    // invisibly here.
    // That is exactly the loss the helper's log exists to make traceable.
    const setupFutureUsage =
      flowType === 'pi_first' ? undefined : stripeSavedPaymentMethodConfig.payment_method_save_usage;
    const subscriptionService = new StripeSubscriptionService({
      ctCartService: this.ctCartService,
      ctPaymentService: this.ctPaymentService,
      ctOrderService: this.ctOrderService,
    });
    const paymentMode = await subscriptionService.getPaymentMode(cart);

    log.info(`Cart and ${webElement} config retrieved.`, {
      cartId: cart.id,
      cartInfo: {
        // Handed to Stripe Elements, so in Stripe units (SB3-285).
        amount: toStripeAmount(amountPlanned.centAmount, amountPlanned.currencyCode),
        currency: amountPlanned.currencyCode,
      },
      stripeElementAppearance: appearance,
      stripeCaptureMethod: captureMethod,
      webElements: webElement,
      stripeSetupFutureUsage: setupFutureUsage,
      layout: stripeLayout,
      collectBillingAddress: stripeCollectBillingAddress,
      paymentMode,
      stripePaymentFlow: flowType,
      ...((behaviorRule || captureRule) && { behaviorRuleApplied: true }),
    });

    return {
      cartInfo: {
        // Handed to Stripe Elements, so in Stripe units (SB3-285).
        amount: toStripeAmount(amountPlanned.centAmount, amountPlanned.currencyCode),
        currency: amountPlanned.currencyCode,
      },
      appearance,
      captureMethod,
      webElements: webElement,
      setupFutureUsage,
      layout: stripeLayout,
      collectBillingAddress: stripeCollectBillingAddress as CollectBillingAddressOptions,
      paymentMode,
      flowType,
    };
  }

  /**
   * Return the Stripe payment configuration and the cart amount planed information.
   *
   * @return {Promise<ConfigElementResponseSchemaDTO>} Returns a promise that resolves with the cart information, appearance, and capture method.
   */
  public applePayConfig(): string {
    return getConfig().stripeApplePayWellKnown;
  }

  /**
   * Retrieves modified payment data based on the given Stripe event.
   *
   * @param {Stripe.Event} event - The Stripe event object to extract data from.
   * @return {ModifyPayment} - An object containing modified payment data.
   */
  public async processStripeEvent(event: Stripe.Event, target: StripeTarget = DEFAULT_TARGET): Promise<void> {
    log.info('Processing notification', { event: JSON.stringify(event.id) });
    try {
      const updateData = this.stripeEventConverter.convert(event);

      // Fail fast when the PaymentIntent carries no ct_payment_id: it was not created by this
      // connector (a Dashboard-created intent, or another integration on the same Stripe
      // account), so there is nothing here to update. Without this, every downstream call
      // receives an undefined id and throws — and for the events in ASYNC_PENDING_EVENTS that
      // throw is re-thrown below, producing a 500 that Stripe retries for three days and can
      // end in the whole webhook endpoint being disabled. Retrying cannot help: the metadata
      // will never appear.
      if (!updateData.id) {
        log.warn('Skipping event: the PaymentIntent carries no commercetools payment id in its metadata', {
          eventType: event.type,
          pspReference: updateData.pspReference,
        });
        return;
      }

      if (!(await this.eventAccountMatchesPayment(event, target, updateData.id))) return;

      // Ordering + dedup guard for async settlement (crypto: payment_intent.processing;
      // bank transfer: payment_intent.requires_action). Stripe does not guarantee event order
      // and may redeliver: skip writing the Pending authorization if the payment is already
      // resolved (Charge/Success) or a Pending authorization already exists. Scoped to the
      // async pending events — every other event type is unaffected.
      // See isRedundantAsyncPendingEvent below.
      if (
        (ASYNC_PENDING_EVENTS as readonly string[]).includes(event.type) &&
        (await this.isRedundantAsyncPendingEvent(event.type, updateData))
      ) {
        return;
      }

      if (
        updateData.transactions.length === 0 &&
        (ZERO_TRANSACTION_PERSIST_EVENTS as readonly string[]).includes(event.type)
      ) {
        await this.persistZeroTransactionUpdate(event, updateData);
      } else {
        await this.persistTransactionUpdates(event, updateData, target);
      }

      await this.unfreezeCartOnPaymentCancelOrFailed(event, updateData);

      if (event.type === StripeEvent.PAYMENT_INTENT__SUCCEEDED) {
        await this.transitionPendingAuthorizationToSuccess(updateData);
        await this.handlePaymentIntentSucceededFlow(event, updateData, target);
      }
    } catch (e) {
      log.error('Error processing notification', { error: redactError(e) });
      // For async settlement events that write a Pending authorization, do NOT swallow write
      // failures: re-throw so the webhook responds non-2xx and Stripe retries (avoids silent
      // CT divergence). payment_intent.partially_funded is deliberately excluded:
      // it writes no transaction, so losing it costs an audit line rather than correctness,
      // and re-throwing would cause a retry storm on a frequent event. Other event types keep
      // the existing behavior (log and return).
      //
      // PaidWithoutOrderError is also re-thrown, for any event type: it is only produced by the
      // payment_intent.succeeded path when the captured payment could not be turned into an order, and
      // surfacing it (non-2xx → Stripe retry) is the whole point. It is a distinct type so
      // this does NOT widen the generic succeeded-path catch — unrelated succeeded-path errors still
      // log-and-return as before.
      //
      // AccountCheckReadError is re-thrown for every event type but payment_intent.partially_funded, for the reason
      // above: a transient failure kept the account check from reading the payment, so whether the event may write is
      // unknown, and only a redelivery can settle it.
      if (
        (ASYNC_PENDING_EVENTS as readonly string[]).includes(event.type) ||
        e instanceof PaidWithoutOrderError ||
        redeliversAccountCheckFailure(e, event.type)
      ) {
        throw e;
      }
      return;
    }
  }

  /**
   * Whether this event may write to the commercetools payment it names (ADR-029, the webhook account check): in
   * multi-account mode, the account the event was verified for must be the one recorded on that payment, and no
   * recorded account is the default account; a recorded value that is not a string belongs to no account, as it does
   * for every other operation. A mismatch writes nothing and is answered 200, because redelivering it would fail the
   * same way for days (ADR-020). With the switch off nothing is read.
   *
   * A payment that cannot be read because of a transient failure throws AccountCheckReadError, which every caller
   * lets out so Stripe redelivers, except on payment_intent.partially_funded. A payment that does not exist writes
   * nothing and is answered 200, with its own line.
   */
  private async eventAccountMatchesPayment(event: Stripe.Event, target: StripeTarget, paymentId: string) {
    if (!getConfig().multiAccountEnabled) return true;
    const payment = await this.paymentForAccountCheck(event, target, paymentId);
    if (!payment) return false;
    return eventMayWriteToPayment(event, target, payment, { paymentId, storeKey: storeKeyOfEvent(event) });
  }

  /** The payment for the account check; undefined, after its line, when it does not exist. */
  private async paymentForAccountCheck(
    event: Stripe.Event,
    target: StripeTarget,
    paymentId: string,
  ): Promise<Payment | undefined> {
    try {
      return await this.ctPaymentService.getPayment({ id: paymentId });
    } catch (error) {
      const status = statusOfReadError(error);
      const failure = accountCheckReadFailureOf(error, status);
      if (failure === 'transient') {
        log.warn(
          '[STRIPE_ACCOUNT_CHECK_READ_FAILED] The payment a webhook event names could not be read for the account check. Nothing written; the event is answered non-2xx so Stripe redelivers it, except payment_intent.partially_funded.',
          accountCheckReadFields(event, target, paymentId, status),
        );
        throw new AccountCheckReadError(paymentId, error);
      }
      logPaymentNotFoundForAccountCheck(event, target, paymentId, failure, status);
      return undefined;
    }
  }

  /**
   * Persists an update that carries no transactions — the ZERO_TRANSACTION_PERSIST_EVENTS, where the
   * payment's own fields change but no money movement is recorded.
   *
   * Extracted from processStripeEvent so the charge.succeeded fixup below is not nested three levels
   * deep inside it. Behaviour is unchanged.
   *
   * @param {Stripe.Event} event - The Stripe event being processed.
   * @param {StripeEventUpdatePayment} updateData - Converted event payload for the payment.
   */
  private async persistZeroTransactionUpdate(event: Stripe.Event, updateData: StripeEventUpdatePayment): Promise<void> {
    const updatedPayment = await this.ctPaymentService.updatePayment({
      ...updateData,
    });

    // Deliberately scoped to charge.succeeded, NOT to every zero-transaction event.
    // This fixup promotes an Initial authorization to Success for the full amountPlanned,
    // which is right when the charge succeeded and wrong for payment_intent.partially_funded:
    // there the funds sit in the customer's cash balance, not on the platform balance, so
    // promoting the authorization would book revenue that does not exist. Do not widen this
    // condition to every event reaching this method — a release-gate test covers it.
    if (event.type === StripeEvent.CHARGE__SUCCEEDED) {
      const hasAuthInitial = this.ctPaymentService.hasTransactionInState({
        payment: updatedPayment,
        transactionType: PaymentTransactions.AUTHORIZATION,
        states: [PaymentStatus.INITIAL],
      });
      if (hasAuthInitial) {
        await this.ctPaymentService.updatePayment({
          id: updatedPayment.id,
          pspReference: updateData.pspReference,
          transaction: {
            type: PaymentTransactions.AUTHORIZATION,
            state: convertPaymentResultCode(PaymentOutcome.AUTHORIZED as PaymentOutcome),
            amount: updatedPayment.amountPlanned,
            interactionId: updateData.pspReference,
          },
        });
      }
    }

    log.info('Payment information updated', {
      paymentId: updatedPayment.id,
      version: updatedPayment.version,
      pspReference: updateData.pspReference,
      paymentMethod: updateData.paymentMethod,
    });
  }

  /**
   * Persists one commercetools transaction per transaction the converter produced — the normal path,
   * where the event does record money movement.
   *
   * @param {Stripe.Event} event - The Stripe event being processed.
   * @param {StripeEventUpdatePayment} updateData - Converted event payload for the payment.
   */
  private async persistTransactionUpdates(
    event: Stripe.Event,
    updateData: StripeEventUpdatePayment,
    target: StripeTarget,
  ): Promise<void> {
    await this.handleMulticaptureIfNeeded(event, updateData, target);

    for (const tx of updateData.transactions) {
      const updatedPayment = await this.ctPaymentService.updatePayment({
        ...updateData,
        transaction: tx,
      });

      log.info('Payment transaction updated after processing the notification', {
        paymentId: updatedPayment.id,
        version: updatedPayment.version,
        pspReference: updateData.pspReference,
        paymentMethod: updateData.paymentMethod,
        transaction: JSON.stringify(tx),
      });
    }
  }

  /**
   * Ordering + dedup guard for async settlement: crypto via `payment_intent.processing`,
   * bank transfer via `payment_intent.requires_action` — the members of ASYNC_PENDING_EVENTS.
   * Stripe does not guarantee event order and may redeliver: returns true when the Pending
   * authorization should be skipped because the payment is already resolved (Charge/Success)
   * or a Pending authorization already exists.
   *
   * Extracted from the inline guard by 137b8f2 as `isRedundantProcessingEvent`; renamed when
   * bank transfer routing widened it beyond `processing`. The caller still decides
   * *which* events reach here — this method does not check the event type itself.
   *
   * @param {string} eventType - Stripe event type, used only for the log line.
   * @param {StripeEventUpdatePayment} updateData - Converted event payload for the payment.
   * @return {Promise<boolean>} True when the event is redundant and must be skipped.
   */
  private async isRedundantAsyncPendingEvent(
    eventType: string,
    updateData: StripeEventUpdatePayment,
  ): Promise<boolean> {
    const payment = await this.ctPaymentService.getPayment({ id: updateData.id });
    const hasChargeSuccess = this.ctPaymentService.hasTransactionInState({
      payment,
      transactionType: PaymentTransactions.CHARGE,
      states: [PaymentStatus.SUCCESS],
    });
    const hasAuthPending = this.ctPaymentService.hasTransactionInState({
      payment,
      transactionType: PaymentTransactions.AUTHORIZATION,
      states: [PaymentStatus.PENDING],
    });
    if (hasChargeSuccess || hasAuthPending) {
      log.info(`Skipping ${eventType} — payment already resolved or pending transaction exists`, {
        paymentId: updateData.id,
        pspReference: updateData.pspReference,
        hasChargeSuccess,
        hasAuthPending,
      });
      return true;
    }
    return false;
  }

  /**
   * Best-effort transition of a lingering Pending authorization (written during
   * payment_intent.processing for async crypto settlement) to Success, so it does not stay
   * stuck in Pending after the payment completes. No-op for card payments that never went
   * through processing. Own try/catch so a failure here never blocks order creation.
   *
   * @param {StripeEventUpdatePayment} updateData - Converted event payload for the payment.
   * @return {Promise<void>}
   */
  private async transitionPendingAuthorizationToSuccess(updateData: StripeEventUpdatePayment): Promise<void> {
    try {
      const payment = await this.ctPaymentService.getPayment({ id: updateData.id });
      const hasAuthPending = this.ctPaymentService.hasTransactionInState({
        payment,
        transactionType: PaymentTransactions.AUTHORIZATION,
        states: [PaymentStatus.PENDING],
      });
      if (hasAuthPending) {
        await this.ctPaymentService.updatePayment({
          id: payment.id,
          pspReference: updateData.pspReference,
          transaction: {
            type: PaymentTransactions.AUTHORIZATION,
            state: PaymentStatus.SUCCESS,
            amount: updateData.transactions[0]?.amount ?? payment.amountPlanned,
            interactionId: updateData.pspReference,
          },
        });
        log.info('Transitioned pending authorization to Success after payment_intent.succeeded', {
          paymentId: payment.id,
          pspReference: updateData.pspReference,
        });
      }
    } catch (authTransitionError) {
      log.warn('Could not transition pending authorization to Success (non-blocking)', {
        error: redactError(authTransitionError),
        paymentId: updateData.id,
      });
    }
  }

  /**
   * Unfreezes the cart when the payment is canceled or failed.
   */
  private async unfreezeCartOnPaymentCancelOrFailed(
    event: Stripe.Event,
    updateData: StripeEventUpdatePayment,
  ): Promise<void> {
    if (
      event.type !== StripeEvent.PAYMENT_INTENT__CANCELED &&
      event.type !== StripeEvent.PAYMENT_INTENT__PAYMENT_FAILED
    ) {
      return;
    }
    try {
      const ctCart = await this.ctCartService.getCartByPaymentId({ paymentId: updateData.id });
      if (isCartFrozen(ctCart)) {
        await unfreezeCart(ctCart);
        log.info(`Cart unfrozen after payment ${event.type}.`, {
          ctCartId: ctCart.id,
          paymentId: updateData.id,
          eventType: event.type,
        });
      }
    } catch (error) {
      log.error(`Error unfreezing cart after payment ${event.type}.`, {
        error: redactError(error),
        paymentId: updateData.id,
        eventType: event.type,
      });
    }
  }

  /**
   * Handles the payment_intent.succeeded flow: optional warn for unfrozen cart, update cart address, create order.
   */
  private async handlePaymentIntentSucceededFlow(
    event: Stripe.Event,
    updateData: StripeEventUpdatePayment,
    target: StripeTarget,
  ): Promise<void> {
    const ctCart = await this.ctCartService.getCartByPaymentId({ paymentId: updateData.id });
    const paymentIntent = event.data.object as Stripe.PaymentIntent;

    // Idempotency: payment_intent.succeeded can be redelivered. Once the order exists the cart is
    // Ordered, and a second createOrderFromCart would have commercetools reject it — an error the
    // outer catch in processStripeEvent swallows as noise. Skip cleanly instead. Mirrors the
    // subscription path's cartState === 'Ordered' guard (stripe-subscription.service.ts).
    if (ctCart.cartState === 'Ordered') {
      log.info('payment_intent.succeeded for an already-ordered cart — skipping duplicate order creation.', {
        ctCartId: ctCart.id,
        paymentId: updateData.id,
      });
      return;
    }

    // Amount guard (backstop). The confirm gate validates the amount against the CURRENT cart
    // total for the instant rails, but async rails (ACH micro-deposits, boleto, ...) confirm to
    // requires_action and never reach it — their PaymentIntent is created at one amount and settles
    // days later, during which the cart can still be edited. Without this guard an order would be
    // created for the current (larger) cart total while only the original amount was actually paid.
    // See business-rules/payment-confirmation.md Rule 2.
    //
    // Compared in Stripe units: paidAmountMatchesTotal converts the cart total with toStripeAmount, because
    // ISK/UGX are whole units in commercetools and two-decimal in Stripe (SB3-285), and MGA the other way round
    // (SB3-307); for every other currency the two units agree. `amount_received === amount` additionally rejects
    // incomplete settlement (robust against manual/partial capture on other rails); on ACH it always
    // holds at succeeded. A mismatch never creates the order: the Charge/Success transaction was
    // already persisted upstream, so the outcome is a paid-without-order state surfaced for manual
    // reconciliation — the hub rule forbids auto-correction, so there is no auto-refund here.
    const currentCartTotal = this.orderableCartTotal(ctCart);
    const collectedInFull = paymentIntent.amount_received === paymentIntent.amount;
    if (!collectedInFull || !paidAmountMatchesTotal(paymentIntent.amount, paymentIntent.currency, currentCartTotal)) {
      log.error(
        'payment_intent.succeeded: paid amount/currency does not match the current cart total — order NOT created (underpayment guard).',
        {
          ctCartId: ctCart.id,
          paymentId: updateData.id,
          pspReference: updateData.pspReference,
          stripeAmount: paymentIntent.amount,
          stripeAmountReceived: paymentIntent.amount_received,
          stripeCurrency: paymentIntent.currency,
          cartTotalCentAmount: currentCartTotal.centAmount,
          cartCurrency: currentCartTotal.currencyCode,
        },
      );
      return;
    }

    // Address copy: best-effort, NON-fatal (ADR-020 reconciled with ADR-015). The charge
    // address is a nice-to-have enrichment of an already-captured payment; a failure here (a charge
    // retrieve error, or a terminal CT 400 such as MissingTaxRateForCountry / InvalidField on an
    // unnormalized wallet address) must NEVER lose the order. On failure, fall back to the original,
    // un-mutated checkout cart — which is already tax-valid — and create the order from it. This is
    // also why a bad wallet `state`/tax can never block order creation: the order is minted from the
    // validated checkout cart, not from the wallet address. `preserveExistingAddress` keeps a complete
    // checkout shipping address; the subscription-invoice writes pass it too since the ADR-026 addendum.
    const { latest_charge } = paymentIntent;
    let updatedCart: Cart = ctCart;
    try {
      const charge = await stripeClientFor(target).charges.retrieve(
        latest_charge as string,
        ...requestOptionsArgs(target),
      );
      updatedCart = await this.updateCartAddress(charge, ctCart, { preserveExistingAddress: true });
    } catch (e) {
      log.error(
        'payment_intent.succeeded: charge-address copy failed; creating the order from the original validated cart (best-effort copy).',
        {
          ctCartId: ctCart.id,
          paymentId: updateData.id,
          pspReference: updateData.pspReference,
          error: redactError(e),
        },
      );
      updatedCart = ctCart;
    }

    // Post-address amount guard (residual). updateCartAddress may have set the
    // shopper-controlled shipping address; in Platform tax mode commercetools recomputes taxedPrice for
    // the new destination. The order is minted from THIS (state B) snapshot, which the pre-mutation guard
    // above never validated. Re-validate the amount actually collected against the cart the order is built
    // from, and pin its version so the order cannot be created from a cart that moved after validation.
    // On mismatch: no order — the Charge/Success is already persisted, so this is a paid-without-order
    // state surfaced for manual reconciliation; the hub rule forbids auto-correction (no auto-refund).
    //
    // Triggered by the cart's VALUE changing, not by its version changing. updateCartAddress bumps the
    // version up to three times without the destination moving — unfreeze, setShippingAddress, refreeze —
    // so a version-bump proxy sends a frozen cart whose charge address already matched into a re-check it
    // has no reason to be in. What this guard defends against is a total that moved because the shopper
    // chose the destination, and that is exactly what this compares. When the total did not move, the
    // pre-mutation guard already validated this number against the same payment; re-checking adds nothing.
    const totalBefore = this.orderableCartTotal(ctCart);
    const totalAfter = this.orderableCartTotal(updatedCart);
    // The currency half is defensive: commercetools does not change a cart's currency on a
    // setShippingAddress, so no test drives it. It costs one comparison and it means an equal-looking
    // amount in a different currency can never read as "unchanged".
    const totalChanged =
      totalAfter.centAmount !== totalBefore.centAmount ||
      totalAfter.currencyCode.toLowerCase() !== totalBefore.currencyCode.toLowerCase();
    //
    // Triggering on the move alone is the whole test, and re-comparing the amount here would be
    // tautological: the pre-mutation guard has already established that the payment equals the total
    // BEFORE the address write, so once the total moves the payment cannot equal the one after. Writing
    // the redundant comparison in would read as though some moved-total case still proceeds. None does.
    if (totalChanged) {
      log.error(
        'payment_intent.succeeded: paid amount does not match the recalculated cart total after address update — order NOT created (post-address underpayment guard).',
        {
          ctCartId: updatedCart.id,
          paymentId: updateData.id,
          pspReference: updateData.pspReference,
          stripeAmountReceived: paymentIntent.amount_received,
          stripeCurrency: paymentIntent.currency,
          cartTaxMode: updatedCart.taxMode,
          cartHasTaxedPrice: !!updatedCart.taxedPrice,
          cartTotalBeforeAddress: totalBefore.centAmount,
          cartTotalCentAmount: totalAfter.centAmount,
        },
      );
      return;
    }

    // Pinned on EVERY path, not only where the total moved. An earlier revision pinned only on address
    // change, reasoning that without one there is no destination tax to inflate — true for tax, but the
    // window protects more than tax: between the read above and this POST, any writer can add a line item,
    // a discount or a shipping method, and an unpinned create mints the order from whatever the cart holds
    // by then. That path is the one most card checkouts take.
    //
    // Pinning unconditionally is only safe with the retry below. Without it, the /confirmPayments freeze
    // that races this webhook lands between the read and the POST, commercetools answers 409, and a
    // legitimate paid order is dropped — which is why the pin was made conditional in the first place.
    // Order creation (ADR-020 reconciled with ADR-015). The payment is already captured, so a
    // failure here cannot simply be swallowed — but it also must not poison-retry. A TRANSIENT/retryable
    // failure (by its status: no answer (0), 409, 429 or any 5xx — SB3-287; the single 409 race
    // createOrderPinned already resolves internally; anything beyond it is genuine contention) is
    // re-thrown as PaidWithoutOrderError so the webhook returns non-2xx and Stripe redelivers. A TERMINAL/
    // deterministic failure (a validation 400, a missing resource — redelivery would fail identically for
    // three days and can disable the shared webhook endpoint) is logged as a visible paid-without-order
    // and returned, mirroring the `return` precedent of the amount/version-pin guards above.
    try {
      await this.createOrderPinned(updatedCart, updateData.pspReference, paymentIntent, target);
    } catch (e) {
      if (isRetryableCtError(e)) {
        throw this.paidWithoutOrder('create the order', e, updatedCart, updateData, { retrying: true });
      }
      this.paidWithoutOrder('create the order', e, updatedCart, updateData, { retrying: false });
      return;
    }
  }

  /**
   * Logs a paid-without-order failure on the succeeded path at error with the correlating ids, and
   * builds the PaidWithoutOrderError to re-throw. Centralised so every failure site logs identically and
   * with redacted error detail (never the raw CT body — it can echo address PII). When
   * `retrying` is false the caller logs-and-returns (terminal error, no poison-retry) and discards the
   * returned error. See ADR-020 and the PaidWithoutOrderError docblock.
   */
  private paidWithoutOrder(
    stage: string,
    error: unknown,
    cart: Cart,
    updateData: StripeEventUpdatePayment,
    { retrying }: { retrying: boolean },
  ): PaidWithoutOrderError {
    log.error(
      `payment_intent.succeeded: failed to ${stage}; the payment is captured but the order was NOT created — ${
        retrying ? 'surfacing to Stripe for retry (transient error)' : 'terminal error, NOT retrying'
      }.`,
      {
        ctCartId: cart.id,
        paymentId: updateData.id,
        pspReference: updateData.pspReference,
        error: redactError(error),
      },
    );
    return new PaidWithoutOrderError(`payment_intent.succeeded failed to ${stage} for cart ${cart.id}`, error);
  }

  /**
   * Creates the order pinned to the exact cart snapshot the guards validated, and resolves the one benign
   * reason that pin can fail.
   *
   * A 409 here means the cart moved between validation and the POST. That is either the concurrent write
   * this pin exists to stop, or the `/confirmPayments` freeze racing this webhook — and the two are
   * indistinguishable from the error alone. So instead of guessing, re-read and re-decide: if the cart is
   * still worth what was collected, the move was benign and the order is created from the new snapshot;
   * if it is not, the pin did its job and no order is created.
   *
   * Exactly one retry. A second 409 means genuine contention rather than the single known race, and
   * looping on order creation is not something to do while holding a captured payment.
   */
  private async createOrderPinned(
    cart: Cart,
    pspReference: string | undefined,
    paymentIntent: Stripe.PaymentIntent,
    target: StripeTarget,
  ): Promise<void> {
    try {
      await this.createOrder({ cart, paymentIntentId: pspReference, expectedVersion: cart.version, target });
      return;
    } catch (e: unknown) {
      // Classify by the CT error's STRUCTURED fields (code/statusCode), not its human message: a real
      // ConcurrentModification carries message "Object <id> has a different version than expected…",
      // which contains neither "ConcurrentModification" nor "409", so the old message-only test never
      // fired and the 409 escaped to the outer classifier as a terminal paid-without-order.
      if (!isConcurrentModificationError(e)) {
        throw e;
      }

      const rereadCart = await this.ctCartService.getCart({ id: cart.id });
      if (!this.paidAmountMatchesCart(paymentIntent, rereadCart)) {
        log.error(
          'payment_intent.succeeded: the cart moved after validation and no longer matches what was collected — order NOT created (version pin).',
          {
            ctCartId: cart.id,
            pspReference,
            stripeAmountReceived: paymentIntent.amount_received,
            stripeCurrency: paymentIntent.currency,
            validatedCartVersion: cart.version,
            currentCartVersion: rereadCart.version,
            currentCartTotal: this.orderableCartTotal(rereadCart).centAmount,
          },
        );
        return;
      }

      log.info('Cart version moved between validation and order creation but the total is unchanged — retrying once.', {
        ctCartId: cart.id,
        pspReference,
        validatedCartVersion: cart.version,
        currentCartVersion: rereadCart.version,
      });
      await this.createOrder({
        cart: rereadCart,
        paymentIntentId: pspReference,
        expectedVersion: rereadCart.version,
        target,
      });
    }
  }

  /**
   * The total an order minted from this cart would be worth: the taxed gross when commercetools has
   * computed one, the net total otherwise. Identical to the base the pre-mutation guard uses, and that
   * identity is the point — the two guards must agree on what a cart is worth, or one of them rejects
   * carts the other just accepted.
   */
  private orderableCartTotal(cart: Cart): TypedMoney {
    return cart.taxedPrice?.totalGross ?? cart.totalPrice;
  }

  /**
   * Post-address amount check. Validates the amount actually collected (`amount_received`, so an
   * incompletely settled payment cannot pass) against the total the order will be minted from. Integer
   * comparison in the currency's minor unit (no /100), matching the pre-mutation guard's style.
   * Equality rejects both a shortfall and an overpayment (safe direction).
   *
   * This deliberately does NOT special-case `taxMode === 'Platform'` with a missing `taxedPrice`. An
   * earlier revision treated that as a hard non-match, reasoning that destination tax could otherwise
   * go uncollected through the `totalPrice` fallback. But a Platform cart with no `taxedPrice` is a
   * supported shape everywhere else in this connector — the SDK prices the PaymentIntent from the same
   * fallback, and the pre-mutation guard accepts it — so the rule rejected orders that had just been
   * validated as exactly matching, seconds earlier, against the same number. The outcome was money
   * captured with no order and no auto-refund, on carts that had done nothing wrong. Whether tax is
   * under-collected on a subscription-style untaxed cart is a real question, but it is a separate one, and it
   * is not answered by dropping paid orders here. What this guard is for is narrower and is enforced by
   * its caller: a total that MOVED because the destination changed.
   */
  private paidAmountMatchesCart(paymentIntent: Stripe.PaymentIntent, cart: Cart): boolean {
    // `amount_received` rather than `amount` is the semantically right field — it is what was actually
    // collected. It is also not separately observable here: the pre-mutation guard refuses the event
    // unless `amount_received === amount`, so by this point the two are equal and no test can tell the
    // choice apart through the webhook. Kept because it is correct on its own terms and stays correct if
    // that upstream equality is ever relaxed; recorded so nobody reads the lack of a test as an oversight.
    return paidAmountMatchesTotal(paymentIntent.amount_received, paymentIntent.currency, this.orderableCartTotal(cart));
  }

  /**
   * Handles multicapture scenarios for payment intent events.
   * Checks if the event is a payment intent with manual capture and multicapture enabled,
   * then updates the transaction data with balance transaction information if multiple captures exist.
   *
   * @param {Stripe.Event} event - The Stripe event object to process.
   * @param {StripeEventUpdatePayment} updateData - The payment update data to modify with multicapture information.
   * @returns {Promise<void>}
   */
  private async handleMulticaptureIfNeeded(
    event: Stripe.Event,
    updateData: StripeEventUpdatePayment,
    target: StripeTarget,
  ): Promise<void> {
    if (!event.type.startsWith('payment')) {
      return;
    }

    const pi = event.data.object as Stripe.PaymentIntent;
    if (
      pi.capture_method !== 'manual' ||
      pi.payment_method_options?.card?.request_multicapture !== 'if_available' ||
      typeof pi.latest_charge !== 'string'
    ) {
      return;
    }

    const balanceTransactions = await stripeClientFor(target).balanceTransactions.list(
      {
        source: pi.latest_charge,
        limit: 10,
      },
      ...requestOptionsArgs(target),
    );

    if (balanceTransactions.data.length > 1) {
      //it is multicapture, so we need to update the transactions
      updateData.transactions.forEach((tx: TransactionData) => {
        tx.interactionId = balanceTransactions.data[0].id;
        tx.amount = {
          centAmount: fromStripeAmount(balanceTransactions.data[0].amount, balanceTransactions.data[0].currency),
          currencyCode: balanceTransactions.data[0].currency.toUpperCase(),
        };
      });
    }
  }

  /**
   * Freezes the cart when an async-settlement PaymentIntent goes pending — bank transfer (funding
   * instructions issued) or ACH micro-deposits (debit in flight). Method name kept for a minimal diff;
   * it now serves both rails, routed here by the two predicates in the webhook handler.
   *
   * This is the commitment point for those rails, and it exists because the instant-rail one cannot
   * serve them: confirming returns `requires_action`, which is not in
   * updatePaymentIntentStripeSuccessful's status allowlist, and the enabler does not call that
   * endpoint on this path at all. Verified on 2026-08-06 — the two /confirmPayments calls in that run
   * belonged to instant checkouts; the async payment never reached the gate.
   *
   * The freeze matters more here than anywhere else. Funds take hours to days to arrive, and the order
   * is created only when they do. A cart edited during that window would produce an order that does
   * not match the money already in flight, and unlike an instant payment there is no confirmation step
   * left to catch it.
   *
   * Resolved from the PaymentIntent's cart_id metadata, which this connector writes at creation. A
   * missing id is logged rather than guessed at. A freeze failure is logged and swallowed: the shopper
   * already has wire instructions in hand, and throwing would only make Stripe redeliver an event
   * whose payment work has already been done.
   */
  public async freezeCartForBankTransfer(event: Stripe.Event, target: StripeTarget = DEFAULT_TARGET): Promise<void> {
    const paymentIntent = event.data.object as Stripe.PaymentIntent;
    const cartId = paymentIntent.metadata?.[METADATA_CART_ID_FIELD];

    if (!cartId) {
      log.warn('Async payment pending but the PaymentIntent carries no cart id — cart not frozen.', {
        stripePaymentIntentId: paymentIntent.id,
      });
      return;
    }

    try {
      const cart = await this.cartToFreezeFor(event, target, cartId);
      if (!cart) return;
      if (isCartFrozen(cart)) {
        log.info('Cart already frozen for this async payment — nothing to do.', { ctCartId: cartId });
        return;
      }
      await freezeCart(cart);
      log.info('Cart frozen while awaiting async payment settlement.', {
        ctCartId: cartId,
        stripePaymentIntentId: paymentIntent.id,
      });
    } catch (error) {
      // The account check could not read the payment: redelivered, unlike a failed freeze, except for
      // payment_intent.partially_funded, which keeps its exclusion from redelivery here as in processStripeEvent.
      if (redeliversAccountCheckFailure(error, event.type)) throw error;
      log.error('Error freezing cart while awaiting async payment settlement.', {
        error: redactError(error),
        ctCartId: cartId,
        stripePaymentIntentId: paymentIntent.id,
      });
    }
  }

  /**
   * The cart to freeze, or undefined to freeze nothing. With the switch off, the cart the PaymentIntent's metadata
   * names, as before. In multi-account mode the cart is the one of the commercetools payment the PaymentIntent names,
   * once that payment passed the account check, as every other webhook handler finds it; a PaymentIntent whose cart_id
   * is another cart is a mismatch, since nothing ties that cart to the checked payment and it could be another store's.
   * A PaymentIntent that names no commercetools payment freezes nothing: there is no account to check.
   */
  private async cartToFreezeFor(event: Stripe.Event, target: StripeTarget, cartId: string): Promise<Cart | undefined> {
    if (!getConfig().multiAccountEnabled) return this.ctCartService.getCart({ id: cartId });
    const paymentIntent = event.data.object as Stripe.PaymentIntent;
    const paymentId = paymentIntent.metadata?.[METADATA_PAYMENT_ID_FIELD];
    if (!paymentId) {
      log.warn('Async payment pending but the PaymentIntent carries no commercetools payment id — cart not frozen.', {
        stripePaymentIntentId: paymentIntent.id,
      });
      return undefined;
    }
    if (!(await this.eventAccountMatchesPayment(event, target, paymentId))) return undefined;
    const cart = await this.ctCartService.getCartByPaymentId({ paymentId });
    if (cart.id === cartId) return cart;
    log.error(
      '[STRIPE_ACCOUNT_MISMATCH] A webhook event names a cart that is not the cart of the payment it names. Nothing written.',
      {
        eventId: event.id,
        eventType: event.type,
        paymentId,
        storeKey: storeKeyOfEvent(event),
        eventCartId: cartId,
        paymentCartId: cart.id,
      },
    );
    return undefined;
  }

  /**
   * Records one refund in commercetools from refund.created / refund.updated / refund.failed (ADR-034): one Refund
   * transaction per Stripe refund, keyed by the refund's own `re_` id, carrying that refund's own amount, with a state
   * that follows the refund (refundTransactionState).
   *
   * WHY THE REFUND EVENTS AND NOT charge.refunded. charge.refunded names the charge, not a refund: it carries the
   * charge's running total (`amount_refunded`) and no refunds sublist, and it fires when a refund is CREATED. Booking
   * from it wrote the PaymentIntent id and the running total, so the payments SDK matched every later refund of the
   * charge to the first one and dropped it (KI-060), and a bank-transfer refund read as succeeded while still pending.
   *
   * THE REFUND IS READ, NOT TAKEN FROM THE EVENT. Stripe does not order deliveries: a refund.created that arrives after
   * the refund.updated reporting its success would otherwise move the transaction backwards. Reading the refund's
   * current status makes every delivery converge on the same state, so redeliveries and duplicates are harmless.
   *
   * ROUTING. A refund does not inherit the PaymentIntent's metadata (measured 2026-08-05: `metadata: {}`). refundPayment
   * stamps the commercetools payment id on the refunds it creates; a refund issued elsewhere (the Stripe Dashboard) is
   * routed through its PaymentIntent, which this connector stamped at creation. A refund that names neither is not this
   * connector's and is skipped.
   *
   * A failure is rethrown so the delivery is answered non-2xx and Stripe redelivers it (KI-031/KI-002): answering 200
   * after failing to record a refund would leave commercetools without it for good.
   */
  public async processStripeRefundEvent(event: Stripe.Event, target: StripeTarget = DEFAULT_TARGET): Promise<void> {
    const eventRefund = event.data.object as Stripe.Refund;
    log.info('Processing refund notification', { eventId: event.id, eventType: event.type, refundId: eventRefund.id });

    try {
      const refund = await stripeClientFor(target).refunds.retrieve(
        eventRefund.id,
        undefined,
        requestOptionsFor(target),
      );
      const ctPaymentId = await this.ctPaymentIdOfRefund(refund, target);
      if (!ctPaymentId) {
        log.warn('Skipping refund: neither the refund nor its PaymentIntent names a commercetools payment.', {
          refundId: refund.id,
          stripePaymentIntentId: paymentIntentIdOfRefund(refund),
          status: refund.status,
        });
        return;
      }
      // Read with the account check's classification in either mode: a payment that does not exist is skipped and the
      // delivery answered 200. With multi-account off that is the refund of another commercetools project sharing
      // this Stripe account (the stamp names its payment); throwing would have Stripe redeliver it for three days and
      // then disable the endpoint. A transient read failure is still thrown, so it is redelivered.
      const payment = await this.paymentForAccountCheck(event, target, ctPaymentId);
      if (!payment) return;
      if (
        getConfig().multiAccountEnabled &&
        !eventMayWriteToPayment(event, target, payment, { paymentId: ctPaymentId, storeKey: storeKeyOfEvent(event) })
      ) {
        return;
      }

      await this.recordRefund(payment, refund);
    } catch (error) {
      log.error('Failed to record a refund in commercetools.', {
        eventId: event.id,
        eventType: event.type,
        refundId: eventRefund.id,
        error: redactError(error),
      });
      throw error;
    }
  }

  /**
   * A refund this payment records as Failure that Stripe still holds as open or paid: the first one found, else
   * undefined. A Failure transaction whose id Stripe does not know as a refund of this account is skipped: refunds this
   * connector rejected before June 2025 were recorded with the PaymentIntent's id, and reading them would refuse every
   * later refund of the payment for good. A refund of another PaymentIntent is skipped too: it cannot pay this payment's
   * customer. Any other read failure is thrown, so the caller refuses — a retry reads again.
   *
   * A refund Stripe already paid is recorded as Success on the way: its success event was lost or is not delivered yet,
   * and without that write the payment would refuse every later refund for good.
   */
  private async refundStillOpenInStripe(payment: Payment, target: StripeTarget): Promise<Stripe.Refund | undefined> {
    const failed = (payment.transactions ?? []).filter(
      (tx) => tx.type === PaymentTransactions.REFUND && tx.state === PaymentStatus.FAILURE && tx.interactionId,
    );
    for (const tx of failed) {
      const refund = await this.refundOrUndefined(tx.interactionId as string, target);
      if (!refund || paymentIntentIdOfRefund(refund) !== payment.interfaceId) continue;
      if (!['pending', 'requires_action', 'succeeded'].includes(refund.status ?? '')) continue;
      if (refund.status === 'succeeded') await this.recordPaidRefund(payment, refund);
      return refund;
    }
    return undefined;
  }

  /** The refund with this id, or undefined when Stripe answers it has none (`resource_missing`); other errors thrown. */
  private async refundOrUndefined(id: string, target: StripeTarget): Promise<Stripe.Refund | undefined> {
    try {
      return await stripeClientFor(target).refunds.retrieve(id, undefined, requestOptionsFor(target));
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== 'resource_missing') {
        log.error('Could not read a refund recorded as failed; the new refund is refused, nothing was sent.', {
          interactionId: id,
          error: redactError(error),
        });
        throw error;
      }
      log.warn('A Failure refund transaction names no refund Stripe knows; not checked.', { interactionId: id });
      return undefined;
    }
  }

  /** Records a refund Stripe paid that commercetools still shows as Failure; a failure to write is only logged. */
  private async recordPaidRefund(payment: Payment, refund: Stripe.Refund): Promise<void> {
    try {
      await this.recordRefund(payment, refund);
    } catch (error) {
      log.warn('A refund Stripe paid is still recorded as failed; the refund events will record it.', {
        paymentId: payment.id,
        refundId: refund.id,
        error: redactError(error),
      });
    }
  }

  /**
   * Writes the refund's transaction: added the first time, its state changed afterwards. The payments SDK matches the
   * transaction by type and the refund's own id, so each refund is its own transaction and a repeat is a no-op.
   */
  private async recordRefund(payment: Payment, refund: Stripe.Refund): Promise<void> {
    const ctPaymentId = payment.id;
    const recorded = payment.transactions.find(
      (tx) => tx.type === PaymentTransactions.REFUND && tx.interactionId === refund.id,
    );
    const state = refundTransactionState(refund.status, recorded?.state);
    if (!state) {
      log.warn('Refund status not recognised; nothing written.', { refundId: refund.id, status: refund.status });
      return;
    }
    if (
      state === PaymentStatus.FAILURE &&
      recorded?.state === PaymentStatus.FAILURE &&
      (refund.status === 'pending' || refund.status === 'requires_action')
    ) {
      log.warn(
        'A refund recorded as failed is open again in Stripe: it may still reach the customer. Do not refund again.',
        {
          ctPaymentId,
          refundId: refund.id,
          status: refund.status,
        },
      );
    }
    if (state === PaymentStatus.FAILURE && recorded?.state === PaymentStatus.SUCCESS && refund.status !== 'failed') {
      log.warn('A succeeded refund is no longer with the customer: their bank returned it. Recorded as failed.', {
        ctPaymentId,
        refundId: refund.id,
        status: refund.status,
      });
    }

    const updated = await this.ctPaymentService.updatePayment({
      id: ctPaymentId,
      transaction: {
        type: PaymentTransactions.REFUND,
        state,
        // Stripe units → commercetools units: ISK/UGX differ (SB3-285, ADR-031).
        amount: {
          centAmount: fromStripeAmount(refund.amount, refund.currency),
          currencyCode: refund.currency.toUpperCase(),
        },
        interactionId: refund.id,
      },
    });

    log.info('Refund recorded in commercetools.', {
      ctPaymentId,
      version: updated.version,
      refundId: refund.id,
      status: refund.status,
      transactionState: state,
      failureReason: refund.failure_reason ?? undefined,
    });
  }

  /** The commercetools payment a refund belongs to: its own stamp, else its PaymentIntent's; undefined when neither. */
  private async ctPaymentIdOfRefund(refund: Stripe.Refund, target: StripeTarget): Promise<string | undefined> {
    const stamped = refund.metadata?.[METADATA_PAYMENT_ID_FIELD];
    if (stamped) return stamped;
    const paymentIntentId = paymentIntentIdOfRefund(refund);
    if (!paymentIntentId) return undefined;
    const paymentIntent = await stripeClientFor(target).paymentIntents.retrieve(
      paymentIntentId,
      undefined,
      requestOptionsFor(target),
    );
    return paymentIntent.metadata?.[METADATA_PAYMENT_ID_FIELD] || undefined;
  }

  /**
   * Process Stripe charge.updated events for multicapture support.
   * Calculates the incremental captured amount by comparing with previous attributes.
   *
   * @param {Stripe.Event} event - The Stripe charge.updated event object.
   * @return {Promise<void>}
   */
  public async processStripeEventMultipleCaptured(
    event: Stripe.Event,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<void> {
    log.info('Processing multicapture notification', { event: JSON.stringify(event.id) });
    try {
      const updateData = this.stripeEventConverter.convert(event);
      const charge = event.data.object as Stripe.Charge;
      if (updateData.id && !(await this.eventAccountMatchesPayment(event, target, updateData.id))) return;

      // Validate charge is captured
      if (charge.captured) {
        log.warn('Charge is already captured', { chargeId: charge.id });
        return;
      }

      // Get previous attributes to calculate incremental amount
      const previousAttributes = event.data.previous_attributes as Stripe.Charge;

      // Validate that amount_captured increased
      if (!previousAttributes || !(charge.amount_captured > (previousAttributes.amount_captured || 0))) {
        log.warn('Amount captured did not increase from previous charge', {
          chargeId: charge.id,
          currentAmount: charge.amount_captured,
          previousAmount: previousAttributes?.amount_captured || 0,
        });
        return;
      }

      // Calculate the INCREMENTAL captured amount (not total)
      const incrementalAmount = charge.amount_captured - (previousAttributes.amount_captured || 0);

      // Use balance transaction ID as PSP reference for better tracking
      updateData.pspReference = charge.balance_transaction as string;

      // Update transactions with incremental amount
      updateData.transactions.forEach((tx) => {
        tx.interactionId = charge.balance_transaction as string;
        tx.amount = {
          centAmount: fromStripeAmount(incrementalAmount, charge.currency),
          currencyCode: charge.currency.toUpperCase(),
        };
      });

      // Process each transaction
      for (const tx of updateData.transactions) {
        const updatedPayment = await this.ctPaymentService.updatePayment({
          ...updateData,
          transaction: tx,
        });

        log.info('Payment updated after processing multicapture', {
          paymentId: updatedPayment.id,
          version: updatedPayment.version,
          pspReference: updateData.pspReference,
          capturedIncrement: incrementalAmount,
          totalCaptured: charge.amount_captured,
          transaction: JSON.stringify(tx),
        });
      }
    } catch (e) {
      log.error('Error processing multicapture notification', { error: redactError(e) });
      // The account check could not read the payment: redelivered, unlike this handler's other failures.
      rethrowIfAccountCheckUnread(e);
      return;
    }
  }

  public async createOrder({
    cart,
    subscriptionId,
    paymentIntentId,
    paymentState,
    expectedVersion,
    target = DEFAULT_TARGET,
  }: CreateOrderProps): Promise<void> {
    const order = await createOrderFromCart(cart, paymentState, expectedVersion);
    log.info('Order created successfully', {
      ctOrderId: order.id,
      ctCartId: cart.id,
      stripeSubscriptionId: subscriptionId,
    });
    /* If using Stripe Test Clock, wait for 9 seconds to allow clock advancement in test environments.
      This helps ensure Stripe's test clock events are processed before updating the subscription.
      Uncomment this line for testing purposes when using Stripe Test Clock.
      await new Promise((resolve) => setTimeout(resolve, 5000));
      */
    const metadata = { [METADATA_ORDER_ID_FIELD]: order.id };
    if (paymentIntentId && paymentIntentId.startsWith('pi_')) {
      await stripeClientFor(target).paymentIntents.update(
        paymentIntentId,
        { metadata },
        requestOptionsFor(target, {
          idempotencyKey: idempotencyKey(
            'payment-intent-metadata',
            [paymentIntentId, paramsDigest(metadata)],
            target.account,
          ),
        }),
      );
    }
    /* If using Stripe Test Clock, wait for 9 seconds to allow clock advancement in test environments.
      This helps ensure Stripe's test clock events are processed before updating the subscription.
      Uncomment this line for testing purposes when using Stripe Test Clock.
      await new Promise((resolve) => setTimeout(resolve, 000));
      */

    if (subscriptionId) {
      await stripeClientFor(target).subscriptions.update(
        subscriptionId,
        { metadata },
        requestOptionsFor(target, {
          idempotencyKey: idempotencyKey(
            'subscription-metadata',
            [subscriptionId, paramsDigest(metadata)],
            target.account,
          ),
        }),
      );
    }
  }

  public async addPaymentToOrder(subscriptionPaymentId: string, paymentId: string) {
    try {
      const order = await this.ctOrderService.getOrderByPaymentId({ paymentId: subscriptionPaymentId });
      await addOrderPayment(order, paymentId);
    } catch (error) {
      log.error('Error adding payment to order', { error: redactError(error) });
    }
  }

  /**
   * Copies the Stripe charge (wallet / billing) address onto the commercetools cart via
   * `setShippingAddress`.
   *
   * @param options.preserveExistingAddress skip behaviour, OPT-IN. Set by the one-time
   *   `payment_intent.succeeded` path and, since the ADR-026 addendum (2026-11-10), by both
   *   subscription-invoice writes (first cycle and renewal). When true, the copy is skipped if the cart
   *   already carries a complete shipping address (the shopper's checkout address is authoritative).
   *   Default false — any other caller keeps the always-copy behaviour.
   */
  public async updateCartAddress(
    charge: Stripe.Charge,
    ctCart: Cart,
    options: { preserveExistingAddress?: boolean } = {},
  ): Promise<Cart> {
    if (!charge) {
      return ctCart;
    }

    if (options.preserveExistingAddress) {
      // Safer default. Wallet flows (e.g. Apple Pay) reach the succeeded webhook with the
      // cart's shipping address already validated at checkout. Overwriting it with the charge address
      // discarded that validation (and could flip a tax-relevant state). Only copy when the cart does
      // NOT already carry a complete shipping address.
      if (this.hasCompleteCartShippingAddress(ctCart)) {
        log.info('Skipping charge-address copy onto the cart: the cart already has a complete shipping address.', {
          ctCartId: ctCart.id,
        });
        return ctCart;
      }
    }

    const { billing_details, shipping } = charge;

    // Prioritize shipping over billing_details
    const addressSource = shipping || billing_details;
    const address = addressSource?.address;

    if (!this.hasCompleteAddress(address)) {
      return ctCart;
    }

    const cartToUpdate = await this.unfreezeCartIfNeeded(ctCart);
    const wasFrozen = isCartFrozen(ctCart);

    // Wallets deliver a single display name, not first/last. Split it the same way the storefront does:
    // first token → firstName, the remainder → lastName. Never write the full name into `key` (a CT
    // address key must match ^[A-Za-z0-9_-]+$ and is an identifier, not a human name) — `key` is omitted.
    const { firstName, lastName } = this.splitFullName(addressSource?.name);

    // Stripe has complete address → update the cart
    const actions: CartUpdateAction[] = [
      {
        action: 'setShippingAddress',
        address: {
          firstName,
          lastName,
          // Carry a contact email onto the shipping address. For a guest wallet checkout (the
          // target case) the cart has neither a shippingAddress email nor a customerEmail, so fall back
          // to the charge's own email: billing_details.email, then the receipt_email.
          email:
            ctCart.shippingAddress?.email ??
            ctCart.customerEmail ??
            charge.billing_details?.email ??
            charge.receipt_email ??
            undefined,
          country: address!.country!,
          city: address!.city ?? undefined,
          postalCode: address!.postal_code ?? undefined,
          state: address!.state ?? undefined,
          streetName: address!.line1 ?? undefined,
          // Stripe `line2` is apartment/suite/unit info, not a street NUMBER — it maps to CT
          // `additionalStreetInfo`. (The street number is part of `line1` in Stripe; Stripe does not
          // expose it separately, so CT `streetNumber` is intentionally left unset.)
          additionalStreetInfo: address!.line2 ?? undefined,
        },
      },
    ];

    const updatedCart = await updateCartById(cartToUpdate, actions);

    return wasFrozen ? this.refreezeCart(updatedCart) : updatedCart;
  }

  /**
   * Splits a wallet-provided display name into CT firstName/lastName: first whitespace-delimited token
   * is the first name, everything after it is the last name. Returns undefined for each part that is
   * absent so a blank name never writes an empty string.
   */
  private splitFullName(name: string | null | undefined): { firstName?: string; lastName?: string } {
    const parts = name?.trim().split(/\s+/).filter(Boolean) ?? [];
    if (parts.length === 0) {
      return { firstName: undefined, lastName: undefined };
    }
    const [firstName, ...rest] = parts;
    return { firstName, lastName: rest.length > 0 ? rest.join(' ') : undefined };
  }

  private hasCompleteAddress(
    address: Stripe.Address | Stripe.PaymentIntent.Shipping['address'] | null | undefined,
  ): boolean {
    return !!(address?.country && address?.state && address?.city && address?.postal_code && address?.line1);
  }

  /**
   * True when the commercetools cart already carries a shipping address complete enough to order and
   * tax against — the merchant's validated checkout address. Uses CT address semantics:
   * `country && city && postalCode && streetName`. `state` is deliberately NOT required: it is a
   * US/CA-style subdivision that most EU/GB addresses legitimately omit (the reporting merchant is
   * DE), so requiring it would wrongly treat a complete, validated DE/GB address as incomplete and let
   * the wallet address overwrite it. `state` is honoured where applicable but is not a completeness gate.
   */
  private hasCompleteCartShippingAddress(cart: Cart): boolean {
    const a = cart.shippingAddress;
    return !!(a?.country && a?.city && a?.postalCode && a?.streetName);
  }

  private async unfreezeCartIfNeeded(cart: Cart): Promise<Cart> {
    if (!isCartFrozen(cart)) {
      return cart;
    }
    try {
      const unfrozenCart = await unfreezeCart(cart);
      log.info(`Cart temporarily unfrozen for address update from successful payment.`, {
        ctCartId: unfrozenCart.id,
      });
      return unfrozenCart;
    } catch (error) {
      log.error(`Error unfreezing cart for address update.`, { error: redactError(error), ctCartId: cart.id });
      return cart;
    }
  }

  private async refreezeCart(cart: Cart): Promise<Cart> {
    try {
      const reFrozenCart = await freezeCart(cart);
      log.info(`Cart re-frozen after address update from successful payment.`, {
        ctCartId: reFrozenCart.id,
      });
      return reFrozenCart;
    } catch (error) {
      log.error(`Error re-freezing cart after address update.`, { error: redactError(error), ctCartId: cart.id });
      return cart;
    }
  }
}
