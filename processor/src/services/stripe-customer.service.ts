import Stripe from 'stripe';
import {
  CommercetoolsCartService,
  CommercetoolsPaymentService,
  ErrorInvalidOperation,
  Errorx,
} from '@commercetools/connect-payments-sdk';
import {
  Address,
  Cart,
  Customer,
  CustomerSetCustomFieldAction,
  CustomerSetCustomTypeAction,
  Payment,
} from '@commercetools/platform-sdk';
import { getConfig } from '../config/config';
import { CustomerResponseSchemaDTO } from '../dtos/stripe-payment.dto';
import { getCartIdFromContext } from '../libs/fastify/context/context';
import { wrapStripeError } from '../clients/stripe.client';
import { log } from '../libs/logger';
import {
  stripeCustomerIdFieldName,
  stripeCustomerIdCustomType,
  stripeCustomerIdsByAccountCustomType,
  stripeCustomerIdsByAccountFieldName,
} from '../custom-types/custom-types';
import { idempotencyKey, isConcurrentModificationError, isValidUUID, paramsDigest, redactError } from '../utils';
import { getCustomFieldUpdateActions } from './commerce-tools/custom-type-helper';
import { getCustomerById, updateCustomerById } from './commerce-tools/customer-client';
import { METADATA_CUSTOMER_ID_FIELD } from '../constants';
import {
  customerMapKey,
  DEFAULT_TARGET,
  isConnectorPaymentOfCart,
  parseMapObject,
  readCustomerIdsByAccount,
  requestOptionsArgs,
  requestOptionsFor,
  Resolution,
  resolveForPayment,
  resolveForStore,
  stripeClientFor,
  StripeTarget,
} from './credentials/account-resolver';
import { CartWithStore } from './payment-behavior-resolver';

/** What a saved Stripe customer id is in its account, with multi-account mode on. */
export type SavedCustomerStatus = 'valid' | 'not-this-customer' | 'gone';

export class StripeCustomerService {
  private ctCartService: CommercetoolsCartService;
  private ctPaymentService: CommercetoolsPaymentService;

  constructor(ctCartService: CommercetoolsCartService, ctPaymentService: CommercetoolsPaymentService) {
    this.ctCartService = ctCartService;
    this.ctPaymentService = ctPaymentService;
  }

  /**
   * The account a purchase from this cart goes to (ADR-029). A cart that already has a Payment this connector created
   * for it stays on the account recorded on those Payments, whatever its store's routing says now: reassigning a store
   * affects new carts only. A cart with none follows its store's routing. A store that cannot take payments, or a recorded account
   * that cannot be used, is refused here, before any Stripe call, and never sent to another account instead. With
   * multi-account mode off, the default target, and nothing is read.
   */
  public async resolveCartTarget(cart: Cart): Promise<StripeTarget> {
    const storeKey = (cart as CartWithStore).store?.key;
    const recorded = await this.resolveFromCartPayments(cart);
    if (recorded?.ok) return recorded.target;
    if (recorded) {
      log.error(
        "[STRIPE_CART_ACCOUNT_REFUSED] This cart already has a payment on a Stripe account that cannot be used. Refused; never sent to the store's current account.",
        { ctCartId: cart.id, storeKey: storeKey ?? null, reason: recorded.reason },
      );
      throw new ErrorInvalidOperation('This cart cannot be paid: its earlier payment cannot be continued.');
    }
    const resolution = await resolveForStore(storeKey);
    if (resolution.ok) return resolution.target;
    log.error('[STRIPE_STORE_REFUSED] The store of this cart cannot take payments.', {
      ctCartId: cart.id,
      storeKey: storeKey ?? null,
      reason: resolution.reason,
    });
    throw new ErrorInvalidOperation('This cart cannot be paid: its store is not set up for payments.');
  }

  /**
   * The account of a cart that already has a Payment of this connector created for it (isConnectorPaymentOfCart): the
   * account recorded on those Payments, none recorded being the default account (resolveForPayment). Refused when a
   * recorded account is not configured, or when two of them disagree. Undefined with multi-account mode off, or when
   * the cart has no such Payment. Any other Payment is ignored and never counts as a disagreement: a gift card or
   * another connector's Payment says nothing about the Stripe account, a shopper must not choose it with a Payment of
   * their own or one moved from another of their carts, and a Payment from before the connector recorded the cart
   * follows the store's routing. A Payment that cannot be read fails the request instead of being skipped, since
   * skipping it could send the cart to its store's current account.
   */
  private async resolveFromCartPayments(cart: Cart): Promise<Resolution | undefined> {
    if (!getConfig().multiAccountEnabled) return undefined;
    const references = cart.paymentInfo?.payments ?? [];
    if (references.length === 0) return undefined;
    const payments = await Promise.all(references.map(({ id }) => this.readCartPayment(cart.id, id)));
    const own = payments.filter((payment) => isConnectorPaymentOfCart(payment, cart.id));
    if (own.length === 0) return undefined;
    const resolutions = await Promise.all(own.map((payment) => resolveForPayment(payment)));
    const refusal = resolutions.find((resolution) => !resolution.ok);
    if (refusal) return refusal;
    const accounts = new Set(resolutions.map((resolution) => (resolution.ok ? resolution.target.account : undefined)));
    return accounts.size === 1 ? resolutions[0] : { ok: false, reason: 'cart-payments-disagree' };
  }

  /** A Payment of the cart, or the request fails: logged with ids only, the error rethrown unchanged. */
  private async readCartPayment(ctCartId: string, ctPaymentId: string): Promise<Payment> {
    try {
      return await this.ctPaymentService.getPayment({ id: ctPaymentId });
    } catch (error) {
      log.error(
        '[STRIPE_CART_PAYMENT_UNREADABLE] A payment of the cart could not be read, so its Stripe account is unknown. The purchase is refused and can be tried again.',
        { ctCartId, ctPaymentId, error: redactError(error) },
      );
      throw error;
    }
  }

  /**
   * Validates if the customer exists in Stripe and creates a new customer if it does not
   * exist, to create a session for the Stripe customer. In multi-account mode all of it happens in the account the
   * cart's store routes to.
   * @param {string} defaultStripeCustomerId - The stripe customer id to validate.
   * @returns Promise with the stripeCustomerId, ephemeralKey and sessionId.
   */
  public async getCustomerSession(defaultStripeCustomerId?: string): Promise<CustomerResponseSchemaDTO | undefined> {
    try {
      const cart = await this.ctCartService.getCart({ id: getCartIdFromContext() });
      const ctCustomerId = cart.customerId;
      if (!ctCustomerId) {
        log.warn('Cart does not have a customerId - Skipping customer creation');
        return;
      }

      const customer = await this.getCtCustomer(ctCustomerId);
      if (!customer) {
        log.info('Customer not found - Skipping Stripe Customer creation');
        return;
      }

      const target = await this.resolveCartTarget(cart);
      const stripeCustomerId = await this.retrieveOrCreateStripeCustomerId(
        cart,
        customer,
        defaultStripeCustomerId,
        target,
      );
      if (!stripeCustomerId) {
        throw 'Failed to get stripe customer id.';
      }

      const ephemeralKey = await this.createEphemeralKey(stripeCustomerId, target);
      if (!ephemeralKey) {
        throw 'Failed to create ephemeral key.';
      }

      const session = await this.createSession(stripeCustomerId, target);
      if (!session) {
        throw 'Failed to create session.';
      }

      return {
        stripeCustomerId,
        ephemeralKey: ephemeralKey,
        sessionId: session.client_secret,
      };
    } catch (error) {
      // A refusal of ours passes through unchanged and is not logged as a Stripe fault.
      if (error instanceof Errorx) throw error;
      throw wrapStripeError(error);
    }
  }

  /**
   * The customer's Stripe customer id in the target's account: the given id or the saved one when valid there, else
   * the one found by its commercetools id, else a new one, saved for next time. The default account's customer is the
   * single stripeCustomerId field; any other account's is its own entry of the customer map, and the single field is
   * never a fallback for it.
   */
  public async retrieveOrCreateStripeCustomerId(
    cart: Cart,
    customer: Customer,
    stripeCustomerId?: string,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<string | undefined> {
    if (stripeCustomerId) {
      const isValid = await this.validateStripeCustomerId(stripeCustomerId, customer.id, target);
      if (isValid) {
        return stripeCustomerId;
      }
    }

    const saved = await this.checkSavedStripeCustomerId(customer, target);
    if (saved.usable) {
      log.info('Customer has a valid Stripe Customer ID saved.', { stripeCustomerId: saved.usable });
      return saved.usable;
    }

    const existingCustomer = await this.findStripeCustomer(customer.id, target);
    if (existingCustomer) {
      if (saved.replaceable) await this.saveStripeCustomerId(existingCustomer?.id, customer, target);
      return existingCustomer.id;
    }

    const newCustomer = await this.createStripeCustomer(cart, customer, target);
    if (newCustomer) {
      if (saved.replaceable) await this.saveStripeCustomerId(newCustomer?.id, customer, target);
      return newCustomer.id;
    } else {
      throw 'Failed to create stripe customer.';
    }
  }

  /**
   * The saved id for the target's account: usable, and whether a customer found or created instead may replace it.
   * With multi-account mode off, exactly as before: valid when it is this customer in Stripe, else replaced. With it
   * on, only an id Stripe no longer has (resource_missing, a 404, or a deleted customer) is replaced. One that exists
   * but is not this customer is neither used nor overwritten: it may be this shopper's, lacking ct_customer_id, and it
   * alone records their older subscriptions (ADR-029, SB3-250). A Stripe non-answer fails the purchase (retryable).
   */
  private async checkSavedStripeCustomerId(
    customer: Customer,
    target: StripeTarget,
  ): Promise<{ usable?: string; replaceable: boolean }> {
    const savedCustomerId = this.savedStripeCustomerId(customer, target);
    if (!savedCustomerId) return { replaceable: true };
    if (!getConfig().multiAccountEnabled) {
      const isValid = await this.validateStripeCustomerId(savedCustomerId, customer.id, target);
      return isValid ? { usable: savedCustomerId, replaceable: false } : { replaceable: true };
    }
    const status = await this.savedCustomerStatus(savedCustomerId, customer.id, target);
    if (status === 'valid') return { usable: savedCustomerId, replaceable: false };
    if (status === 'gone') return { replaceable: true };
    log.warn(
      '[STRIPE_SAVED_CUSTOMER_NOT_THIS_CUSTOMER] The saved Stripe customer is another customer in Stripe. Not used for this purchase, and kept.',
      { ctCustomerId: customer.id, account: target.account ?? null, stripeCustomerId: savedCustomerId },
    );
    return { replaceable: false };
  }

  /**
   * A saved id, checked in its account: gone only when Stripe says it does not exist there (resource_missing or a 404)
   * or it is deleted; not this customer when its ct_customer_id metadata is absent or names another customer, on every
   * account, the default one included. Any other failure is logged and rethrown: it says nothing about the id.
   */
  private async savedCustomerStatus(
    stripeCustomerId: string,
    ctCustomerId: string,
    target: StripeTarget,
  ): Promise<SavedCustomerStatus> {
    try {
      return await this.stripeCustomerOwnership(stripeCustomerId, ctCustomerId, target);
    } catch (error) {
      log.warn('[STRIPE_SAVED_CUSTOMER_CHECK_FAILED] The saved Stripe customer could not be checked. Not replaced.', {
        ctCustomerId,
        account: target.account ?? null,
        error: redactError(error),
      });
      throw error;
    }
  }

  /**
   * SB3-250 — the one ownership predicate (`business-rules/payment-ownership-binding.md` Rule 3), used at purchase
   * and at order time: whether a Stripe customer is this commercetools customer in the target's account. `gone` only
   * when Stripe says it does not exist there (resource_missing or a 404) or it is deleted; `not-this-customer` when
   * its connector-owned ct_customer_id is absent or names another customer; `valid` otherwise. Any other failure is
   * rethrown unlogged — it is not an answer, and each caller decides what a non-answer means.
   */
  public async stripeCustomerOwnership(
    stripeCustomerId: string,
    ctCustomerId: string,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<SavedCustomerStatus> {
    let stripeCustomer: Stripe.Customer | Stripe.DeletedCustomer;
    try {
      stripeCustomer = await stripeClientFor(target).customers.retrieve(
        stripeCustomerId,
        ...requestOptionsArgs(target),
      );
    } catch (error) {
      const { code, statusCode } = error as { code?: string; statusCode?: number };
      if (code === 'resource_missing' || statusCode === 404) return 'gone';
      throw error;
    }
    if (stripeCustomer.deleted) return 'gone';
    return stripeCustomer.metadata?.[METADATA_CUSTOMER_ID_FIELD] === ctCustomerId ? 'valid' : 'not-this-customer';
  }

  /**
   * The Stripe customer a new purchase is made for. In multi-account mode, the customer of the target's account,
   * validated, found or created there (the stored id is never used unvalidated). With it off, the stored customer id,
   * used only once Stripe confirms it is this customer (SB3-250, KI-082): the field is writable by the shopper, so it
   * is a cache, never an authorization. One that is not this customer, or is gone, refuses the purchase before any
   * Stripe object is created; no customer is found or created instead, so a single-account merchant still sees no new
   * customer created at this step. A Stripe failure that is not an answer fails the purchase, which can be tried again.
   */
  public async stripeCustomerIdForPurchase(
    cart: Cart,
    customer: Customer | undefined,
    target: StripeTarget,
  ): Promise<string | undefined> {
    if (!customer) return undefined;
    if (getConfig().multiAccountEnabled)
      return this.retrieveOrCreateStripeCustomerId(cart, customer, undefined, target);
    const storedCustomerId: string | undefined = customer.custom?.fields?.[stripeCustomerIdFieldName];
    if (!storedCustomerId) return undefined;
    const status = await this.savedCustomerStatus(storedCustomerId, customer.id, target);
    if (status === 'valid') return storedCustomerId;
    log.error(
      status === 'gone'
        ? '[STRIPE_CUSTOMER_NOT_OWNED] The saved Stripe customer does not exist in Stripe (missing or deleted). Purchase refused; nothing created in Stripe.'
        : '[STRIPE_CUSTOMER_NOT_OWNED] The saved Stripe customer is another customer in Stripe (its ct_customer_id is absent or names another customer). Purchase refused; nothing created in Stripe.',
      { ctCustomerId: customer.id, ctCartId: cart.id, stripeCustomerId: storedCustomerId, status },
    );
    throw new ErrorInvalidOperation('This cart cannot be paid: its saved payment customer could not be verified.');
  }

  /** The id saved for the target's account: the single field for the default account, the map entry otherwise. */
  private savedStripeCustomerId(customer: Customer, target: StripeTarget): string | undefined {
    if (!target.account) return customer?.custom?.fields?.[stripeCustomerIdFieldName];
    return readCustomerIdsByAccount(customer.custom?.fields?.[stripeCustomerIdsByAccountFieldName]).get(
      customerMapKey(target),
    );
  }

  public async validateStripeCustomerId(
    stripeCustomerId: string,
    ctCustomerId: string,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<boolean> {
    try {
      const customer = await stripeClientFor(target).customers.retrieve(
        stripeCustomerId,
        ...requestOptionsArgs(target),
      );
      return Boolean(customer && !customer.deleted && customer.metadata?.[METADATA_CUSTOMER_ID_FIELD] === ctCustomerId);
    } catch (e) {
      log.warn('Error validating Stripe customer ID', { error: redactError(e) });
      return false;
    }
  }

  public async findStripeCustomer(
    ctCustomerId: string,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<Stripe.Customer | undefined> {
    try {
      if (!isValidUUID(ctCustomerId)) {
        log.warn('Invalid ctCustomerId: Not a valid UUID:', { ctCustomerId });
        throw 'Invalid ctCustomerId: Not a valid UUID';
      }
      const query = `metadata['${METADATA_CUSTOMER_ID_FIELD}']:'${ctCustomerId}'`;
      const customer = await stripeClientFor(target).customers.search({ query }, ...requestOptionsArgs(target));
      return customer.data[0];
    } catch (e) {
      log.warn(`Error finding Stripe customer for ctCustomerId: ${ctCustomerId}`, { error: redactError(e) });
      return undefined;
    }
  }

  public async createStripeCustomer(
    cart: Cart,
    customer: Customer,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<Stripe.Customer | undefined> {
    const shippingAddress = this.getStripeCustomerAddress(customer.addresses[0], cart.shippingAddress);
    const email = cart.customerEmail || customer.email || cart.shippingAddress?.email;
    const params: Stripe.CustomerCreateParams = {
      email,
      name: `${customer.firstName} ${customer.lastName}`.trim() || shippingAddress?.name,
      phone: shippingAddress?.phone,
      address: shippingAddress?.address,
      metadata: {
        ...(cart.customerId ? { [METADATA_CUSTOMER_ID_FIELD]: customer.id } : null),
      },
    };
    return await stripeClientFor(target).customers.create(
      params,
      requestOptionsFor(target, {
        idempotencyKey: idempotencyKey('customer', [customer.id, paramsDigest(params)], target.account),
      }),
    );
  }

  public async saveStripeCustomerId(
    stripeCustomerId: string,
    customer: Customer,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<void> {
    if (target.account) {
      await this.saveCustomerMapEntry(stripeCustomerId, customer, target);
      return;
    }
    /*
      TODO: commercetools insights on how to integrate the Stripe accountId into commercetools:
      We have plans to support recurring payments and saved payment methods in the next quarters.
      Not sure if you can wait until that so your implementation would be aligned with ours.
    */
    const fields: Record<string, string> = {
      [stripeCustomerIdFieldName]: stripeCustomerId,
    };
    const { id, version, custom } = customer;
    const updateFieldActions = await getCustomFieldUpdateActions<
      CustomerSetCustomTypeAction | CustomerSetCustomFieldAction
    >({
      fields,
      customFields: custom,
      customType: stripeCustomerIdCustomType,
    });
    await updateCustomerById({ id, version, actions: updateFieldActions });
    log.info(`Stripe Customer ID "${stripeCustomerId}" saved to customer "${id}".`);
  }

  /**
   * Another account's customer goes into the customer map only, never into the single field. A concurrent write of
   * the customer (409) is re-read and tried once more; a second conflict propagates.
   */
  private async saveCustomerMapEntry(stripeCustomerId: string, customer: Customer, target: StripeTarget) {
    try {
      await this.writeCustomerMapEntry(stripeCustomerId, customer, target);
    } catch (error) {
      if (!isConcurrentModificationError(error)) throw error;
      await this.writeCustomerMapEntry(stripeCustomerId, await getCustomerById(customer.id), target);
    }
  }

  /** Sets the target's entry and keeps every other entry as stored, including the ones the reader skips. */
  private async writeCustomerMapEntry(stripeCustomerId: string, customer: Customer, target: StripeTarget) {
    const stored = parseMapObject(customer.custom?.fields?.[stripeCustomerIdsByAccountFieldName]) ?? {};
    const fields: Record<string, string> = {
      [stripeCustomerIdsByAccountFieldName]: JSON.stringify({ ...stored, [customerMapKey(target)]: stripeCustomerId }),
    };
    const actions = await getCustomFieldUpdateActions<CustomerSetCustomTypeAction | CustomerSetCustomFieldAction>({
      fields,
      customFields: customer.custom,
      customType: stripeCustomerIdsByAccountCustomType,
    });
    await updateCustomerById({ id: customer.id, version: customer.version, actions });
    log.info('Stripe Customer ID saved to the customer map.', {
      ctCustomerId: customer.id,
      account: target.account,
      stripeCustomerId,
    });
  }

  public async createSession(
    stripeCustomerId: string,
    target: StripeTarget = DEFAULT_TARGET,
  ): Promise<Stripe.CustomerSession | undefined> {
    const paymentConfig = getConfig().stripeSavedPaymentMethodConfig;
    return await stripeClientFor(target).customerSessions.create(
      {
        customer: stripeCustomerId,
        components: {
          payment_element: {
            enabled: true,
            features: { ...paymentConfig },
          },
        },
      },
      ...requestOptionsArgs(target),
    );
  }

  public async createEphemeralKey(stripeCustomerId: string, target: StripeTarget = DEFAULT_TARGET) {
    const config = getConfig();
    const res = await stripeClientFor(target).ephemeralKeys.create(
      { customer: stripeCustomerId },
      requestOptionsFor(target, { apiVersion: config.stripeApiVersion }),
    );
    return res?.secret;
  }

  public async getCtCustomer(ctCustomerId: string): Promise<Customer | undefined> {
    try {
      return await getCustomerById(ctCustomerId);
    } catch (error) {
      log.warn(`Customer not found "${ctCustomerId}"`, { error: redactError(error) });
      return;
    }
  }

  public getStripeCustomerAddress(prioritizedAddress: Address | undefined, fallbackAddress: Address | undefined) {
    if (!prioritizedAddress && !fallbackAddress) {
      return undefined;
    }

    const getField = (field: keyof Address): string => {
      const value = prioritizedAddress?.[field] ?? fallbackAddress?.[field];
      return typeof value === 'string' ? value : '';
    };

    return {
      name: `${getField('firstName')} ${getField('lastName')}`.trim(),
      phone: getField('phone') || getField('mobile'),
      address: {
        line1: `${getField('streetNumber')} ${getField('streetName')}`.trim(),
        line2: getField('additionalStreetInfo'),
        city: getField('city'),
        postal_code: getField('postalCode'),
        state: getField('state'),
        country: getField('country'),
      },
    };
  }

  public getBillingAddress(cart: Cart) {
    const prioritizedAddress = cart.billingAddress ?? cart.shippingAddress;
    if (!prioritizedAddress) {
      return undefined;
    }

    const getField = (field: keyof Address): string => {
      const value = prioritizedAddress?.[field];
      return typeof value === 'string' ? value : '';
    };

    return JSON.stringify({
      name: `${getField('firstName')} ${getField('lastName')}`.trim(),
      phone: getField('phone') || getField('mobile'),
      email: cart.customerEmail ?? '',
      address: {
        line1: `${getField('streetNumber')} ${getField('streetName')}`.trim(),
        line2: getField('additionalStreetInfo'),
        city: getField('city'),
        postal_code: getField('postalCode'),
        state: getField('state'),
        country: getField('country'),
      },
    });
  }
}
