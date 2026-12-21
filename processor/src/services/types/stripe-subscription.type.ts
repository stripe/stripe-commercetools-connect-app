import {
  Cart,
  CommercetoolsCartService,
  CommercetoolsOrderService,
  CommercetoolsPaymentService,
  LineItem,
  ShippingInfo,
} from '@commercetools/connect-payments-sdk';
import { PaymentAmount } from '@commercetools/connect-payments-sdk/dist/commercetools/types/payment.type';
import Stripe from 'stripe';
import type { StripeTarget } from '../credentials/account-resolver';

export interface ExtendedPaymentAmount extends PaymentAmount {
  totalCentAmount: number;
}

/**
 * Extended Invoice type that includes expanded properties.
 * When using expand: ['payment_intent', 'parent.subscription_details.subscription', 'charge'] in Stripe API calls,
 * these properties are returned as full objects instead of string IDs.
 * Stripe API 2025-12-15.clover moved subscription data under invoice.parent.subscription_details.
 */
export interface StripeInvoiceExpanded extends Omit<Stripe.Invoice, 'payment_intent' | 'charge' | 'parent'> {
  payment_intent?: Stripe.PaymentIntent | string | null;
  charge?: Stripe.Charge | string | null;
  confirmation_secret?: { client_secret: string; type: string } | null;
  parent?: {
    subscription_details?: {
      metadata?: Stripe.Metadata | null;
      subscription?: Stripe.Subscription | string | null;
    } | null;
  } | null;
}

export interface StripeSubscriptionServiceOptions {
  ctCartService: CommercetoolsCartService;
  ctPaymentService: CommercetoolsPaymentService;
  ctOrderService: CommercetoolsOrderService;
}

export interface SubscriptionAttributes {
  description: string;
  recurring_interval: Stripe.PriceCreateParams.Recurring.Interval;
  recurring_interval_count: number;
  off_session: boolean;
  collection_method: Stripe.SubscriptionCreateParams.CollectionMethod;
  days_until_due?: number;
  cancel_at_period_end?: boolean;
  cancel_at?: string;
  billing_cycle_anchor_day?: number;
  billing_cycle_anchor_time?: string;
  billing_cycle_anchor_date?: string;
  trial_period_days?: number;
  trial_end_date?: string;
  missing_payment_method_at_trial_end?: Stripe.SubscriptionCreateParams.TrialSettings.EndBehavior.MissingPaymentMethod;
  proration_behavior?: Stripe.SubscriptionCreateParams.ProrationBehavior;
}

export interface CreateStripePriceProps {
  amount: PaymentAmount;
  product: LineItem;
  stripeProductId: string;
  attributes: SubscriptionAttributes;
  /** The Stripe price this one replaces, when the existing price was deactivated or found inactive. */
  replacesPriceId?: string;
  /** The account the price is created in. Absent: the default target. */
  target?: StripeTarget;
}

export interface CreateStripeShippingPriceProps {
  shipping: ShippingInfo;
  stripeProductId: string;
  attributes: SubscriptionAttributes;
  /** The Stripe price this one replaces, when the existing price was deactivated or found inactive. */
  replacesPriceId?: string;
  /** The account the price is created in. Absent: the default target. */
  target?: StripeTarget;
}

export interface CreateSetupIntentProps {
  cart: Cart;
  stripeCustomerId: string;
  offSession?: boolean;
  /** The account the SetupIntent is created in. Absent: the default target. */
  target?: StripeTarget;
}

export interface GetCurrentPaymentProps {
  paymentReference: string;
  invoice: Stripe.Invoice;
  subscriptionParams: Stripe.SubscriptionCreateParams;
}

export interface UpdateSubscriptionMetadataProps {
  subscriptionId: string;
  cart?: Cart;
  ctPaymentId?: string;
  customerId?: string;
  orderId?: string;
  /** The account the subscription lives in. Absent: the default target. */
  target?: StripeTarget;
}

export interface BasicSubscriptionData {
  cart: Cart;
  stripeCustomerId: string;
  /** The account this purchase goes to: the cart's account (resolveCartTarget), resolved once. */
  target: StripeTarget;
  subscriptionParams: Stripe.SubscriptionCreateParams;
  billingAddress?: string;
  merchantReturnUrl: string;
}

export interface FullSubscriptionData extends BasicSubscriptionData {
  lineItemAmount: PaymentAmount;
  amountPlanned: PaymentAmount;
  priceId: string;
  shippingPriceId?: string;
}
