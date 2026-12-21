import { PaymentRequestSchemaDTO } from '../../dtos/stripe-payment.dto';
import {
  Cart,
  CommercetoolsCartService,
  CommercetoolsOrderService,
  CommercetoolsPaymentService,
  TransactionData,
} from '@commercetools/connect-payments-sdk';
import { PSPInteraction } from '@commercetools/connect-payments-sdk/dist/commercetools/types/payment.type';
import type { StripeTarget } from '../credentials/account-resolver';

export interface StripePaymentServiceOptions {
  ctCartService: CommercetoolsCartService;
  ctPaymentService: CommercetoolsPaymentService;
  ctOrderService: CommercetoolsOrderService;
}

export interface CtPaymentCreationServiceOptions {
  ctCartService: CommercetoolsCartService;
  ctPaymentService: CommercetoolsPaymentService;
}

export type CreatePayment = {
  data: PaymentRequestSchemaDTO;
};
export type CaptureMethod = 'automatic' | 'automatic_async' | 'manual';

export type StripeEventUpdatePayment = {
  id: string;
  pspReference: string;
  transactions: TransactionData[];
  paymentMethod?: string;
  pspInteraction?: PSPInteraction;
};

export enum StripeEvent {
  PAYMENT_INTENT__SUCCEEDED = 'payment_intent.succeeded',
  PAYMENT_INTENT__CANCELED = 'payment_intent.canceled',
  PAYMENT_INTENT__REQUIRED_ACTION = 'payment_intent.requires_action',
  PAYMENT_INTENT__PROCESSING = 'payment_intent.processing',
  PAYMENT_INTENT__PAYMENT_FAILED = 'payment_intent.payment_failed',
  PAYMENT_INTENT__PARTIALLY_FUNDED = 'payment_intent.partially_funded',
  CUSTOMER_CASH_BALANCE_TRANSACTION__CREATED = 'customer_cash_balance_transaction.created',
  /**
   * Reports the charge's running total (`amount_refunded`), not which refund happened, and fires when a Refund is
   * CREATED, not when it settles. It writes nothing since ADR-034: the refund.* events below own the Refund
   * transaction. Still registered and answered, so an endpoint that sends it is not failing deliveries.
   */
  CHARGE__REFUNDED = 'charge.refunded',
  /**
   * The owners of the Refund transaction (ADR-034). Each names ONE refund — its own `re_` id, its own amount and its
   * status — so each refund is one transaction whose state follows the refund: created `pending` (or
   * `requires_action`) → `succeeded`, `failed` or `canceled`; and a succeeded refund that the customer's bank sends
   * back returns to `requires_action`. Measured 2026-08-05: a card refund is created `succeeded`, a bank-transfer
   * refund `pending`, and refund.updated carries the terminal status on both rails. refund.failed fires on failure
   * as well; the handler reads the refund's current state, so the redundancy is harmless.
   */
  REFUND__CREATED = 'refund.created',
  REFUND__UPDATED = 'refund.updated',
  REFUND__FAILED = 'refund.failed',
  CHARGE__CAPTURED = 'charge.captured',
  CHARGE__SUCCEEDED = 'charge.succeeded',
  CHARGE__UPDATED = 'charge.updated',
}

export enum StripeSubscriptionEvent {
  INVOICE_PAID = 'invoice.paid',
  INVOICE_PAYMENT_FAILED = 'invoice.payment_failed',
  CUSTOMER_SUBSCRIPTION_DELETED = 'customer.subscription.deleted', //TODO when canceled subscription
  INVOICE_UPCOMING = 'invoice.upcoming',
}

export enum PaymentStatus {
  FAILURE = 'Failure',
  SUCCESS = 'Success',
  PENDING = 'Pending',
  INITIAL = 'Initial',
}

export enum OrderPaymentState {
  PAID = 'Paid',
  FAILED = 'Failed',
}

export interface CreateOrderProps {
  cart: Cart;
  subscriptionId?: string;
  paymentIntentId?: string;
  paymentState?: OrderPaymentState;
  /** When set, the order is created pinned to this exact cart version (optimistic-locking guard).
   *  Omitted by callers that don't need snapshot pinning (e.g. subscription flows) → legacy re-read. */
  expectedVersion?: number;
  /** The account of the PaymentIntent and the Subscription the order id is written to. Absent: the default target. */
  target?: StripeTarget;
}
