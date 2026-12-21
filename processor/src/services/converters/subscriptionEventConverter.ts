import { TransactionData, Money, Payment } from '@commercetools/connect-payments-sdk';

import Stripe from 'stripe';
import {
  PaymentStatus,
  StripeEvent,
  StripeEventUpdatePayment,
  StripeSubscriptionEvent,
} from '../types/stripe-payment.type';
import { PaymentTransactions } from '../../dtos/operations/payment-intents.dto';
import { wrapStripeError } from '../../clients/stripe.client';
import { StripeInvoiceExpanded } from '../types/stripe-subscription.type';
import { fromStripeAmount } from '../../stripe-amount';

export class SubscriptionEventConverter {
  public convert(
    opts: Stripe.Event,
    invoice: StripeInvoiceExpanded,
    isPaymentChargePending: boolean,
    payment: Payment,
  ): StripeEventUpdatePayment {
    // Subscription transactions are keyed by the Stripe invoice id (in_): the invoice is the canonical
    // reference for each billing cycle and lets CT transactions reconcile against Stripe invoices.
    // On the Stripe API in use (basil/clover) invoice.payment_intent is not populated, so this falls
    // through to invoice.id; the payment_intent branch is retained only for older API versions.
    // invoice.id is always defined when retrieved from Stripe API.
    let paymentIntentId: string = invoice.id!;
    let paymentMethod: string | undefined;

    if (invoice.payment_intent) {
      const invoicePaymentIntent = invoice.payment_intent as Stripe.PaymentIntent;
      const invoiceCharge = invoice.charge as Stripe.Charge;
      paymentIntentId = invoicePaymentIntent.id;
      paymentMethod = (invoiceCharge.payment_method_details?.type as string) || '';
    }

    if (isPaymentChargePending) {
      paymentIntentId = invoice.id!;
    }

    // Check if invoice is paid without payment_intent or charge (e.g., applied balance)
    const invoicePaid = (invoice as unknown as { paid?: boolean }).paid;
    if (invoicePaid && !invoice.payment_intent && !invoice.charge) {
      paymentMethod = 'Stripe Applied Balance';
    }

    return {
      id: payment.id,
      pspReference: paymentIntentId,
      paymentMethod: paymentMethod,
      pspInteraction: {
        response: JSON.stringify(opts),
      },
      transactions: this.populateTransactions(opts, paymentIntentId, invoice, isPaymentChargePending),
    };
  }

  private populateTransactions(
    event: Stripe.Event,
    paymentIntentId: string,
    invoice: StripeInvoiceExpanded,
    isPaymentChargePending: boolean,
  ): TransactionData[] {
    switch (event.type) {
      case StripeSubscriptionEvent.INVOICE_PAID:
        if (isPaymentChargePending) {
          return [
            {
              type: PaymentTransactions.CHARGE,
              state: PaymentStatus.SUCCESS,
              amount: this.populateAmount(invoice),
              interactionId: paymentIntentId,
            },
          ];
        } else {
          return [
            {
              type: PaymentTransactions.AUTHORIZATION,
              state: PaymentStatus.SUCCESS,
              amount: this.populateAmount(invoice),
              interactionId: paymentIntentId,
            },
            {
              type: PaymentTransactions.CHARGE,
              state: PaymentStatus.SUCCESS,
              amount: this.populateAmount(invoice),
              interactionId: paymentIntentId,
            },
          ];
        }
      case StripeSubscriptionEvent.INVOICE_PAYMENT_FAILED:
        if (isPaymentChargePending) {
          return [
            {
              type: PaymentTransactions.CHARGE,
              state: PaymentStatus.FAILURE,
              amount: this.populateFailedAmount(invoice),
              interactionId: paymentIntentId,
            },
          ];
        } else {
          return [
            {
              type: PaymentTransactions.AUTHORIZATION,
              state: PaymentStatus.FAILURE,
              amount: this.populateFailedAmount(invoice),
              interactionId: paymentIntentId,
            },
            {
              type: PaymentTransactions.CHARGE,
              state: PaymentStatus.FAILURE,
              amount: this.populateFailedAmount(invoice),
              interactionId: paymentIntentId,
            },
          ];
        }
      case StripeEvent.CHARGE__REFUNDED:
        // No transaction (ADR-034). A refund is recorded from refund.created / refund.updated, which name the refund,
        // its own amount and its status. charge.refunded names only the charge's running total, and a refund is
        // never a Chargeback: a Chargeback comes only from a dispute, which this connector does not model
        // (business-rules/refunds-and-disputes.md Rules 1-2).
        return [];
      /*case StripeSubscriptionEvent.PAYMENT_INTENT__CANCELED:
        return [
          {
            type: PaymentTransactions.AUTHORIZATION,
            state: PaymentStatus.FAILURE,
            amount: this.populateAmount(event),
            interactionId: paymentIntentId,
          },
          {
            type: PaymentTransactions.CANCEL_AUTHORIZATION,
            state: PaymentStatus.SUCCESS,
            amount: this.populateAmount(event),
            interactionId: paymentIntentId,
          },
        ];*/

      /*
      case StripeEvent.PAYMENT_INTENT__PAYMENT_FAILED:
        return [
          {
            type: PaymentTransactions.AUTHORIZATION,
            state: PaymentStatus.FAILURE,
            amount: this.populateAmount(event),
            interactionId: paymentIntentId,
          },
        ];*/
      case StripeEvent.CHARGE__SUCCEEDED:
        if (event.data.object.captured) return [];
        return [
          {
            type: PaymentTransactions.AUTHORIZATION,
            state: PaymentStatus.SUCCESS,
            amount: this.populateAmount(invoice),
            interactionId: paymentIntentId,
          },
        ];
      default: {
        const error = `Unsupported event ${event.type}`;
        throw wrapStripeError(new Error(error));
      }
    }
  }

  private populateAmount(invoice: StripeInvoiceExpanded): Money {
    return {
      centAmount: fromStripeAmount(invoice.amount_paid, invoice.currency),
      currencyCode: invoice.currency.toUpperCase(),
    };
  }

  private populateFailedAmount(invoice: StripeInvoiceExpanded): Money {
    return {
      centAmount: fromStripeAmount(invoice.amount_due, invoice.currency),
      currencyCode: invoice.currency.toUpperCase(),
    };
  }

  private getCtPaymentId(invoice: StripeInvoiceExpanded): string {
    return invoice.parent?.subscription_details?.metadata?.ctPaymentId ?? '';
  }
}
