import { Cart, Money, Payment } from '@commercetools/connect-payments-sdk';
import { PaymentAmount } from '@commercetools/connect-payments-sdk/dist/commercetools/types/payment.type';
import type { StripeTarget } from '../credentials/account-resolver';

export interface PaymentCreationProps {
  cart: Cart;
  amountPlanned: Money;
  interactionId?: string;
  isSubscription?: boolean;
  /**
   * The Stripe account the payment lives in, recorded on its initial transaction in multi-account mode. Absent: the
   * default account, which is never recorded.
   */
  account?: string;
}

export interface HandleCtPaymentCreationProps {
  cart: Cart;
  amountPlanned: PaymentAmount;
  interactionId: string;
  subscriptionId?: string;
  /**
   * The Stripe PaymentIntent id (pi_) whose metadata must be updated (cart/customer/payment/project/
   * subscription ids). Kept separate from `interactionId` because subscription transactions are keyed
   * by the invoice id (in_): the CT payment/transactions use `interactionId`, while the Stripe PI
   * metadata is written against this id. If omitted, falls back to `interactionId` when it is a pi_.
   */
  paymentIntentId?: string;
  /** The account the PaymentIntent lives in. Absent: the default target. */
  target?: StripeTarget;
}

export interface UpdatePaymentMetadataProps {
  cart: Cart;
  ctPaymentId: string;
  paymentIntentId?: string;
  subscriptionId?: string;
  /** The account the PaymentIntent and the Subscription live in. Absent: the default target. */
  target?: StripeTarget;
}

export interface UpdateSubscriptionPaymentTransactionsProps {
  payment: Payment;
  interactionId: string;
  subscriptionId: string;
  isPending?: boolean;
}

export interface HandlePaymentSubscriptionProps {
  cart: Cart;
  amountPlanned: Money;
  interactionId: string;
  /** The account recorded on the payment this one renews, as stored. Absent: the default account. */
  account?: string;
}
