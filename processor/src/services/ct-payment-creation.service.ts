import { Cart, CommercetoolsCartService, CommercetoolsPaymentService } from '@commercetools/connect-payments-sdk';
import { PaymentTransactions } from '../dtos/operations/payment-intents.dto';
import { getConfig } from '../config/config';
import { CtPaymentCreationServiceOptions } from './types/stripe-payment.type';
import { PaymentOutcome } from '../dtos/stripe-payment.dto';
import { paymentInterfaceOfThisConnector } from '../libs/fastify/context/context';
import { log } from '../libs/logger';
import {
  METADATA_CART_ID_FIELD,
  METADATA_CUSTOMER_ID_FIELD,
  METADATA_PAYMENT_ID_FIELD,
  METADATA_PROJECT_KEY_FIELD,
  METADATA_STORE_KEY_FIELD,
  METADATA_SUBSCRIPTION_ID_FIELD,
} from '../constants';
import { idempotencyKey, paramsDigest } from '../utils';
import {
  stripeAccountFieldName,
  stripeCartIdFieldName,
  transactionStripeAccountCustomType,
} from '../custom-types/custom-types';
import {
  DEFAULT_TARGET,
  requestOptionsArgs,
  requestOptionsFor,
  StripeTarget,
  stripeClientFor,
} from './credentials/account-resolver';
import { CartWithStore } from './payment-behavior-resolver';
import {
  HandleCtPaymentCreationProps,
  HandlePaymentSubscriptionProps,
  PaymentCreationProps,
  UpdatePaymentMetadataProps,
  UpdateSubscriptionPaymentTransactionsProps,
} from './types/ct-payment-creation.type';
import { StripeInvoiceExpanded } from './types/stripe-subscription.type';

/**
 * What the connector records on a Payment's initial transaction in multi-account mode (ADR-029). Always the cart the
 * Payment is created for, the default account included: a Payment counts for a cart's account only on that cart. The
 * account only when one is named: no account field means the default account, as on a Payment from before. With the
 * mode off nothing is recorded, as before.
 */
const initialTransactionCustom = (cartId: string, account: string | undefined) => ({
  type: { typeId: 'type' as const, key: transactionStripeAccountCustomType.key },
  fields: {
    [stripeCartIdFieldName]: cartId,
    ...(account !== undefined && { [stripeAccountFieldName]: account }),
  },
});

export class CtPaymentCreationService {
  private ctCartService: CommercetoolsCartService;
  private ctPaymentService: CommercetoolsPaymentService;

  constructor(opts: CtPaymentCreationServiceOptions) {
    this.ctCartService = opts.ctCartService;
    this.ctPaymentService = opts.ctPaymentService;
  }

  public async createCtPayment({ cart, amountPlanned, interactionId, account }: PaymentCreationProps): Promise<string> {
    const { multiAccountEnabled } = getConfig();
    const response = await this.ctPaymentService.createPayment({
      amountPlanned,
      interfaceId: interactionId,
      paymentMethodInfo: {
        paymentInterface: paymentInterfaceOfThisConnector(),
        //...(isSubscription && { method: 'subscription' }), //remove this line if you want to update the payment method for subscriptions with the payment method used in the Stripe webhook event charge.succeeded
      },
      ...(cart.customerId
        ? { customer: { typeId: 'customer', id: cart.customerId } }
        : cart.anonymousId
          ? { anonymousId: cart.anonymousId }
          : null),
      transactions: [
        {
          type: PaymentTransactions.AUTHORIZATION,
          amount: amountPlanned,
          state: PaymentOutcome.INITIAL,
          interactionId,
          ...(multiAccountEnabled && { custom: initialTransactionCustom(cart.id, account) }),
        },
      ],
    });

    return response.id;
  }

  public async addCtPayment(cart: Cart, ctPaymentId: string): Promise<void> {
    await this.ctCartService.addPayment({
      resource: {
        id: cart.id,
        version: cart.version,
      },
      paymentId: ctPaymentId,
    });
  }

  public async handleCtPaymentCreation({
    cart,
    amountPlanned,
    interactionId,
    subscriptionId,
    paymentIntentId,
    target = DEFAULT_TARGET,
  }: HandleCtPaymentCreationProps): Promise<string> {
    const ctPaymentId = await this.createCtPayment({
      cart,
      amountPlanned,
      interactionId,
      account: target.account,
    });

    await this.addCtPayment(cart, ctPaymentId);

    log.info(`Commercetools Payment and initial transaction created.`, {
      ctCartId: cart.id,
      ctPaymentId,
      interactionId,
    });

    // The CT payment/transactions are keyed by `interactionId` (the invoice id for subscriptions),
    // but the Stripe PaymentIntent metadata must be written against the real pi_. Prefer the explicit
    // `paymentIntentId`; fall back to `interactionId` only when it already is a pi_ (non-subscription).
    const stripePaymentIntentId = paymentIntentId ?? (interactionId.startsWith('pi_') ? interactionId : undefined);

    await this.updatePaymentMetadata({
      cart,
      ctPaymentId,
      paymentIntentId: stripePaymentIntentId,
      subscriptionId,
      target,
    });

    return ctPaymentId;
  }

  public async updatePaymentMetadata({
    cart,
    ctPaymentId,
    paymentIntentId,
    subscriptionId,
    target = DEFAULT_TARGET,
  }: UpdatePaymentMetadataProps): Promise<void> {
    const requests: Promise<unknown>[] = [];
    if (paymentIntentId) {
      const metadata = {
        ...(subscriptionId
          ? {
              ...this.getPaymentMetadata(cart),
              [METADATA_SUBSCRIPTION_ID_FIELD]: subscriptionId,
            }
          : null),
        [METADATA_PAYMENT_ID_FIELD]: ctPaymentId,
      };
      const updatePaymentIntent = stripeClientFor(target).paymentIntents.update(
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
      requests.push(updatePaymentIntent);
    }

    if (subscriptionId) {
      const metadata = { [METADATA_PAYMENT_ID_FIELD]: ctPaymentId };
      const updateSubscription = stripeClientFor(target).subscriptions.update(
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
      requests.push(updateSubscription);
    }

    if (!requests.length) {
      log.warn(`No Payment intent or Subscription ID provided for metadata update. Skipping update.`);
      return;
    }

    await Promise.all(requests);
    log.info(`Stripe Payment id metadata has been updated successfully.`);
  }

  public getPaymentMetadata(cart: Cart): Record<string, string> {
    const { projectKey, multiAccountEnabled } = getConfig();
    const storeKey = (cart as CartWithStore).store?.key;
    return {
      [METADATA_CART_ID_FIELD]: cart.id,
      [METADATA_PROJECT_KEY_FIELD]: projectKey,
      ...(cart.customerId ? { [METADATA_CUSTOMER_ID_FIELD]: cart.customerId } : null),
      // Multi-account mode only: with it off the metadata, and every idempotency key digested from it, stays as before.
      ...(multiAccountEnabled && storeKey ? { [METADATA_STORE_KEY_FIELD]: storeKey } : null),
    };
  }

  public async updateSubscriptionPaymentTransactions({
    payment,
    interactionId,
    subscriptionId,
    isPending = false,
  }: UpdateSubscriptionPaymentTransactionsProps) {
    await this.ctPaymentService.updatePayment({
      id: payment.id,
      pspReference: interactionId,
      transaction: {
        interactionId: interactionId,
        type: PaymentTransactions.AUTHORIZATION,
        amount: payment.amountPlanned,
        state: 'Success',
      },
    });

    await this.ctPaymentService.updatePayment({
      id: payment.id,
      pspReference: interactionId,
      transaction: {
        interactionId: interactionId,
        type: PaymentTransactions.CHARGE,
        amount: payment.amountPlanned,
        state: isPending ? 'Pending' : 'Success',
      },
    });
    log.info(`Payment for Subscription "${subscriptionId}" has been confirmed.`, {
      ctPaymentId: payment.id,
      interactionId,
    });
  }

  public async getStripeInvoiceExpanded(
    invoiceId: string,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<StripeInvoiceExpanded> {
    try {
      const invoice = await stripeClientFor(target).invoices.retrieve(
        invoiceId,
        {
          // The billed line's Price (SB3-292, ADR-032): the renewal ships the variant, and is priced at the amount,
          // this invoice billed — not the subscription's current Price. Same read, no extra Stripe call.
          expand: [
            'payment_intent',
            'parent.subscription_details.subscription',
            'charge',
            'lines.data.pricing.price_details.price',
          ],
        },
        ...requestOptionsArgs(target),
      );
      if (invoice.lines?.has_more) {
        // SB3-292 (ADR-032): the retrieve embeds only the first 10 lines, and Stripe lists pending items — prorations
        // included — before the subscription items, so a cycle invoice after several mid-cycle changes has its period
        // line past them (measured: 12 prorations, the period line 13th of 14). Every line is read, with the same Price
        // expand, before anything decides on them. No extra call when the invoice has 10 lines or fewer.
        const allLines = await stripeClientFor(target)
          .invoices.listLineItems(
            invoiceId,
            { limit: 100, expand: ['data.pricing.price_details.price'] },
            ...requestOptionsArgs(target),
          )
          .autoPagingToArray({ limit: 10000 });
        invoice.lines = { ...invoice.lines, data: allLines, has_more: false };
      }
      return invoice as StripeInvoiceExpanded;
    } catch (err) {
      log.error(`Failed to retrieve invoice: ${err}`);
      throw new Error(`Failed to retrieve invoice id: ${invoiceId}.`);
    }
  }

  public async handleCtPaymentSubscription({
    cart,
    amountPlanned,
    interactionId,
    account,
  }: HandlePaymentSubscriptionProps): Promise<string> {
    const ctPaymentId = await this.createCtPayment({
      cart,
      amountPlanned,
      interactionId,
      account,
    });

    log.info(`Commercetools Subscription Payment transaction initial created.`, {
      ctCartId: cart.id,
      ctPaymentId,
      interactionId,
    });

    return ctPaymentId;
  }
}
