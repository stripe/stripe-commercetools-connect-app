import crypto from 'crypto';
import Stripe from 'stripe';
import {
  Cart,
  CommercetoolsCartService,
  CommercetoolsOrderService,
  CommercetoolsPaymentService,
  Errorx,
  LineItem,
  Money,
  Payment,
} from '@commercetools/connect-payments-sdk';
import {
  CartDraft,
  CartSetLineItemCustomFieldAction,
  CartSetLineItemCustomTypeAction,
  CartUpdateAction,
  CustomLineItem,
  Customer,
  Order,
  Product,
  ProductVariant,
  ShippingInfo,
} from '@commercetools/platform-sdk';
import { PaymentAmount } from '@commercetools/connect-payments-sdk/dist/commercetools/types/payment.type';
import { getConfig } from '../config/config';
import {
  BasicSubscriptionData,
  CreateSetupIntentProps,
  CreateStripePriceProps,
  CreateStripeShippingPriceProps,
  ExtendedPaymentAmount,
  FullSubscriptionData,
  GetCurrentPaymentProps,
  StripeInvoiceExpanded,
  StripeSubscriptionServiceOptions,
  SubscriptionAttributes,
  UpdateSubscriptionMetadataProps,
} from './types/stripe-subscription.type';
import {
  ConfigElementResponseSchemaDTO,
  ConfirmSubscriptionRequestSchemaDTO,
  SetupIntentResponseSchemaDTO,
  SubscriptionFromSetupIntentResponseSchemaDTO,
  SubscriptionModifyResponseSchemaDTO,
  SubscriptionOutcome,
  SubscriptionResponseSchemaDTO,
} from '../dtos/stripe-payment.dto';
import { getMerchantReturnUrlFromContext } from '../libs/fastify/context/context';
import { wrapStripeError } from '../clients/stripe.client';
import { log } from '../libs/logger';
import { SavedCustomerStatus, StripeCustomerService } from './stripe-customer.service';
import {
  getLocalizedString,
  idempotencyKey,
  paidAmountMatchesTotal,
  paramsDigest,
  isRetryableCtError,
  isConcurrentModificationError,
  isIdempotencyConflict,
  isTransientStripeError,
  redactError,
  RETRYABLE_CT_ERROR,
  transformVariantAttributes,
} from '../utils';
import { fromStripeAmount, stripeAmountFactor, stripeAmountMayRound, toStripeAmount } from '../stripe-amount';
import {
  lineItemStripeSubscriptionIdField,
  productTypeSubscription,
  stripeCustomerIdFieldName,
  stripeCustomerIdsByAccountFieldName,
  typeLineItem,
} from '../custom-types/custom-types';
import { getSubscriptionAttributes, getSubscriptionUpdateAttributes } from '../mappers/subscription-mapper';
import { CtPaymentCreationService } from './ct-payment-creation.service';
import {
  createCartFromDraft,
  getCartExpanded,
  updateCartById,
  freezeCart,
  isCartFrozen,
  unfreezeCart,
} from './commerce-tools/cart-client';
import { setPaymentStatusInterface } from './commerce-tools/payment-client';
import { getCustomFieldUpdateActions } from './commerce-tools/custom-type-helper';
import {
  METADATA_CART_ID_FIELD,
  METADATA_CART_TOTAL_AMOUNT,
  METADATA_CART_TOTAL_CURRENCY,
  METADATA_CUSTOMER_ID_FIELD,
  METADATA_PAYMENT_ID_FIELD,
  METADATA_PRICE_ID_FIELD,
  METADATA_PRODUCT_ID_FIELD,
  METADATA_SHIPPING_PRICE_AMOUNT,
  METADATA_SUBSCRIPTION_ID_FIELD,
  METADATA_VARIANT_SKU_FIELD,
  METADATA_PROJECT_KEY_FIELD,
  METADATA_STORE_KEY_FIELD,
  METADATA_ORDER_BLOCKED_REASON,
  METADATA_ORDER_BLOCKED_INVOICE,
  PAYMENT_STATUS_SUBSCRIPTION_ORDER_BLOCKED,
} from '../constants';
import { StripePaymentService } from './stripe-payment.service';
import { StripeCouponService } from './stripe-coupon.service';
import { getCustomerById } from './commerce-tools/customer-client';
import {
  CommercetoolsProductPrice,
  getProductById,
  getProductMasterPrice,
  getPriceFromProduct,
} from './commerce-tools/price-client';
import { createCartWithProduct } from './commerce-tools/cart-client';
import { SubscriptionEventConverter } from './converters/subscriptionEventConverter';
import { PaymentTransactions } from '../dtos/operations/payment-intents.dto';
import { OrderPaymentState, PaymentStatus, StripeEventUpdatePayment } from './types/stripe-payment.type';
import {
  DEFAULT_TARGET,
  confirmationStanding,
  eventMayWriteToPayment,
  notOfThisCart,
  recordedAccountOf,
  requestOptionsArgs,
  requestOptionsFor,
  resolveCustomerAccounts,
  resolveForPayment,
  stripeClientFor,
  StripeTarget,
} from './credentials/account-resolver';

/**
 * ADR-027: the Stripe call that holds a blocked first cycle failed. The webhook handlers re-throw it out of
 * their catch so the route answers non-2xx and Stripe redelivers — otherwise the subscription would keep
 * renewing with no order, which is what the hold exists to stop. Redelivery is safe: the transactions match by
 * interaction id, the cart is still not Ordered, the guard blocks again and the pause is idempotent. Raised for a
 * transient Stripe failure of the pause and for a transient commercetools failure of the flag that follows it.
 */
export class SubscriptionHoldFailedError extends Error {
  readonly originalError: unknown;

  constructor(message: string, originalError: unknown) {
    super(message);
    this.name = 'SubscriptionHoldFailedError';
    this.originalError = originalError;
  }
}

/** The identity a retired Price was found by before `disableStripePrice`/`disableStripeShippingPrice` prefixed it. */
const withoutRetiredMarker = (value: string): string => value.replace(/^deprecated_/, '');

/** The nickname a retired Price had before it was labelled; none when it had none (`DEPRECATED PRICE`). */
const withoutRetiredNickname = (nickname: string | null | undefined): string | undefined => {
  if (!nickname || nickname === 'DEPRECATED PRICE') return undefined;
  return nickname.replace(/^DEPRECATED - /, '') || undefined;
};

/**
 * Marks a subscription product Price created with the scaled amount. Written only for a currency whose Stripe
 * amount differs from commercetools' (ISK/UGX): other currencies get no new metadata, and their idempotency keys do
 * not change. Shipping Prices do not need it: `ct_shipping_price_amount` already tells an unscaled one from a scaled one.
 */
const METADATA_AMOUNT_SCALED_FIELD = 'ct_amount_scaled';
const scaledMarker = (currency: string): Record<string, string> =>
  stripeAmountFactor(currency) === 1 ? {} : { [METADATA_AMOUNT_SCALED_FIELD]: 'true' };
/** False only for an ISK/UGX Price without the marker: it was created before amounts were scaled. */
const isScaledPrice = (price: Stripe.Price): boolean =>
  stripeAmountFactor(price.currency) === 1 || price.metadata?.[METADATA_AMOUNT_SCALED_FIELD] === 'true';

/** Stripe refuses items of different intervals on one subscription, so a Price is reused only on the same one. */
const hasSameRecurrence = (price: Stripe.Price, other: Stripe.Price): boolean =>
  price.recurring?.interval === other.recurring?.interval &&
  price.recurring?.interval_count === other.recurring?.interval_count;

/** An active, marked Price of the same Product, currency and interval at the scaled amount stands in for `unscaled`. */
const isReusableScaledCopy = (
  candidate: Stripe.Price,
  unscaled: Stripe.Price,
  stripeProductId: string,
  scaledAmount: number,
): boolean =>
  candidate.active &&
  (typeof candidate.product === 'string' ? candidate.product : candidate.product?.id) === stripeProductId &&
  candidate.currency === unscaled.currency &&
  candidate.unit_amount === scaledAmount &&
  hasSameRecurrence(candidate, unscaled) &&
  isScaledPrice(candidate);
/**
 * Raised when the renewal cart could not be built holding exactly the line Stripe billed (ADR-032), after
 * `RENEWAL_CART_MAX_ATTEMPTS` rebuilds. Nothing was recorded for the cycle — no payment, no order.
 */
export class RenewalCartIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RenewalCartIntegrityError';
  }
}

const RENEWAL_CART_MAX_ATTEMPTS = 3;

/** A connector shipping Price: marked with its commercetools shipping amount (createStripeShippingPrice). */
const isShippingPrice = (price: unknown): boolean =>
  typeof price === 'object' &&
  price !== null &&
  (price as Stripe.Price).metadata?.[METADATA_SHIPPING_PRICE_AMOUNT] !== undefined;

/**
 * The one line a renewal carries (ADR-032): the variant and quantity this invoice billed, and the Stripe
 * Price it billed them at (the line's own Price, or the subscription's for a legacy Price without a variant identity).
 */
type RenewalLine = { sku: string | undefined; quantity: number; billedPrice?: Stripe.Price };

// Which subscription-webhook handler failures are worth re-raising so the route returns
// non-2xx and Stripe redelivers. Only transient/retryable CT-write failures — a permanent error
// (auth, not-found, validation) would just redeliver in vain (a retry storm). Redelivery is safe:
// order creation is guarded by cartState:Ordered and transaction writes are idempotent via
// changeTransactionState. The RETRYABLE_CT_ERROR regex is shared from ../utils (ADR-015) so the
// one-time payment_intent.succeeded path classifies "retryable" the same way.

/**
 * SB3-284: a subscription creation in progress is marked on the cart by writing
 * `reserved:<epochMs>:<keyVersion>:<owner>` into the subscription line item's Stripe-subscription-id field.
 * `keyVersion` is the cart version the creation's idempotency key derives from, so whoever takes over a
 * stale marker replays the same create instead of minting a new one; `owner` lets the request that wrote
 * the marker recognise it after a concurrent cart edit. A marker older than the TTL belongs to a request
 * that died between reserving and persisting, and may be taken over.
 */
export const SUBSCRIPTION_RESERVATION_PREFIX = 'reserved:';
/**
 * The create below is bounded per request: 3 attempts of 20 s, and between them stripe-node waits its backoff or
 * a Stripe `Retry-After` of up to 60 s (`MAX_RETRY_AFTER_WAIT`) — 180 s at the very worst, about 64 s
 * typically. The owner then persists the id and its CT payment. 300 s keeps a slow but live owner from being
 * taken over; stripe-node's defaults (80 s per attempt) would not fit, hence the explicit bound.
 */
export const SUBSCRIPTION_RESERVATION_TTL_MS = 300_000;
export const SUBSCRIPTION_CREATE_TIMEOUT_MS = 20_000;
export const SUBSCRIPTION_CREATE_MAX_NETWORK_RETRIES = 2;
/**
 * Subscription metadata written by the request that created the subscription when sending its invoice or
 * creating its CT payment failed after the id was saved on the cart (epoch seconds). Its creator is alive and
 * gave up, so nobody waits for it: the next request reconciles at once, as before SB3-284.
 */
export const METADATA_CT_PAYMENT_CREATION_FAILED_FIELD = 'ct_payment_creation_failed_at';

type SubscriptionReservation = { at: number; keyVersion?: number; raw: string };

/**
 * Sums `valueOf` over the Prices Stripe bills for the cart, in order: each line item's unit price (the sale price when
 * there is one) times its quantity, each custom line item with a positive total, then the shipping price.
 */
const sumPerBilledPrice = (cart: Cart, valueOf: (amount: number) => number): number => {
  let sum = 0;
  for (const lineItem of cart.lineItems ?? []) {
    const unit = lineItem.price?.discounted?.value.centAmount ?? lineItem.price?.value.centAmount ?? 0;
    sum += valueOf(unit) * (lineItem.quantity || 1);
  }
  for (const customLineItem of cart.customLineItems ?? []) {
    if (customLineItem.totalPrice.centAmount > 0) sum += valueOf(customLineItem.totalPrice.centAmount);
  }
  if (cart.shippingInfo?.price) sum += valueOf(cart.shippingInfo.price.centAmount);
  return sum;
};

export class StripeSubscriptionService {
  // SB3-284: how long a request that lost the reservation waits for the winner (~10 s in total).
  protected reservationWaitIntervalMs = 500;
  protected reservationWaitAttempts = 20;
  private customerService: StripeCustomerService;
  private ctCartService: CommercetoolsCartService;
  private ctPaymentService: CommercetoolsPaymentService;
  private ctOrderService: CommercetoolsOrderService;
  private paymentCreationService: CtPaymentCreationService;
  private paymentService: StripePaymentService;
  private stripeCouponService: StripeCouponService;
  private subscriptionEventConverter: SubscriptionEventConverter;

  constructor(opts: StripeSubscriptionServiceOptions) {
    this.ctCartService = opts.ctCartService;
    this.ctPaymentService = opts.ctPaymentService;
    this.ctOrderService = opts.ctOrderService;
    this.paymentService = new StripePaymentService(opts);
    this.customerService = new StripeCustomerService(opts.ctCartService, opts.ctPaymentService);
    this.paymentCreationService = new CtPaymentCreationService({
      ctCartService: opts.ctCartService,
      ctPaymentService: opts.ctPaymentService,
    });
    this.stripeCouponService = new StripeCouponService();
    this.subscriptionEventConverter = new SubscriptionEventConverter();
  }

  public async createSetupIntent(): Promise<SetupIntentResponseSchemaDTO> {
    try {
      const {
        cart,
        stripeCustomerId,
        subscriptionParams: { off_session },
        billingAddress,
        merchantReturnUrl,
        target = DEFAULT_TARGET,
      } = await this.prepareSubscriptionData({ basicData: true });

      const setupIntent = await this.createStripeSetupIntent({
        stripeCustomerId,
        cart,
        offSession: off_session,
        target,
      });

      return {
        clientSecret: setupIntent.clientSecret,
        merchantReturnUrl,
        billingAddress,
      };
    } catch (error) {
      throw this.passOwnRefusal(error);
    }
  }

  public async createSubscription(): Promise<SubscriptionResponseSchemaDTO> {
    try {
      const {
        cart,
        amountPlanned,
        priceId,
        stripeCustomerId,
        subscriptionParams,
        billingAddress,
        merchantReturnUrl,
        shippingPriceId,
        target = DEFAULT_TARGET,
      } = await this.prepareSubscriptionData();

      const oneTimeItems = await this.getAllLineItemPrices(cart, target);

      // never create a second Stripe Subscription for a cart that already has one. The
      // derived idempotency key below collapses retries that still share the same cart version
      // (Stripe dedups identical keys); this guard covers the retry-AFTER-persist case where the cart
      // was re-versioned/frozen so the derived key would differ. A canceled/incomplete_expired
      // existing subscription is treated as absent, falling through to create a fresh one.
      const existingSubscription = await this.findExistingSubscriptionForCart(
        cart,
        stripeCustomerId,
        ['latest_invoice.confirmation_secret'],
        target,
      );

      if (existingSubscription) {
        return this.reconcileSubscriptionResponse({
          cart,
          subscription: existingSubscription,
          amountPlanned,
          merchantReturnUrl,
          billingAddress,
          target,
        });
      }

      const subscription = await stripeClientFor(target).subscriptions.create(
        {
          ...subscriptionParams,
          customer: stripeCustomerId!,
          items: [
            { price: priceId, quantity: this.findSubscriptionLineItem(cart).quantity || 1 },
            ...(shippingPriceId ? [{ price: shippingPriceId }] : []),
          ],
          add_invoice_items: oneTimeItems,
          payment_behavior: 'default_incomplete',
          payment_settings: { save_default_payment_method: 'on_subscription' },
          expand: ['latest_invoice.confirmation_secret'],
          metadata: this.sealCartTotal(cart, this.paymentCreationService.getPaymentMetadata(cart)),
          discounts: await this.stripeCouponService.getStripeCoupons(cart, target),
        },
        requestOptionsFor(target, {
          idempotencyKey: this.buildSubscriptionIdempotencyKey(cart.id, cart.version, target),
        }),
      );

      const { clientSecret, paymentIntentId } = this.validateSubscription(subscription);
      // Subscription transactions are keyed by the Stripe invoice id (in_), consistent with the
      // invoice.paid webhook and the SetupIntent flow. This keeps a single, invoice-referenced set of
      // transactions on the CT payment (no pi_/in_ split that would duplicate them).
      const invoiceId = typeof subscription.latest_invoice === 'object' ? subscription.latest_invoice?.id : undefined;

      log.info('Stripe Subscription created.', {
        ctCartId: cart.id,
        stripeSubscriptionId: subscription.id,
        stripePaymentIntentId: paymentIntentId,
        stripeInvoiceId: invoiceId,
      });

      await this.saveSubscriptionId(cart, subscription.id);

      const paymentReference = await this.paymentCreationService.handleCtPaymentCreation({
        subscriptionId: subscription.id,
        interactionId: invoiceId || paymentIntentId,
        // Keep updating the Stripe PaymentIntent metadata against the real pi_ even though CT
        // transactions are keyed by the invoice id (in_).
        paymentIntentId,
        amountPlanned,
        cart,
        target,
      });

      // Freeze cart after subscription creation to prevent modifications
      // Get the updated cart to ensure we have the correct version after payment creation
      try {
        const updatedCart = await this.ctCartService.getCart({ id: cart.id });
        await freezeCart(updatedCart);
        log.info(`Cart frozen after Subscription creation.`, {
          ctCartId: updatedCart.id,
          stripeSubscriptionId: subscription.id,
        });
      } catch (error) {
        log.error(`Error freezing cart after Subscription creation.`, {
          errorMessage: error instanceof Error ? error.message : String(error),
          ctCartId: cart.id,
          stripeSubscriptionId: subscription.id,
        });
        // Continue - do not break the subscription flow if freeze fails
      }

      return {
        subscriptionId: subscription.id,
        cartId: cart.id,
        clientSecret,
        paymentReference,
        merchantReturnUrl,
        billingAddress,
      };
    } catch (error) {
      throw this.passOwnRefusal(error);
    }
  }

  public async createSubscriptionFromSetupIntent(
    setupIntentId: string,
  ): Promise<SubscriptionFromSetupIntentResponseSchemaDTO> {
    try {
      const {
        cart,
        priceId,
        stripeCustomerId,
        subscriptionParams,
        amountPlanned,
        shippingPriceId,
        target = DEFAULT_TARGET,
      } = await this.prepareSubscriptionData();
      const { payment_method: paymentMethodId } = await stripeClientFor(target).setupIntents.retrieve(
        setupIntentId,
        ...requestOptionsArgs(target),
      );
      const { hasFreeAnchorDays, isSendInvoice } = this.getSubscriptionTypes(subscriptionParams);

      if (!paymentMethodId || typeof paymentMethodId !== 'string') {
        throw new Error('Failed to create Subscription. Invalid setup intent.');
      }

      const oneTimeItems = await this.getAllLineItemPrices(cart, target);
      // Resolved before the reservation: a coupon refusal must leave nothing on the cart that would
      // make the corrected retry wait (SB3-284).
      const discounts = await this.stripeCouponService.getStripeCoupons(cart, target);

      // Reconcile an already-persisted subscription instead of creating a duplicate. It only
      // sees what is persisted; overlapping requests are serialised by the reservation below.
      const existingSubscription = await this.findExistingSubscriptionForCart(
        cart,
        stripeCustomerId,
        ['latest_invoice'],
        target,
      );

      const reconcileContext = { cart, amountPlanned, isSendInvoice, hasFreeAnchorDays, target };

      if (existingSubscription) {
        return this.continueExistingSubscription(existingSubscription, {
          stripeCustomerId,
          reconcileContext,
          setupIntentId,
          paymentMethodId,
        });
      }

      // SB3-284: the guard above reads a field the winner writes only after Stripe answers, so two
      // overlapping requests both pass it. Reserve the creation on the cart first, with the cart
      // version as the concurrency token: commercetools accepts one write per version, so exactly one
      // request proceeds to Stripe and the other waits for, and returns, the winner's subscription.
      const reservation = await this.reserveSubscriptionCreation(cart);
      if (reservation.outcome === 'lost') {
        return this.awaitWinningSubscription(cart, stripeCustomerId, reconcileContext);
      }
      const { cart: reservedCart, marker, keyVersion, tookOver } = reservation;

      // A taken-over reservation's owner may have created the subscription before dying: adopt it.
      let adopted = tookOver ? await this.findSubscriptionCreatedForCart(cart, stripeCustomerId, target) : undefined;
      let subscription: Stripe.Subscription | undefined;
      if (!adopted) {
        ({ subscription, adopted } = await this.createReservedSubscription({
          cart,
          target,
          subscriptionParams,
          stripeCustomerId,
          paymentMethodId,
          priceId,
          shippingPriceId,
          oneTimeItems,
          discounts,
          reservedCart,
          marker,
          keyVersion,
        }));
      }
      if (adopted) {
        return this.adoptSubscription(adopted, {
          ...reconcileContext,
          reservedCart,
          marker,
          setupIntentId,
          paymentMethodId,
        });
      }
      if (!subscription) {
        throw this.creationInProgressError(cart.id);
      }

      log.info('Stripe Subscription from Setup Intent created.', {
        ctCartId: cart.id,
        stripeSubscriptionId: subscription.id,
        stripeSetupIntentId: setupIntentId,
      });

      const invoiceId = (subscription.latest_invoice as Stripe.Invoice)?.id;

      // SB3-226: persist the subscription id BEFORE the fragile sendInvoice call. If sendInvoice
      // throws (e.g. the invoice was already sent/paid in send_invoice mode), the id is still on the
      // line item, so the pre-create guard finds it on a shopper retry and reconciles onto it (at once when
      // this request marks its failure, see markCtPaymentCreationFailed) instead of creating another. It replaces this
      // request's SB3-284 reservation marker with the real id. If the id is already there, a request that
      // took this reservation over adopted the subscription and created its CT payment: reuse it.
      if (!(await this.persistReservedSubscriptionId(reservedCart, marker, subscription.id))) {
        return this.reconcileSubscriptionFromSetupIntent(subscription, {
          ...reconcileContext,
          cart: await getCartExpanded(cart.id),
        });
      }

      const ctPaymentId = await this.createCtPaymentForNewSubscription(subscription, invoiceId, reconcileContext);

      await this.freezeCartAfterSetupIntentSubscription(cart.id, subscription.id);

      return { subscriptionId: subscription.id, paymentReference: ctPaymentId };
    } catch (error) {
      throw this.passOwnRefusal(error);
    }
  }

  /**
   * Continues onto a subscription already persisted for the cart: waits for its owner, or reconciles onto it.
   * Not async, so it hands back the inner promise itself and a synchronous throw still reaches the caller's catch. The
   * caller returns that promise without awaiting it, so a rejection skips the caller's catch, as before the split.
   */
  private continueExistingSubscription(
    existingSubscription: Stripe.Subscription,
    {
      stripeCustomerId,
      reconcileContext,
      setupIntentId,
      paymentMethodId,
    }: {
      stripeCustomerId: string;
      reconcileContext: Omit<
        Parameters<StripeSubscriptionService['reconcileSubscriptionFromSetupIntent']>[1],
        'setupIntentId' | 'paymentMethodId'
      >;
      setupIntentId: string;
      paymentMethodId: string;
    },
  ): Promise<SubscriptionFromSetupIntentResponseSchemaDTO> {
    // Persisted a moment ago by another request that has not created its CT payment yet:
    // reconciling now would create a second one, so wait for it like a reservation loser.
    if (this.isAwaitingCtPayment(existingSubscription)) {
      return this.awaitWinningSubscription(reconcileContext.cart, stripeCustomerId, reconcileContext);
    }
    return this.reconcileSubscriptionFromSetupIntent(existingSubscription, {
      ...reconcileContext,
      setupIntentId,
      paymentMethodId,
    });
  }

  /**
   * Creates the subscription under this request's reservation, or finds the one Stripe already created for the key;
   * releases the reservation and rethrows when neither exists.
   */
  private async createReservedSubscription({
    cart,
    target,
    subscriptionParams,
    stripeCustomerId,
    paymentMethodId,
    priceId,
    shippingPriceId,
    oneTimeItems,
    discounts,
    reservedCart,
    marker,
    keyVersion,
  }: {
    cart: Cart;
    target: StripeTarget;
    subscriptionParams: Stripe.SubscriptionCreateParams;
    stripeCustomerId: string;
    paymentMethodId: string;
    priceId: string;
    shippingPriceId: string | undefined;
    oneTimeItems: Stripe.SubscriptionCreateParams.AddInvoiceItem[];
    discounts: Stripe.SubscriptionCreateParams.Discount[] | undefined;
    reservedCart: Cart;
    marker: string;
    keyVersion: number;
  }): Promise<{ subscription?: Stripe.Subscription; adopted?: Stripe.Subscription }> {
    try {
      const subscription = await stripeClientFor(target).subscriptions.create(
        {
          ...subscriptionParams,
          customer: stripeCustomerId,
          default_payment_method: paymentMethodId,

          items: [
            { price: priceId, quantity: this.findSubscriptionLineItem(cart).quantity || 1 },
            ...(shippingPriceId ? [{ price: shippingPriceId }] : []),
          ],
          add_invoice_items: oneTimeItems,
          expand: ['latest_invoice'],
          payment_settings: { save_default_payment_method: 'on_subscription' },
          metadata: this.sealCartTotal(cart, this.paymentCreationService.getPaymentMetadata(cart)),
          discounts,
        },
        requestOptionsFor(target, {
          // Keyed on the version the reservation recorded, never on the SetupIntent: a takeover replays
          // the original create, and two requests that somehow both reach Stripe share the key.
          idempotencyKey: this.buildSubscriptionIdempotencyKey(cart.id, keyVersion, target),
          // Bounded so the owner always finishes inside the reservation TTL.
          timeout: SUBSCRIPTION_CREATE_TIMEOUT_MS,
          maxNetworkRetries: SUBSCRIPTION_CREATE_MAX_NETWORK_RETRIES,
        }),
      );
      return { subscription, adopted: undefined };
    } catch (error) {
      if (!isIdempotencyConflict(error)) {
        await this.releaseSubscriptionReservation(reservedCart, marker, error);
        throw error;
      }
      // Stripe already ran this key with other parameters (a takeover bringing another card). Whatever it
      // created exists: adopt it. If nothing live exists for the cart, Stripe only holds a stored result
      // (an error) for the key, which it would answer to every takeover until it forgets the key (24 h):
      // release, so the cart is re-versioned and the next attempt derives a fresh key.
      const adopted = await this.findSubscriptionCreatedForCart(cart, stripeCustomerId, target);
      if (!adopted) {
        await this.releaseSubscriptionReservation(reservedCart, marker, error, { force: true });
        throw this.creationInProgressError(cart.id);
      }
      return { subscription: undefined, adopted };
    }
  }

  /**
   * Sends the new subscription's invoice when it is sent by email and creates its CT payment; on failure marks the
   * subscription so a retry does not wait for it, and rethrows.
   */
  private async createCtPaymentForNewSubscription(
    subscription: Stripe.Subscription,
    invoiceId: string | undefined,
    {
      cart,
      amountPlanned,
      isSendInvoice,
      hasFreeAnchorDays,
      target,
    }: {
      cart: Cart;
      amountPlanned: PaymentAmount;
      isSendInvoice: boolean;
      hasFreeAnchorDays: boolean;
      target: StripeTarget;
    },
  ): Promise<string> {
    let ctPaymentId: string;
    try {
      if (isSendInvoice && invoiceId) {
        await this.sendSubscriptionInvoiceAndLog(invoiceId, target);
      }

      ctPaymentId = await this.paymentCreationService.handleCtPaymentCreation({
        cart,
        amountPlanned,
        subscriptionId: subscription.id,
        interactionId: !hasFreeAnchorDays && invoiceId ? invoiceId : subscription.id,
        target,
      });
    } catch (error) {
      // The id is on the cart with no CT payment on the subscription: without a word from this request, a
      // retry would wait for it as for a live owner until the TTL. Say that it gave up.
      await this.markCtPaymentCreationFailed(subscription.id, cart.id, target, error);
      throw error;
    }
    return ctPaymentId;
  }

  /**
   * SB3-284: complete a subscription this request did not create — found for the cart by a takeover, or
   * behind an `idempotency_error`. It goes through the reconcile path, never the fresh-create tail: the
   * subscription's own CT payment is reused — recorded on it, or found by its Stripe reference and linked —
   * and one is created only when none exists; a draft
   * invoice is still sent, and an `incomplete` one is paid with this request's card. The id replaces the
   * marker only afterwards, so a concurrent request keeps seeing a live reservation and waits until the
   * subscription carries its `ct_payment_id`. An adopted subscription's age cannot tell the waiters that its
   * payment is still being created: at takeover it is at least 120 s old, usually past the TTL.
   */
  private async adoptSubscription(
    subscription: Stripe.Subscription,
    {
      reservedCart,
      marker,
      ...context
    }: Parameters<StripeSubscriptionService['reconcileSubscriptionFromSetupIntent']>[1] & {
      reservedCart: Cart;
      marker: string;
    },
  ): Promise<SubscriptionFromSetupIntentResponseSchemaDTO> {
    log.warn('Adopting the subscription Stripe already holds for this cart.', {
      ctCartId: context.cart.id,
      stripeSubscriptionId: subscription.id,
    });
    try {
      return await this.reconcileSubscriptionFromSetupIntent(subscription, context);
    } finally {
      // Persisted even when the reconcile failed (e.g. this card was declined too): the next attempt then
      // reconciles through the guard instead of waiting out the reservation.
      if (await this.persistReservedSubscriptionId(reservedCart, marker, subscription.id)) {
        await this.freezeCartAfterSetupIntentSubscription(context.cart.id, subscription.id);
      }
    }
  }

  /** Freeze the cart after its subscription exists, so it is not modified. A failed freeze is logged only. */
  private async freezeCartAfterSetupIntentSubscription(ctCartId: string, stripeSubscriptionId: string) {
    try {
      // Re-read for the version after the payment was added.
      const updatedCart = await this.ctCartService.getCart({ id: ctCartId });
      await freezeCart(updatedCart);
      log.info(`Cart frozen after Subscription from Setup Intent creation.`, { ctCartId, stripeSubscriptionId });
    } catch (error) {
      log.error(`Error freezing cart after Subscription from Setup Intent creation.`, {
        errorMessage: error instanceof Error ? error.message : String(error),
        ctCartId,
        stripeSubscriptionId,
      });
      // Continue - do not break the subscription flow if freeze fails
    }
  }

  /**
   * reconcile an already-persisted subscription (found by the pre-create idempotency guard)
   * instead of creating a duplicate on retry. Sends the invoice only when it is still a draft (a
   * fresh-create whose sendInvoice threw lands here and must still email it; an open/paid invoice was
   * already sent and must not be re-sent), reuses the original CT payment, and returns its reference.
   */
  private async reconcileSubscriptionFromSetupIntent(
    existingSubscription: Stripe.Subscription,
    {
      cart,
      amountPlanned,
      isSendInvoice,
      hasFreeAnchorDays,
      target = DEFAULT_TARGET,
      setupIntentId,
      paymentMethodId,
    }: {
      cart: Cart;
      amountPlanned: PaymentAmount;
      isSendInvoice: boolean;
      hasFreeAnchorDays: boolean;
      target?: StripeTarget;
      setupIntentId?: string;
      paymentMethodId?: string;
    },
  ): Promise<SubscriptionFromSetupIntentResponseSchemaDTO> {
    const reconciledInvoice = existingSubscription.latest_invoice as Stripe.Invoice | undefined;
    const reconciledInvoiceId = reconciledInvoice?.id;

    if (isSendInvoice && reconciledInvoiceId && reconciledInvoice?.status === 'draft') {
      await this.sendSubscriptionInvoiceAndLog(reconciledInvoiceId, target);
    }

    // SB3-284: a declined card leaves the subscription `incomplete` with its first invoice `open`
    // (the SetupIntent flow uses Stripe's default allow_incomplete: create does not throw). The shopper's
    // retry brings a new SetupIntent; without this it reconciled onto the unpaid subscription and the
    // new card was never charged. Pay that same invoice with the new card instead of creating anything.
    const currentPaymentMethod =
      typeof existingSubscription.default_payment_method === 'string'
        ? existingSubscription.default_payment_method
        : existingSubscription.default_payment_method?.id;
    if (
      !isSendInvoice &&
      setupIntentId &&
      paymentMethodId &&
      existingSubscription.status === 'incomplete' &&
      reconciledInvoiceId &&
      reconciledInvoice?.status === 'open' &&
      currentPaymentMethod !== paymentMethodId
    ) {
      await this.payIncompleteSubscriptionWithNewPaymentMethod({
        subscriptionId: existingSubscription.id,
        invoiceId: reconciledInvoiceId,
        setupIntentId,
        paymentMethodId,
        target,
      });
    }

    // Do NOT create a second CT payment — reuse the one from the original run.
    const paymentReference = await this.resolveReconciledPaymentReference({
      cart,
      subscription: existingSubscription,
      amountPlanned,
      interactionId: !hasFreeAnchorDays && reconciledInvoiceId ? reconciledInvoiceId : existingSubscription.id,
      target,
    });
    log.info('Reconciled existing Stripe Subscription from Setup Intent.', {
      ctCartId: cart.id,
      stripeSubscriptionId: existingSubscription.id,
      ctPaymentReference: paymentReference,
    });
    return { subscriptionId: existingSubscription.id, paymentReference };
  }

  /**
   * SB3-284: retry after a declined card. Make the new payment method the subscription's default (so
   * renewals use it) and pay the open first invoice with it. Both keys derive from the SetupIntent, so
   * a repeated request replays instead of charging twice, and a further retry with another card gets
   * new keys. A second decline surfaces as the Stripe card error; the declined card is then the default,
   * so the next /setupIntent derives a fresh SetupIntent (declinedRetryKeyPart) for a third card.
   */
  private async payIncompleteSubscriptionWithNewPaymentMethod({
    subscriptionId,
    invoiceId,
    setupIntentId,
    paymentMethodId,
    target,
  }: {
    subscriptionId: string;
    invoiceId: string;
    setupIntentId: string;
    paymentMethodId: string;
    target: StripeTarget;
  }): Promise<void> {
    const stripe = stripeClientFor(target);
    await stripe.subscriptions.update(
      subscriptionId,
      { default_payment_method: paymentMethodId },
      requestOptionsFor(target, {
        idempotencyKey: idempotencyKey(
          'subscription-retry-payment-method',
          [subscriptionId, setupIntentId],
          target.account,
        ),
      }),
    );
    const invoice = await stripe.invoices.pay(
      invoiceId,
      { payment_method: paymentMethodId },
      requestOptionsFor(target, {
        idempotencyKey: idempotencyKey('subscription-retry-pay', [invoiceId, setupIntentId], target.account),
      }),
    );
    log.info('Paid the incomplete subscription invoice with the retried payment method.', {
      stripeSubscriptionId: subscriptionId,
      stripeInvoiceId: invoiceId,
      stripeSetupIntentId: setupIntentId,
      invoiceStatus: invoice.status,
    });
  }

  /**
   * Sends a subscription invoice and logs the outcome by resulting status. Shared by the fresh-create
   * and the reconcile paths so both classify open/paid/other identically.
   */
  private async sendSubscriptionInvoiceAndLog(invoiceId: string, target: StripeTarget = DEFAULT_TARGET): Promise<void> {
    const invoiceSent = await stripeClientFor(target).invoices.sendInvoice(invoiceId, ...requestOptionsArgs(target));
    if (invoiceSent.status === 'open') {
      log.info('Stripe Subscription invoice was sent.');
    } else if (invoiceSent.status === 'paid') {
      log.info('Stripe Subscription invoice is paid.');
    } else {
      log.warn('Stripe Subscription invoice was not sent.');
    }
  }

  prepareSubscriptionData(): Promise<FullSubscriptionData>;
  prepareSubscriptionData(options: { basicData: true }): Promise<BasicSubscriptionData>;
  public async prepareSubscriptionData({ basicData }: { basicData?: boolean } = {}): Promise<
    BasicSubscriptionData | FullSubscriptionData
  > {
    const config = getConfig();
    const merchantReturnUrl = getMerchantReturnUrlFromContext() || config.merchantReturnUrl;
    const cart = await getCartExpanded();
    // The account this purchase goes to, resolved once: customer, catalog, coupons, the subscription and its Payment
    // all use it. A cart that already has a Payment stays on the account recorded on it; a store that cannot take
    // payments is refused here, before any Stripe call.
    const target = await this.customerService.resolveCartTarget(cart);

    this.assertSingleSubscriptionLineItem(cart);
    this.assertNoNegativeCustomLineItem(cart);
    this.assertSupportedSubscriptionDiscounts(cart);

    const subscriptionLineItem = this.findSubscriptionLineItem(cart);
    const subscriptionParams = getSubscriptionAttributes(subscriptionLineItem.variant.attributes);
    this.assertCodeBillableOnSubscriptionTiming(cart, subscriptionParams);

    const customer = await this.customerService.getCtCustomer(cart.customerId!);
    const stripeCustomerId = (await this.customerService.stripeCustomerIdForPurchase(cart, customer, target)) as string;
    const billingAddress =
      config.stripeCollectBillingAddress !== 'auto' ? this.customerService.getBillingAddress(cart) : undefined;

    if (basicData) {
      return { cart, stripeCustomerId, target, subscriptionParams, billingAddress, merchantReturnUrl };
    }

    const amountPlanned = await this.ctCartService.getPaymentAmount({ cart });
    const lineItemAmount = this.getSubscriptionPaymentAmount(cart);
    const priceId = await this.getCreateSubscriptionPriceId(cart, lineItemAmount, target);
    const shippingPriceId = await this.getSubscriptionShippingPriceId(cart, target);

    return {
      cart,
      lineItemAmount,
      amountPlanned,
      priceId,
      stripeCustomerId,
      target,
      subscriptionParams,
      billingAddress,
      merchantReturnUrl,
      shippingPriceId,
    };
  }

  public validateSubscription(subscription: Stripe.Subscription) {
    const latestInvoice = subscription.latest_invoice as StripeInvoiceExpanded | string | null;

    if (typeof latestInvoice === 'string' || !latestInvoice) {
      throw new Error('Failed to create Subscription, missing Payment Intent.');
    }

    const confirmationSecret = latestInvoice.confirmation_secret;

    if (!confirmationSecret?.client_secret) {
      throw new Error('Failed to create Subscription, missing Payment Intent.');
    }

    const clientSecret = confirmationSecret.client_secret;
    const paymentIntentId = clientSecret.split('_secret_')[0];

    return { paymentIntentId, clientSecret };
  }

  /**
   * Deterministic Stripe idempotency key for subscription creation, derived only from
   * the cart id and a cart version — no timestamp, no random part, and no SetupIntent id (overlapping
   * requests for one cart may carry different SetupIntents, and they must share one key). On the SetupIntent route the version is the one the reservation recorded, so a
   * takeover replays the original create; a retry after a definite refusal gets a fresh key because
   * releasing the reservation re-versions the cart. The price id is deliberately NOT part of the key: it
   * is not stable across a retry, while within one cart version the subscription price is fixed.
   */
  private buildSubscriptionIdempotencyKey(
    cartId: string,
    cartVersion: number,
    target: StripeTarget = DEFAULT_TARGET,
  ): string {
    return idempotencyKey('subscription', [cartId, cartVersion], target.account);
  }

  /**
   * Reserve the subscription creation on the cart before calling Stripe. The marker goes in the
   * line-item field the idempotency guard reads, written with the version this request read, so commercetools
   * accepts it for exactly one of several overlapping requests; the loser (409, or a fresh marker already
   * there) waits for the winner. A stale marker (older than the TTL, or stamped implausibly far in the
   * future) is taken over, keeping the key version it recorded.
   */
  private async reserveSubscriptionCreation(
    cart: Cart,
  ): Promise<
    { outcome: 'won'; cart: Cart; marker: string; keyVersion: number; tookOver: boolean } | { outcome: 'lost' }
  > {
    const existing = this.readSubscriptionReservation(cart);
    if (existing && !this.isStaleReservation(existing)) {
      return { outcome: 'lost' };
    }
    const keyVersion = existing?.keyVersion ?? cart.version;
    if (existing) {
      log.warn('Taking over a stale subscription-creation reservation.', {
        ctCartId: cart.id,
        reservedAt: new Date(existing.at).toISOString(),
        keyVersion,
      });
    }
    const marker = `${SUBSCRIPTION_RESERVATION_PREFIX}${Date.now()}:${keyVersion}:${crypto.randomUUID()}`;

    try {
      const written = await this.writeSubscriptionIdField(cart, marker);
      // The update answers an unexpanded cart (no productType.obj), and findSubscriptionLineItem needs the
      // expansion: keep the expanded cart this request read and carry only the new version forward.
      return { outcome: 'won', cart: { ...cart, version: written.version }, marker, keyVersion, tookOver: !!existing };
    } catch (error) {
      if (!isConcurrentModificationError(error)) {
        throw error;
      }
      const current = await getCartExpanded(cart.id);
      const field = this.subscriptionIdField(current);
      // A marker, or an id that appeared since this request read the cart (a winner that already persisted).
      // An id this request already found and the guard rejected (canceled, another cart's) is not a winner.
      if (field && (field.startsWith(SUBSCRIPTION_RESERVATION_PREFIX) || field !== this.subscriptionIdField(cart))) {
        log.info('Another request is creating this cart subscription; waiting for it.', {
          ctCartId: cart.id,
        });
        return { outcome: 'lost' };
      }
      // The cart changed for another reason (a concurrent edit): nothing reserved, nothing created.
      throw error;
    }
  }

  /**
   * Clear this request's reservation after a definite Stripe refusal, so the shopper's retry is
   * not blocked — and, because the write re-versions the cart, the retry derives a fresh idempotency key
   * instead of replaying the refused one. After an ambiguous failure (network, 5xx, 409, 429) the
   * subscription may exist, so the marker stays; a takeover after the TTL replays the same key.
   */
  private async releaseSubscriptionReservation(
    reservedCart: Cart,
    marker: string,
    error: unknown,
    { force = false }: { force?: boolean } = {},
  ): Promise<void> {
    if (!force && isTransientStripeError(error)) {
      log.warn('Subscription create failed ambiguously; keeping the reservation.', {
        ctCartId: reservedCart.id,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    try {
      await this.writeOverOwnReservation(reservedCart, marker, (cart) =>
        updateCartById(cart, [
          {
            action: 'setLineItemCustomField',
            lineItemId: this.findSubscriptionLineItem(cart).id,
            name: lineItemStripeSubscriptionIdField,
          },
        ]),
      );
    } catch (releaseError) {
      log.error('Could not release the subscription-creation reservation; it expires by TTL.', {
        ctCartId: reservedCart.id,
        errorMessage: releaseError instanceof Error ? releaseError.message : String(releaseError),
      });
    }
  }

  /**
   * SB3-284: replace this request's marker with the created subscription id. The cart is not frozen yet,
   * so an unrelated edit (a storefront recalculation, a shipping update) can re-version it between the
   * reservation and this write: re-read and retry while the field still holds this request's own marker.
   * If someone else owns the field now (a takeover), stop: that request replays the same key and adopts
   * this subscription. Returns false when the id was already there (another request persisted it after
   * resolving its CT payment): the caller must then reuse that payment, not create one.
   */
  private async persistReservedSubscriptionId(
    reservedCart: Cart,
    marker: string,
    subscriptionId: string,
  ): Promise<boolean> {
    return this.writeOverOwnReservation(
      reservedCart,
      marker,
      (cart) => this.saveSubscriptionId(cart, subscriptionId),
      subscriptionId,
    );
  }

  /**
   * Runs `write` with the reserved cart and, on a version conflict, again with a fresh read while the field
   * still holds `marker` (bounded). Resolves false, without writing, when the field already holds
   * `doneValue`. Any other owner of the field ends it with a retryable 409.
   */
  private async writeOverOwnReservation(
    reservedCart: Cart,
    marker: string,
    write: (cart: Cart) => Promise<unknown>,
    doneValue?: string,
  ): Promise<boolean> {
    let cart = reservedCart;
    for (let attempt = 0; ; attempt++) {
      try {
        await write(cart);
        return true;
      } catch (error) {
        if (!isConcurrentModificationError(error) || attempt >= 2) {
          throw error;
        }
        const current = await getCartExpanded(reservedCart.id);
        const field = this.subscriptionIdField(current);
        if (doneValue !== undefined && field === doneValue) {
          return false;
        }
        if (field !== marker) {
          log.error('The subscription-creation reservation changed hands before it was persisted.', {
            ctCartId: reservedCart.id,
            persisting: doneValue,
          });
          throw this.creationInProgressError(reservedCart.id);
        }
        cart = current;
      }
    }
  }

  /**
   * SB3-284 loser path (also used when the guard finds a subscription persisted a moment ago): poll the
   * cart until the owner has persisted its subscription id AND its CT payment (the subscription metadata
   * carries ct_payment_id), then reconcile onto it — the response the owner got, as in the sequential
   * double submit. Reconciling earlier would make resolveReconciledPaymentReference create a second CT
   * payment. If the owner released its reservation (it failed) or does not finish in time, answer 409 so
   * the client retries; nothing was written to Stripe by this request.
   */
  private async awaitWinningSubscription(
    cart: Cart,
    stripeCustomerId: string | undefined,
    context: Omit<
      Parameters<StripeSubscriptionService['reconcileSubscriptionFromSetupIntent']>[1],
      'setupIntentId' | 'paymentMethodId'
    >,
  ): Promise<SubscriptionFromSetupIntentResponseSchemaDTO> {
    for (let attempt = 0; attempt < this.reservationWaitAttempts; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, this.reservationWaitIntervalMs));
      const current = await getCartExpanded(cart.id);
      const field = this.subscriptionIdField(current);
      if (!field) {
        break; // the owner released its reservation: it failed
      }
      if (field.startsWith(SUBSCRIPTION_RESERVATION_PREFIX)) {
        continue;
      }
      const winner = await this.findExistingSubscriptionForCart(
        current,
        stripeCustomerId,
        ['latest_invoice'],
        context.target,
      );
      if (winner && !this.isAwaitingCtPayment(winner)) {
        log.info('Returning the subscription created by the concurrent request.', {
          ctCartId: cart.id,
          stripeSubscriptionId: winner.id,
        });
        return this.reconcileSubscriptionFromSetupIntent(winner, { ...context, cart: current });
      }
    }
    throw this.creationInProgressError(cart.id);
  }

  /**
   * SB3-284: a subscription persisted on the cart whose CT payment is not recorded on it yet, and recent
   * enough that its creator may still be creating it — unless the creator marked it as given up
   * (`markCtPaymentCreationFailed`). Only the subscription's own `ct_payment_id` proves the
   * payment exists — a payment on the cart may be an earlier attempt's. An older subscription lost its
   * creator: reconciling recovers its own payment by its Stripe reference, or creates it when none exists
   * (resolveReconciledPaymentReference).
   */
  private isAwaitingCtPayment(subscription: Stripe.Subscription): boolean {
    if (subscription.metadata?.[METADATA_PAYMENT_ID_FIELD]) {
      return false;
    }
    // Its creator failed after saving the id and said so: nobody is creating the payment.
    if (subscription.metadata?.[METADATA_CT_PAYMENT_CREATION_FAILED_FIELD]) {
      return false;
    }
    const ageMs = Date.now() - (subscription.created ?? 0) * 1000;
    return ageMs < SUBSCRIPTION_RESERVATION_TTL_MS;
  }

  /**
   * SB3-284 (review round 2): the creator of a subscription failed to send its invoice or to create its CT
   * payment after saving the id on the cart. Record that on the subscription, so the next request reconciles
   * at once instead of waiting for a creator that is no longer working on it. Stripe merges metadata. Keyed on
   * the subscription id (ADR-030): only this request's fresh-create tail marks it, once per subscription. If
   * the marking fails, the retry falls back to the wait until the TTL.
   */
  private async markCtPaymentCreationFailed(
    subscriptionId: string,
    cartId: string,
    target: StripeTarget,
    cause: unknown,
  ): Promise<void> {
    log.error('Sending the invoice or creating the CT payment failed after the subscription id was saved.', {
      ctCartId: cartId,
      stripeSubscriptionId: subscriptionId,
      errorMessage: cause instanceof Error ? cause.message : String(cause),
    });
    try {
      await stripeClientFor(target).subscriptions.update(
        subscriptionId,
        { metadata: { [METADATA_CT_PAYMENT_CREATION_FAILED_FIELD]: String(Math.floor(Date.now() / 1000)) } },
        requestOptionsFor(target, {
          idempotencyKey: idempotencyKey('subscription-ct-payment-failed', [subscriptionId], target.account),
        }),
      );
    } catch (markError) {
      log.error('Could not mark the subscription as given up by its creator; a retry waits for the TTL.', {
        ctCartId: cartId,
        stripeSubscriptionId: subscriptionId,
        errorMessage: markError instanceof Error ? markError.message : String(markError),
      });
    }
  }

  /**
   * SB3-284: the live subscription Stripe holds for this cart (metadata.cart_id), newest first, for a
   * takeover or an idempotency conflict. `list` is read-after-write consistent, unlike `search`.
   */
  private async findSubscriptionCreatedForCart(
    cart: Cart,
    stripeCustomerId: string | undefined,
    target: StripeTarget,
  ): Promise<Stripe.Subscription | undefined> {
    if (!stripeCustomerId) {
      return undefined;
    }
    let startingAfter: string | undefined;
    // Paged (newest first), bounded to 10 pages: a customer with more than 1000 subscriptions is not a case.
    for (let page = 0; page < 10; page++) {
      const { data, has_more: hasMore } = await stripeClientFor(target).subscriptions.list(
        {
          customer: stripeCustomerId,
          status: 'all',
          limit: 100,
          expand: ['data.latest_invoice'],
          ...(startingAfter ? { starting_after: startingAfter } : {}),
        },
        ...requestOptionsArgs(target),
      );
      const found = data.find(
        (sub) =>
          sub.metadata?.[METADATA_CART_ID_FIELD] === cart.id &&
          sub.status !== 'canceled' &&
          sub.status !== 'incomplete_expired',
      );
      if (found || !hasMore || !data.length) {
        return found;
      }
      startingAfter = data[data.length - 1].id;
    }
    return undefined;
  }

  private creationInProgressError(ctCartId: string): Errorx {
    return new Errorx({
      code: 'SubscriptionCreationInProgress',
      message: 'A subscription for this cart is being created by another request. Retry in a few seconds.',
      httpErrorStatus: 409,
      fields: { ctCartId },
    });
  }

  private subscriptionIdField(cart: Cart): string | undefined {
    const field = this.findSubscriptionLineItem(cart).custom?.fields?.[lineItemStripeSubscriptionIdField];
    return typeof field === 'string' && field ? field : undefined;
  }

  /** SB3-284: the reservation the subscription-id field holds, if it holds one. */
  private readSubscriptionReservation(cart: Cart): SubscriptionReservation | undefined {
    const field = this.subscriptionIdField(cart);
    if (!field?.startsWith(SUBSCRIPTION_RESERVATION_PREFIX)) {
      return undefined;
    }
    const [at, keyVersion] = field.slice(SUBSCRIPTION_RESERVATION_PREFIX.length).split(':').map(Number);
    return {
      at: Number.isFinite(at) ? at : 0,
      keyVersion: Number.isInteger(keyVersion) ? keyVersion : undefined,
      raw: field,
    };
  }

  /** Older than the TTL, or stamped further in the future than the TTL (a marker never to expire otherwise). */
  private isStaleReservation({ at }: SubscriptionReservation): boolean {
    const age = Date.now() - at;
    return age >= SUBSCRIPTION_RESERVATION_TTL_MS || age <= -SUBSCRIPTION_RESERVATION_TTL_MS;
  }

  private async writeSubscriptionIdField(cart: Cart, value: string): Promise<Cart> {
    const lineItemId = this.findSubscriptionLineItem(cart).id;
    const actions = await getCustomFieldUpdateActions<
      CartSetLineItemCustomFieldAction | CartSetLineItemCustomTypeAction
    >({
      fields: { [lineItemStripeSubscriptionIdField]: value },
      customFields: cart.custom,
      customType: typeLineItem,
      idValue: { lineItemId },
      prefix: 'LineItem',
    });
    return updateCartById(cart, actions);
  }

  /**
   * Pre-create guard. If the subscription line item already carries a Stripe subscription id
   * (persisted by a prior, possibly-retried request), retrieve that subscription instead of creating
   * a new one. A canceled/incomplete_expired subscription is no longer valid, so it is treated as
   * absent (returns null) and the caller creates a fresh one. Only a genuinely missing subscription
   * (resource_missing / 404) is treated as absent; a transient retrieval error is rethrown to avoid
   * creating a duplicate.
   */
  private async findExistingSubscriptionForCart(
    cart: Cart,
    stripeCustomerId: string | undefined,
    expand: string[],
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<Stripe.Subscription | null> {
    const existingId = this.findSubscriptionLineItem(cart).custom?.fields?.[lineItemStripeSubscriptionIdField];
    // An SB3-284 reservation marker is not a subscription id: never look it up in Stripe.
    if (!existingId || typeof existingId !== 'string' || existingId.startsWith(SUBSCRIPTION_RESERVATION_PREFIX)) {
      return null;
    }

    let existing: Stripe.Subscription;
    try {
      existing = await stripeClientFor(target).subscriptions.retrieve(
        existingId,
        { expand },
        ...requestOptionsArgs(target),
      );
    } catch (error) {
      // Only a genuinely missing subscription (deleted / bad id) may fall through to a fresh create.
      // A transient failure (network, 5xx, rate-limit) must NOT create a second subscription: on a
      // retry-after-persist the cart was re-versioned, so the derived idempotency key differs and a
      // fresh create would duplicate. Fail safe by rethrowing so the client can retry the same call.
      // Classify on the Stripe error's structured fields, never on message text.
      const stripeError = error as { code?: string; statusCode?: number };
      const isNotFound = stripeError?.code === 'resource_missing' || stripeError?.statusCode === 404;
      if (isNotFound) {
        log.warn('Subscription referenced on cart no longer exists in Stripe; creating a new one.', {
          ctCartId: cart.id,
          stripeSubscriptionId: existingId,
        });
        return null;
      }
      log.error('Transient error retrieving existing Stripe Subscription; aborting to avoid a duplicate.', {
        ctCartId: cart.id,
        stripeSubscriptionId: existingId,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }

    // IDOR: `stripeConnector_stripeSubscriptionId` on the line item is client-writable, so a
    // caller could plant a victim's sub_... to harvest it (including the latest_invoice client_secret).
    // Only reconcile a subscription that belongs to THIS cart's Stripe customer; otherwise treat it as
    // absent and create a fresh one. Mirrors the ownership binding in confirmSubscriptionPayment /
    // validateCustomerSubscription.
    const existingCustomer = typeof existing.customer === 'string' ? existing.customer : existing.customer?.id;
    if (!stripeCustomerId || existingCustomer !== stripeCustomerId) {
      log.warn('Subscription on cart does not belong to the cart customer; ignoring (ownership guard).', {
        ctCartId: cart.id,
        stripeSubscriptionId: existingId,
      });
      return null;
    }

    // the guard must bind to THIS cart, not just to the customer. `replicateCart` (reorder)
    // copies the `stripeConnector_stripeSubscriptionId` line-item field AND keeps the customer, so a
    // genuinely separate (replicated) cart would otherwise reconcile onto the OLD subscription and
    // break the new purchase. The subscription metadata carries the originating cart id (written at
    // creation via sealCartTotal(getPaymentMetadata(cart))). Strict equality is the fail-safe: the
    // legitimate same-cart retry matches and still reconciles; a different/replicated cart (or an
    // absent metadata field) does not, so the caller creates a fresh subscription.
    if (existing.metadata?.[METADATA_CART_ID_FIELD] !== cart.id) {
      log.warn('Subscription on cart belongs to a different cart; ignoring (cart-binding guard).', {
        ctCartId: cart.id,
        stripeSubscriptionId: existingId,
        subscriptionCartId: existing.metadata?.[METADATA_CART_ID_FIELD],
      });
      return null;
    }

    if (existing.status === 'canceled' || existing.status === 'incomplete_expired') {
      log.warn('Existing Stripe Subscription on cart is no longer valid; creating a new one.', {
        ctCartId: cart.id,
        stripeSubscriptionId: existingId,
        status: existing.status,
      });
      return null;
    }

    log.info('Reusing existing Stripe Subscription for cart (duplicate-create guard).', {
      ctCartId: cart.id,
      stripeSubscriptionId: existingId,
      status: existing.status,
    });
    return existing;
  }

  /**
   * Reconcile branch for createSubscription (default_incomplete flow). The subscription
   * already exists, so we must NOT create a second Stripe subscription NOR a second CT payment. We
   * return the same response shape pointing at the existing subscription and its already-created CT
   * payment. An already-active subscription has no confirmation secret to confirm, so clientSecret is
   * empty; a still-incomplete one returns its real client secret so the client can finish paying.
   */
  private async reconcileSubscriptionResponse({
    cart,
    subscription,
    amountPlanned,
    merchantReturnUrl,
    billingAddress,
    target = DEFAULT_TARGET,
  }: {
    cart: Cart;
    subscription: Stripe.Subscription;
    amountPlanned: PaymentAmount;
    merchantReturnUrl: string;
    billingAddress?: string;
    target?: StripeTarget;
  }): Promise<SubscriptionResponseSchemaDTO> {
    const latestInvoice = subscription.latest_invoice as StripeInvoiceExpanded | string | null;
    const invoiceId = typeof latestInvoice === 'object' ? latestInvoice?.id : undefined;

    // An active subscription has no confirmation_secret — calling validateSubscription would throw
    // "missing Payment Intent". Only a still-incomplete sub carries a resumable client secret.
    let clientSecret = '';
    let paymentIntentId: string | undefined;
    const hasConfirmationSecret =
      typeof latestInvoice === 'object' && !!latestInvoice?.confirmation_secret?.client_secret;
    if (hasConfirmationSecret) {
      ({ clientSecret, paymentIntentId } = this.validateSubscription(subscription));
    }

    const paymentReference = await this.resolveReconciledPaymentReference({
      cart,
      subscription,
      amountPlanned,
      interactionId: invoiceId || paymentIntentId,
      paymentIntentId,
      target,
    });

    log.info('Reconciled existing Stripe Subscription; skipped duplicate create.', {
      ctCartId: cart.id,
      stripeSubscriptionId: subscription.id,
      ctPaymentReference: paymentReference,
      status: subscription.status,
    });

    return {
      subscriptionId: subscription.id,
      cartId: cart.id,
      clientSecret,
      paymentReference,
      merchantReturnUrl,
      billingAddress,
    };
  }

  /**
   * Recover the CT payment already created for a reconciled subscription instead of creating
   * a duplicate. Preference order: the payment id Stripe stored on the subscription metadata (written
   * at original creation via updatePaymentMetadata); else this subscription's own payment, found by its
   * Stripe reference (the invoice, the PaymentIntent or the subscription — the interfaceIds
   * assertPaymentInterfaceMatches accepts), never by its place on the cart, which may hold an earlier
   * attempt's payment; and only if none exists (the original run never got that far) create one now —
   * which is not a duplicate because none was ever persisted. A recovered payment is added to the cart if
   * it is not there, and linked on the PaymentIntent and the subscription, so renewals find it (SB3-284,
   * review of 2026-12-17).
   */
  private async resolveReconciledPaymentReference({
    cart,
    subscription,
    amountPlanned,
    interactionId,
    paymentIntentId,
    target = DEFAULT_TARGET,
  }: {
    cart: Cart;
    subscription: Stripe.Subscription;
    amountPlanned: PaymentAmount;
    interactionId?: string;
    paymentIntentId?: string;
    target?: StripeTarget;
  }): Promise<string> {
    const fromMetadata = subscription.metadata?.[METADATA_PAYMENT_ID_FIELD];
    if (fromMetadata) {
      return fromMetadata;
    }

    const recovered = await this.findOwnCtPayment(cart, [interactionId, paymentIntentId, subscription.id]);
    if (recovered) {
      await this.linkRecoveredCtPayment({ cart, subscription, paymentIntentId, ctPaymentId: recovered, target });
      return recovered;
    }

    log.warn('Reconciled subscription has no associated CT payment; creating one (no duplicate exists).', {
      ctCartId: cart.id,
      stripeSubscriptionId: subscription.id,
    });
    return this.paymentCreationService.handleCtPaymentCreation({
      cart,
      amountPlanned,
      subscriptionId: subscription.id,
      interactionId: interactionId ?? subscription.id,
      paymentIntentId,
      target,
    });
  }

  /**
   * The CT payment created for this subscription, found by the Stripe references it may be keyed on. One
   * already on the cart is preferred; an own payment that never reached the cart is still this
   * subscription's, not a reason to create another.
   */
  private async findOwnCtPayment(cart: Cart, references: (string | undefined)[]): Promise<string | undefined> {
    const attached = new Set((cart.paymentInfo?.payments ?? []).map(({ id }) => id));
    const own: Payment[] = [];
    for (const interfaceId of new Set(references)) {
      if (interfaceId) {
        own.push(...(await this.ctPaymentService.findPaymentsByInterfaceId({ interfaceId })));
      }
    }
    return (own.find(({ id }) => attached.has(id)) ?? own[0])?.id;
  }

  /**
   * Finish what handleCtPaymentCreation left undone: add the payment to the cart if it is missing, then write
   * on the PaymentIntent (when there is one) what updatePaymentMetadata writes there — the cart keys,
   * `subscription_id` and `ct_payment_id` — and, last, `ct_payment_id` on the subscription — once the
   * subscription carries it, the next attempt returns before this code. A failed write throws, and the next
   * attempt repeats it. The key carries a part new on each attempt: these writes always set the same value,
   * so repeating one is harmless, while a key derived only from the ids and the metadata would replay the
   * stored 5xx of the write that failed for 24 hours (ADR-030).
   */
  private async linkRecoveredCtPayment({
    cart,
    subscription,
    paymentIntentId,
    ctPaymentId,
    target,
  }: {
    cart: Cart;
    subscription: Stripe.Subscription;
    paymentIntentId?: string;
    ctPaymentId: string;
    target: StripeTarget;
  }): Promise<void> {
    if (!(cart.paymentInfo?.payments ?? []).some(({ id }) => id === ctPaymentId)) {
      await this.paymentCreationService.addCtPayment(cart, ctPaymentId);
    }
    const link = { metadata: { [METADATA_PAYMENT_ID_FIELD]: ctPaymentId } };
    const attempt = String(Date.now());
    if (paymentIntentId) {
      // What an uninterrupted creation writes (updatePaymentMetadata): the creator may have stopped before it, and
      // without subscription_id the payment_intent.succeeded of this charge is taken for a one-time payment.
      await stripeClientFor(target).paymentIntents.update(
        paymentIntentId,
        {
          metadata: {
            ...this.paymentCreationService.getPaymentMetadata(cart),
            [METADATA_SUBSCRIPTION_ID_FIELD]: subscription.id,
            [METADATA_PAYMENT_ID_FIELD]: ctPaymentId,
          },
        },
        requestOptionsFor(target, {
          idempotencyKey: idempotencyKey(
            'payment-intent-payment-link',
            [paymentIntentId, ctPaymentId, attempt],
            target.account,
          ),
        }),
      );
    }
    await stripeClientFor(target).subscriptions.update(
      subscription.id,
      link,
      requestOptionsFor(target, {
        idempotencyKey: idempotencyKey(
          'subscription-payment-link',
          [subscription.id, ctPaymentId, attempt],
          target.account,
        ),
      }),
    );
    log.warn('Recovered the CT payment of a reconciled subscription and linked it.', {
      ctCartId: cart.id,
      stripeSubscriptionId: subscription.id,
      ctPaymentId,
    });
  }

  public async getCreateSubscriptionPriceId(
    cart: Cart,
    amount: PaymentAmount,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<string> {
    const product = this.findSubscriptionLineItem(cart);
    const attributes = transformVariantAttributes<SubscriptionAttributes>(product.variant.attributes);
    const stripePrice = await this.getStripePriceByMetadata(product, target);
    let replacesPriceId: string | undefined;

    if (stripePrice.data.length && stripePrice.data[0].id) {
      const price = stripePrice.data[0];
      const isActive = price.active;
      const hasSamePrice = price.unit_amount === toStripeAmount(amount.centAmount, amount.currencyCode);
      const hasSameInterval = price.recurring?.interval === attributes.recurring_interval;
      const hasSameIntervalCount = price.recurring?.interval_count === attributes.recurring_interval_count;

      // SB3-285: an unmarked ISK/UGX Price was created before amounts were scaled; its unit_amount can still equal
      // a later amount scaled (5000 = 50 ISK), so reusing it would hand an old Price out again, unmarked.
      if (isActive && hasSamePrice && hasSameInterval && hasSameIntervalCount && isScaledPrice(price)) {
        log.info(`Found existing price ID: "${price.id}"`);
        return price.id;
      } else {
        await this.disableStripePrice(price, product, target);
        replacesPriceId = price.id;
      }
    }

    log.info('A new Stripe Price will be created.');
    const stripeProductId = await this.getStripeProduct({ product }, target);
    return await this.createStripePrice({ amount, product, stripeProductId, attributes, replacesPriceId, target });
  }

  public async getSubscriptionShippingPriceId(
    cart: Cart,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<string | undefined> {
    const product = this.findSubscriptionLineItem(cart);
    const attributes = transformVariantAttributes<SubscriptionAttributes>(product.variant.attributes);
    const shippingInfo = cart.shippingInfo;
    if (!shippingInfo) {
      log.info('No shipping method found in cart.');
      return undefined;
    }

    const stripeProductId = await this.getStripeProduct({ shipping: shippingInfo }, target);
    const stripePrice = await this.getStripeShippingPriceByMetadata(shippingInfo, target);
    let replacesPriceId: string | undefined;

    // KI-021 / SB3-285: the search matches on metadata, whose amount is the unscaled commercetools centAmount, so it
    // cannot tell a Price created before amounts were scaled (ISK/UGX unit_amount = the raw centAmount, billing 1%)
    // from a current one. Reuse only a Price whose unit_amount and currency are what this shipping costs in Stripe
    // units; an active one that differs is retired so the search stops returning it, and a new one is created.
    const expectedUnitAmount = toStripeAmount(shippingInfo.price.centAmount, shippingInfo.price.currencyCode);
    const expectedCurrency = shippingInfo.price.currencyCode.toLowerCase();
    const reusable = stripePrice.data.find(
      (price) => price.active && price.unit_amount === expectedUnitAmount && price.currency === expectedCurrency,
    );
    if (reusable) {
      log.info(`Found existing price ID: "${reusable.id}"`);
      return reusable.id;
    }

    // Only this cart's currency: the search has no currency, and a Price of another currency with the same method and
    // centAmount is valid for its own carts. A pre-fix ISK/UGX Price left active here is never reused (reusable checks
    // amount and currency) and is retired by the next checkout in its own currency.
    const sameCurrency = stripePrice.data.filter((price) => price.currency === expectedCurrency);
    for (const stale of sameCurrency.filter((price) => price.active)) {
      await this.disableStripeShippingPrice(stale, shippingInfo, target);
    }
    if (sameCurrency.length && sameCurrency[0].id) {
      replacesPriceId = sameCurrency[0].id;
    }

    log.info('A new Stripe Shipping Price will be created.');
    return await this.createStripeShippingPrice({
      shipping: shippingInfo,
      stripeProductId,
      attributes,
      replacesPriceId,
      target,
    });
  }

  private async getLineItemPriceId(lineItem: LineItem, target: StripeTarget = DEFAULT_TARGET): Promise<string> {
    // Use the effective per-unit price: a product sale price (price.discounted) is the real amount
    // charged, so it belongs in the Stripe Price unit_amount. Cart-level coupons stay in the
    // subscription `discounts` field. Falling back to price.value keeps undiscounted items unchanged.
    const effectiveUnitAmount = lineItem.price.discounted?.value.centAmount ?? lineItem.price.value.centAmount;
    const amount: ExtendedPaymentAmount = {
      centAmount: effectiveUnitAmount,
      totalCentAmount: effectiveUnitAmount * lineItem.quantity,
      currencyCode: lineItem.price.value.currencyCode,
      fractionDigits: lineItem.price.value.fractionDigits,
    };

    const stripePrice = await this.getStripePriceByMetadata(lineItem, target);
    let replacedPriceId: string | undefined;
    if (stripePrice.data.length && stripePrice.data[0].id) {
      const price = stripePrice.data[0];
      const isActive = price.active;
      const hasSamePrice = price.unit_amount === toStripeAmount(amount.centAmount, amount.currencyCode);

      if (isActive && hasSamePrice) {
        log.info(`Found existing price ID for line item: "${price.id}"`);
        return price.id;
      } else {
        await this.disableStripePrice(price, lineItem, target);
        replacedPriceId = price.id;
      }
    }

    const stripeProductId = await this.getStripeProduct({ product: lineItem }, target);
    const priceParams: Stripe.PriceCreateParams = {
      currency: amount.currencyCode,
      product: stripeProductId,
      unit_amount: toStripeAmount(amount.centAmount, amount.currencyCode),
      metadata: {
        [METADATA_VARIANT_SKU_FIELD]: lineItem.variant.sku!,
        [METADATA_PRICE_ID_FIELD]: lineItem.price.id,
      },
      nickname: getLocalizedString(lineItem.name),
    };
    // The replaced price is part of the key: a price reverted to an earlier amount within Stripe's 24-hour
    // window would otherwise replay the creation of the price this code has since deactivated.
    const price = await stripeClientFor(target).prices.create(
      priceParams,
      requestOptionsFor(target, {
        idempotencyKey: idempotencyKey(
          'price',
          [lineItem.price.id, replacedPriceId ?? 'none', paramsDigest(priceParams)],
          target.account,
        ),
      }),
    );

    log.info(`Stripe price created for line item.`, {
      ctProductId: lineItem.productId,
      ctPriceAmount: amount.centAmount,
      stripePriceId: price.id,
      stripeProductId,
    });

    return price.id;
  }

  /**
   * Build the `add_invoice_items` for the subscription's first invoice: every one-time charge in the
   * cart EXCEPT the subscription line item itself. That is the regular one-time line items AND the
   * cart's custom line items (ad-hoc fees / service charges).
   *
   * Custom line items were previously omitted here, so on a cart that mixed a subscription
   * product, a custom line item and a discount code the first invoice undercharged by the
   * custom-line-item amount while a Paid order was still minted at the cart total (the amount guard was
   * then exempt on a discounted invoice; that exemption is removed under ADR-026). Including them closes the gap.
   * @param cart - The cart EXPANDED to get the line item prices for
   * @returns `add_invoice_items` entries for `stripe.subscriptions.create`
   */
  private async getAllLineItemPrices(
    cart: Cart,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<Stripe.SubscriptionCreateParams.AddInvoiceItem[]> {
    const invoiceItems: Stripe.SubscriptionCreateParams.AddInvoiceItem[] = [];

    for (const lineItem of cart.lineItems) {
      if (lineItem.productType.obj?.name === productTypeSubscription.name) {
        continue;
      }

      const priceId = await this.getLineItemPriceId(lineItem, target);
      invoiceItems.push({
        price: priceId,
        quantity: lineItem.quantity || 1,
      });
    }

    // Custom line items carry no productId / variant.sku / price.id, so getLineItemPriceId cannot price
    // them. They are billed via `price_data` with a Stripe Product reused per slug and no `tax_behavior`
    // (the invoice stays tax-free and comparable to the cart total). Each is billed at its `totalPrice`
    // as a single unit. By the time this runs, assertSupportedSubscriptionDiscounts (ADR-026) has refused
    // every subscription cart whose discount is not a cart-total discount, and a direct (code-less) discount
    // of any kind — so the only discount that can coexist with a fee here is a total-price code, which lives
    // in `cart.discountOnTotalPrice`, NOT in the fee's `totalPrice`; the invoice-wide Stripe coupon applies
    // it once over the whole invoice, so billing the fee at its `totalPrice` neither double-counts nor drops
    // it. A negative (credit) custom line item was also refused upstream.
    for (const customLineItem of cart.customLineItems ?? []) {
      const unitAmount = customLineItem.totalPrice.centAmount;
      if (unitAmount <= 0) {
        // Nothing to bill (a zero item; a credit was already rejected in prepareSubscriptionData).
        continue;
      }

      const stripeProductId = await this.getStripeProductForCustomLineItem(customLineItem, target);
      invoiceItems.push({
        price_data: {
          currency: customLineItem.money.currencyCode.toLowerCase(),
          product: stripeProductId,
          unit_amount: toStripeAmount(unitAmount, customLineItem.totalPrice.currencyCode),
        },
        quantity: 1,
      });
    }

    return invoiceItems;
  }

  /**
   * Find or create a Stripe Product for a custom line item, keyed by its slug so repeated checkouts
   * of the same fee reuse one Product instead of creating a new one each time (mirrors getStripeProduct
   * for regular products, which key on productId).
   */
  private async getStripeProductForCustomLineItem(
    customLineItem: CustomLineItem,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<string> {
    const existing = await this.findStripeProductById(customLineItem.slug, target);
    if (existing?.id) {
      return existing.id;
    }

    const productParams: Stripe.ProductCreateParams = {
      name: getLocalizedString(customLineItem.name),
      metadata: {
        [METADATA_PRODUCT_ID_FIELD]: customLineItem.slug,
      },
    };
    const newProduct = await stripeClientFor(target).products.create(
      productParams,
      requestOptionsFor(target, {
        idempotencyKey: idempotencyKey(
          'custom-line-item-product',
          [customLineItem.slug, paramsDigest(productParams)],
          target.account,
        ),
      }),
    );

    log.info('Stripe product created for custom line item.', {
      customLineItemSlug: customLineItem.slug,
      stripeProductId: newProduct.id,
    });
    return newProduct.id;
  }

  public async getStripePriceByMetadata(product: LineItem, target: StripeTarget = DEFAULT_TARGET) {
    return await stripeClientFor(target).prices.search(
      {
        query: `metadata['${METADATA_VARIANT_SKU_FIELD}']:'${product.variant.sku}' AND
              metadata['${METADATA_PRICE_ID_FIELD}']:'${product.price.id}'`,
      },
      ...requestOptionsArgs(target),
    );
  }

  public async getStripeShippingPriceByMetadata(shipping: ShippingInfo, target: StripeTarget = DEFAULT_TARGET) {
    return await stripeClientFor(target).prices.search(
      {
        query: `metadata['${METADATA_VARIANT_SKU_FIELD}']:'${shipping.shippingMethod?.id}' AND
              metadata['${METADATA_SHIPPING_PRICE_AMOUNT}']:'${shipping.price.centAmount}'`,
      },
      ...requestOptionsArgs(target),
    );
  }

  /**
   * Retires a shipping Price whose amount no longer matches (SB3-285): deactivated, and its metadata rewritten so
   * getStripeShippingPriceByMetadata stops returning it. Mirrors disableStripePrice for line items.
   */
  public async disableStripeShippingPrice(
    price: Stripe.Price,
    shipping: ShippingInfo,
    target: StripeTarget = DEFAULT_TARGET,
  ) {
    const deactivation: Stripe.PriceUpdateParams = {
      nickname: price.nickname ? `DEPRECATED - ${price.nickname}` : 'DEPRECATED PRICE',
      active: false,
      metadata: {
        [METADATA_VARIANT_SKU_FIELD]: `deprecated_${shipping.shippingMethod?.id ?? ''}`,
      },
    };
    await stripeClientFor(target).prices.update(
      price.id,
      deactivation,
      requestOptionsFor(target, {
        idempotencyKey: idempotencyKey('price-deactivate', [price.id, paramsDigest(deactivation)], target.account),
      }),
    );
    log.warn(`Existing Stripe shipping Price "${price.id}" has been updated to deprecated.`);
  }

  public async disableStripePrice(price: Stripe.Price, product: LineItem, target: StripeTarget = DEFAULT_TARGET) {
    const deactivation: Stripe.PriceUpdateParams = {
      nickname: price.nickname ? `DEPRECATED - ${price.nickname}` : 'DEPRECATED PRICE',
      active: false,
      metadata: {
        [METADATA_VARIANT_SKU_FIELD]: `deprecated_${product.variant.sku}`,
        [METADATA_PRICE_ID_FIELD]: `deprecated_${product.price.id}`,
      },
    };
    // The params are built from the price a search returned, so they can differ between two deactivations of
    // the same price; the digest gives a different request its own key instead of an idempotency error.
    await stripeClientFor(target).prices.update(
      price.id,
      deactivation,
      requestOptionsFor(target, {
        idempotencyKey: idempotencyKey('price-deactivate', [price.id, paramsDigest(deactivation)], target.account),
      }),
    );
    log.warn(`Existing Stripe Price "${price.id}" has been updated to deprecated.`);
  }

  getStripeProduct(options: { product: LineItem }, target?: StripeTarget): Promise<string>;
  getStripeProduct(options: { shipping: ShippingInfo }, target?: StripeTarget): Promise<string>;
  public async getStripeProduct(
    options: { product?: LineItem; shipping?: ShippingInfo },
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<string> {
    const { product, shipping } = options;
    const idProduct = product?.productId;
    const idShipping = shipping?.shippingMethod?.id;
    if (!idProduct && !idShipping) {
      throw new Error('Either product or shipping must be provided');
    }

    const idSearch = idProduct ?? idShipping;
    if (!idSearch) {
      throw new Error('Either product.id or shipping.shippingMethod.id must be provided');
    }

    const stripeProduct = await this.findStripeProductById(idSearch, target);
    if (stripeProduct && stripeProduct.id) {
      return stripeProduct.id;
    }

    log.info(`No stripe product found was found with metadata specified. A new one will be created.`);
    if (product) {
      return await this.createStripeProduct({ product }, target);
    } else {
      return await this.createStripeProduct({ shipping: shipping! }, target);
    }
  }

  /**
   * Finds a Stripe product by searching its metadata for a specific ID
   * @param idSearch - The ID to search for in the product metadata
   * @returns The Stripe product ID if found, undefined otherwise
   */
  private async findStripeProductById(
    idSearch: string,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<Stripe.Product | undefined> {
    const stripeProducts = await stripeClientFor(target).products.search(
      { query: `metadata['${METADATA_PRODUCT_ID_FIELD}']:'${idSearch}'` },
      ...requestOptionsArgs(target),
    );

    if (stripeProducts.data.length && stripeProducts.data[0].id) {
      const stripeProduct = stripeProducts.data[0];
      log.info(`Found existing product ID: ${stripeProduct.id}`);
      return stripeProduct;
    }

    return undefined;
  }

  createStripeProduct(options: { product: LineItem }, target?: StripeTarget): Promise<string>;
  createStripeProduct(options: { shipping: ShippingInfo }, target?: StripeTarget): Promise<string>;
  public async createStripeProduct(
    options: { product?: LineItem; shipping?: ShippingInfo },
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<string> {
    const { product, shipping } = options;

    if (!product && !shipping) {
      throw new Error('Either product or shipping must be provided');
    }

    const name = shipping ? shipping.shippingMethodName : getLocalizedString(product!.name);
    const id = shipping ? shipping.shippingMethod?.id || 'Shipping Method Mock' : product!.productId;

    const productParams: Stripe.ProductCreateParams = {
      name: name,
      metadata: {
        [METADATA_PRODUCT_ID_FIELD]: id,
      },
    };
    const newProduct = await stripeClientFor(target).products.create(
      productParams,
      requestOptionsFor(target, {
        idempotencyKey: idempotencyKey('product', [id, paramsDigest(productParams)], target.account),
      }),
    );

    log.info(`Stripe ${shipping ? 'shipping' : 'product'} created.`, {
      ctProductId: id,
      stripeProductId: newProduct.id,
    });
    return newProduct.id;
  }

  public async createStripePrice({
    amount,
    product,
    stripeProductId,
    attributes,
    replacesPriceId,
    target = DEFAULT_TARGET,
  }: CreateStripePriceProps) {
    const priceParams: Stripe.PriceCreateParams = {
      currency: amount.currencyCode,
      product: stripeProductId,
      unit_amount: toStripeAmount(amount.centAmount, amount.currencyCode),
      metadata: {
        [METADATA_VARIANT_SKU_FIELD]: product.variant.sku!,
        [METADATA_PRICE_ID_FIELD]: product.price.id,
        ...scaledMarker(amount.currencyCode),
      },
      recurring: {
        interval: attributes.recurring_interval,
        interval_count: attributes.recurring_interval_count,
      },
      nickname: attributes.description,
    };
    // The replaced price is part of the key: a price reverted to an earlier amount within Stripe's 24-hour
    // window would otherwise replay the creation of the price this code has since deactivated.
    const price = await stripeClientFor(target).prices.create(
      priceParams,
      requestOptionsFor(target, {
        idempotencyKey: idempotencyKey(
          'price',
          [product.price.id, replacesPriceId ?? 'none', paramsDigest(priceParams)],
          target.account,
        ),
      }),
    );

    log.info(`Stripe price created. 
      ctProductId: ${product.productId},
      ctPriceAmount: ${amount.centAmount},
      stripePriceId: ${price.id},
      stripeProductId: ${stripeProductId},
    }`);

    return price.id;
  }

  public async createStripeShippingPrice({
    shipping,
    stripeProductId,
    attributes,
    replacesPriceId,
    target = DEFAULT_TARGET,
  }: CreateStripeShippingPriceProps) {
    const priceParams: Stripe.PriceCreateParams = {
      currency: shipping.price.currencyCode,
      product: stripeProductId,
      unit_amount: toStripeAmount(shipping.price.centAmount, shipping.price.currencyCode),
      active: true,
      recurring: {
        interval: attributes.recurring_interval,
        interval_count: attributes.recurring_interval_count,
      },
      metadata: {
        [METADATA_VARIANT_SKU_FIELD]: shipping.shippingMethod?.id ?? '',
        [METADATA_SHIPPING_PRICE_AMOUNT]: shipping.price.centAmount,
      },
      nickname: shipping.shippingMethodName,
    };
    const price = await stripeClientFor(target).prices.create(
      priceParams,
      requestOptionsFor(target, {
        idempotencyKey: idempotencyKey(
          'shipping-price',
          [shipping.shippingMethod?.id ?? '', replacesPriceId ?? 'none', paramsDigest(priceParams)],
          target.account,
        ),
      }),
    );

    log.info(`Stripe Shipping price created.`, {
      ctProductId: shipping.shippingMethod?.id,
      ctPriceAmount: shipping.price.centAmount,
      stripePriceId: price.id,
      stripeProductId,
    });

    return price.id;
  }

  public async createStripeSetupIntent({
    stripeCustomerId,
    cart,
    offSession,
    target = DEFAULT_TARGET,
  }: CreateSetupIntentProps) {
    const setupIntentParams: Stripe.SetupIntentCreateParams = {
      customer: stripeCustomerId,
      usage: offSession ? 'off_session' : 'on_session',
      metadata: this.paymentCreationService.getPaymentMetadata(cart),
    };
    // Creating a SetupIntent writes nothing to the cart, so its version is stable for this operation;
    // persisting the subscription after the SetupIntent is used changes it.
    const retryPart = await this.declinedRetryKeyPart(cart, stripeCustomerId, target);
    const setupIntent = await stripeClientFor(target).setupIntents.create(
      setupIntentParams,
      requestOptionsFor(target, {
        idempotencyKey: idempotencyKey(
          'setup-intent',
          [cart.id, cart.version, paramsDigest(setupIntentParams), ...retryPart],
          target.account,
        ),
      }),
    );

    if (!setupIntent.client_secret) {
      throw new Error('Failed to create Setup Intent.');
    }

    log.info(`Stripe Setup Intent created.`, { stripeSetupIntentId: setupIntent.id });
    return { id: setupIntent.id, clientSecret: setupIntent.client_secret };
  }

  /**
   * SB3-284: after a declined card, the subscription sits `incomplete` on a frozen cart, so the cart version
   * no longer moves and the SetupIntent key would replay the SetupIntent the declined card already used —
   * the shopper could not try another card. Each declined retry first makes its card the subscription's
   * default payment method (payIncompleteSubscriptionWithNewPaymentMethod), so keying on that default gives
   * every attempt a fresh SetupIntent, while repeated calls before a confirmation still share one (ADR-030).
   * Measured 2026-12-03: a declined `invoices.pay` does not raise the invoice's attempt_count, so that
   * counter cannot serve. Nothing is added when the cart has no incomplete subscription.
   */
  private async declinedRetryKeyPart(
    cart: Cart,
    stripeCustomerId: string | undefined,
    target: StripeTarget,
  ): Promise<string[]> {
    const subscriptionId = cart.lineItems
      .map((item) => item.custom?.fields?.[lineItemStripeSubscriptionIdField])
      .find((value): value is string => typeof value === 'string' && value.startsWith('sub_'));
    if (!subscriptionId) {
      return [];
    }
    try {
      const subscription = await stripeClientFor(target).subscriptions.retrieve(
        subscriptionId,
        ...requestOptionsArgs(target),
      );
      // The line-item field is client-writable: only this cart's own subscription, of this customer, counts.
      const customer = typeof subscription.customer === 'string' ? subscription.customer : subscription.customer?.id;
      if (
        subscription.status !== 'incomplete' ||
        subscription.metadata?.[METADATA_CART_ID_FIELD] !== cart.id ||
        !stripeCustomerId ||
        customer !== stripeCustomerId
      ) {
        return [];
      }
      const defaultPaymentMethod =
        typeof subscription.default_payment_method === 'string'
          ? subscription.default_payment_method
          : subscription.default_payment_method?.id;
      return defaultPaymentMethod ? [defaultPaymentMethod] : [];
    } catch (error) {
      log.warn('Could not read the cart subscription for the SetupIntent key; using the base key.', {
        ctCartId: cart.id,
        stripeSubscriptionId: subscriptionId,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  public async saveSubscriptionId(cart: Cart, subscriptionId: string): Promise<void> {
    const subscriptionLineItem = this.findSubscriptionLineItem(cart);
    const lineItemId = subscriptionLineItem.id;
    const updateFieldActions = await getCustomFieldUpdateActions<
      CartSetLineItemCustomFieldAction | CartSetLineItemCustomTypeAction
    >({
      fields: { [lineItemStripeSubscriptionIdField]: subscriptionId },
      customFields: cart.custom,
      customType: typeLineItem,
      idValue: { lineItemId },
      prefix: 'LineItem',
    });
    await updateCartById(cart, updateFieldActions);

    log.info(`Stripe Subscription ID saved to line item in Cart.`, {
      ctCartId: cart.id,
      ctLineItemId: lineItemId,
      stripeSubscriptionId: subscriptionId,
    });
  }

  public async confirmSubscriptionPayment({
    subscriptionId,
    paymentReference,
    paymentIntentId,
  }: ConfirmSubscriptionRequestSchemaDTO): Promise<void> {
    try {
      const cart = await getCartExpanded();

      // Layer 1 — ownership binding (IDOR): a caller may only confirm a payment
      // that is attached to their own cart. paymentInfo.payments[] carries reference ids even
      // on the unexpanded cart, so match by .id (never .obj). Placed before both the hasNoInvoice
      // getPayment and the getCurrentPayment path, so this single check covers both branches.
      const ownsPayment = cart.paymentInfo?.payments?.some((p) => p.id === paymentReference) ?? false;
      if (!ownsPayment) {
        log.warn('Rejected subscription confirm: paymentReference not attached to caller cart.', {
          ctCartId: cart.id,
          paymentReference,
        });
        throw new Error('Payment reference does not belong to the current cart.');
      }

      const subscriptionLineItem = this.findSubscriptionLineItem(cart);
      const subscriptionParams = getSubscriptionAttributes(subscriptionLineItem.variant.attributes!);
      const { hasNoInvoice, isSendInvoice, hasTrial } = this.getSubscriptionTypes(subscriptionParams);

      if (hasNoInvoice) {
        const payment = await this.ctPaymentService.getPayment({ id: paymentReference });
        // Layer 2 — mode-aware defense-in-depth: no invoice exists in this mode.
        this.assertPaymentInterfaceMatches(payment, [paymentIntentId, subscriptionId], cart.id, paymentReference);
        await this.paymentCreationService.updateSubscriptionPaymentTransactions({
          interactionId: subscriptionId,
          payment: { ...payment, amountPlanned: { ...payment.amountPlanned, centAmount: 0 } },
          subscriptionId,
        });
      } else {
        // On the account recorded on the payment, not the store's current routing (ADR-029).
        const { target, invoice } = await this.invoiceForConfirmation(subscriptionId, paymentReference, cart.id);
        const payment = await this.getCurrentPayment({ paymentReference, invoice, subscriptionParams });
        // Layer 2 — mode-aware defense-in-depth: invoice-backed modes may carry in_/sub_/pi_ in interfaceId.
        this.assertPaymentInterfaceMatches(
          payment,
          [paymentIntentId, invoice?.id, subscriptionId],
          cart.id,
          paymentReference,
        );

        // Async methods (ACH us_bank_account) leave the PaymentIntent `processing` at confirm time —
        // settlement lands later via invoice.paid / invoice.payment_failed. Write Charge/Pending (not
        // Success) so the payment is not marked paid before it settles, mirroring the one-time flow.
        // succeeded/requires_capture => synchronous card success. requires_action (microdeposit
        // verification — out of scope) / requires_payment_method must not be marked paid either.
        // send_invoice/trial are already Pending by type, so the PaymentIntent status is not consulted.
        let isAsyncProcessing = false;
        if (!isSendInvoice && !hasTrial && paymentIntentId) {
          const { status } = await stripeClientFor(target).paymentIntents.retrieve(
            paymentIntentId,
            ...requestOptionsArgs(target),
          );
          if (status === 'processing') {
            isAsyncProcessing = true;
          } else if (status !== 'succeeded' && status !== 'requires_capture') {
            throw new Error(
              `Subscription payment is not settled (PaymentIntent status: ${status}); microdeposit verification is out of scope.`,
            );
          }
        }

        await this.paymentCreationService.updateSubscriptionPaymentTransactions({
          // Key by the invoice id (in_) so the confirm transaction matches the checkout/webhook
          // transactions and deduplicates instead of creating a parallel pi_-keyed set.
          interactionId: invoice?.id || paymentIntentId || subscriptionId,
          payment,
          subscriptionId,
          isPending: isSendInvoice || hasTrial || isAsyncProcessing,
        });
      }
    } catch (error) {
      throw wrapStripeError(error);
    }
  }

  /**
   * Layer 2 defense-in-depth for subscription confirm. Rejects when the CT payment's interfaceId
   * matches none of the server-derived references for the subscription being confirmed. Uses
   * membership (not single-value equality) so setup-intent / trial / no-invoice modes — whose
   * interfaceId carries in_/sub_ rather than pi_ — are not falsely rejected. Secondary to the
   * Layer 1 ownership binding, which is what actually closes the IDOR.
   */
  private assertPaymentInterfaceMatches(
    payment: Payment,
    validReferences: (string | undefined)[],
    ctCartId: string,
    paymentReference: string,
  ): void {
    const refs = validReferences.filter((r): r is string => Boolean(r));
    if (payment.interfaceId && !refs.includes(payment.interfaceId)) {
      log.warn('Subscription confirm: payment.interfaceId does not match any server-derived reference.', {
        ctCartId,
        paymentReference,
        interfaceId: payment.interfaceId,
      });
      throw new Error('Payment does not match the subscription being confirmed.');
    }
  }

  /**
   * The account of an existing subscription payment: the one recorded on it. With multi-account mode off, the default
   * account and nothing is read. The payment must be this connector's Payment of the session's cart (ADR-029): one
   * moved from another cart is refused, never resolved through the account it records. A legacy Payment (this
   * connector's, with nothing recorded) is on the default account, and the caller checks its cart against the
   * subscription. A recorded account that cannot be used rejects the confirmation too. Every refusal here comes before
   * any Stripe call.
   */
  private async targetOfPaymentReference(
    paymentReference: string,
    ctCartId: string,
  ): Promise<{ target: StripeTarget; legacy: boolean }> {
    if (!getConfig().multiAccountEnabled) return { target: DEFAULT_TARGET, legacy: false };
    const payment = await this.ctPaymentService.getPayment({ id: paymentReference });
    const standing = confirmationStanding(payment, ctCartId);
    if (standing === 'not-of-this-cart') {
      throw notOfThisCart('Invalid subscription payment: the payment does not belong to this cart', {
        ctCartId,
        paymentReference,
      });
    }
    if (standing === 'legacy') return { target: DEFAULT_TARGET, legacy: true };
    const resolution = await resolveForPayment(payment);
    if (resolution.ok) return { target: resolution.target, legacy: false };
    log.error('confirmSubscriptionPayment: the account recorded on the payment cannot be used.', {
      paymentReference,
      reason: resolution.reason,
      account: recordedAccountOf(payment) ?? null,
    });
    throw new Error('Invalid subscription payment: the payment account is not configured');
  }

  /**
   * The account and the latest invoice a subscription confirmation works on. For a legacy Payment, whose cart is
   * recorded nowhere in commercetools, the subscription's cart_id metadata, written at its creation, must name the
   * session's cart, read from the one subscription retrieve there already is; otherwise the confirmation is refused
   * before anything is written.
   */
  private async invoiceForConfirmation(
    subscriptionId: string,
    paymentReference: string,
    ctCartId: string,
  ): Promise<{ target: StripeTarget; invoice: Stripe.Invoice }> {
    const { target, legacy } = await this.targetOfPaymentReference(paymentReference, ctCartId);
    if (!legacy) return { target, invoice: await this.getInvoiceFromSubscription(subscriptionId, target) };
    const invoice = await this.getInvoiceFromSubscription(subscriptionId, target, (subscription) => {
      if (subscription.metadata?.[METADATA_CART_ID_FIELD] !== ctCartId) {
        throw notOfThisCart('Invalid subscription payment: the payment does not belong to this cart', {
          ctCartId,
          paymentReference,
        });
      }
    });
    return { target, invoice };
  }

  /** The subscription's latest invoice; `check`, when given, sees the retrieved subscription first and may refuse it. */
  public async getInvoiceFromSubscription(
    subscriptionId: string,
    target: StripeTarget = DEFAULT_TARGET,
    check?: (subscription: Stripe.Subscription) => void,
  ) {
    const subscription = await stripeClientFor(target).subscriptions.retrieve(
      subscriptionId,
      { expand: ['latest_invoice.payment_intent'] },
      ...requestOptionsArgs(target),
    );
    check?.(subscription);

    if (!subscription.latest_invoice || typeof subscription.latest_invoice === 'string') {
      throw new Error(`Subscription with ID "${subscriptionId}" does not have an invoice.`);
    }

    return subscription.latest_invoice;
  }

  public async getCurrentPayment({
    paymentReference,
    invoice,
    subscriptionParams,
  }: GetCurrentPaymentProps): Promise<Payment> {
    const payment = await this.ctPaymentService.getPayment({ id: paymentReference });
    const { hasFreeAnchorDays, hasProrations, hasTrial, isSendInvoice } = this.getSubscriptionTypes(subscriptionParams);

    if (!hasTrial && !hasFreeAnchorDays && !hasProrations) {
      return payment;
    }

    let price: number = payment.amountPlanned.centAmount;

    if (hasTrial || hasFreeAnchorDays) {
      price = 0;
    } else if (hasProrations && isSendInvoice) {
      price = fromStripeAmount(invoice.amount_due, invoice.currency);
    } else if (hasProrations && !isSendInvoice) {
      price = fromStripeAmount(invoice.amount_paid, invoice.currency);
    }

    return {
      ...payment,
      amountPlanned: { ...payment.amountPlanned, centAmount: price },
    };
  }

  public getPaymentMode(cart: Cart): ConfigElementResponseSchemaDTO['paymentMode'] {
    try {
      const subscriptionLineItem = this.findSubscriptionLineItem(cart);
      const subscriptionParams = getSubscriptionAttributes(subscriptionLineItem.variant.attributes);
      const { hasTrial, hasFreeAnchorDays, isSendInvoice } = this.getSubscriptionTypes(subscriptionParams);
      if (hasTrial || hasFreeAnchorDays || isSendInvoice) {
        log.info('Subscription type is Setup Intent.');
        return 'setup';
      }

      return 'subscription';
    } catch (error) {
      log.error('Error getting payment mode', { errorMessage: error instanceof Error ? error.message : String(error) });
      return 'payment';
    }
  }

  public getSubscriptionTypes(attributes: Stripe.SubscriptionCreateParams) {
    const {
      billing_cycle_anchor,
      billing_cycle_anchor_config,
      trial_end,
      trial_period_days,
      proration_behavior,
      collection_method,
    } = attributes;
    const hasTrial = !!(trial_period_days || trial_end);
    const hasAnchorDays = !!(billing_cycle_anchor || billing_cycle_anchor_config);
    const hasFreeAnchorDays = !!(hasAnchorDays && proration_behavior === 'none');
    // Any anchor that is not free prorates its first invoice: `create_prorations` (the mapper's default) and
    // `always_invoice` alike — measured in Stripe test mode (ADR-026 addendum, E4a / E18). Until 2026-11-10 this
    // read `create_prorations` only, so an `always_invoice` anchor was treated as an ordinary subscription: the
    // confirm recorded the cart total as the planned amount though Stripe charged the prorated one.
    const hasProrations = !!(hasAnchorDays && !hasFreeAnchorDays);
    const isSendInvoice = collection_method === 'send_invoice';

    return {
      hasTrial,
      hasAnchorDays,
      hasFreeAnchorDays,
      hasProrations,
      isSendInvoice,
      //Free anchor days doesn't create an invoice
      hasNoInvoice: hasFreeAnchorDays,
    };
  }

  /**
   * A cart may carry at most one subscription line item. The create flow bills only
   * the first (`findSubscriptionLineItem`), and `getAllLineItemPrices` excludes every subscription item
   * from `add_invoice_items`, so a second subscription product is never sent to Stripe — yet it stays in
   * the cart the order is minted from. The cart-drift guard cannot fire on a cart that never changed, and
   * before ADR-026 a discount code also switched the first-cycle amount guard off, so the order was minted
   * Paid for goods Stripe never billed (the amount guard now runs on discounted invoices too, but on its own
   * it would only stop such an order after payment — this refusal fails before any money moves). The documented
   * rule (`business-rules/mixed-carts.md` Rule 4) has always assumed exactly one subscription item; this
   * enforces it before any Stripe object is created — the single point every create entry (createSetupIntent,
   * createSubscription, createSubscriptionFromSetupIntent) shares through `prepareSubscriptionData`.
   * Supporting several subscriptions per cart is a separate product decision, not a silent drop.
   */
  private assertSingleSubscriptionLineItem(cart: Cart): void {
    const subscriptionLineItems = cart.lineItems.filter(
      (item) => item.productType.obj?.name === productTypeSubscription.name,
    );

    if (subscriptionLineItems.length > 1) {
      // Surface the rejection server-side: a multi-subscription cart is a financial-integrity attempt
      // (pre-fix it minted a Paid order for an unbilled item), so operators should
      // see a storefront submitting one. Mirrors the reconcile guard's logging.
      log.warn('Subscription creation rejected: cart carries more than one subscription line item.', {
        ctCartId: cart.id,
        subscriptionLineItemCount: subscriptionLineItems.length,
      });
      throw new Errorx({
        code: 'MultipleSubscriptionsNotSupported',
        message:
          'A cart may contain at most one subscription item. Remove the additional subscription product(s) and try again.',
        httpErrorStatus: 400,
        fields: { ctCartId: cart.id, subscriptionLineItemCount: subscriptionLineItems.length },
      });
    }
  }

  /**
   * A negative (credit) custom line item is not billed on the subscription first invoice — billing credits is
   * a separate decision — and dropping it would leave the invoice above the cart
   * total (an overcharge). Reject the cart here — before any Stripe Price or Product is created — rather
   * than fail mid-way through subscription creation and leave orphaned Stripe objects behind. (Not because
   * Stripe cannot take it: measured 2026-11-10, a negative `add_invoice_items` amount is accepted and an
   * invoice-wide coupon discounts it exactly, so supporting credits needs no new Stripe mechanism.)
   */
  private assertNoNegativeCustomLineItem(cart: Cart): void {
    const negative = (cart.customLineItems ?? []).find((item) => item.money.centAmount < 0);
    if (!negative) {
      return;
    }

    log.warn('Subscription creation rejected: cart carries a negative (credit) custom line item.', {
      ctCartId: cart.id,
      customLineItemSlug: negative.slug,
      unitAmount: negative.money.centAmount,
    });
    throw new Errorx({
      code: 'NegativeCustomLineItemNotSupported',
      message:
        'A credit (negative custom line item) cannot be billed on a subscription first invoice. ' +
        'Remove the negative custom line item and try again.',
      httpErrorStatus: 400,
      fields: { ctCartId: cart.id, customLineItemSlug: negative.slug, unitAmount: negative.money.centAmount },
    });
  }

  /**
   * The subscription rule (ADR-026): on **every** subscription cart, what Stripe collects on the first
   * invoice must equal `cart.totalPrice`; a cart whose discounts cannot be guaranteed to satisfy that is
   * refused here, before any Stripe object is created, next to the single-subscription and negative-credit
   * assertions.
   *
   * The Stripe coupon this connector attaches is **invoice-wide** — it discounts every line of the first
   * invoice. It therefore stands in faithfully only for a commercetools discount that applies to the whole
   * cart total (`target: 'totalPrice'`): that lands in `cart.discountOnTotalPrice`, not in any item's price,
   * so the invoice-wide coupon reproduces it exactly once. A discount that targets some line items, shipping,
   * a multi-buy set or a pattern reduces a different scope, and the line items are billed at their own
   * `price.discounted ?? price.value` (the product sale price, never a cart-level line discount), so Stripe
   * would collect a different amount than `cart.totalPrice`. The one exception is a cart whose first invoice
   * holds a single line: there a relative line-item code reduces the same scope as the coupon (ADR-026
   * addendum, 2026-11-10; the coupon service's `isSingleLineRelativeCode`).
   *
   * Refused (the decided rule, 2026-11-04, amended 2026-11-10):
   *   1. a **coded** discount commercetools applies that an invoice-wide coupon cannot reproduce on this cart
   *      (`!translatesToWholeInvoiceCoupon`, owned by the coupon service — ADR-018);
   *   2. **more than one** code — Stripe applies its `discounts` array in order while
   *      commercetools stacks by `sortOrder`, so two codes can total differently (sorting to match is a follow-up);
   *   3. any **applied cart discount that is not the accepted code's** — an automatic (config-driven) or a
   *      direct (code-less) discount — landing on the cart total, a line item or shipping. commercetools
   *      records every applied discount on the cart, so these ARE detectable: in
   *      `discountOnTotalPrice.includedDiscounts`,
   *      `lineItems[].discountedPricePerQuantity[].discountedPrice.includedDiscounts` and
   *      `shippingInfo.discountedPrice.includedDiscounts`. A discount landing **only on custom line items** is
   *      allowed — the fee is billed at its already-discounted `totalPrice`, so it bills correctly. (A product
   *      discount, `price.discounted`, is not a cart discount and does not appear in these portions.)
   *
   * Each applied portion is matched against the accepted code's own cart discount(s), not refused on mere
   * presence, so a normal one-total-price-code cart stays billable even if commercetools surfaced that code's
   * own discount on an item portion (a staging `GET` of such a cart is on the ADR-026 certification gate).
   *
   * A discount the connector cannot reproduce is refused before payment. Where the first-cycle amount guard
   * applies (first invoice, `charge_automatically`, no trial, not prorated, amount billed > 0), a mismatch
   * that still occurs — anything unforeseen — blocks the order (paid, no order, collection held per ADR-027,
   * reconciled by hand).
   * Outside it (trial, `send_invoice`, zero or prorated first invoice) a mismatch is created and logged. So
   * this refusal exists to fail *before* money moves. Timing-driven refusals (trial, prorated anchor) are in
   * `assertCodeBillableOnSubscriptionTiming`.
   */
  private assertSupportedSubscriptionDiscounts(cart: Cart): void {
    const appliedCodes = cart.discountCodes.filter((code) => code.state === 'MatchesCart');

    // 1. A code commercetools applies that an invoice-wide coupon cannot reproduce on this cart (or whose target
    //    cannot be read) — the coupon service decides, for this path and for getStripeCoupons alike.
    const nonTotalCode = appliedCodes.find(
      (code) => !this.stripeCouponService.translatesToWholeInvoiceCoupon(code, cart),
    );
    if (nonTotalCode) {
      this.refuseSubscriptionDiscount(cart, {
        reason: 'unsupported-code-target',
        ctDiscountCodeId: nonTotalCode.discountCode.id,
      });
    }

    // 2. More than one code — unsafe stacking order between Stripe and commercetools.
    if (appliedCodes.length > 1) {
      this.refuseSubscriptionDiscount(cart, { reason: 'multiple-codes', codeCount: appliedCodes.length });
    }

    // 3. Any applied cart discount that is not the accepted code's own, on the total / line items / shipping.
    const acceptedDiscountIds = new Set(
      appliedCodes.flatMap((code) => (code.discountCode.obj?.cartDiscounts ?? []).map((cd) => cd.id)),
    );
    const foreignDiscountId = this.findUnrepresentedCartDiscount(cart, acceptedDiscountIds);
    if (foreignDiscountId) {
      this.refuseSubscriptionDiscount(cart, { reason: 'unrepresented-cart-discount', ctDiscountId: foreignDiscountId });
    }
  }

  /**
   * The id of the first applied cart discount this connector does not represent on the first invoice: one on
   * the cart total, a line item or shipping whose id is not the accepted code's. Custom-line-item portions
   * are excluded (the fee carries its discount in its own `totalPrice`). `undefined` when every applied
   * discount is either the accepted code's or lands only on custom line items.
   */
  private findUnrepresentedCartDiscount(cart: Cart, acceptedDiscountIds: Set<string>): string | undefined {
    const appliedDiscountIds: string[] = [
      ...(cart.discountOnTotalPrice?.includedDiscounts ?? []).map((portion) => portion.discount.id),
      ...cart.lineItems.flatMap((lineItem) =>
        (lineItem.discountedPricePerQuantity ?? []).flatMap((perQuantity) =>
          perQuantity.discountedPrice.includedDiscounts.map((portion) => portion.discount.id),
        ),
      ),
      ...(cart.shippingInfo?.discountedPrice?.includedDiscounts ?? []).map((portion) => portion.discount.id),
    ];
    return appliedDiscountIds.find((id) => !acceptedDiscountIds.has(id));
  }

  /**
   * ADR-026 addendum (2026-11-10): a code Stripe cannot bill as the cart says *because of when the subscription
   * bills*, whatever the code's target. Measured in test mode on the connector's API version:
   *
   *   - **prorated anchor** (`hasProrations`: a billing anchor that is not free — `create_prorations`, the mapper's
   *     default when an anchor is set, or `always_invoice`): the `once` coupon is spent on the prorated first
   *     invoice and Stripe discounts neither
   *     the proration line nor the next cycle — it reaches only one-time lines, or nothing;
   *   - **trial with something billed during the trial** (a one-time line item or a positive fee, both billed as
   *     `add_invoice_items` on the trial invoice): the coupon is spent on that invoice, so the first paid cycle
   *     is billed in full, and an absolute coupon's remainder is lost.
   *
   * Accepted, because Stripe bills the quote: a trial cart with only the subscription (and shipping, which is a
   * subscription item — free during the trial like the subscription), where the coupon lands on the first paid
   * cycle; and a free anchor (`proration_behavior: none`), where everything is billed, discounted, at the anchor.
   * Supporting the refused shapes (item-level coupons that survive a trial) is a follow-up.
   */
  private assertCodeBillableOnSubscriptionTiming(cart: Cart, subscriptionParams: Stripe.SubscriptionCreateParams) {
    const appliedCodes = cart.discountCodes.filter((code) => code.state === 'MatchesCart');
    if (!appliedCodes.length) {
      return;
    }

    const { hasTrial, hasProrations } = this.getSubscriptionTypes(subscriptionParams);
    if (hasProrations) {
      this.refuseSubscriptionDiscount(cart, { reason: 'code-on-prorated-anchor' });
    }

    const billsDuringTrial =
      cart.lineItems.some((item) => item.productType.obj?.name !== productTypeSubscription.name) ||
      (cart.customLineItems ?? []).some((item) => item.totalPrice.centAmount > 0);
    if (hasTrial && billsDuringTrial) {
      this.refuseSubscriptionDiscount(cart, { reason: 'code-on-trial-with-one-time-charges' });
    }
  }

  private refuseSubscriptionDiscount(cart: Cart, detail: { reason: string } & Record<string, unknown>): never {
    // The ids stay here, in the server log; the response carries the code and the reason only.
    log.warn('Subscription creation rejected: the cart carries a discount Stripe cannot bill as the cart says.', {
      ctCartId: cart.id,
      ...detail,
    });
    throw StripeCouponService.unsupportedSubscriptionDiscountError(detail.reason);
  }

  /**
   * The create paths' catch: a refusal of our own (an `Errorx` thrown before or between Stripe calls) passes
   * through untouched; anything else goes to `wrapStripeError`. The HTTP response is unchanged — the wrapper
   * already returned non-Stripe errors as they were — but a refusal no longer logs "Unexpected error calling
   * Stripe API", which sent an operator to the wrong system (same shortcut as `stripe-payment.service.ts`).
   */
  private passOwnRefusal(error: unknown): Error {
    if (error instanceof Errorx) {
      return error;
    }
    return wrapStripeError(error);
  }

  private findSubscriptionLineItem(cart: Cart): LineItem {
    const subscriptionLineItem = cart.lineItems.find((item) => {
      const isSubscription = item.productType.obj?.name === productTypeSubscription.name;
      if (isSubscription) {
        return item;
      }
    });

    if (!subscriptionLineItem) {
      throw new Error('No subscription product found in cart.');
    }

    return subscriptionLineItem;
  }

  /**
   * The cart total as Stripe bills it on the subscription invoice, in Stripe units (SB3-285, ADR-031 §3).
   *
   * Stripe sums Prices that this connector created one by one: each line item's unit price (the sale price when there is
   * one) times its quantity, each custom line item at its total, and the shipping price. Where the conversion rounds
   * (MGA: a percentage discount gives 849.15 MGA), each of those Prices was rounded up on its own, so the invoice can
   * exceed one round-up of the cart total — 850 x 2 = 1700 against ceil(1698.30) = 1699. This adds the rounding each
   * Price carried to the commercetools total before converting it. Cart-level discounts stay in the commercetools total;
   * Stripe applies them as a coupon on the invoice, within ADR-026's tolerance. For every other currency nothing rounds
   * and this is exactly `toStripeAmount(cart.totalPrice)`.
   *
   * A percentage coupon (SB3-307, R-231) also discounts that rounding: Stripe takes the percentage of the subtotal it
   * bills (the rounded Prices), once and half-up (measured in test mode 2026-12-14: 850 x 3 at 50% → 1275, 997 at 50%
   * → 498, 33.33% of 1152 → 768). With `percentOffPermyriad` (the cart's one invoice-wide relative code, read from
   * commercetools, never from the invoice) the total is that subtotal minus its rounded percentage, and never less
   * than the commercetools total converted: the guard is not loosened by it.
   */
  public stripeInvoiceTotalFor(cart: Cart, percentOffPermyriad?: number): number {
    const { centAmount, currencyCode } = cart.totalPrice;
    if (!stripeAmountMayRound(currencyCode)) return toStripeAmount(centAmount, currencyCode);

    if (percentOffPermyriad !== undefined) {
      const subtotal = sumPerBilledPrice(cart, (amount) => toStripeAmount(amount, currencyCode));
      const discount = Math.floor((subtotal * percentOffPermyriad + 5000) / 10000);
      return Math.max(subtotal - discount, toStripeAmount(centAmount, currencyCode));
    }

    // The commercetools minor units a Price gained when rounded up to the Stripe unit.
    const roundingOf = (amount: number) =>
      fromStripeAmount(toStripeAmount(amount, currencyCode), currencyCode) - amount;
    const rounding = sumPerBilledPrice(cart, roundingOf);

    return toStripeAmount(centAmount + rounding, currencyCode);
  }

  public getSubscriptionPaymentAmount(cart: Cart): ExtendedPaymentAmount {
    const product = this.findSubscriptionLineItem(cart);
    const { currencyCode, fractionDigits } = product.price.value;

    // Prefer the product sale price (price.discounted) so the recurring Stripe Price reflects the
    // real amount charged. Without a discount this equals price.value (unchanged behavior).
    const centAmount = product.price.discounted?.value.centAmount ?? product.price.value.centAmount;
    const totalCentAmount = centAmount * product.quantity;

    return { centAmount, totalCentAmount, currencyCode, fractionDigits };
  }

  async getCustomerSubscriptions(customerId: string, storeKey?: string): Promise<Stripe.Subscription[]> {
    const found = await this.listCustomerSubscriptions(customerId, storeKey);
    return found.flatMap((account) => account.subscriptions);
  }

  /** The customer's subscriptions by account, with the line listing them has always logged. */
  private async listCustomerSubscriptions(
    customerId: string,
    storeKey: string | undefined,
  ): Promise<{ target: StripeTarget; subscriptions: Stripe.Subscription[] }[]> {
    const found = await this.findCustomerSubscriptions(customerId, storeKey);
    const count = found.reduce((total, account) => total + account.subscriptions.length, 0);
    log.info(`Retrieved ${count} subscriptions for customer ${customerId}`);
    return found;
  }

  /**
   * Each account the customer's subscriptions may live in, with its subscriptions (ADR-029): the storeKey's account
   * first, as a hint only, then every configured account of the customer map, then the default account with the
   * single stripeCustomerId field. Every customer id — from the map or the single field — is checked in its account
   * to belong to this commercetools customer before its subscriptions are trusted (the shopper can write both, SB3-250);
   * one that does not is skipped with a warning and the account contributes nothing. With multi-account mode off,
   * only the default account.
   */
  private async findCustomerSubscriptions(
    customerId: string,
    storeKey: string | undefined,
  ): Promise<{ target: StripeTarget; subscriptions: Stripe.Subscription[] }[]> {
    const customer = await getCustomerById(customerId);
    const candidates = await resolveCustomerAccounts({
      storeKey,
      defaultCustomerId: customer?.custom?.fields?.[stripeCustomerIdFieldName],
      customerIdsByAccount: customer?.custom?.fields?.[stripeCustomerIdsByAccountFieldName],
    });
    if (!candidates.length) {
      log.warn(`No Stripe customer ID found for customer ${customerId}`);
      throw new Error(`No Stripe customer ID found for customer ${customerId}`);
    }

    const found: { target: StripeTarget; subscriptions: Stripe.Subscription[] }[] = [];
    for (const { target, customerId: stripeCustomerId } of candidates) {
      // SB3-250 (closes FU-SB3-208-1): every candidate is checked, the default account's single field included — the
      // field is writable by the shopper, so an id read from it proves nothing until Stripe says it is this customer.
      if (!(await this.savedCustomerIsThisCustomer(stripeCustomerId, customerId, target))) {
        log.warn(
          target.account
            ? '[STRIPE_CUSTOMER_MAP_INVALID] A customer map entry is not this customer in its account. Skipped.'
            : '[STRIPE_CUSTOMER_MAP_INVALID] The saved Stripe customer of the default account is not this customer. Skipped.',
          { ctCustomerId: customerId, account: target.account ?? null },
        );
        continue;
      }
      try {
        const list = await stripeClientFor(target).subscriptions.list(
          { customer: stripeCustomerId, expand: ['data.latest_invoice', 'data.default_payment_method'] },
          ...requestOptionsArgs(target),
        );
        found.push({ target, subscriptions: list.data });
      } catch (error) {
        throw this.subscriptionReadFailed(customerId, target, error);
      }
    }
    return found;
  }

  /**
   * Whether a saved customer id (from the map or the default account's single field) is this commercetools customer in
   * its account, decided by the customer service's one ownership predicate (`stripeCustomerOwnership`, ADR-008
   * addendum Decision 1; the same one the purchase and order-time checks use): true only when it answers `valid`.
   * `gone` (resource_missing, 404, deleted) and `not-this-customer` (ct_customer_id absent or another customer) are
   * false. Any other failure answers nothing: it fails the walk as a list failure does, instead of silently dropping
   * the account.
   */
  private async savedCustomerIsThisCustomer(
    stripeCustomerId: string,
    ctCustomerId: string,
    target: StripeTarget,
  ): Promise<boolean> {
    try {
      return (await this.customerService.stripeCustomerOwnership(stripeCustomerId, ctCustomerId, target)) === 'valid';
    } catch (error) {
      throw this.subscriptionReadFailed(ctCustomerId, target, error);
    }
  }

  /**
   * The walk's failure. On the default account, the log line and message as before. On any other account the message
   * carries no Stripe text, which can name that account; the account and the redacted error go to the log only.
   */
  private subscriptionReadFailed(customerId: string, target: StripeTarget, error: unknown): Error {
    if (!target.account) {
      log.error(`Failed to retrieve subscriptions for customer ${customerId}`, {
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      return new Error(`Failed to retrieve subscriptions for customer ${customerId}: ${error}`);
    }
    log.error(`Failed to retrieve subscriptions for customer ${customerId}`, {
      account: target.account,
      error: redactError(error),
    });
    return new Error(`Failed to retrieve subscriptions for customer ${customerId}`);
  }

  async cancelSubscription({
    customerId,
    subscriptionId,
    storeKey,
  }: {
    customerId: string;
    subscriptionId: string;
    storeKey?: string;
  }): Promise<SubscriptionModifyResponseSchemaDTO> {
    const target = await this.validateCustomerSubscription(customerId, subscriptionId, storeKey);

    try {
      const canceledSubscription = await stripeClientFor(target).subscriptions.cancel(
        subscriptionId,
        {
          invoice_now: false,
          prorate: true,
        },
        requestOptionsFor(target, {
          idempotencyKey: idempotencyKey('subscription-cancel', [subscriptionId], target.account),
        }),
      );

      log.info(`Successfully canceled subscription ${subscriptionId} for customer ${customerId}`);

      //TODO cancel the subscription in commercetools. Get the cart associated with this subscription (if available from metadata)
      /*const cartId = canceledSubscription.metadata?.cartId;
      let merchantReturnUrl = getConfig().merchantReturnUrl;*/

      return {
        id: canceledSubscription.id,
        status: canceledSubscription.status,
        outcome: SubscriptionOutcome.CANCELED,
        message: `Subscription ${subscriptionId} has been successfully canceled.`,
      };
    } catch (error) {
      throw this.subscriptionChangeFailed(`Failed to cancel subscription ${subscriptionId}`, target, error);
    }
  }

  /**
   * A failed change to a subscription the walk found. On the default account, the log line and the error as before.
   * On any other account the error carries no Stripe text, which can name that account: the message is generic, and
   * the account and the redacted error go to the log only.
   */
  private subscriptionChangeFailed(
    message: string,
    target: StripeTarget,
    error: unknown,
    detail: Record<string, unknown> = {},
  ): Error {
    if (!target.account) {
      log.error(message, { errorMessage: error instanceof Error ? error.message : String(error), ...detail });
      return wrapStripeError(error);
    }
    log.error(message, { account: target.account, error: redactError(error), ...detail });
    return new Error(message);
  }

  async updateSubscription({
    customerId,
    subscriptionId,
    newSubscriptionVariantId,
    newSubscriptionPriceId,
    newSubscriptionVariantPosition,
    storeKey,
  }: {
    customerId: string;
    subscriptionId: string;
    newSubscriptionVariantId: string;
    newSubscriptionPriceId: string;
    newSubscriptionVariantPosition: number;
    storeKey?: string;
  }): Promise<Stripe.Subscription> {
    const target = await this.validateCustomerSubscription(customerId, subscriptionId, storeKey);

    try {
      // Get the current subscription from Stripe to ensure it exists
      const currentSubscription = await stripeClientFor(target).subscriptions.retrieve(
        subscriptionId,
        ...requestOptionsArgs(target),
      );

      if (!currentSubscription.items?.data?.length) {
        throw new Error(`Subscription ${subscriptionId} has no items to update`);
      }

      const subscriptionItem = currentSubscription.items.data[0];
      const currentPrice = subscriptionItem.price;

      // Get the product by ID
      const newVariantProduct = await getProductById(newSubscriptionVariantId);
      if (!newVariantProduct) {
        throw new Error(`Product with ID ${newSubscriptionVariantId} not found in commercetools`);
      }

      // Get the variant by position (1 = master variant, other = variants array)
      const newVariant = this.getVariantByPosition(
        newVariantProduct,
        newSubscriptionVariantPosition,
        newSubscriptionVariantId,
      );

      // Check for subscription attributes on the selected variant
      if (!newVariant.attributes) {
        throw new Error(
          `No subscription attributes found on variant ${newSubscriptionVariantPosition} in product ${newSubscriptionVariantId}`,
        );
      }

      // Get the specific commercetools price by ID from the product
      const ctPrice = getPriceFromProduct(newVariantProduct, newSubscriptionPriceId);
      if (!ctPrice) {
        throw new Error(`No price found with ID ${newSubscriptionPriceId} in product ${newSubscriptionVariantId}`);
      }
      log.debug(`Retrieved price: ${ctPrice.centAmount} ${ctPrice.currencyCode}`);
      // Create a proper cart with the actual product variant and price
      const cart = await createCartWithProduct(
        newVariantProduct,
        newVariant,
        ctPrice,
        newSubscriptionPriceId,
        subscriptionId,
        subscriptionItem.quantity || 1,
      );
      log.debug(`Cart created: ${cart.id} with ${cart.lineItems.length} line items`);
      // Use the existing method to get or create the Stripe price
      const stripePriceId = await this.getCreateSubscriptionPriceId(cart, ctPrice, target);
      log.debug(`Stripe price ID: ${stripePriceId}`);
      // Update the subscription with the Stripe price ID and new configuration
      const subscriptionParams = getSubscriptionUpdateAttributes(newVariant.attributes);
      const updateParams: Stripe.SubscriptionUpdateParams = {
        items: [
          {
            id: subscriptionItem.id,
            price: stripePriceId, // Use the Stripe price ID we found/created
            quantity: subscriptionItem.quantity || 1, // Use current subscription quantity
          },
        ],
        // Apply the new subscription configuration from the selected variant attributes
        ...subscriptionParams,
      };
      // The price it moves from separates this change from its reversal within Stripe's 24-hour window.
      const updatedSubscription = await stripeClientFor(target).subscriptions.update(
        subscriptionId,
        updateParams,
        requestOptionsFor(target, {
          idempotencyKey: idempotencyKey(
            'subscription-update',
            [subscriptionId, currentPrice.id, paramsDigest(updateParams)],
            target.account,
          ),
        }),
      );

      log.info(`Successfully updated subscription ${subscriptionId} for customer ${customerId}`, {
        updatedSubscriptionId: updatedSubscription.id,
        oldPriceId: currentPrice.id,
        newPriceId: newSubscriptionPriceId,
        oldAmount: currentPrice.unit_amount,
        newAmount: 'Using provided price ID',
        newConfiguration: {
          ...subscriptionParams,
          productId: newSubscriptionVariantId,
          variantPosition: newSubscriptionVariantPosition,
          variantType: newSubscriptionVariantPosition === 1 ? 'masterVariant' : 'variant',
          quantity: subscriptionItem.quantity || 1,
        },
      });

      return updatedSubscription;
    } catch (error) {
      throw this.subscriptionChangeFailed(`Failed to update subscription ${subscriptionId}`, target, error, {
        customerId,
        newVariantId: newSubscriptionVariantId,
        newPriceId: newSubscriptionPriceId,
        variantPosition: newSubscriptionVariantPosition,
      });
    }
  }

  /**
   * Retrieves a product variant by its position (1 for master variant, other values for variants array).
   * @param product - The commercetools product containing the variants
   * @param variantPosition - The position of the variant (1 = master variant)
   * @param productId - The product ID for error messages
   * @returns The product variant at the specified position
   * @throws Error if no variant is found at the specified position
   */
  private getVariantByPosition(product: Product, variantPosition: number, productId: string): ProductVariant {
    let variant;
    if (variantPosition === 1) {
      variant = product.masterData?.current?.masterVariant;
      log.warn(`Using master variant: ${variant?.id || 'Not found'}, sku: ${variant?.sku || 'Unknown'}`);
    } else {
      variant = product.masterData?.current?.variants?.find((v) => v.id === variantPosition);
      log.warn(`Found variant: ${variant?.id || 'Not found'}, sku: ${variant?.sku || 'Unknown'}`);
    }
    log.warn(`newVariant: ${JSON.stringify(variant, null, 2)}`);

    if (!variant) {
      throw new Error(`No variant found with ID ${variantPosition} in product ${productId}`);
    }

    return variant;
  }

  async patchSubscription({
    customerId,
    subscriptionId,
    params,
    options,
    storeKey,
  }: {
    customerId: string;
    subscriptionId: string;
    params?: Stripe.SubscriptionUpdateParams;
    options?: Stripe.RequestOptions;
    storeKey?: string;
  }): Promise<Stripe.Subscription> {
    const target = await this.validateCustomerSubscription(customerId, subscriptionId, storeKey);
    // A key the caller sends is its own identity for the request and is used as sent. Without one, the key is random,
    // as before ADR-030: a key derived from the parameters, or from the subscription's state, is the same for
    // pause -> resume -> pause within Stripe's 24-hour window (the state before each pause is the same), so Stripe
    // would replay the first pause's response and leave the subscription resumed. Only the caller can tell a retry
    // from a repeated change; a caller that needs retries deduplicated sends its own key (ADR-030, residual b).
    const requestKey = options?.idempotencyKey || crypto.randomUUID();

    try {
      // Never forward the caller-supplied `options` object into the SDK request options: on
      // stripe-node <22 a caller-controlled `host` redirects this secret-bearing request to an
      // untrusted host. Only the idempotency key is passed through: the caller's, or a random one
      // (requestKey above).
      const updatedSubscription = await stripeClientFor(target).subscriptions.update(
        subscriptionId,
        params,
        requestOptionsFor(target, { idempotencyKey: requestKey }),
      );
      log.info(
        `Successfully updated subscription ${subscriptionId} for customer ${customerId}`,
        {
          updatedSubscriptionId: updatedSubscription.id,
          changes: JSON.stringify(params),
        },
        { idempotencyKey: requestKey },
      );

      return updatedSubscription;
    } catch (error) {
      throw this.subscriptionChangeFailed(`Failed to update subscription ${subscriptionId}`, target, error);
    }
  }

  public async updateSubscriptionMetadata({
    subscriptionId,
    cart,
    ctPaymentId,
    customerId,
    target = DEFAULT_TARGET,
  }: UpdateSubscriptionMetadataProps): Promise<void> {
    if (!subscriptionId) {
      log.warn('No subscription ID provided for metadata update. Skipping update.');
      return;
    }

    try {
      const metadata: Record<string, string> = {};

      if (cart) {
        metadata[METADATA_CART_ID_FIELD] = cart.id;
        metadata[METADATA_PROJECT_KEY_FIELD] = getConfig().projectKey;
        if (cart.customerId) {
          metadata[METADATA_CUSTOMER_ID_FIELD] = cart.customerId;
        }
      }

      if (ctPaymentId) {
        metadata[METADATA_PAYMENT_ID_FIELD] = ctPaymentId;
      }

      if (customerId) {
        metadata[METADATA_CUSTOMER_ID_FIELD] = customerId;
      }

      if (Object.keys(metadata).length === 0) {
        log.warn('No metadata fields to update. Skipping subscription metadata update.');
        return;
      }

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

      log.info(`Subscription metadata updated successfully for subscription ${subscriptionId}`, {
        subscriptionId,
        metadataFields: Object.keys(metadata),
        metadataValues: metadata,
      });
    } catch (error) {
      log.error(`Failed to update subscription metadata for subscription ${subscriptionId}`, {
        errorMessage: error instanceof Error ? error.message : String(error),
        subscriptionId,
        ctPaymentId,
        customerId,
        cartId: cart?.id,
      });
      throw wrapStripeError(error);
    }
  }

  /** Whether the subscription belongs to the customer; the account it was found in, which every later call uses. */
  async validateCustomerSubscription(
    customerId: string,
    subscriptionId: string,
    storeKey?: string,
  ): Promise<StripeTarget> {
    const found = await this.listCustomerSubscriptions(customerId, storeKey);
    const owner = found.find((account) => account.subscriptions.some((sub) => sub.id === subscriptionId));
    const subscription = owner?.subscriptions.find((sub) => sub.id === subscriptionId);

    if (!owner || !subscription) {
      throw new Error(`Subscription ${subscriptionId} does not belong to customer ${customerId}`);
    }
    log.info(`Subscription ${subscriptionId} is valid for customer ${customerId}`, {
      subscriptionStatus: subscription.status,
    });
    return owner.target;
  }

  public async processSubscriptionEventPaid(event: Stripe.Event, target: StripeTarget = DEFAULT_TARGET): Promise<void> {
    log.info('Processing subscription processSubscriptionEventPaid notification', {
      event: JSON.stringify(event.id),
    });

    try {
      const dataInvoiceId = (event.data.object as Stripe.Invoice).id;
      if (!dataInvoiceId) {
        log.error('Cannot process event: Missing invoice ID in event data.');
        return;
      }

      const invoiceExpanded = await this.paymentCreationService.getStripeInvoiceExpanded(dataInvoiceId, target);

      const subscription = invoiceExpanded.parent?.subscription_details?.subscription as Stripe.Subscription;
      const paymentId = await this.resolvePaymentIdFromSubscription(subscription, dataInvoiceId);
      if (!paymentId) {
        log.error(
          `Cannot process invoice with ID: ${invoiceExpanded.id}. Missing payment ID in subscription metadata.`,
        );
        return;
      }

      const invoicePayment = await this.invoicePaymentForEvent(event, target, subscription, paymentId, invoiceExpanded);
      if (!invoicePayment) {
        return;
      }
      const { payment, isPaymentFailed } = invoicePayment;
      const isPaymentChargePending = this.ctPaymentService.hasTransactionInState({
        payment,
        transactionType: PaymentTransactions.CHARGE,
        states: [PaymentStatus.PENDING],
      });
      const isFirstSubscriptionCycle = invoiceExpanded.billing_reason === 'subscription_create';
      // SB3-250 (AC-3): every paid cycle — first or renewal, whatever its payment state (a retry that pays a failed
      // attempt, a pending charge, a cart already Ordered by invoice.payment_failed) — is checked before anything is
      // written, and held on a mismatch.
      const paidByOwner = isFirstSubscriptionCycle
        ? await this.firstCyclePaidByOwner({ subscription, invoice: invoiceExpanded, paymentId, payment, target })
        : await this.renewalPaidByOwner({ subscription, invoice: invoiceExpanded, paymentId: payment.id, target });
      if (!paidByOwner) {
        return;
      }
      const updateData = this.subscriptionEventConverter.convert(
        event,
        invoiceExpanded,
        isPaymentChargePending,
        payment,
      );
      const shouldContinue = await this.handleOrderProcessingForPaidEvent(
        subscription,
        invoiceExpanded,
        payment,
        updateData,
        isPaymentChargePending,
        isPaymentFailed,
        isFirstSubscriptionCycle,
        target,
      );
      if (!shouldContinue) {
        return;
      }
      for (const tx of updateData.transactions) {
        const updatedPayment = await this.ctPaymentService.updatePayment({
          ...updateData,
          transaction: tx,
        });

        log.info('Subscription payment updated after processing the notification', {
          paymentId: updatedPayment.id,
          version: updatedPayment.version,
          pspReference: updateData.pspReference,
          paymentMethod: updateData.paymentMethod,
          transaction: JSON.stringify(tx),
        });
      }

      if (isPaymentChargePending || isPaymentFailed || isFirstSubscriptionCycle) {
        await this.createSubscriptionOrderFromCart({
          paymentId: payment.id,
          charge: invoiceExpanded.charge as Stripe.Charge,
          paymentIntentId: updateData.pspReference,
          invoice: invoiceExpanded,
          subscription,
          paymentState: OrderPaymentState.PAID,
          target,
          ownershipChecked: true,
        });
      }
    } catch (e) {
      const errorMessage = e instanceof Error ? e.message : JSON.stringify(e);
      log.error(`Error processing Subscription processSubscriptionEventPaid notification: ${errorMessage}`);
      if (e instanceof SubscriptionHoldFailedError || RETRYABLE_CT_ERROR.test(errorMessage)) {
        // transient CT-write failure, or ADR-027: the hold on a blocked first cycle failed transiently
        // (its Stripe pause, or the CT flag after it) — let Stripe redeliver instead of a silent 200.
        throw e;
      }
      return;
    }
  }

  /**
   * The originating payment of a subscription event, read for the account check (ADR-029): undefined, after its line,
   * when it does not exist, or when the event is about a subscription of another Stripe account. A subscription
   * belongs to the account recorded on the payment it came from. With multi-account mode off, the payment as read.
   */
  private async subscriptionPaymentForEvent(
    event: Stripe.Event,
    target: StripeTarget,
    subscription: Stripe.Subscription | undefined,
    paymentId: string,
    invoiceId: string | undefined,
  ): Promise<Payment | undefined> {
    const payment = await this.ctPaymentService.getPayment({ id: paymentId });
    if (!payment) {
      log.error(`Cannot process invoice with ID: ${invoiceId}. Missing Payment can be trial days.`);
      return undefined;
    }
    const storeKey = subscription?.metadata?.[METADATA_STORE_KEY_FIELD] ?? null;
    return eventMayWriteToPayment(event, target, payment, { paymentId, storeKey }) ? payment : undefined;
  }

  /**
   * The Payment an invoice event writes to, checked (ADR-029): the subscription's originating Payment, or, when
   * commercetools has a Payment for the invoice's PaymentIntent (a failed attempt's), that one, which passes the same
   * account check before anything is written to it. Undefined, after its line, when the originating Payment does not
   * exist or either Payment is of another account.
   */
  private async invoicePaymentForEvent(
    event: Stripe.Event,
    target: StripeTarget,
    subscription: Stripe.Subscription | undefined,
    paymentId: string,
    invoiceExpanded: StripeInvoiceExpanded,
  ): Promise<{ payment: Payment; isPaymentFailed: boolean } | undefined> {
    const payment = await this.subscriptionPaymentForEvent(event, target, subscription, paymentId, invoiceExpanded.id);
    if (!payment) return undefined;
    const resolved = await this.resolveFailedPayment(invoiceExpanded, payment);
    if (!resolved.isPaymentFailed) return resolved;
    const storeKey = subscription?.metadata?.[METADATA_STORE_KEY_FIELD] ?? null;
    const trace = { paymentId: resolved.payment.id, storeKey };
    return eventMayWriteToPayment(event, target, resolved.payment, trace) ? resolved : undefined;
  }

  /**
   * Handles order processing for paid subscription events.
   * Runs only when the payment is not pending and not failed; then determines whether to create
   * a new order or add payment to existing order based on configuration.
   * @param subscription - The Stripe subscription
   * @param invoiceExpanded - The expanded Stripe invoice
   * @param payment - The commercetools payment
   * @param updateData - The payment update data (mutated if new order is created)
   * @param isPaymentChargePending - Whether payment charge is pending
   * @param isPaymentFailed - Whether payment has failed
   * @param isFirstSubscriptionCycle - Whether the invoice belongs to the first billing cycle (`billing_reason: subscription_create`)
   * @returns True if processing should continue, false if caller should return early
   */
  private async handleOrderProcessingForPaidEvent(
    subscription: Stripe.Subscription,
    invoiceExpanded: StripeInvoiceExpanded,
    payment: Payment,
    updateData: StripeEventUpdatePayment,
    isPaymentChargePending: boolean,
    isPaymentFailed: boolean,
    isFirstSubscriptionCycle: boolean,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<boolean> {
    if (!isPaymentChargePending && !isPaymentFailed) {
      if (isFirstSubscriptionCycle) {
        // First cycle: no previous order exists to clone or attach to — the caller
        // creates the order from the frozen cart via createSubscriptionOrderFromCart.
        log.info(`First subscription cycle for payment ${updateData.id}, order will be created from the frozen cart`, {
          invoiceId: invoiceExpanded.id,
        });
        return true;
      }
      const config = getConfig();
      const shouldCreateNewOrder = config.subscriptionPaymentHandling === 'createOrder';
      if (shouldCreateNewOrder && !this.resolveRenewalLine(subscription, invoiceExpanded)) {
        // SB3-292 (ADR-032): a renewal order is minted only for an invoice that billed a period of the product. A
        // mid-cycle change (upgrade, quantity change, downgrade credit) bills prorations only: its payment lands on
        // the subscription's existing order, and a $0 or credit invoice records nothing.
        return this.handleNoPeriodPaidInvoice(subscription, invoiceExpanded, payment, updateData, target);
      }
      if (shouldCreateNewOrder) {
        log.info(
          `Creating new order for subscription payment ${updateData.id} (config: ${config.subscriptionPaymentHandling})`,
        );
        updateData.id = await this.handleSubscriptionPaymentCreateNewOrder(
          subscription,
          invoiceExpanded,
          updateData,
          OrderPaymentState.PAID,
          target,
        );
        log.info(`New order created successfully for subscription payment ${updateData.id}`);
      } else {
        log.info(
          `Adding payment to existing order for subscription payment ${updateData.id} (config: ${config.subscriptionPaymentHandling})`,
        );
        const success = await this.handlePaidSubscriptionPaymentWithCart(
          invoiceExpanded,
          subscription,
          payment,
          updateData,
          target,
        );
        if (!success) {
          return false;
        }
      }
    }
    return true;
  }

  /**
   * A paid invoice that billed no period of the subscription's product — only proration lines, from a mid-cycle
   * upgrade, downgrade or quantity change (SB3-292, ADR-032). It mints no renewal order: when it collected money, the
   * payment is recorded on the subscription's existing order, as the addPaymentToOrder mode does for every cycle;
   * when it collected nothing (a $0 or credit invoice) it is only logged, and nothing is written.
   * @returns True when a payment was recorded and the caller should write its transactions, false otherwise
   */
  private async handleNoPeriodPaidInvoice(
    subscription: Stripe.Subscription,
    invoiceExpanded: StripeInvoiceExpanded,
    payment: Payment,
    updateData: StripeEventUpdatePayment,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<boolean> {
    if (!(invoiceExpanded.amount_paid > 0)) {
      log.info(
        'Paid invoice billed no period of the subscription product and collected nothing; no order or payment.',
        {
          invoiceId: invoiceExpanded.id,
          stripeSubscriptionId: subscription.id,
          billingReason: invoiceExpanded.billing_reason,
          total: invoiceExpanded.total,
        },
      );
      return false;
    }
    log.info(
      'Paid invoice billed no period of the subscription product; recording its payment on the existing order.',
      {
        invoiceId: invoiceExpanded.id,
        stripeSubscriptionId: subscription.id,
        billingReason: invoiceExpanded.billing_reason,
        amountPaid: invoiceExpanded.amount_paid,
      },
    );
    return this.handlePaidSubscriptionPaymentWithCart(invoiceExpanded, subscription, payment, updateData, target);
  }

  /**
   * Seals the cart total onto the Stripe Subscription at creation time.
   *
   * This is the anchor the first-cycle guard compares against. It has to live on a Stripe-owned
   * object: the whole point is that the cart is mutable by the shopper between pricing
   * and `invoice.paid`, so the cart cannot be its own witness. Once written, only the connector's
   * own API key can change it.
   *
   * Stored as the NET `totalPrice`, matching what the invoice is assembled from (see the comparison
   * base note in `createSubscriptionOrderFromCart`), and alongside its currency so a currency change
   * cannot pass as an equal amount.
   */
  private sealCartTotal(cart: Cart, metadata: Record<string, string>): Record<string, string> {
    return {
      ...metadata,
      [METADATA_CART_TOTAL_AMOUNT]: String(cart.totalPrice.centAmount),
      [METADATA_CART_TOTAL_CURRENCY]: cart.totalPrice.currencyCode,
    };
  }

  /**
   * True when the cart the order would be minted from is no longer the cart the subscription was
   * priced from. Compares against the total sealed into the subscription's metadata at creation.
   *
   * This asks a strictly narrower question than the amount check, with no Stripe arithmetic in it: "is
   * this the same cart". The amount check asks "does what Stripe collected equal the cart total"; under
   * ADR-026 it now runs on discounted invoices too, and only a single total-price coupon can reach it, so
   * its translation is exact within the per-line rounding tolerance. This drift check complements it for
   * the shapes the amount guard still exempts (a trial or zero first invoice on an enlarged cart): a
   * translation gap cannot make it false, and enlarging the cart cannot make it true.
   *
   * Returns false when the seal is absent — subscriptions created before this shipped keep exactly
   * their previous behaviour rather than being blocked wholesale on their first renewal.
   */
  private cartDriftedFromPricedTotal(
    cart: Cart,
    subscription: Stripe.Subscription | undefined,
  ): { drifted: boolean; pricedAmount?: number; pricedCurrency?: string } {
    const sealedAmount = subscription?.metadata?.[METADATA_CART_TOTAL_AMOUNT];
    const sealedCurrency = subscription?.metadata?.[METADATA_CART_TOTAL_CURRENCY];
    if (sealedAmount === undefined || sealedCurrency === undefined) {
      return { drifted: false };
    }

    const pricedAmount = Number(sealedAmount);
    if (!Number.isInteger(pricedAmount)) {
      // A malformed seal is not evidence of an attack; fall back rather than block a real order.
      log.warn('Subscription carries a non-numeric sealed cart total — drift check skipped.', {
        stripeSubscriptionId: subscription?.id,
        sealedAmount,
      });
      return { drifted: false };
    }

    const drifted =
      cart.totalPrice.centAmount !== pricedAmount ||
      cart.totalPrice.currencyCode.toLowerCase() !== sealedCurrency.toLowerCase();

    return { drifted, pricedAmount, pricedCurrency: sealedCurrency };
  }

  /**
   * True only for the exact configuration in which the first subscription invoice MUST equal the cart
   * total, so a divergence is provably an amount shortfall rather than a supported billing shape. Every
   * condition is read from Stripe-owned data (the invoice and the subscription), never from the cart,
   * because the cart is precisely what an untrusted caller mutates.
   *
   * Outside this configuration a first invoice legitimately differs from the cart total, so the caller
   * logs and still creates the order rather than rejecting honest business:
   *   - trial / free anchor days → first invoice is zero or amount_due-based, not the cart total
   *   - `send_invoice` → the invoice is paid out of band, later, against a cart that has moved on
   *   - recurring cycles (`billing_reason !== 'subscription_create'`) → priced from the subscription
   *     items, not from this cart at all
   *
   *   - a prorated first invoice (a billing anchor that is not free: `create_prorations` or `always_invoice`) → Stripe bills the part of the
   *     period up to the anchor, not the cart's full price (ADR-026 addendum, 2026-11-10)
   *
   * A discounted first invoice is NO LONGER exempt (ADR-026). The subscription rule refuses every discount
   * the invoice-wide coupon cannot reproduce before any Stripe object is created, so a discounted first
   * invoice must still total `cart.totalPrice` — within the 1-minor-unit rounding tolerance the comparison
   * applies. The old exemption existed only while an unverified coupon translation could reject a legitimate
   * order (a false-positive failure mode); the refusal plus the tolerance remove that risk, and dropping the
   * exemption closes the hole where adding any discount code switched the amount guard off.
   *
   * `total > 0` additionally excludes the zero-invoice shapes (free anchor days, zero trial invoice) without
   * needing `proration_behavior`, which Stripe does not persist on the Subscription. It reads the invoice
   * total, not `amount_paid`, so an invoice paid in part from the customer's credit balance is still checked.
   */
  private isFirstCycleAmountGuardApplicable(
    invoice: StripeInvoiceExpanded,
    subscription: Stripe.Subscription | undefined,
  ): boolean {
    // A missing/unexpanded subscription means the trial shape cannot be ruled out — log-only, since
    // this object comes from Stripe and is not something a shopper can suppress to escape the guard.
    if (!subscription) {
      return false;
    }

    const isFirstCycle = invoice.billing_reason === 'subscription_create';
    const isChargeAutomatically = invoice.collection_method === 'charge_automatically';
    const hasTrial = !!subscription.trial_end;
    const billsRealMoney = invoice.total > 0;

    return (
      isFirstCycle &&
      isChargeAutomatically &&
      !hasTrial &&
      billsRealMoney &&
      !this.isProratedFirstInvoice(invoice, subscription)
    );
  }

  /**
   * A first invoice Stripe prorated up to a billing anchor (ADR-026 addendum, 2026-11-10, A3). Both signals are
   * Stripe-owned — set by the product's anchor attributes, never by the shopper's cart — and either suffices:
   * a line Stripe marks as a proration (`parent.subscription_item_details.proration`), or an anchor that is not
   * the start date — whatever the proration behaviour, and as the subscription is when `invoice.paid` runs.
   * Measured in test mode: anchor +10 d with `create_prorations` (or `always_invoice`) bills 968 for a 3000 item and
   * marks its line `proration: true`. Exempting it from the amount comparison does not open a discount hole:
   * a code on a prorated anchor is refused before payment (assertCodeBillableOnSubscriptionTiming), and the
   * cart-drift guard still runs.
   */
  private isProratedFirstInvoice(invoice: StripeInvoiceExpanded, subscription: Stripe.Subscription): boolean {
    const hasProrationLine = (invoice.lines?.data ?? []).some(
      (line) => line.parent?.subscription_item_details?.proration === true,
    );
    const anchoredAwayFromStart =
      !!subscription.billing_cycle_anchor &&
      !!subscription.start_date &&
      subscription.billing_cycle_anchor !== subscription.start_date;
    return hasProrationLine || anchoredAwayFromStart;
  }

  /**
   * Shared method for subscription order creation that replaces duplicated tail blocks.
   * Checks cart state, warns on unfrozen carts, updates address, validates the amount actually
   * collected against the cart the order is minted from, and creates the order with a defensive
   * try/catch for concurrent-write conditions (e.g., invoice.paid vs charge.succeeded).
   * @param params.paymentId - The commercetools payment ID to look up the cart
   * @param params.charge - The Stripe charge for address update
   * @param params.paymentIntentId - The PSP reference for the order
   * @param params.invoice - The expanded Stripe invoice (amount actually collected + logging)
   * @param params.subscription - The Stripe subscription, when available (guard applicability)
   * @param params.paymentState - The payment state for the order
   * @returns True if order was created, false if skipped or failed gracefully
   */
  private async createSubscriptionOrderFromCart(params: {
    paymentId: string;
    charge: Stripe.Charge;
    paymentIntentId: string;
    invoice: StripeInvoiceExpanded;
    subscription?: Stripe.Subscription;
    paymentState?: OrderPaymentState;
    /** The account the event was verified for, where the subscription lives. Absent: the default target. */
    target?: StripeTarget;
    /** SB3-250: the caller already ran the ownership check for this cycle (invoice.paid does, before any write). */
    ownershipChecked?: boolean;
  }): Promise<boolean> {
    const {
      paymentId,
      charge,
      paymentIntentId,
      invoice,
      subscription,
      paymentState = OrderPaymentState.PAID,
      target = DEFAULT_TARGET,
      ownershipChecked = false,
    } = params;
    const invoiceId = invoice.id;

    const cart = await this.ctCartService.getCartByPaymentId({ paymentId });
    if (cart.cartState === 'Ordered') {
      log.info('Cart already ordered, skipping subscription order creation', {
        ctCartId: cart.id,
        invoiceId,
      });
      return false;
    }

    if (!isCartFrozen(cart)) {
      log.warn(
        'Processing subscription order for unfrozen cart — payment may not have originated from this connector.',
        {
          ctCartId: cart.id,
          paymentId,
          invoiceId,
        },
      );
    }

    const isPaidOrder = paymentState === OrderPaymentState.PAID;
    // SB3-250: customer-ownership guard, independent of the check at creation (stripeCustomerIdForPurchase). The
    // money was taken from the subscription's Stripe customer; the order goes to the cart's commercetools customer.
    // They must be the same person, which only Stripe can say: the customer's connector-owned ct_customer_id. A
    // subscription created before that check on a shopper-written id (or any other mismatch) is held like the other
    // blocked first cycles (ADR-027), never turned into an order for someone else's money.
    if (
      isPaidOrder &&
      !ownershipChecked &&
      !(await this.paidByOwner({
        ctCustomerId: cart.customerId,
        invoice,
        subscription,
        paymentId,
        cartId: cart.id,
        target,
      }))
    ) {
      await this.holdBlockedFirstCycle({
        invoice,
        subscription,
        paymentId,
        cartId: cart.id,
        reason: 'customer-mismatch',
        target,
      });
      return false;
    }

    // Cart-drift guard. Deliberately NOT subject to isFirstCycleAmountGuardApplicable's exemptions (trial,
    // send_invoice, recurring cycle, zero invoice): those exist because a first invoice may legitimately
    // differ from the cart TOTAL, which is a statement about arithmetic. Drift is a statement about identity
    // — whether this is still the cart that was priced — and no billing shape makes an enlarged cart
    // legitimate. It is defence in depth alongside the amount guard, which under ADR-026 now runs on
    // discounted invoices too, so a discount code no longer switches the amount check off (the hole the
    // chain reached). This guard still matters for the shapes the amount guard exempts (a trial or
    // zero first invoice on an enlarged cart).
    //
    // Evaluated on the cart as read at webhook time, BEFORE updateCartAddress, so an address-driven shipping
    // change is not read as drift. For a cart that ships, commercetools required a shipping address before a
    // shipping method, so the seal already had one; this compares the pre-address snapshot either way. The
    // post-address snapshot is what the amount check below validates.
    if (await this.holdIfCartDrifted({ isPaidOrder, cart, invoice, subscription, paymentId, target })) {
      return false;
    }

    log.info('Updating cart address after processing the notification', {
      ctCartId: cart.id,
      invoiceId,
    });

    // ADR-026 addendum (2026-11-10, A2): keep a complete shipping address the shopper entered at checkout, as the
    // one-time path does. Overwriting it with the card's billing address could move the shipping
    // rate and the cart total after payment, so the amount guard below would block an honest order; and the
    // goods would ship to the billing address. A cart with no complete address still gets the charge address.
    const updatedCart = await this.paymentService.updateCartAddress(charge, cart, { preserveExistingAddress: true });

    // Subscription amount guard. The equivalent control on the one-time path
    // (handlePaymentIntentSucceededFlow, Rule 5) can never run here by construction: the webhook
    // dispatcher deliberately drops subscription-invoice payment_intent.succeeded / charge.* events
    // because invoice.paid is the single source of truth for subscription money. So this path minted a
    // Paid order from whatever the cart contained at webhook time, with nothing comparing it to what
    // Stripe actually collected — while /shipping-methods/remove unfreezes the cart and never re-freezes.
    //
    // Validated against the POST-updateCartAddress cart because that is the snapshot the order is
    // minted from, and the address is shopper-controlled. Compared against `totalPrice`, NOT
    // `taxedPrice.totalGross`: the invoice is assembled from Stripe Prices built off the line items'
    // own price values plus the shipping price, and this connector sets neither `automatic_tax` nor a
    // Stripe Tax calculation on the subscription path, so the invoice carries no tax. Using
    // `totalGross` here would reject every legitimate order in a tax-on-top configuration. (That the
    // tax never reaches the subscription invoice at all is a separate, pre-existing defect —
    // which this guard neither masks nor worsens.)
    //
    // Only the configuration in which the two figures MUST be equal is blocked; everything else is
    // logged and proceeds. A block never creates the order: the Charge/Success is already persisted
    // upstream, so the outcome is a paid-without-order state surfaced for manual reconciliation —
    // the hub rule forbids auto-correction, so there is no auto-refund here. Collection is held (ADR-027)
    // so the subscription does not keep renewing with no order while a human resolves it.
    // Applies to PAID orders only: the FAILED path creates an order precisely to record that no money
    // was collected, so there is nothing to validate an amount against.
    const guardApplies = isPaidOrder && this.isFirstCycleAmountGuardApplicable(invoice, subscription);

    if (
      await this.holdIfAmountMismatch({
        isPaidOrder,
        guardApplies,
        invoice,
        updatedCart,
        subscription,
        paymentId,
        cartId: cart.id,
        target,
      })
    ) {
      return false;
    }

    try {
      await this.paymentService.createOrder({
        cart: updatedCart,
        paymentIntentId,
        paymentState,
        // Pin the version only where the guard actually validated this snapshot, so a cart that moved
        // after validation cannot still mint an order (commercetools returns 409 → the catch below
        // treats it as the race it is). Elsewhere keep the legacy re-read: pinning a version this
        // method never validated would only add 409s that silently drop legitimate paid orders.
        expectedVersion: guardApplies ? updatedCart.version : undefined,
        target,
      });
      return true;
    } catch (e: unknown) {
      const conflictMessage = this.getVersionConflictMessage(e);
      if (conflictMessage !== undefined) {
        log.info(
          'Subscription order creation skipped due to version conflict (likely race condition with another handler)',
          {
            ctCartId: updatedCart.id,
            invoiceId,
            errorMessage: conflictMessage,
          },
        );
        return false;
      }
      throw e;
    }
  }

  /**
   * The cart-drift guard of `createSubscriptionOrderFromCart`, for a paid order: when the cart drifted from the total it
   * was priced from, logs it, holds the cycle and answers true.
   */
  private async holdIfCartDrifted({
    isPaidOrder,
    cart,
    invoice,
    subscription,
    paymentId,
    target,
  }: {
    isPaidOrder: boolean;
    cart: Cart;
    invoice: StripeInvoiceExpanded;
    subscription: Stripe.Subscription | undefined;
    paymentId: string;
    target: StripeTarget;
  }): Promise<boolean> {
    const invoiceId = invoice.id;
    const drift = isPaidOrder ? this.cartDriftedFromPricedTotal(cart, subscription) : { drifted: false };
    if (!drift.drifted) {
      return false;
    }
    log.error(
      'invoice.paid: the cart no longer matches the total the subscription was priced from — order NOT created (cart drift guard).',
      {
        ctCartId: cart.id,
        paymentId,
        invoiceId,
        pricedCartTotal: drift.pricedAmount,
        pricedCurrency: drift.pricedCurrency,
        currentCartTotal: cart.totalPrice.centAmount,
        currentCurrency: cart.totalPrice.currencyCode,
        stripeAmountPaid: invoice.amount_paid,
        billingReason: invoice.billing_reason,
        hasInvoiceDiscount: (invoice.discounts?.length ?? 0) > 0,
      },
    );
    await this.holdBlockedFirstCycle({
      invoice,
      subscription,
      paymentId,
      cartId: cart.id,
      reason: 'cart-drift',
      target,
    });
    return true;
  }

  /**
   * The first-cycle amount guard of `createSubscriptionOrderFromCart`, for a paid order: when the amount collected does
   * not match the cart it must match, holds the cycle and answers true.
   */
  private async holdIfAmountMismatch({
    isPaidOrder,
    guardApplies,
    invoice,
    updatedCart,
    subscription,
    paymentId,
    cartId,
    target,
  }: {
    isPaidOrder: boolean;
    guardApplies: boolean;
    invoice: StripeInvoiceExpanded;
    updatedCart: Cart;
    subscription: Stripe.Subscription | undefined;
    paymentId: string;
    cartId: string;
    target: StripeTarget;
  }): Promise<boolean> {
    const percentOffPermyriad =
      isPaidOrder && guardApplies ? await this.invoicePercentOffPermyriad(updatedCart) : undefined;
    if (
      isPaidOrder &&
      this.shouldBlockOnAmountMismatch({ invoice, updatedCart, paymentId, guardApplies, percentOffPermyriad })
    ) {
      await this.holdBlockedFirstCycle({
        invoice,
        subscription,
        paymentId,
        cartId,
        reason: 'amount-mismatch',
        target,
      });
      return true;
    }
    return false;
  }

  /**
   * SB3-250: whether the Stripe customer that paid is `ctCustomerId` — the commercetools customer the order would go
   * to (the cart's on a first cycle, the subscription's `ct_customer_id` on a renewal). The subscription's customer
   * (the invoice's when the subscription is not at hand, and both must agree when both are) is checked with the
   * customer service's one ownership predicate (`stripeCustomerOwnership`, payment-ownership-binding Rule 3): only
   * `valid` is true; `gone` (missing or deleted) and `not-this-customer` are false, after their log line. Any other
   * failure is not an answer about the customer (a transient error, a revoked or restricted key, a permission error),
   * so it raises `SubscriptionHoldFailedError` and the webhook is redelivered, instead of holding an honest cycle on a
   * configuration or network problem (KI-002/KI-003, ADR-015).
   */
  private async paidByOwner(params: {
    ctCustomerId: string | undefined;
    invoice: StripeInvoiceExpanded;
    subscription?: Stripe.Subscription;
    paymentId: string;
    cartId?: string;
    target: StripeTarget;
  }): Promise<boolean> {
    const { ctCustomerId, invoice, subscription, paymentId, cartId, target } = params;
    const idOf = (c: string | { id: string } | null | undefined) => (typeof c === 'string' ? c : c?.id);
    const subscriptionCustomerId = idOf(subscription?.customer);
    const invoiceCustomerId = idOf(invoice.customer);
    const stripeCustomerId = subscriptionCustomerId ?? invoiceCustomerId;
    const detail = {
      ctCartId: cartId ?? null,
      ctCustomerId: ctCustomerId ?? null,
      paymentId,
      invoiceId: invoice.id,
      billingReason: invoice.billing_reason ?? null,
      stripeSubscriptionId: subscription?.id ?? null,
      stripeCustomerId: stripeCustomerId ?? null,
    };
    const refuse = (why: string) => {
      log.error(
        `[STRIPE_SUBSCRIPTION_CUSTOMER_NOT_CART_OWNER] invoice.paid: the Stripe customer that paid is not the order's customer (${why}) — order NOT created.`,
        detail,
      );
      return false;
    };

    if (!ctCustomerId) return refuse('the order has no commercetools customer');
    if (!stripeCustomerId) return refuse('the invoice names no Stripe customer');
    if (subscriptionCustomerId && invoiceCustomerId && subscriptionCustomerId !== invoiceCustomerId) {
      return refuse('the subscription and the invoice name different Stripe customers');
    }

    let status: SavedCustomerStatus;
    try {
      status = await this.customerService.stripeCustomerOwnership(stripeCustomerId, ctCustomerId, target);
    } catch (error) {
      log.error('invoice.paid: the paying Stripe customer could not be checked — the webhook will be redelivered.', {
        ...detail,
        error: redactError(error),
      });
      throw new SubscriptionHoldFailedError('Failed to check the subscription customer.', error);
    }
    if (status === 'gone') return refuse('the Stripe customer is missing or deleted');
    if (status === 'not-this-customer') {
      return refuse("the Stripe customer's ct_customer_id names another customer, or none");
    }
    return true;
  }

  /**
   * SB3-250 (AC-3): the first-cycle half of the customer-ownership guard, run by invoice.paid before anything is
   * written. The order goes to the customer of the cart the originating payment belongs to. Checked here and not only
   * where the order is minted: when the first invoice failed once (a pending charge — send_invoice, ACH still
   * processing), invoice.payment_failed already minted a Failed order and the cart is Ordered, so a later paid retry
   * would write Charge Success and stop at "Cart already ordered" before any check. A mismatch writes nothing and is
   * held (ADR-027, `customer-mismatch`). Returns whether the cycle may go on.
   */
  private async firstCyclePaidByOwner(params: {
    subscription: Stripe.Subscription | undefined;
    invoice: StripeInvoiceExpanded;
    paymentId: string;
    payment: Payment;
    target: StripeTarget;
  }): Promise<boolean> {
    const { subscription, invoice, paymentId, payment, target } = params;
    const cart = await this.ctCartService.getCartByPaymentId({ paymentId });
    const owned = await this.paidByOwner({
      ctCustomerId: cart.customerId,
      invoice,
      subscription,
      paymentId: payment.id,
      cartId: cart.id,
      target,
    });
    if (owned) return true;
    await this.holdBlockedFirstCycle({
      invoice,
      subscription,
      paymentId: payment.id,
      cartId: cart.id,
      reason: 'customer-mismatch',
      target,
    });
    return false;
  }

  /**
   * SB3-250 (AC-3): the renewal half of the customer-ownership guard. A renewal's order goes to the subscription's
   * `ct_customer_id`; the money came from the subscription's Stripe customer. When they are not the same person (a
   * subscription created on a shopper-written id before the creation check existed) nothing is written — no order,
   * no payment, no transaction — and the cycle is held like a blocked first cycle (ADR-027, `customer-mismatch`), on
   * every cycle. Returns whether the renewal may go on.
   */
  private async renewalPaidByOwner(params: {
    subscription: Stripe.Subscription | undefined;
    invoice: StripeInvoiceExpanded;
    paymentId: string;
    target: StripeTarget;
  }): Promise<boolean> {
    const { subscription, invoice, paymentId, target } = params;
    const metadata = invoice.parent?.subscription_details?.metadata ?? subscription?.metadata ?? {};
    const cartId = metadata[METADATA_CART_ID_FIELD];
    const owned = await this.paidByOwner({
      ctCustomerId: metadata[METADATA_CUSTOMER_ID_FIELD],
      invoice,
      subscription,
      paymentId,
      cartId,
      target,
    });
    if (owned) return true;
    await this.holdBlockedFirstCycle({
      invoice,
      subscription,
      paymentId,
      cartId: cartId ?? subscription?.id ?? '',
      reason: 'customer-mismatch',
      target,
    });
    return false;
  }

  /**
   * ADR-027: hold a paid first cycle that a guard blocked from becoming an order. Without it the Stripe
   * subscription stays active and renews every month with no order in commercetools.
   *
   * A hold, not a correction (library domain rule: divergence is surfaced, never auto-corrected, because a
   * correction overwrites the record a human needs). No financial record is changed and nothing is refunded —
   * the paid invoice, the payment's amounts and transactions, and the cart stay as they are; only the payment's
   * status-interface fields are written (step 2) — and it is reversible:
   *   1. Stripe first, because it stops the money: `pause_collection: keep_as_draft` (renewals are created as
   *      drafts and not collected; measured in test mode, repeating the call is harmless, and unsetting it does
   *      not collect the paused drafts by itself), plus metadata naming the reason and the invoice. A
   *      **transient** failure (connection, Stripe 5xx, 429, 409 — `isTransientStripeError`) raises
   *      `SubscriptionHoldFailedError`, so the webhook answers non-2xx and Stripe redelivers. A **permanent** one
   *      (an invalid request: a canceled or missing subscription — measured) is logged and the flag is still
   *      written: redelivering for days cannot succeed (the ADR-015 split, applied to the Stripe call). The key
   *      is fixed, so within Stripe's 24 h idempotency window a redelivery replays the stored answer; later ones
   *      are fresh attempts.
   *   2. Then the commercetools flag: `paymentStatus.interfaceCode = subscription_order_blocked`, the same native
   *      field the ACH late-return handler uses — no custom type; a later late-return mark replaces it. When the
   *      pause succeeded, the Stripe metadata is the durable record; when Stripe refused it, the flag (or, if the
   *      flag fails too, the error log) is the only one. A transient CT failure (`isRetryableCtError`) raises
   *      `SubscriptionHoldFailedError`, so the redelivery repeats the idempotent pause and writes the flag; a
   *      permanent one is logged.
   * Only for a first cycle (`subscription_create`) with the subscription at hand — except `customer-mismatch`
   * (SB3-250), which is held on every cycle: someone else's customer paying is not a first-cycle problem. Resolution
   * is manual (the runbook in ADR-027).
   */
  private async holdBlockedFirstCycle(params: {
    invoice: StripeInvoiceExpanded;
    subscription: Stripe.Subscription | undefined;
    paymentId: string;
    cartId: string;
    reason: 'cart-drift' | 'amount-mismatch' | 'customer-mismatch';
    target?: StripeTarget;
  }): Promise<void> {
    const { invoice, subscription, paymentId, cartId, reason, target = DEFAULT_TARGET } = params;
    const isFirstCycle = invoice.billing_reason === 'subscription_create';
    if (!subscription?.id || (!isFirstCycle && reason !== 'customer-mismatch')) {
      return;
    }
    const cycle = isFirstCycle ? 'First cycle' : 'Renewal';

    const logDetail = { ctCartId: cartId, paymentId, invoiceId: invoice.id, stripeSubscriptionId: subscription.id };
    const paused = await this.pauseBlockedSubscription({ subscription, invoice, cartId, reason, target, logDetail });

    if (paused) {
      log.error('Blocked first cycle: collection paused in Stripe — resolve by hand (ADR-027 runbook).', {
        ...logDetail,
        reason,
      });
    }

    await this.flagBlockedPayment({ paymentId, reason, cycle, paused, logDetail });
  }

  /**
   * Step 1 of the hold: pauses collection on the subscription in Stripe. Answers whether it paused; a transient
   * failure raises `SubscriptionHoldFailedError`, a permanent one is logged and answers false.
   */
  private async pauseBlockedSubscription({
    subscription,
    invoice,
    cartId,
    reason,
    target,
    logDetail,
  }: {
    subscription: Stripe.Subscription;
    invoice: StripeInvoiceExpanded;
    cartId: string;
    reason: 'cart-drift' | 'amount-mismatch' | 'customer-mismatch';
    target: StripeTarget;
    logDetail: Record<string, unknown>;
  }): Promise<boolean> {
    let paused = true;
    try {
      await stripeClientFor(target).subscriptions.update(
        subscription.id,
        {
          pause_collection: { behavior: 'keep_as_draft' },
          metadata: { [METADATA_ORDER_BLOCKED_REASON]: reason, [METADATA_ORDER_BLOCKED_INVOICE]: invoice.id ?? '' },
        },
        // Derived from platform and provider identity, so a redelivery repeats the same request.
        // String() keeps the key byte-identical to the template literal it replaces when Stripe omits the id.
        requestOptionsFor(target, {
          idempotencyKey: idempotencyKey('hold', [cartId, String(invoice.id), reason], target.account),
        }),
      );
    } catch (error) {
      if (isTransientStripeError(error)) {
        log.error(
          'Blocked first cycle: pausing collection in Stripe failed (transient) — the webhook will be redelivered.',
          {
            ...logDetail,
            error: redactError(error),
          },
        );
        throw new SubscriptionHoldFailedError('Failed to pause collection on a blocked subscription.', error);
      }
      paused = false;
      log.error(
        'Blocked first cycle: Stripe refused to pause collection (permanent) — resolve by hand (ADR-027 runbook).',
        {
          ...logDetail,
          error: redactError(error),
        },
      );
    }
    return paused;
  }

  /**
   * Step 2 of the hold: flags the commercetools payment as blocked unless it already carries another status; a
   * transient failure raises `SubscriptionHoldFailedError`, a permanent one is logged.
   */
  private async flagBlockedPayment({
    paymentId,
    reason,
    cycle,
    paused,
    logDetail,
  }: {
    paymentId: string;
    reason: 'cart-drift' | 'amount-mismatch' | 'customer-mismatch';
    cycle: string;
    paused: boolean;
    logDetail: Record<string, unknown>;
  }): Promise<void> {
    try {
      const payment = await this.ctPaymentService.getPayment({ id: paymentId });
      // SB3-250: never overwrite another status. On a renewal the flagged payment is the one the subscription points
      // at, which may already carry its own mark (an ACH late return). ADR-027 lets a late return replace this flag;
      // the same precedence holds the other way round. The Stripe metadata (or, if the pause was refused, this log
      // line) is then the record.
      const currentCode = payment.paymentStatus?.interfaceCode;
      if (currentCode && currentCode !== PAYMENT_STATUS_SUBSCRIPTION_ORDER_BLOCKED) {
        log.error(
          paused
            ? 'Blocked cycle: the commercetools payment already carries another status, kept — the Stripe metadata records the hold.'
            : 'Blocked cycle: the commercetools payment already carries another status, kept, and Stripe refused the pause — this log is the only record; resolve by hand.',
          { ...logDetail, reason, keptInterfaceCode: currentCode },
        );
        return;
      }
      await setPaymentStatusInterface(
        payment,
        PAYMENT_STATUS_SUBSCRIPTION_ORDER_BLOCKED,
        paused
          ? `${cycle} paid, no order (${reason}); collection paused in Stripe — resolve by hand`
          : `${cycle} paid, no order (${reason}); Stripe refused the pause — check the subscription, resolve by hand`,
      );
    } catch (error) {
      // ADR-015: a transient CT failure is redelivered; the pause above is idempotent, so it is safe to repeat.
      // Classified on the structured fields (a real commercetools 409 carries `ConcurrentModification` / 409 in
      // `code` and `statusCode`, not in its message — isRetryableCtError), and wrapped so the handler's catch,
      // which re-raises SubscriptionHoldFailedError, does not have to re-classify it.
      if (isRetryableCtError(error)) {
        log.error(
          'Blocked first cycle: flagging the commercetools payment failed (transient) — the webhook will be redelivered.',
          {
            ...logDetail,
            error: redactError(error),
          },
        );
        throw new SubscriptionHoldFailedError(
          'Failed to flag the commercetools payment of a blocked subscription.',
          error,
        );
      }
      log.error(
        paused
          ? 'Blocked first cycle: flagging the commercetools payment failed (the Stripe metadata records it).'
          : 'Blocked first cycle: flagging the commercetools payment failed and Stripe refused the pause — this log is the only record; resolve by hand.',
        { ...logDetail, error: redactError(error) },
      );
    }
  }

  /**
   * The percentage of the cart's one invoice-wide relative discount code, in permyriad, for a currency whose conversion
   * rounds (MGA, SB3-307 R-231); undefined otherwise. Read from commercetools — the cart the webhook loaded carries its
   * codes unexpanded, so the expanded cart is read — and never from the invoice the guard is judging. A code counts only
   * when the coupon service would translate it into an invoice-wide coupon (ADR-026). When it cannot be read, undefined:
   * the guard keeps its line-by-line expectation, which never admits less than before.
   */
  private async invoicePercentOffPermyriad(cart: Cart): Promise<number | undefined> {
    if (!stripeAmountMayRound(cart.totalPrice.currencyCode) || !cart.discountCodes?.length) return undefined;
    try {
      const isExpanded = cart.discountCodes.every((code) =>
        code.discountCode.obj?.cartDiscounts?.every((cartDiscount) => cartDiscount.obj),
      );
      const expanded = isExpanded ? cart : await getCartExpanded(cart.id);
      return this.stripeCouponService.invoiceWidePercentOffPermyriad(expanded);
    } catch (error) {
      log.warn(
        'invoice.paid: the discount code of an MGA cart could not be read; the guard keeps its line-by-line total.',
        {
          ctCartId: cart.id,
          error: redactError(error),
        },
      );
      return undefined;
    }
  }

  /**
   * Compares the amount Stripe actually collected on a paid invoice against the cart total the order
   * is minted from. A mismatch blocks the order only when the amount guard applies;
   * otherwise it is logged for reconciliation and the order proceeds.
   * @param params.invoice - The expanded Stripe invoice (amount actually collected)
   * @param params.updatedCart - The post-updateCartAddress cart the order is minted from
   * @param params.paymentId - The commercetools payment ID (logging only)
   * @param params.guardApplies - Whether this billing configuration requires both figures to match
   * @returns True if the order must NOT be created, false otherwise
   */
  private shouldBlockOnAmountMismatch(params: {
    invoice: StripeInvoiceExpanded;
    updatedCart: Cart;
    paymentId: string;
    guardApplies: boolean;
    percentOffPermyriad?: number;
  }): boolean {
    const { invoice, updatedCart, paymentId, guardApplies, percentOffPermyriad } = params;

    // A discounted invoice (ADR-026) carries one coupon. Stripe rounds a percentage coupon ONCE, half-up, on
    // the invoice subtotal (then spreads it over the lines); commercetools rounds with the project's
    // priceRoundingMode, HalfEven by default. The two meet within one minor unit (measured in test mode:
    // 10 % of 2925 → Stripe 293, HalfEven 292), whatever the number of lines — so the tolerance is a constant
    // 1, not one per line. An amount-off coupon is exact, so an honest amount-off invoice never needs the unit —
    // it still admits a 1-unit difference there, which is the bound of what any discounted invoice can slip.
    // No discount → exact equality.
    const isDiscountedInvoice =
      (invoice.discounts?.length ?? 0) > 0 || (invoice.total_discount_amounts?.length ?? 0) > 0;
    const toleranceMinorUnits = isDiscountedInvoice ? 1 : 0;

    // ADR-026 addendum (2026-11-10, A7): compare what Stripe BILLED (`total`, after discounts) with the cart, not
    // what it collected: `amount_paid` also moves with the customer's credit or debt balance, which is not part
    // of this checkout (measured: a −500 credit leaves `total` 2000 and `amount_paid` 1500). The divergence is
    // still surfaced, below. The CT payment keeps recording what Stripe collected.
    // In Stripe units, and built the way Stripe builds the invoice (SB3-285, ADR-031 §3).
    const cartTotalStripeAmount = this.stripeInvoiceTotalFor(updatedCart, percentOffPermyriad);
    const rawDifference = invoice.total - cartTotalStripeAmount;
    if (invoice.amount_paid !== invoice.total) {
      log.warn('invoice.paid: amount collected differs from the invoice total (customer balance applied).', {
        ctCartId: updatedCart.id,
        paymentId,
        invoiceId: invoice.id,
        stripeTotal: invoice.total,
        stripeAmountPaid: invoice.amount_paid,
        stripeStartingBalance: invoice.starting_balance,
        stripeEndingBalance: invoice.ending_balance,
      });
    }
    const mismatchDetail = {
      ctCartId: updatedCart.id,
      paymentId,
      invoiceId: invoice.id,
      stripeTotal: invoice.total,
      stripeAmountPaid: invoice.amount_paid,
      stripeCurrency: invoice.currency,
      cartTotalCentAmount: updatedCart.totalPrice.centAmount,
      // rawDifference is in Stripe units; this is the cart total in the same units (differs only for ISK, UGX and MGA).
      cartTotalStripeAmount,
      cartCurrency: updatedCart.totalPrice.currencyCode,
      billingReason: invoice.billing_reason,
      collectionMethod: invoice.collection_method,
      toleranceMinorUnits,
      rawDifference,
    };

    if (
      paidAmountMatchesTotal(
        invoice.total,
        invoice.currency,
        updatedCart.totalPrice,
        toleranceMinorUnits,
        cartTotalStripeAmount,
      )
    ) {
      // Within tolerance. A non-zero rounding difference is accepted but never swallowed — the domain rule is
      // that a provider/platform divergence is logged and surfaced, even when it does not block the order.
      if (rawDifference !== 0) {
        log.warn(
          'invoice.paid: invoice total differs from the cart total within the rounding tolerance — order created, difference logged.',
          mismatchDetail,
        );
      }
      return false;
    }

    if (guardApplies) {
      log.error(
        'invoice.paid: collected amount does not match the cart total — order NOT created (subscription underpayment guard).',
        mismatchDetail,
      );
      return true;
    }
    log.warn(
      'invoice.paid: collected amount does not match the cart total, but this billing configuration allows a first invoice to differ — order created, flagged for reconciliation.',
      mismatchDetail,
    );
    return false;
  }

  /**
   * Classifies an order-creation error as a commercetools version conflict (e.g., invoice.paid racing
   * charge.succeeded for the same cart).
   * @param e - The error thrown by order creation
   * @returns The error message when it is a version conflict, undefined otherwise
   */
  private getVersionConflictMessage(e: unknown): string | undefined {
    const errorMessage = e instanceof Error ? e.message : JSON.stringify(e);
    const isVersionConflict =
      errorMessage.includes('ConcurrentModification') ||
      errorMessage.includes('version') ||
      errorMessage.includes('409');
    return isVersionConflict ? errorMessage : undefined;
  }

  /**
   * Resolves the payment ID from subscription metadata or by searching for payments by invoice ID.
   * For setup intent subscriptions, waits briefly for payment creation before searching.
   * @param subscription - The Stripe subscription to get payment ID from
   * @param invoiceId - The invoice ID to search payments by if not in metadata
   * @returns The payment ID if found, undefined otherwise
   */
  private async resolvePaymentIdFromSubscription(
    subscription: Stripe.Subscription,
    invoiceId: string,
  ): Promise<string | undefined> {
    if (subscription.metadata?.[METADATA_PAYMENT_ID_FIELD]) {
      return subscription.metadata[METADATA_PAYMENT_ID_FIELD];
    }

    // When the event comes from a setup intent subscription, we need to wait for the payment to be created
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const payments = await this.ctPaymentService.findPaymentsByInterfaceId({
      interfaceId: invoiceId,
    });

    if (payments.length > 0) {
      return payments[0].id;
    }

    return undefined;
  }

  /**
   * Handles a paid subscription payment by creating a payment and adding it to an existing cart and order.
   * Similar to handleSubscriptionPaymentWithCart but uses amount_paid instead of amount_due.
   * @param invoiceExpanded - The expanded Stripe invoice containing payment details
   * @param subscription - The Stripe subscription associated with the payment
   * @param payment - The existing commercetools payment to update
   * @param updateData - The subscription event data used for updating the payment
   * @returns True if processing was successful, false if cart ID is missing in invoice metadata
   */
  private async handlePaidSubscriptionPaymentWithCart(
    invoiceExpanded: StripeInvoiceExpanded,
    subscription: Stripe.Subscription,
    payment: Payment,
    updateData: StripeEventUpdatePayment,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<boolean> {
    const eventCartId = invoiceExpanded.parent?.subscription_details?.metadata?.[METADATA_CART_ID_FIELD];
    if (!eventCartId) {
      log.error(`Cannot process invoice with ID: ${invoiceExpanded.id}. Missing cart.`);
      return false;
    }

    // At-least-once delivery (same guard as handleSubscriptionPaymentCreateNewOrder): the payment is created with
    // interfaceId = the invoice's PaymentIntent, so one already there means this invoice.paid was processed.
    const invoicePaymentIntentId = updateData.pspReference;
    if (invoicePaymentIntentId) {
      const existingPayments = await this.ctPaymentService.findPaymentsByInterfaceId({
        interfaceId: invoicePaymentIntentId,
      });
      if (existingPayments?.length) {
        log.info('Subscription invoice payment already recorded; skipping duplicate payment', {
          pspReference: invoicePaymentIntentId,
          invoiceId: invoiceExpanded.id,
          existingPaymentId: existingPayments[0].id,
        });
        updateData.id = existingPayments[0].id;
        return true;
      }
    }

    const amountPlanned: Money = {
      currencyCode: invoiceExpanded.currency.toUpperCase(),
      centAmount: fromStripeAmount(invoiceExpanded.amount_paid, invoiceExpanded.currency),
    };

    const cart = await this.ctCartService.getCart({ id: eventCartId });
    const createdPayment = await this.paymentCreationService.handleCtPaymentSubscription({
      cart,
      amountPlanned,
      interactionId: updateData.pspReference || '',
      // A renewal lives where its subscription lives: the account the event was verified for, which the account check
      // found to be the one recorded on the payment the subscription came from. Recorded only in multi-account mode.
      account: target.account,
    });

    await this.handleSubscriptionPaymentAddToOrder(cart, createdPayment, subscription, payment, updateData);

    // SB3-285: this mode has no renewal re-price, and price sync is off by default, so the scale-only correction runs
    // here (product and shipping). It never applies a changed commercetools price, and never blocks the payment.
    try {
      await this.applyItemCorrections(
        subscription,
        await this.unscaledItemCorrections(subscription, target, true, cart),
        target,
      );
    } catch (error) {
      log.error('Error rescaling the unscaled subscription items', {
        errorMessage: error instanceof Error ? error.message : String(error),
        subscriptionId: subscription.id,
      });
    }
    return true;
  }

  /**
   * @deprecated No longer wired for subscription payments. As of the duplicate-payment fix, the
   * webhook dispatch ignores charge.succeeded / payment_intent.* events that come from a
   * subscription invoice, because Stripe also emits invoice.paid for the same charge and routing
   * both created duplicate CT payments/orders. `processSubscriptionEventPaid` (invoice.paid) is now
   * the single source of truth for subscription payments; `processSubscriptionEventFailed`
   * (invoice.payment_failed) for failures. Kept for reference / potential reuse — pending team
   * decision on full removal. Do not re-wire without restoring first-cycle guards.
   */
  public async processSubscriptionEventCharged(
    event: Stripe.Event,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<void> {
    log.info('Processing subscription processSubscriptionEventCharged notification', {
      event: JSON.stringify(event.id),
    });
    try {
      await this.applySubscriptionChargedEvent(event, target);
    } catch (e) {
      const errorMessage = e instanceof Error ? e.message : JSON.stringify(e);
      log.error(`Error processing Subscription processSubscriptionEventCharged notification: ${errorMessage}`);
      if (e instanceof SubscriptionHoldFailedError) {
        throw e; // ADR-027: the hold on a blocked first cycle failed transiently — let Stripe redeliver.
      }
      return;
    }
  }

  /**
   * The body of `processSubscriptionEventCharged`: updates the CT payment from the charge's invoice and, for a
   * pending first charge, creates the order. Every early exit returns; errors propagate to the handler's catch.
   */
  private async applySubscriptionChargedEvent(event: Stripe.Event, target: StripeTarget): Promise<void> {
    const chargeData = event.data.object as Stripe.Charge & { invoice?: string | Stripe.Invoice | null };
    const dataInvoiceId = typeof chargeData.invoice === 'string' ? chargeData.invoice : chargeData.invoice?.id;
    if (!dataInvoiceId) {
      log.error('Cannot process event: Missing invoice ID in charge data.');
      return;
    }

    const invoiceExpanded = await this.paymentCreationService.getStripeInvoiceExpanded(dataInvoiceId, target);

    const subscription = invoiceExpanded.parent?.subscription_details?.subscription as Stripe.Subscription;
    const paymentId = await this.resolvePaymentIdFromSubscription(subscription, dataInvoiceId);
    if (!paymentId) {
      log.error(`Cannot process invoice with ID: ${invoiceExpanded.id}. Missing payment ID in subscription metadata.`);
      return;
    }

    const payment = await this.ctPaymentService.getPayment({
      id: paymentId,
    });
    if (!payment) {
      log.error(`Cannot process invoice with ID: ${invoiceExpanded.id}. Missing Payment can be trial days.`);
      return;
    }
    const isPaymentChargePending = this.ctPaymentService.hasTransactionInState({
      payment,
      transactionType: PaymentTransactions.CHARGE,
      states: [PaymentStatus.PENDING],
    });
    // SB3-250: the same renewal guard as invoice.paid, before anything is written, so this handler cannot be
    // re-wired without it.
    if (
      invoiceExpanded.billing_reason !== 'subscription_create' &&
      !(await this.renewalPaidByOwner({ subscription, invoice: invoiceExpanded, paymentId: payment.id, target }))
    ) {
      return;
    }
    const updateData = this.subscriptionEventConverter.convert(event, invoiceExpanded, isPaymentChargePending, payment);

    if (!isPaymentChargePending) {
      const shouldContinue = await this.handleRecurringChargeOrder(
        subscription,
        invoiceExpanded,
        payment,
        updateData,
        target,
      );
      if (!shouldContinue) {
        return;
      }
    }

    for (const tx of updateData.transactions) {
      const updatedPayment = await this.ctPaymentService.updatePayment({
        ...updateData,
        transaction: tx,
      });

      log.info(`Subscription payment updated after processing the notification ${updatedPayment.id}
          paymentId: ${updatedPayment.id}
          version: ${updatedPayment.version}
          pspReference: ${updateData.pspReference}
          paymentMethod: ${updateData.paymentMethod}
          transaction: ${JSON.stringify(tx)}
        `);
    }

    if (isPaymentChargePending) {
      // Same first-cycle cart and same exposure as the invoice.paid path, so it gets the same
      // amount guard — closing one branch of a handler and not the other is the defect class
      // KI-054 itself is an instance of.
      await this.createSubscriptionOrderFromCart({
        paymentId: payment.id,
        charge: invoiceExpanded.charge as Stripe.Charge,
        paymentIntentId: updateData.pspReference,
        invoice: invoiceExpanded,
        subscription,
        paymentState: OrderPaymentState.PAID,
        target,
      });
    }
  }

  /**
   * Handles order processing for recurring charge.succeeded events based on config.
   * @returns True if processing should continue, false if caller should return early
   */
  private async handleRecurringChargeOrder(
    subscription: Stripe.Subscription,
    invoiceExpanded: StripeInvoiceExpanded,
    payment: Payment,
    updateData: StripeEventUpdatePayment,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<boolean> {
    const config = getConfig();
    const shouldCreateNewOrder = config.subscriptionPaymentHandling === 'createOrder';
    if (shouldCreateNewOrder) {
      log.info(
        `Creating new order for subscription charge ${updateData.id} (config: ${config.subscriptionPaymentHandling})`,
      );
      updateData.id = await this.handleSubscriptionPaymentCreateNewOrder(
        subscription,
        invoiceExpanded,
        updateData,
        OrderPaymentState.PAID,
        target,
      );
      log.info(`New order created successfully for subscription charge ${updateData.id}`);
    } else {
      log.info(
        `Adding payment to existing order for subscription charge ${updateData.id} (config: ${config.subscriptionPaymentHandling})`,
      );
      const success = await this.handlePaidSubscriptionPaymentWithCart(
        invoiceExpanded,
        subscription,
        payment,
        updateData,
        target,
      );
      if (!success) {
        return false;
      }
    }
    return true;
  }

  /**
   * Unfreezes the cart when a subscription is canceled (retries exhausted). The cart stays frozen for
   * the whole subscription lifecycle (subscription-lifecycle Rule 1/2), including during Stripe's
   * Smart-Retry window; only at terminal cancellation do we release it so the shopper can edit it and
   * retry with another payment method (which happens in Stripe). Best-effort: does not touch
   * payment/order state and never throws — a lingering frozen cart is not worth failing the webhook
   * and forcing Stripe to redeliver.
   */
  public async processSubscriptionEventDeleted(
    event: Stripe.Event,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<void> {
    log.info('Processing subscription processSubscriptionEventDeleted notification', {
      event: JSON.stringify(event.id),
    });
    try {
      const subscription = event.data.object as Stripe.Subscription;
      const paymentId = subscription.metadata?.[METADATA_PAYMENT_ID_FIELD];
      if (!paymentId) {
        log.warn('Cannot unfreeze cart on subscription cancellation: missing payment id in subscription metadata.', {
          subscriptionId: subscription.id,
        });
        return;
      }

      // The check reads the payment only in multi-account mode; a read failure takes the catch below (nothing unfrozen).
      if (getConfig().multiAccountEnabled) {
        const payment = await this.ctPaymentService.getPayment({ id: paymentId });
        const storeKey = subscription.metadata?.[METADATA_STORE_KEY_FIELD] ?? null;
        if (!eventMayWriteToPayment(event, target, payment, { paymentId, storeKey })) return;
      }

      const cart = await this.ctCartService.getCartByPaymentId({ paymentId });
      if (!isCartFrozen(cart)) {
        return;
      }

      await unfreezeCart(cart);
      log.info('Cart unfrozen after subscription cancellation.', {
        ctCartId: cart.id,
        subscriptionId: subscription.id,
      });
    } catch (error) {
      log.error('Error unfreezing cart after subscription cancellation.', {
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Flags a CT payment when Stripe reports a subscription PaymentIntent failure AFTER the invoice was
   * already paid — an ACH late return (the bank reverses an already-settled debit, up to ~60 days
   * later). Stripe does not re-fire invoice.payment_failed in this case, so the invoice-driven handlers
   * never see it. Per the product decision the reversal is handled in the Stripe Dashboard (like
   * disputes); here we only leave a native paymentStatus mark (no custom fields, no transaction/order
   * state change) so the team is aware. Distinguished from an ordinary first-payment failure by an
   * existing Charge/Success (the money had settled) — a still-pending charge is a normal failure
   * handled by invoice.payment_failed and is ignored here. Best-effort, never throws.
   */
  public async processSubscriptionEventLateReturn(
    event: Stripe.Event,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<void> {
    try {
      const paymentIntent = event.data.object as Stripe.PaymentIntent;
      const paymentId = paymentIntent.metadata?.[METADATA_PAYMENT_ID_FIELD];
      if (!paymentId) {
        return;
      }

      const payment = await this.ctPaymentService.getPayment({ id: paymentId });
      // A subscription belongs to the account recorded on the payment it came from (ADR-029).
      const storeKey = paymentIntent.metadata?.[METADATA_STORE_KEY_FIELD] ?? null;
      if (!eventMayWriteToPayment(event, target, payment, { paymentId, storeKey })) return;
      const wasSettled = this.ctPaymentService.hasTransactionInState({
        payment,
        transactionType: PaymentTransactions.CHARGE,
        states: [PaymentStatus.SUCCESS],
      });
      if (!wasSettled) {
        return; // ordinary first-payment failure — resolved by invoice.payment_failed, not a late return
      }

      await setPaymentStatusInterface(
        payment,
        'ach_late_return',
        'ACH late return after settlement — handle in Stripe',
      );
      log.warn('Subscription payment flagged for an ACH late return (handled in the Stripe Dashboard).', {
        ctPaymentId: payment.id,
        paymentIntentId: paymentIntent.id,
      });
    } catch (error) {
      log.error('Error flagging subscription payment for a late ACH return.', {
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }
  }

  public async processSubscriptionEventFailed(
    event: Stripe.Event,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<void> {
    log.info('Processing subscription processSubscriptionEventFailed notification', {
      event: JSON.stringify(event.id),
    });
    try {
      const dataInvoiceId = (event.data.object as Stripe.Invoice).id;
      if (!dataInvoiceId) {
        log.error('Cannot process event: Missing invoice ID in event data.');
        return;
      }

      const invoiceExpanded = await this.paymentCreationService.getStripeInvoiceExpanded(dataInvoiceId, target);

      // Stripe delivers events late and out of order, and redelivers for up to three days: the failure of a first
      // attempt can arrive after a retry collected the invoice and its invoice.paid was recorded. An invoice Stripe has
      // since collected has no failure to record (ADR-003, ADR-015; SB3-292, ADR-032).
      if (invoiceExpanded.status === 'paid') {
        log.info('Failed invoice is already paid in Stripe; the late failure is not recorded.', {
          invoiceId: invoiceExpanded.id,
          eventId: event.id,
        });
        return;
      }

      const subscription = invoiceExpanded.parent?.subscription_details?.subscription as Stripe.Subscription;
      const paymentId = subscription?.metadata?.[METADATA_PAYMENT_ID_FIELD];
      if (!paymentId) {
        log.error(
          `Cannot process invoice with ID: ${invoiceExpanded.id}. Missing payment ID in subscription metadata.`,
        );
        return;
      }

      const invoicePayment = await this.invoicePaymentForEvent(event, target, subscription, paymentId, invoiceExpanded);
      if (!invoicePayment) {
        return;
      }
      const { payment, isPaymentFailed } = invoicePayment;

      const isPaymentChargePending = this.ctPaymentService.hasTransactionInState({
        payment,
        transactionType: PaymentTransactions.CHARGE,
        states: [PaymentStatus.PENDING],
      });
      const updateData = this.subscriptionEventConverter.convert(
        event,
        invoiceExpanded,
        isPaymentChargePending,
        payment,
      );

      if (!isPaymentFailed) {
        const shouldContinue = await this.handleFailedEventOrder(
          subscription,
          invoiceExpanded,
          payment,
          updateData,
          target,
        );
        if (!shouldContinue) {
          return;
        }
      }

      for (const tx of updateData.transactions) {
        const updatedPayment = await this.ctPaymentService.updatePayment({
          ...updateData,
          transaction: tx,
        });

        log.info('Subscription payment updated after processing the notification', {
          paymentId: updatedPayment.id,
          version: updatedPayment.version,
          pspReference: updateData.pspReference,
          paymentMethod: updateData.paymentMethod,
          transaction: JSON.stringify(tx),
        });
      }

      if (isPaymentChargePending || isPaymentFailed) {
        // No amount guard here, deliberately: this order is created precisely to record that the
        // collection FAILED, so there is no collected amount to validate the cart against. The guard
        // is skipped on paymentState — `subscription` is therefore not passed.
        await this.createSubscriptionOrderFromCart({
          paymentId: payment.id,
          charge: invoiceExpanded.charge as Stripe.Charge,
          paymentIntentId: updateData.pspReference,
          invoice: invoiceExpanded,
          paymentState: OrderPaymentState.FAILED,
          target,
        });
      }
    } catch (e) {
      const errorMessage = e instanceof Error ? e.message : JSON.stringify(e);
      log.error(`Error processing Subscription processSubscriptionEventFailed notification: ${errorMessage}`);
      if (RETRYABLE_CT_ERROR.test(errorMessage)) {
        throw e; // transient CT-write failure — let Stripe redeliver instead of a silent 200
      }
      return;
    }
  }

  /**
   * Resolves the payment from a failed invoice's payment intent, if one exists.
   */
  private async resolveFailedPayment(
    invoiceExpanded: StripeInvoiceExpanded,
    payment: Payment,
  ): Promise<{ payment: Payment; isPaymentFailed: boolean }> {
    const invoicePaymentIntent = invoiceExpanded.payment_intent as Stripe.PaymentIntent;
    if (!invoicePaymentIntent) {
      return { payment, isPaymentFailed: false };
    }
    const failedPayments = await this.ctPaymentService.findPaymentsByInterfaceId({
      interfaceId: invoicePaymentIntent.id,
    });
    if (failedPayments.length > 0) {
      return { payment: failedPayments[0], isPaymentFailed: true };
    }
    return { payment, isPaymentFailed: false };
  }

  /**
   * Handles order processing for failed subscription events based on config.
   * @returns True if processing should continue, false if caller should return early
   */
  private async handleFailedEventOrder(
    subscription: Stripe.Subscription,
    invoiceExpanded: StripeInvoiceExpanded,
    payment: Payment,
    updateData: StripeEventUpdatePayment,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<boolean> {
    const config = getConfig();
    const shouldCreateNewOrder = config.subscriptionPaymentHandling === 'createOrder';
    if (shouldCreateNewOrder && !this.resolveRenewalLine(subscription, invoiceExpanded)) {
      // SB3-292 (ADR-032): as for a paid one, an invoice that billed no period of the product mints no renewal order.
      return this.handleNoPeriodFailedInvoice(subscription, invoiceExpanded, payment, updateData, target);
    }
    if (shouldCreateNewOrder) {
      await this.handleSubscriptionPaymentCreateNewOrder(
        subscription,
        invoiceExpanded,
        updateData,
        OrderPaymentState.FAILED,
        target,
      );
    } else {
      const success = await this.handleSubscriptionPaymentWithCart(
        invoiceExpanded,
        subscription,
        payment,
        updateData,
        target,
      );
      if (!success) {
        return false;
      }
    }
    return true;
  }

  /**
   * A failed invoice that billed no period of the subscription's product — only prorations, from a mid-cycle change
   * whose charge was declined (SB3-292, ADR-032). The failed counterpart of handleNoPeriodPaidInvoice: no renewal
   * order; the failed attempt is recorded on the subscription's existing order, as the addPaymentToOrder mode does.
   * Stripe retries the same invoice and sends invoice.payment_failed for each attempt, so an attempt already recorded
   * for this invoice is written to again instead of adding another payment; when the retry succeeds, invoice.paid
   * finds the same payment (handlePaidSubscriptionPaymentWithCart's guard).
   * @returns True when the caller should write the failure transactions, false when nothing was due
   */
  private async handleNoPeriodFailedInvoice(
    subscription: Stripe.Subscription,
    invoiceExpanded: StripeInvoiceExpanded,
    payment: Payment,
    updateData: StripeEventUpdatePayment,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<boolean> {
    const context = {
      invoiceId: invoiceExpanded.id,
      stripeSubscriptionId: subscription.id,
      billingReason: invoiceExpanded.billing_reason,
      amountDue: invoiceExpanded.amount_due,
    };
    if (!(invoiceExpanded.amount_due > 0)) {
      log.info('Failed invoice billed no period of the subscription product and was due nothing; nothing recorded.', {
        ...context,
      });
      return false;
    }
    const recorded = updateData.pspReference
      ? await this.ctPaymentService.findPaymentsByInterfaceId({ interfaceId: updateData.pspReference })
      : [];
    if (recorded?.length) {
      // The invoice was read open, but Stripe collected it before this failure was processed and its invoice.paid was
      // recorded in between: a late failure never turns a collected charge into a failed one.
      const isCollected = this.ctPaymentService.hasTransactionInState({
        payment: recorded[0],
        transactionType: PaymentTransactions.CHARGE,
        states: [PaymentStatus.SUCCESS],
      });
      if (isCollected) {
        log.info('Failed invoice already has a collected payment; the late failure is not recorded.', {
          ...context,
          existingPaymentId: recorded[0].id,
        });
        return false;
      }
      log.info('Failed invoice already recorded on the existing order; writing this attempt to the same payment.', {
        ...context,
        existingPaymentId: recorded[0].id,
      });
      updateData.id = recorded[0].id;
      return true;
    }
    log.info('Failed invoice billed no period of the subscription product; recording it on the existing order.', {
      ...context,
    });
    return this.handleSubscriptionPaymentWithCart(invoiceExpanded, subscription, payment, updateData, target);
  }

  /**
   * Handles subscription payment by creating a payment and adding it to an existing cart and order.
   * This is used when the subscription payment handling is configured to add payments to existing orders
   * rather than creating new orders.
   * @param invoiceExpanded - The expanded Stripe invoice containing payment details
   * @param subscription - The Stripe subscription associated with the payment
   * @param payment - The existing commercetools payment to update
   * @param updateData - The subscription event data used for updating the payment
   * @returns True if processing was successful, false if cart ID is missing in invoice metadata
   */
  private async handleSubscriptionPaymentWithCart(
    invoiceExpanded: StripeInvoiceExpanded,
    subscription: Stripe.Subscription,
    payment: Payment,
    updateData: StripeEventUpdatePayment,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<boolean> {
    const eventCartId = invoiceExpanded.parent?.subscription_details?.metadata?.[METADATA_CART_ID_FIELD];
    if (!eventCartId) {
      log.error(`Cannot process invoice with ID: ${invoiceExpanded.id}. Missing cart.`);
      return false;
    }

    const amountPlanned: Money = {
      currencyCode: invoiceExpanded.currency.toUpperCase(),
      centAmount: fromStripeAmount(invoiceExpanded.amount_due, invoiceExpanded.currency),
    };

    const cart = await this.ctCartService.getCart({ id: eventCartId });
    const createdPayment = await this.paymentCreationService.handleCtPaymentSubscription({
      cart,
      amountPlanned,
      interactionId: updateData.pspReference || '',
      // A renewal lives where its subscription lives: the account the event was verified for, which the account check
      // found to be the one recorded on the payment the subscription came from. Recorded only in multi-account mode.
      account: target.account,
    });

    await this.handleSubscriptionPaymentAddToOrder(cart, createdPayment, subscription, payment, updateData);
    return true;
  }

  public async processSubscriptionEventUpcoming(
    event: Stripe.Event,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<void> {
    const config = getConfig();
    if (!config.subscriptionPriceSyncEnabled) {
      log.info(
        'Skipping upcoming subscription price synchronization because STRIPE_SUBSCRIPTION_PRICE_SYNC_ENABLED is not set to true',
      );
      return;
    }

    try {
      const invoiceData = event.data.object as StripeInvoiceExpanded;
      const invoiceSubscription = invoiceData.parent?.subscription_details?.subscription;
      const subscriptionId = typeof invoiceSubscription === 'string' ? invoiceSubscription : invoiceSubscription?.id;

      if (!subscriptionId) {
        log.warn('Skipping upcoming subscription price synchronization: no subscription ID found in event');
        return;
      }

      const subscription = await stripeClientFor(target).subscriptions.retrieve(
        subscriptionId,
        ...requestOptionsArgs(target),
      );

      await this.synchronizeSubscriptionPrice(subscription, target);
    } catch (e) {
      log.error(`Error processing upcoming subscription notification: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
  }

  /**
   * Synchronizes the Stripe subscription price with the current commercetools product price
   * @param subscription - The Stripe subscription to synchronize
   */
  private async synchronizeSubscriptionPrice(
    subscription: Stripe.Subscription,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<void> {
    try {
      if (!subscription.items?.data?.length) {
        log.warn('No subscription items found for price synchronization');
        return;
      }

      const subscriptionItem = subscription.items.data[0];
      const currentStripePrice = subscriptionItem.price;
      const productId = currentStripePrice.product as string;
      const productExpanded = await stripeClientFor(target).products.retrieve(productId, ...requestOptionsArgs(target));

      if (!currentStripePrice) {
        log.warn('No price found in subscription item');
        return;
      }

      const ctProductId = productExpanded.metadata?.[METADATA_PRODUCT_ID_FIELD];
      if (!ctProductId) {
        log.warn('No commercetools product ID found in subscription metadata');
        return;
      }

      const ctProductPrice = await this.getCommercetoolsProductPrice(ctProductId);
      if (!ctProductPrice) {
        log.warn('Could not retrieve commercetools product price');
        return;
      }

      log.info(`Comparing prices for synchronization - 
        stripePrice: ${currentStripePrice.unit_amount} 
        ctPrice: ${ctProductPrice.centAmount} 
        currency: ${ctProductPrice.currencyCode}
        subscriptionId: ${subscription.id}
        subscriptionItemId: ${subscriptionItem.id}
        `);

      if (currentStripePrice.unit_amount === toStripeAmount(ctProductPrice.centAmount, ctProductPrice.currencyCode)) {
        log.info('Prices are already synchronized, no update needed');
        return;
      }

      const newPriceId = await this.getOrCreateStripePriceForProduct(ctProductId, ctProductPrice, subscription, target);

      await this.updateSubscriptionPrice(subscription.id, subscriptionItem, newPriceId, target);

      log.info(`Subscription price successfully synchronized - 
        subscriptionId: ${subscription.id}
        oldPrice: ${currentStripePrice.unit_amount}
        newPrice: ${ctProductPrice.centAmount}
        newPriceId: ${newPriceId}
        `);
    } catch (error) {
      log.error(
        `Error synchronizing subscription price ${subscription.id} ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Gets the current price of a commercetools product
   * @param productId - The commercetools product ID
   * @returns The current price or undefined if not found
   */
  private async getCommercetoolsProductPrice(productId: string): Promise<CommercetoolsProductPrice | undefined> {
    try {
      const price = await getProductMasterPrice(productId);

      if (!price) {
        log.warn('No price found for commercetools product', { productId });
        return undefined;
      }

      log.info('Retrieved commercetools product price', {
        productId,
        centAmount: price.centAmount,
        currencyCode: price.currencyCode,
      });

      return price;
    } catch (error) {
      log.error('Error getting commercetools product price', {
        errorMessage: error instanceof Error ? error.message : String(error),
        productId,
      });
      return undefined;
    }
  }

  /**
   * Gets or creates a Stripe price for the given product and price
   * @param ctProductId - The commercetools product ID
   * @param ctPrice - The commercetools price
   * @param subscription - The subscription for context
   * @returns The Stripe price ID
   */
  private async getOrCreateStripePriceForProduct(
    ctProductId: string,
    ctPrice: CommercetoolsProductPrice,
    subscription: Stripe.Subscription,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<string> {
    try {
      // The variant the subscription was sold with, not the product id (KI-072): a renewal adds its line by this SKU.
      const sku =
        withoutRetiredMarker(subscription.items.data[0].price.metadata?.[METADATA_VARIANT_SKU_FIELD] ?? '') ||
        ctProductId;
      const existingPrice = await this.findStripePriceByProductAndPrice(sku, ctPrice, target);

      if (existingPrice) {
        const subscriptionItem = subscription.items.data[0];
        const hasSameInterval = existingPrice.recurring?.interval === subscriptionItem.price.recurring?.interval;
        const hasSameIntervalCount =
          existingPrice.recurring?.interval_count === subscriptionItem.price.recurring?.interval_count;

        if (hasSameInterval && hasSameIntervalCount) {
          log.info('Found existing Stripe price with matching attributes', { priceId: existingPrice.id });
          return existingPrice.id;
        } else {
          log.info('Existing price found but attributes differ, will create new price');
        }
      }

      log.info('Creating new Stripe price for the updated amount');

      const stripeProduct = await this.findStripeProductById(ctProductId, target);
      if (!stripeProduct) {
        throw new Error(`Stripe product not found for commercetools product ${ctProductId}`);
      }

      const subscriptionItem = subscription.items.data[0];
      const attributes: SubscriptionAttributes = {
        recurring_interval: subscriptionItem.price.recurring?.interval || 'month',
        recurring_interval_count: subscriptionItem.price.recurring?.interval_count || 1,
        description: subscriptionItem.price.nickname || 'Subscription',
        off_session: false,
        collection_method: 'charge_automatically',
      };

      const priceParams: Stripe.PriceCreateParams = {
        currency: ctPrice.currencyCode.toLowerCase(),
        product: stripeProduct.id,
        unit_amount: toStripeAmount(ctPrice.centAmount, ctPrice.currencyCode),
        metadata: {
          [METADATA_VARIANT_SKU_FIELD]: sku,
          // The commercetools price id, never a timestamp: a timestamp made every retry a different
          // request, which a derived key cannot deduplicate.
          [METADATA_PRICE_ID_FIELD]: ctPrice.priceId,
          ...scaledMarker(ctPrice.currencyCode),
        },
        recurring: {
          interval: attributes.recurring_interval,
          interval_count: attributes.recurring_interval_count,
        },
        nickname: attributes.description,
      };
      const newPrice = await stripeClientFor(target).prices.create(
        priceParams,
        requestOptionsFor(target, {
          idempotencyKey: idempotencyKey('price-sync-price', [ctProductId, paramsDigest(priceParams)], target.account),
        }),
      );

      log.info('New Stripe price created for price synchronization', {
        priceId: newPrice.id,
        amount: ctPrice.centAmount,
        currency: ctPrice.currencyCode,
      });

      return newPrice.id;
    } catch (error) {
      log.error(
        `Error getting or creating Stripe price ${ctProductId} ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
  }

  /**
   * Finds a Stripe price by the variant SKU and price metadata
   * @param sku - The SKU of the variant the subscription was sold with (`ct_variant_sku`)
   * @param ctPrice - The commercetools price
   * @returns The Stripe price if found, undefined otherwise
   */
  private async findStripePriceByProductAndPrice(
    sku: string,
    ctPrice: PaymentAmount,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<Stripe.Price | undefined> {
    try {
      const prices = await stripeClientFor(target).prices.search(
        { query: `metadata['${METADATA_VARIANT_SKU_FIELD}']:'${sku}' AND active:'true'` },
        ...requestOptionsArgs(target),
      );

      if (!prices.data.length) {
        log.info('No active Stripe prices found for the variant', { sku });
        return undefined;
      }

      const matchingPrice = prices.data.find(
        (price) =>
          price.unit_amount === toStripeAmount(ctPrice.centAmount, ctPrice.currencyCode) &&
          price.currency === ctPrice.currencyCode.toLowerCase() &&
          isScaledPrice(price),
      );

      if (matchingPrice) {
        log.info('Found matching Stripe price', {
          priceId: matchingPrice.id,
          amount: matchingPrice.unit_amount,
          currency: matchingPrice.currency,
        });
      } else {
        log.info('No matching Stripe price found for the amount and currency', {
          sku,
          expectedAmount: ctPrice.centAmount,
          expectedCurrency: ctPrice.currencyCode,
        });
      }

      return matchingPrice || undefined;
    } catch (error) {
      log.error(
        `Error searching for existing Stripe price ${sku} ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  }

  /**
   * Updates the subscription with a new price
   * @param subscriptionId - The subscription ID to update
   * @param itemId - The subscription item ID to update
   * @param newPriceId - The new price ID to use
   */
  private async updateSubscriptionPrice(
    subscriptionId: string,
    item: Stripe.SubscriptionItem,
    newPriceId: string,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<void> {
    try {
      const priceChange: Stripe.SubscriptionUpdateParams = {
        items: [
          {
            id: item.id,
            price: newPriceId,
            quantity: item.quantity || 1,
          },
        ],
        proration_behavior: 'none',
        billing_cycle_anchor: 'unchanged',
      };
      // The price it moves from separates this change from its reversal within Stripe's 24-hour window.
      await stripeClientFor(target).subscriptions.update(
        subscriptionId,
        priceChange,
        requestOptionsFor(target, {
          idempotencyKey: idempotencyKey(
            'subscription-price',
            [subscriptionId, item.price.id, paramsDigest(priceChange)],
            target.account,
          ),
        }),
      );

      log.info(`Subscription price updated successfully - 
        subscriptionId: ${subscriptionId}
        itemId: ${item.id}
        newPriceId: ${newPriceId}
        `);
    } catch (error) {
      log.error('Error updating subscription price', {
        errorMessage: error instanceof Error ? error.message : String(error),
        subscriptionId,
        newPriceId,
      });
      throw error;
    }
  }

  /**
   * Handles subscription payment by adding it to the existing order
   */
  private async handleSubscriptionPaymentAddToOrder(
    cart: Cart,
    createdPayment: string,
    subscription: Stripe.Subscription,
    payment: Payment,
    updateData: StripeEventUpdatePayment,
  ): Promise<void> {
    log.info('Adding subscription payment to existing order', {
      cartId: cart.id,
      paymentId: createdPayment,
      subscriptionId: subscription.id,
    });

    await this.paymentService.addPaymentToOrder(payment.id, createdPayment);
    updateData.id = createdPayment;
  }

  /**
   * Handles subscription payment by creating a new order
   * @param subscription - The Stripe subscription
   * @param invoiceExpanded - The expanded Stripe invoice
   * @param updateData - The payment update data
   * @param paymentState - The payment state for the order
   */
  private async handleSubscriptionPaymentCreateNewOrder(
    subscription: Stripe.Subscription,
    invoiceExpanded: StripeInvoiceExpanded,
    updateData: StripeEventUpdatePayment,
    paymentState: OrderPaymentState = OrderPaymentState.PAID,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<string> {
    log.info('Creating new order for subscription payment', {
      paymentId: updateData.id,
      subscriptionId: subscription.id,
      invoiceId: invoiceExpanded.id,
      pspReference: updateData.pspReference,
    });

    // Idempotency guard: Stripe webhooks are at-least-once, so the same invoice.paid for a recurring
    // cycle can be redelivered. The new CT Payment is created with interfaceId = pspReference (the
    // invoice PaymentIntent, unique per cycle), so if a payment already exists for it we have already
    // processed this cycle — return it instead of cloning another order/payment. (First cycle is
    // guarded separately by createSubscriptionOrderFromCart.)
    const cyclePaymentIntentId = updateData.pspReference;
    if (cyclePaymentIntentId) {
      const existingPayments = await this.ctPaymentService.findPaymentsByInterfaceId({
        interfaceId: cyclePaymentIntentId,
      });
      if (existingPayments.length > 0) {
        log.info('Recurring subscription invoice already processed; skipping duplicate order/payment creation', {
          pspReference: cyclePaymentIntentId,
          invoiceId: invoiceExpanded.id,
          existingPaymentId: existingPayments[0].id,
        });
        return existingPayments[0].id;
      }
    }

    const originalOrder = await this.ctOrderService.getOrderByPaymentId({ paymentId: updateData.id });

    const customerId = invoiceExpanded.parent?.subscription_details?.metadata?.[METADATA_CUSTOMER_ID_FIELD];
    if (!customerId) {
      throw new Error('Customer ID not found in invoice metadata');
    }
    const customer = await getCustomerById(customerId);
    if (!customer) {
      log.error(`Customer not found ${customerId}`);
      throw new Error('Customer not found');
    }

    // SB3-292 (ADR-032): the renewal is rebuilt from what Stripe billed this cycle — one line, the subscription's
    // current variant at the invoiced quantity — never from the previous order's lines or their client-writable
    // subscription tag. The cart is then frozen and checked to hold exactly that line before anything is recorded.
    const expectedLine = this.resolveRenewalLine(subscription, invoiceExpanded);
    if (!expectedLine) {
      // handleOrderProcessingForPaidEvent and handleFailedEventOrder route such an invoice away; never mint a full
      // cycle for it here.
      throw new RenewalCartIntegrityError(
        `Invoice ${invoiceExpanded.id} billed no period of subscription ${subscription.id}'s product; no renewal order.`,
      );
    }
    // `updatedCart` is the frozen, verified renewal cart (SB3-292, ADR-032).
    const updatedCart = await this.buildFrozenRenewalCart(
      originalOrder,
      customer,
      subscription,
      invoiceExpanded,
      expectedLine,
      target,
    );
    // Stripe (the financial provider) is the source of truth for the amount charged this cycle, so the payment is
    // based on the invoice total; the renewal cart's total is only a fallback when the invoice total is unavailable.
    const paymentAmount: PaymentAmount = {
      // invoice.total is in Stripe units, the cart fallback already in commercetools units (SB3-285).
      centAmount: invoiceExpanded.total
        ? fromStripeAmount(invoiceExpanded.total, invoiceExpanded.currency)
        : updatedCart.totalPrice?.centAmount || 0,
      currencyCode: updatedCart.totalPrice?.currencyCode || 'USD',
      fractionDigits: updatedCart.totalPrice?.fractionDigits ?? 2,
    };

    const paymentReference = await this.paymentCreationService.handleCtPaymentCreation({
      interactionId: updateData.pspReference || '',
      amountPlanned: paymentAmount,
      cart: updatedCart,
      // The renewal Payment records the subscription's account, and its PaymentIntent metadata is written there.
      target,
    });

    // SB3-292 (ADR-032): the order is created from a post-payment read of the frozen cart that is checked again and
    // pinned (optimistic concurrency) to the version that read returned. The expected version is never computed:
    // commercetools does not raise a cart's version by exactly one per update (+2 per update was measured on the
    // test project), and the payments SDK's `addPayment` re-reads the version and retries on a 409, so it absorbs a
    // write that landed after the freeze instead of failing on it. The re-check catches any such write (a shipping
    // method, a discount code, a line after an unfreeze) before an order exists, and the pin refuses any write after
    // the read. A refusal here comes after the payment was recorded: that cycle has a payment and no order — KI-063,
    // whose durable mark and runbook are SB3-309.
    const orderCart = await this.ctCartService.getCart({ id: updatedCart.id });
    if (orderCart.cartState !== 'Frozen' || !this.renewalCartHoldsOnly(orderCart, expectedLine)) {
      log.error('Renewal cart changed after it was frozen and checked; no order is created for this cycle.', {
        ctCartId: orderCart.id,
        cartState: orderCart.cartState,
        stripeSubscriptionId: subscription.id,
        invoiceId: invoiceExpanded.id,
        paymentId: paymentReference,
        followUp: 'a payment without an order',
      });
      throw new RenewalCartIntegrityError(
        `Renewal cart ${orderCart.id} for subscription ${subscription.id} changed after it was frozen and checked; ` +
          `the payment ${paymentReference} was recorded and no order was created.`,
      );
    }
    this.logRenewalTotalDivergence(orderCart, invoiceExpanded, subscription);
    await this.paymentService.createOrder({
      cart: orderCart,
      paymentIntentId: updateData.pspReference,
      subscriptionId: subscription.id,
      paymentState,
      expectedVersion: orderCart.version,
      target,
    });

    // This repoints the subscription to the renewal Payment, so the renewal must record the subscription's account:
    // the next event of this subscription is checked against it.
    await this.updateSubscriptionMetadata({
      subscriptionId: subscription.id,
      ctPaymentId: paymentReference,
      customerId: customer.id,
      target,
    });

    return paymentReference;
  }

  /**
   * The one line a renewal may carry (SB3-292, ADR-032), derived ONLY from what THIS invoice billed: the invoice line
   * for the subscription's product item that bills a period (not a proration). Its Price gives the variant
   * (`ct_variant_sku`) and the unit amount, and the line gives the quantity — so a variant or quantity change after the
   * invoice was drafted cannot change what the renewal ships or what it is priced at. The previous order's lines, and
   * the client-writable subscription tag on them, are not inputs.
   *
   * Undefined when the invoice billed no period of the product (only prorations, from a mid-cycle change): such an
   * invoice mints no renewal order. Only a billed Price without a variant identity (a legacy Price) falls back to the
   * subscription's current Price, logged.
   *
   * `disableStripePrice` rewrites a deprecated shared price's identity to `deprecated_<SKU>`; the prefix is stripped
   * so a routine commercetools price edit does not leave co-subscribers with an unresolvable SKU.
   */
  private resolveRenewalLine(
    subscription: Stripe.Subscription,
    invoice: StripeInvoiceExpanded,
  ): RenewalLine | undefined {
    const { productItem, billedLine } = this.billedProductPeriod(subscription, invoice);
    if (!billedLine) {
      return undefined;
    }
    const linePrice = billedLine.pricing?.price_details?.price;
    let billedPrice = typeof linePrice === 'object' && linePrice ? linePrice : undefined;
    if (!billedPrice?.metadata?.[METADATA_VARIANT_SKU_FIELD]) {
      log.warn('Renewal: the billed Price carries no variant identity; using the subscription price.', {
        invoiceId: invoice.id,
        stripeSubscriptionId: subscription.id,
        billedPriceId: typeof linePrice === 'string' ? linePrice : linePrice?.id,
      });
      billedPrice = productItem?.price;
    }
    const rawIdentity = billedPrice?.metadata?.[METADATA_VARIANT_SKU_FIELD];
    const sku = rawIdentity?.startsWith('deprecated_') ? rawIdentity.slice('deprecated_'.length) : rawIdentity;
    return { sku, quantity: billedLine.quantity ?? 1, billedPrice };
  }

  /**
   * The subscription's product item and the invoice line that billed a period of it (SB3-292, ADR-032). The shipping
   * item is a subscription item too, and carries a variant identity (its shipping method id), so it is told apart by
   * its own marker. Neither is taken by position: an item replaced through a caller-supplied update moves after the
   * shipping item (measured), and gets a new id while the invoice, drafted before, still bills the old one — so a
   * single product period line is the billed one whatever its item id.
   */
  private billedProductPeriod(
    subscription: Stripe.Subscription,
    invoice: StripeInvoiceExpanded,
  ): { productItem?: Stripe.SubscriptionItem; billedLine?: Stripe.InvoiceLineItem } {
    const items = subscription.items?.data ?? [];
    const productItem = items.find((item) => !isShippingPrice(item.price)) ?? items[0];
    const periodLines = (invoice.lines?.data ?? []).filter(
      (line) =>
        !!line.parent?.subscription_item_details &&
        line.parent.subscription_item_details.proration !== true &&
        !isShippingPrice(line.pricing?.price_details?.price),
    );
    const billedLine =
      periodLines.find((line) => line.parent?.subscription_item_details?.subscription_item === productItem?.id) ??
      (periodLines.length === 1 ? periodLines[0] : undefined);
    if (!billedLine && periodLines.length > 1) {
      log.warn('Renewal: the invoice bills more than one product period and none is the subscription item.', {
        invoiceId: invoice.id,
        stripeSubscriptionId: subscription.id,
        billedItems: periodLines.map((line) => line.parent?.subscription_item_details?.subscription_item),
      });
    }
    return { productItem, billedLine };
  }

  /**
   * Logs, never refuses, a difference between the renewal order's total and what Stripe invoiced (SB3-292, ADR-032
   * Decision 4, AC-3). The goods are exactly what Stripe billed; what can still differ is merchant configuration — a
   * commercetools automatic discount, tax-on-top carts (KI-056), a discount set by hand in Stripe, a trial. Refusing
   * after Stripe collected would leave a payment without an order (KI-063); BalanceDue would flag every tax-on-top
   * renewal. Compared against `invoice.total` (a customer credit balance lowers `amount_paid`, not what was billed), in
   * commercetools units. The fixed tag is what a durable review mark (SB3-309) can build on.
   */
  private logRenewalTotalDivergence(
    cart: Cart,
    invoice: StripeInvoiceExpanded,
    subscription: Stripe.Subscription,
  ): void {
    const cartTotal = cart.taxedPrice?.totalGross ?? cart.totalPrice;
    const invoiceCurrency = invoice.currency?.toUpperCase();
    const invoiceTotalCentAmount = fromStripeAmount(invoice.total ?? 0, invoice.currency);
    if (cartTotal?.centAmount === invoiceTotalCentAmount && cartTotal?.currencyCode === invoiceCurrency) {
      return;
    }
    log.warn('RENEWAL_TOTAL_DIVERGENCE: the renewal order total differs from the Stripe invoice total (logged only).', {
      invoiceId: invoice.id,
      ctCartId: cart.id,
      stripeSubscriptionId: subscription.id,
      invoiceTotalCentAmount,
      invoiceCurrency,
      cartTotalCentAmount: cartTotal?.centAmount,
      cartCurrency: cartTotal?.currencyCode,
      direction:
        cartTotal?.currencyCode !== invoiceCurrency
          ? 'currency_mismatch'
          : (cartTotal?.centAmount ?? 0) > invoiceTotalCentAmount
            ? 'order_above_invoice'
            : 'order_below_invoice',
      followUp: 'durable mark for renewals needing review',
    });
  }

  /**
   * Builds the renewal cart, freezes it and checks it holds exactly the expected line (SB3-292, ADR-032).
   *
   * The renewal cart is created under the shopper's customerId, so until it is frozen it is their Active My-Carts
   * cart. Freezing makes every price-affecting edit (add/remove a line, change a quantity) fail in commercetools,
   * and a shopper cannot unfreeze a cart through the My Carts API. The freeze happens after the price re-sync and
   * the address copy (`updateCartAddress` unfreezes a frozen cart), so the check below runs on the cart exactly as
   * it will be ordered. Custom fields stay writable on a frozen cart; that is harmless here because nothing
   * downstream reads the line's subscription tag to decide what to deliver.
   *
   * Every connector write here is versioned, so a shopper edit that lands between two of them usually makes the
   * next write fail with a 409: that error leaves this method, the cart stays Active and unfrozen, and the cycle gets
   * no order (KI-063; SB3-309). The rebuild below covers the other case — an edit the connector's own read already
   * included — by leaving that cart frozen (it is no longer the shopper's active cart) and building a fresh one. No
   * payment or order exists yet, so a rebuild records nothing twice.
   */
  private async buildFrozenRenewalCart(
    originalOrder: Order,
    customer: Customer,
    subscription: Stripe.Subscription,
    invoiceExpanded: StripeInvoiceExpanded,
    expectedLine: RenewalLine,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<Cart> {
    for (let attempt = 1; attempt <= RENEWAL_CART_MAX_ATTEMPTS; attempt++) {
      const newCart = await this.createCartFromOrder(originalOrder, customer, subscription, expectedLine, target);
      // A2: the renewal cart carries the original order's addresses (setCartAddresses); keep its shipping address
      // so every cycle ships where the first order did, instead of to the card's billing address.
      const addressedCart = await this.paymentService.updateCartAddress(
        invoiceExpanded.charge as Stripe.Charge,
        newCart,
        { preserveExistingAddress: true },
      );
      const frozenCart = await freezeCart(addressedCart);
      if (this.renewalCartHoldsOnly(frozenCart, expectedLine)) {
        return frozenCart;
      }
      log.warn('Renewal cart does not hold exactly the expected line; leaving it frozen and rebuilding.', {
        ctCartId: frozenCart.id,
        stripeSubscriptionId: subscription.id,
        invoiceId: invoiceExpanded.id,
        attempt,
        lineItemsCount: frozenCart.lineItems?.length ?? 0,
        customLineItemsCount: frozenCart.customLineItems?.length ?? 0,
      });
    }
    throw new RenewalCartIntegrityError(
      `Renewal cart for subscription ${subscription.id} (invoice ${invoiceExpanded.id}) did not hold exactly the ` +
        `expected line after ${RENEWAL_CART_MAX_ATTEMPTS} attempts; no payment or order was recorded.`,
    );
  }

  /**
   * True when the cart holds the expected line — that SKU at that quantity — and nothing else the shopper could have
   * added: exactly one standard line, no custom line, no shipping method and no discount code. Gift line items
   * (`lineItemMode: 'GiftLineItem'`) are allowed: commercetools adds them through a cart discount, never through an
   * `addLineItem`, and they are free, so they cannot carry goods Stripe was not paid for (the base renewal ordered
   * them too). The connector never sets a shipping method or a discount code on a renewal cart, so either one means a
   * write landed in an unversioned re-read before the freeze — a paid shipping would make the order exceed the charge.
   */
  private renewalCartHoldsOnly(cart: Cart, expectedLine: { sku: string | undefined; quantity: number }): boolean {
    const standardLines = (cart.lineItems ?? []).filter((line) => line.lineItemMode !== 'GiftLineItem');
    return (
      standardLines.length === 1 &&
      (cart.customLineItems ?? []).length === 0 &&
      !cart.shippingInfo &&
      (cart.discountCodes ?? []).length === 0 &&
      !!expectedLine.sku &&
      standardLines[0].variant?.sku === expectedLine.sku &&
      standardLines[0].quantity === expectedLine.quantity
    );
  }

  /**
   * Creates a new cart based on an existing order structure
   */
  private async createCartFromOrder(
    originalOrder: Order,
    customer: Customer,
    subscription: Stripe.Subscription,
    expectedLine: RenewalLine,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<Cart> {
    try {
      const newCart = await this.createNewCartFromOrder(originalOrder, customer, subscription, expectedLine, target);

      log.info(`New cart created from order structure ${originalOrder.id} 
        newCartId: ${newCart.id} 
        customerId: ${customer.id} 
        lineItemsCount: ${newCart.lineItems?.length}
        subscriptionId: ${subscription.id}
        `);

      return newCart;
    } catch (error) {
      log.error(
        `Failed to create cart from order ${originalOrder.id} ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
  }

  /**
   * Creates the renewal cart with the one line Stripe billed (SB3-292, ADR-032).
   *
   * The previous order is used only for the cart's settings and addresses, and for the exact productId/variantId
   * when it already carries the expected variant; otherwise the current variant is added by its SKU. One-time items
   * and the line's subscription tag are never read, so they cannot add goods to a renewal.
   */
  private async createNewCartFromOrder(
    originalOrder: Order,
    customer: Customer,
    subscription: Stripe.Subscription,
    expectedLine: RenewalLine,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<Cart> {
    const cartDraft: CartDraft = {
      currency: originalOrder.totalPrice?.currencyCode || 'USD',
      customerId: customer.id,
      customerEmail: customer.email,
      country: originalOrder.shippingAddress?.country || originalOrder.billingAddress?.country || 'US',
      taxMode: originalOrder.taxMode || 'Platform',
      taxRoundingMode: originalOrder.taxRoundingMode || 'HalfEven',
      taxCalculationMode: originalOrder.taxCalculationMode || 'LineItemLevel',
      priceRoundingMode: originalOrder.priceRoundingMode || 'HalfEven',
    };

    const { sku, quantity } = expectedLine;
    if (!sku) {
      // Without a price identity there is no line Stripe billed that the renewal could carry; never mint an empty
      // or guessed order for a charged cycle.
      log.error('Renewal cannot be rebuilt: the subscription price carries no variant identity.', {
        stripeSubscriptionId: subscription.id,
        orderId: originalOrder.id,
      });
      throw new Error(`Renewal cannot be rebuilt for subscription ${subscription.id}: no price identity.`);
    }

    let newCart = await createCartFromDraft(cartDraft);

    const custom = {
      type: { typeId: 'type' as const, key: typeLineItem.key },
      fields: { [lineItemStripeSubscriptionIdField]: subscription.id },
    };
    const orderLine = originalOrder.lineItems?.find((item: LineItem) => item.variant?.sku === sku);
    const lineItemAction: CartUpdateAction = orderLine
      ? { action: 'addLineItem', productId: orderLine.productId, variantId: orderLine.variant?.id, quantity, custom }
      : { action: 'addLineItem', sku, quantity, custom };

    let cartWithLine: Cart;
    try {
      cartWithLine = await updateCartById(newCart, [lineItemAction]);
    } catch (error) {
      // Same outcome as before this fix (no renewal order), but said loudly: when the price identity is a product
      // id rather than a SKU — written by the price sync, KI-072 — no variant has that SKU and commercetools
      // rejects the add. Recovering the purchased variant is SB3-308.
      log.error('Renewal line could not be added: the subscription price identity does not resolve to a variant.', {
        stripeSubscriptionId: subscription.id,
        ctCartId: newCart.id,
        priceIdentity: sku,
        followUp: 'price sync writes the product id as the variant identity',
        error: redactError(error),
      });
      throw error;
    }
    newCart = await getCartExpanded(cartWithLine.id);
    // The line is priced at what this invoice billed. The subscription is re-synced only when it is still on the
    // billed Price, so a variant change made after the invoice was drafted is never reverted.
    newCart = await this.updateSubscriptionPriceIfNeeded(newCart, subscription, target, expectedLine.billedPrice);

    newCart = await this.setCartAddresses(newCart, originalOrder);

    return newCart;
  }

  /**
   * SB3-285 scale-only correction of a subscription created before ISK/UGX amounts were scaled. Returns the item
   * changes for the items whose Price still carries the unscaled amount, and nothing else:
   * - shipping: identified by its `ct_shipping_price_amount` metadata, not by position; unscaled when `unit_amount`
   *   equals that metadata amount;
   * - product (only when `withProducts`): a Price with the `ct_amount_scaled` marker is skipped; an unmarked one is
   *   judged on its OWN amount (`getScaledProductPriceId`).
   * The replacement is the Price's own amount scaled, what the subscriber agreed to pay, never a changed commercetools
   * price, which is price sync's job. Each item is judged on its own (`scaledPriceIdOf`, inside one try/catch): one
   * that cannot be judged, shipping or product, is logged and never costs the others their correction.
   * For a currency Stripe and commercetools agree on (factor 1) nothing is returned, whatever its prices did.
   */
  private async unscaledItemCorrections(
    subscription: Stripe.Subscription,
    target: StripeTarget = DEFAULT_TARGET,
    withProducts = false,
    originalCart?: Cart,
  ): Promise<Stripe.SubscriptionUpdateParams.Item[]> {
    const corrections: Stripe.SubscriptionUpdateParams.Item[] = [];
    for (const item of subscription.items?.data ?? []) {
      try {
        const scaledPriceId = await this.scaledPriceIdOf(subscription, item, target, withProducts, originalCart);
        if (scaledPriceId) corrections.push({ id: item.id, price: scaledPriceId, quantity: item.quantity ?? 1 });
      } catch (error) {
        log.error('Error judging a subscription item for the amount rescale', {
          errorMessage: error instanceof Error ? error.message : String(error),
          subscriptionId: subscription.id,
          itemId: item.id,
          stripePriceId: item.price?.id,
        });
      }
    }
    return corrections;
  }

  /**
   * The scaled Price one subscription item should move to, or nothing when it stays as it is (SB3-285). Shipping is
   * unscaled when `unit_amount` equals its `ct_shipping_price_amount`; a product Price (only when `withProducts`) is
   * judged by `getScaledProductPriceId` unless it carries the scaled marker. Throws what a Stripe or commercetools
   * read throws: the caller keeps the failure to this item.
   */
  private async scaledPriceIdOf(
    subscription: Stripe.Subscription,
    item: Stripe.SubscriptionItem,
    target: StripeTarget,
    withProducts: boolean,
    originalCart?: Cart,
  ): Promise<string | undefined> {
    const price = item.price;
    if (!price?.currency || stripeAmountFactor(price.currency) === 1) return undefined;

    const shippingAmount = price.metadata?.[METADATA_SHIPPING_PRICE_AMOUNT];
    if (shippingAmount !== undefined) {
      const rawAmount = Number(shippingAmount);
      if (!Number.isInteger(rawAmount) || rawAmount <= 0 || price.unit_amount !== rawAmount) return undefined;
      return await this.getScaledShippingPriceId(price, rawAmount, target);
    }

    // A marked Price was created with the scaled amount: nothing to read, nothing to warn about.
    if (!withProducts || isScaledPrice(price)) return undefined;
    return await this.getScaledProductPriceId(subscription, item, target, originalCart);
  }

  /** Applies the scale-only item changes in one `subscriptions.update`, without proration. No change, no call. */
  private async applyItemCorrections(
    subscription: Stripe.Subscription,
    items: Stripe.SubscriptionUpdateParams.Item[],
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<void> {
    if (!items.length) return;
    const rescale: Stripe.SubscriptionUpdateParams = {
      items,
      proration_behavior: 'none',
      billing_cycle_anchor: 'unchanged',
    };
    await stripeClientFor(target).subscriptions.update(
      subscription.id,
      rescale,
      requestOptionsFor(target, {
        idempotencyKey: idempotencyKey(
          'subscription-rescale',
          [subscription.id, paramsDigest(rescale)],
          target.account,
        ),
      }),
    );
    log.info('Unscaled subscription items rescaled.', {
      subscriptionId: subscription.id,
      items: items.map((item) => ({ id: item.id, price: item.price })),
    });
  }

  /** applyItemCorrections for the shipping item on a renewal: a failure is logged and the renewal goes on (SB3-285). */
  private async applyShippingCorrections(
    subscription: Stripe.Subscription,
    corrections: Stripe.SubscriptionUpdateParams.Item[],
    target: StripeTarget,
  ): Promise<void> {
    try {
      await this.applyItemCorrections(subscription, corrections, target);
    } catch (error) {
      log.error('Error rescaling the unscaled subscription shipping item', {
        errorMessage: error instanceof Error ? error.message : String(error),
        subscriptionId: subscription.id,
      });
    }
  }

  /**
   * The scaled counterpart of an unscaled shipping Price: an active Price with the same shipping method, amount
   * metadata, currency and recurring interval and the scaled `unit_amount` is reused; otherwise one is created as a
   * copy of the unscaled Price with the amount scaled. A retired unscaled Price (`disableStripeShippingPrice`) is
   * searched and copied under its real method id and nickname, never under the retired markers: the copy is active.
   * The unscaled Price is left as it is: other subscriptions may still use it, and the next checkout in its currency
   * retires it.
   */
  private async getScaledShippingPriceId(
    unscaled: Stripe.Price,
    rawAmount: number,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<string> {
    const scaledAmount = toStripeAmount(rawAmount, unscaled.currency);
    const methodId = withoutRetiredMarker(unscaled.metadata?.[METADATA_VARIANT_SKU_FIELD] ?? '');
    const found = await stripeClientFor(target).prices.search(
      {
        query: `metadata['${METADATA_VARIANT_SKU_FIELD}']:'${methodId}' AND
              metadata['${METADATA_SHIPPING_PRICE_AMOUNT}']:'${rawAmount}'`,
      },
      ...requestOptionsArgs(target),
    );
    const reusable = found.data.find(
      (price) =>
        price.active &&
        price.currency === unscaled.currency &&
        price.unit_amount === scaledAmount &&
        hasSameRecurrence(price, unscaled),
    );
    if (reusable) return reusable.id;

    const nickname = withoutRetiredNickname(unscaled.nickname);
    const priceParams: Stripe.PriceCreateParams = {
      currency: unscaled.currency,
      product: typeof unscaled.product === 'string' ? unscaled.product : unscaled.product.id,
      unit_amount: scaledAmount,
      active: true,
      ...(unscaled.recurring
        ? { recurring: { interval: unscaled.recurring.interval, interval_count: unscaled.recurring.interval_count } }
        : {}),
      metadata: { ...(unscaled.metadata ?? {}), [METADATA_VARIANT_SKU_FIELD]: methodId },
      ...(nickname ? { nickname } : {}),
    };
    const created = await stripeClientFor(target).prices.create(
      priceParams,
      requestOptionsFor(target, {
        idempotencyKey: idempotencyKey(
          'shipping-price',
          [methodId, unscaled.id, paramsDigest(priceParams)],
          target.account,
        ),
      }),
    );
    log.info('Scaled Stripe shipping Price created.', { replaces: unscaled.id, stripePriceId: created.id });
    return created.id;
  }

  /**
   * SB3-285: why an unmarked ISK/UGX product Price is left as it is, or nothing when it still carries the unscaled
   * amount. Without the marker the Price was created before amounts were scaled, unless someone copied it by hand. A
   * commercetools amount in the Price's currency says which: its own price (`ct_price_id` in its product; for a
   * price-sync Price, whose SKU is the product id, the master price), or the subscription's original line when that is
   * gone. 1x is unscaled and 100x is scaled: past 10x (the midpoint) it was already corrected.
   */
  private async unmarkedPriceLeaveReason(
    unmarked: { unitAmount: number; currency: string; sku: string; ctProductId: string; ctPriceId: string },
    originalCart?: Cart,
  ): Promise<string | undefined> {
    const { unitAmount, currency, sku, ctProductId, ctPriceId } = unmarked;
    const ctProduct = await getProductById(ctProductId);
    let ctAmount: PaymentAmount | undefined =
      ctProduct && ctPriceId ? getPriceFromProduct(ctProduct, ctPriceId) : undefined;
    if (!ctAmount && sku === ctProductId) ctAmount = await getProductMasterPrice(ctProductId);

    const sameCurrency = (amount?: { currencyCode: string }) => amount?.currencyCode.toLowerCase() === currency;
    const originalAmount = originalCart?.lineItems.find((line) => line.variant.sku === sku)?.price.value;
    const reference = [ctAmount, originalAmount].find(sameCurrency)?.centAmount;
    if (!reference) return 'no commercetools amount tells whether it is unscaled';
    if (unitAmount > reference * 10) return 'it carries no marker, but its amount already looks scaled';
    return undefined;
  }

  /**
   * SB3-285, addPaymentToOrder mode: judges one product item whose Price carries no `ct_amount_scaled` marker, so it
   * was created before amounts were scaled — unless someone scaled it by hand. The reference that tells which is a
   * commercetools amount in the Price's currency: its own price (the Stripe Product's `ct_product_id` names the
   * product, the Price's `ct_price_id`, retired marker stripped, the price; a price-sync Price whose `ct_variant_sku`
   * is the product id stands for the master variant's price), or, when that is gone, the subscription's original cart
   * line of the same SKU. Returns a scaled copy of the Price's OWN amount when `unit_amount` is at most 10× the
   * reference; nothing, with a warning naming the subscription, item and Price, when it already looks scaled, when no
   * reference exists, or when the Price was not created by this connector (no `ct_variant_sku` or no `unit_amount`).
   */
  private async getScaledProductPriceId(
    subscription: Stripe.Subscription,
    item: Stripe.SubscriptionItem,
    target: StripeTarget = DEFAULT_TARGET,
    originalCart?: Cart,
  ): Promise<string | undefined> {
    const price = item.price;
    const leave = (reason: string) => {
      log.warn(`Subscription product item left unscaled: ${reason}.`, {
        subscriptionId: subscription.id,
        itemId: item.id,
        stripePriceId: price.id,
      });
      return undefined;
    };

    const sku = withoutRetiredMarker(price.metadata?.[METADATA_VARIANT_SKU_FIELD] ?? '');
    if (!sku || !price.unit_amount) return leave('its Price was not created by this connector');

    const stripeProductId = typeof price.product === 'string' ? price.product : price.product.id;
    const stripeProduct = await stripeClientFor(target).products.retrieve(
      stripeProductId,
      ...requestOptionsArgs(target),
    );
    const ctProductId = stripeProduct.metadata?.[METADATA_PRODUCT_ID_FIELD];
    if (!ctProductId) return leave('its Stripe Product names no commercetools product');

    const ctPriceId = withoutRetiredMarker(price.metadata?.[METADATA_PRICE_ID_FIELD] ?? '');
    const leaveReason = await this.unmarkedPriceLeaveReason(
      { unitAmount: price.unit_amount, currency: price.currency, sku, ctProductId, ctPriceId },
      originalCart,
    );
    if (leaveReason) return leave(leaveReason);
    const scaledAmount = toStripeAmount(price.unit_amount, price.currency);

    const found = await stripeClientFor(target).prices.search(
      {
        query: `metadata['${METADATA_VARIANT_SKU_FIELD}']:'${sku}' AND
              metadata['${METADATA_PRICE_ID_FIELD}']:'${ctPriceId}'`,
      },
      ...requestOptionsArgs(target),
    );
    const reusable = found.data.find((candidate) =>
      isReusableScaledCopy(candidate, price, stripeProductId, scaledAmount),
    );
    if (reusable) return reusable.id;

    const nickname = withoutRetiredNickname(price.nickname);
    const priceParams: Stripe.PriceCreateParams = {
      currency: price.currency,
      product: stripeProductId,
      unit_amount: scaledAmount,
      ...(price.recurring
        ? { recurring: { interval: price.recurring.interval, interval_count: price.recurring.interval_count } }
        : {}),
      metadata: {
        ...(price.metadata ?? {}),
        [METADATA_VARIANT_SKU_FIELD]: sku,
        [METADATA_PRICE_ID_FIELD]: ctPriceId,
        ...scaledMarker(price.currency),
      },
      ...(nickname ? { nickname } : {}),
      ...(price.tax_behavior ? { tax_behavior: price.tax_behavior } : {}),
    };
    const created = await stripeClientFor(target).prices.create(
      priceParams,
      requestOptionsFor(target, {
        idempotencyKey: idempotencyKey(
          'rescale-price',
          [ctPriceId, price.id, paramsDigest(priceParams)],
          target.account,
        ),
      }),
    );
    log.info('Scaled Stripe product Price created.', { replaces: price.id, stripePriceId: created.id });
    return created.id;
  }

  /**
   * Updates the subscription price in commercetools and Stripe if the line item price
   * differs from the Stripe subscription price.
   * @param cart - The current cart with subscription line items
   * @param subscription - The Stripe subscription to sync prices with
   * @returns The updated cart, or the original cart if no price update was needed
   */
  private async updateSubscriptionPriceIfNeeded(
    cart: Cart,
    subscription: Stripe.Subscription,
    target: StripeTarget = DEFAULT_TARGET,
    billedPrice?: Stripe.Price,
  ): Promise<Cart> {
    const subscriptionPrice = billedPrice ?? subscription.items.data[0].price;
    const subscriptionLineItem = this.findSubscriptionLineItem(cart);

    // SB3-285: the shipping item is checked on its own, whatever the product does. Scale-only: it is re-priced only
    // when its Price still carries the unscaled ISK/UGX amount. A failure is logged and the renewal goes on.
    let shippingCorrections: Stripe.SubscriptionUpdateParams.Item[] = [];
    try {
      shippingCorrections = await this.unscaledItemCorrections(subscription, target);
    } catch (error) {
      log.error('Error rescaling the unscaled subscription shipping item', {
        errorMessage: error instanceof Error ? error.message : String(error),
        subscriptionId: subscription.id,
      });
    }

    if (
      toStripeAmount(subscriptionLineItem.price.value.centAmount, subscriptionLineItem.price.value.currencyCode) ===
      subscriptionPrice.unit_amount
    ) {
      await this.applyShippingCorrections(subscription, shippingCorrections, target);
      return cart;
    }

    //If the subscription price is different from the original order price, use the external
    // price to add the value charged to the client in the comercetools payment
    const updateItemActions: CartUpdateAction[] = [
      {
        action: 'setLineItemPrice',
        lineItemId: subscriptionLineItem.id,
        externalPrice: {
          centAmount: fromStripeAmount(subscriptionPrice.unit_amount || 0, subscriptionPrice.currency),
          currencyCode: subscriptionPrice.currency.toUpperCase(),
          fractionDigits: subscriptionLineItem.price.value.fractionDigits,
        },
      },
    ];

    let newCart = await updateCartById(cart, updateItemActions);
    newCart = await getCartExpanded(newCart.id);
    if (subscriptionPrice.id !== subscription.items.data[0].price.id) {
      // SB3-292: the subscription moved off the billed Price after the invoice was drafted (a variant change); the
      // renewal is priced at what was billed, and the subscription's new Price is left as it is.
      log.info(
        'Renewal priced at the billed Price; the subscription has since moved to another Price, not re-synced.',
        {
          stripeSubscriptionId: subscription.id,
          billedPriceId: subscriptionPrice.id,
          currentPriceId: subscription.items.data[0].price.id,
        },
      );
      await this.applyShippingCorrections(subscription, shippingCorrections, target);
      return newCart;
    }

    try {
      const amountPlanned: PaymentAmount = {
        centAmount: subscriptionLineItem.price.value.centAmount || 0,
        currencyCode: subscriptionLineItem.price.value.currencyCode,
        fractionDigits: subscriptionLineItem.price.value.fractionDigits,
      };

      const subscriptionPriceId = await this.getCreateSubscriptionPriceId(newCart, amountPlanned, target);

      /* If using Stripe Test Clock, wait for 9 seconds to allow clock advancement in test environments.
      This helps ensure Stripe's test clock events are processed before updating the subscription.
      Uncomment this line for testing purposes when using Stripe Test Clock.
      await new Promise((resolve) => setTimeout(resolve, 9000));
      */

      const priceChange: Stripe.SubscriptionUpdateParams = {
        items: [
          {
            id: subscription.items.data[0].id,
            price: subscriptionPriceId,
            quantity: subscriptionLineItem.quantity || 1,
          },
          ...shippingCorrections,
        ],
        proration_behavior: 'none',
        billing_cycle_anchor: 'unchanged',
      };
      await stripeClientFor(target).subscriptions.update(
        subscription.id,
        priceChange,
        requestOptionsFor(target, {
          idempotencyKey: idempotencyKey(
            'subscription-price',
            [subscription.id, subscriptionPrice.id, paramsDigest(priceChange)],
            target.account,
          ),
        }),
      );
    } catch (error) {
      log.error(`Error getting subscription price ${error instanceof Error ? error.message : String(error)}`);
    }

    return newCart;
  }

  /**
   * Sets the shipping and billing addresses on a cart from the original order.
   * @param cart - The cart to update with addresses
   * @param originalOrder - The original order containing the addresses to copy
   * @returns The updated cart with addresses, or the original cart if no addresses were set
   */
  private async setCartAddresses(cart: Cart, originalOrder: Order): Promise<Cart> {
    const addressActions: CartUpdateAction[] = [];

    if (originalOrder.shippingAddress) {
      addressActions.push({
        action: 'setShippingAddress',
        address: originalOrder.shippingAddress,
      });
    }

    if (originalOrder.billingAddress) {
      addressActions.push({
        action: 'setBillingAddress',
        address: originalOrder.billingAddress,
      });
    }

    if (addressActions.length === 0) {
      return cart;
    }

    return updateCartById(cart, addressActions);
  }
}
