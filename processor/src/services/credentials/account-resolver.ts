import type { Payment } from '@commercetools/platform-sdk';
import Stripe from 'stripe';
import { stripeApi, stripeClientForSet } from '../../clients/stripe.client';
import { getConfig } from '../../config/config';
import { stripeAccountFieldName, stripeCartIdFieldName } from '../../custom-types/custom-types';
import { acceptedPaymentInterfaces } from '../../libs/fastify/context/context';
import { log } from '../../libs/logger';
import { ConfigurationSnapshot, CredentialSet, loadConfiguration } from './configuration-store';

/*
 * Which credential set and which Stripe account a call uses (ADR-029). A new purchase follows the store's
 * routing; an existing object follows the account recorded on it, and no recorded account means the default
 * account. Every account read back from data other clients can write is used only if it is configured here:
 * a set's own account, or a connected account its platform set lists. Routing never makes an account trusted.
 * With multi-account mode off, every answer is the default set, and the store is never read.
 */

/** Read-only all the way down; functions (the secrets) are kept as they are. */
type DeepReadonly<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;

/*
 * Read-only all the way down, its set included: the set is the very object the configuration cache holds, and
 * the default target is one shared frozen object. So writing through a target, at any depth, is a compile error.
 * Only the compiler enforces it (the default target is the one object also frozen at run time), and TypeScript
 * still lets a read-only object be passed where a mutable one is taken, so nothing here takes a mutable target.
 */
export type StripeTarget = {
  /** Absent: the default set, the STRIPE_* keys of the environment. */
  readonly set?: DeepReadonly<CredentialSet>;
  /** The account the call acts in. Absent: the default account, which is never named (see idempotencyKey). */
  readonly account?: string;
  /** Sent as the Stripe-Account request option: only for a connected account of a platform set. */
  readonly stripeAccount?: string;
};

export type Resolution = { ok: true; target: StripeTarget } | { ok: false; reason: string };
export type CustomerAccount = { target: StripeTarget; customerId: string };

const ACCOUNT = /^acct_[A-Za-z0-9]+$/;
const CUSTOMER = /^cus_[A-Za-z0-9]+$/;
/** The default set and account: the STRIPE_* keys of the environment. Frozen, and shared by every caller. */
export const DEFAULT_TARGET: StripeTarget = Object.freeze({});
const MAP_TAG = '[STRIPE_CUSTOMER_MAP_INVALID]';

// Map accounts already logged as not configured, for the configuration snapshot they were judged against: each
// is logged once per snapshot, not on every call, and the set starts empty with every new snapshot (about every
// 5 s under traffic, see loadConfiguration). So it never holds more than the accounts walked within one snapshot,
// and an account still not configured is logged again, at most once per snapshot. Kept in memory.
const ignoredAccounts = new Set<string>();
let ignoredFor: ConfigurationSnapshot | undefined;

/** Starts the dedupe of [STRIPE_ACCOUNT_IGNORED] over when the walk reads a snapshot it has not seen. */
const followSnapshot = (snapshot: ConfigurationSnapshot): void => {
  if (snapshot === ignoredFor) return;
  ignoredAccounts.clear();
  ignoredFor = snapshot;
};

/** For tests only: forgets which accounts were logged, so no test depends on the ones before it. */
export const resetIgnoredAccountsForTesting = (): void => {
  ignoredAccounts.clear();
  ignoredFor = undefined;
};

const resolved = (target: StripeTarget): Resolution => ({ ok: true, target });
const refused = (reason: string): Resolution => ({ ok: false, reason });
const multiAccount = (): boolean => getConfig().multiAccountEnabled;

const onSet = (set: CredentialSet, account: string): StripeTarget =>
  account === set.account ? { set, account } : { set, account, stripeAccount: account };

/** The client a target calls with. The target itself holds no client, so it can be logged. */
export const stripeClientFor = (target: StripeTarget): Stripe =>
  target.set ? stripeClientForSet(target.set) : stripeApi();

/**
 * The request options a call on this target sends: the given ones, plus Stripe-Account only for a connected account
 * of a platform set. Undefined when there is nothing to send, so a call on the default target keeps exactly the
 * arguments it had before multi-account mode.
 */
export const requestOptionsFor = (
  target: StripeTarget,
  options?: Stripe.RequestOptions,
): Stripe.RequestOptions | undefined => {
  const merged = { ...options, ...(target.stripeAccount ? { stripeAccount: target.stripeAccount } : {}) };
  return Object.keys(merged).length > 0 ? merged : undefined;
};

/**
 * requestOptionsFor as the trailing arguments of a call: none when there is nothing to send. For the calls that took
 * no options before multi-account mode, so on the default target they are still made with their old arguments.
 */
export const requestOptionsArgs = (target: StripeTarget): [] | [Stripe.RequestOptions] => {
  const options = requestOptionsFor(target);
  return options ? [options] : [];
};

/** Multicapture (refunds do not depend on it, ADR-034): a set's own capability, or STRIPE_ENABLE_MULTI_OPERATIONS for the default set. */
export const multiOperationsFor = (target: StripeTarget): boolean =>
  target.set ? target.set.capabilities.multiOperations : getConfig().stripeEnableMultiOperations;

/** The value recorded on a Payment's first transaction, unchecked: undefined when none is recorded. */
const recordedValueOf = (payment: Pick<Payment, 'transactions'>): unknown =>
  payment.transactions[0]?.custom?.fields?.[stripeAccountFieldName];

/**
 * The account recorded on a Payment's first transaction, as stored; undefined when none is, or when the value is not
 * a string. Other clients can write the field, so this is for logging: a call is made only on an account
 * resolveForPayment accepted, and a webhook is judged by recordedAccountMatches.
 */
export const recordedAccountOf = (payment: Pick<Payment, 'transactions'>): string | undefined => {
  const recorded = recordedValueOf(payment);
  return typeof recorded === 'string' ? recorded : undefined;
};

/** The recorded account for a log line: the account, null when none is recorded, 'unreadable' when not a string. */
export const recordedAccountForLog = (payment: Pick<Payment, 'transactions'>): string | null => {
  const recorded = recordedValueOf(payment);
  if (recorded === undefined) return null;
  return typeof recorded === 'string' ? recorded : 'unreadable';
};

/**
 * Whether a Payment belongs to this account (undefined: the default account), by the rule resolveForPayment applies:
 * nothing recorded is the default account, and a recorded value that is not a string belongs to no account, since it
 * resolves to none. For the webhook check, whose account is already a configured one.
 */
export const recordedAccountMatches = (payment: Pick<Payment, 'transactions'>, account: string | undefined): boolean =>
  recordedValueOf(payment) === account;

type ConnectorPayment = Pick<Payment, 'paymentMethodInfo' | 'createdBy' | 'transactions'>;

/**
 * Whether this connector created the Payment: it carries one of this connector's paymentInterface names ('stripe' plus
 * STRIPE_ACCEPTED_PAYMENT_INTERFACES, ADR-033), so a gift card or another connector's Payment never counts, and
 * commercetools recorded the connector's own API client as its creator. The list, not the current session's value: a
 * Payment created under any configured name counts whatever name the current session carries.
 * Any client can write paymentInterface; createdBy is set by commercetools and cannot be written, and a Payment with no
 * recorded creator is not ours.
 */
export const createdByThisConnector = (payment: ConnectorPayment): boolean => {
  const creator = payment.createdBy?.clientId;
  return (
    typeof payment.paymentMethodInfo?.paymentInterface === 'string' &&
    acceptedPaymentInterfaces().includes(payment.paymentMethodInfo.paymentInterface) &&
    Boolean(creator) &&
    creator === getConfig().clientId
  );
};

/**
 * Whether a Payment is this connector's Payment of this cart (ADR-029), the one test that decides which account a
 * cart's purchase goes to and whether a confirmation may continue: created by this connector, and its first transaction
 * records this cart, as the connector writes at creation. A shopper can move an uncharged Payment from one of their
 * carts to another, and a Payment from before the connector recorded the cart has none: either way it says nothing
 * about this cart. For a multi-account caller: with the mode off, nothing is recorded and nobody asks.
 */
export const isConnectorPaymentOfCart = (payment: ConnectorPayment, cartId: string): boolean =>
  createdByThisConnector(payment) && payment.transactions[0]?.custom?.fields?.[stripeCartIdFieldName] === cartId;

/** How a confirmation may treat a Payment, with multi-account mode on (ADR-029). */
export type ConfirmationStanding = 'of-this-cart' | 'legacy' | 'not-of-this-cart';

/**
 * At a confirmation: this connector's Payment of this cart; a legacy Payment, created by this connector before it
 * recorded anything on it (neither the cart nor an account on its first transaction, so on the default account by
 * construction), which the caller confirms only when the Stripe object's cart_id metadata names this cart; or any
 * other Payment, which is refused. A Payment recording an account but no cart is not legacy, and is refused: only a
 * Payment with nothing recorded is known to be on the default account.
 */
export const confirmationStanding = (payment: ConnectorPayment, cartId: string): ConfirmationStanding => {
  if (isConnectorPaymentOfCart(payment, cartId)) return 'of-this-cart';
  const fields = payment.transactions[0]?.custom?.fields;
  const recordsNothing =
    fields?.[stripeCartIdFieldName] === undefined && fields?.[stripeAccountFieldName] === undefined;
  return recordsNothing && createdByThisConnector(payment) ? 'legacy' : 'not-of-this-cart';
};

/** A confirmation refused because its Payment is not this connector's Payment of the session's cart: logged, returned. */
export const notOfThisCart = (message: string, trace: Record<string, string>): Error => {
  log.error(
    '[STRIPE_PAYMENT_NOT_OF_THIS_CART] The payment was not created by this connector for this cart. Confirmation refused.',
    trace,
  );
  return new Error(message);
};

/**
 * The webhook account check on a payment already read (ADR-029): whether an event verified for this target may write to
 * it. Nothing recorded is the default account; a recorded value that is not a string belongs to no account. A mismatch
 * is logged at error and the caller writes nothing and answers 200, since redelivering would fail the same way. With
 * multi-account mode off, true, and nothing is logged.
 */
export const eventMayWriteToPayment = (
  event: Pick<Stripe.Event, 'id' | 'type'>,
  target: StripeTarget,
  payment: Pick<Payment, 'transactions'>,
  trace: { paymentId: string; storeKey: string | null },
): boolean => {
  if (!multiAccount()) return true;
  if (recordedAccountMatches(payment, target.account)) return true;
  log.error(
    '[STRIPE_ACCOUNT_MISMATCH] A webhook event is about a payment of another Stripe account. Nothing written.',
    {
      eventId: event.id,
      eventType: event.type,
      paymentId: trace.paymentId,
      storeKey: trace.storeKey,
      eventAccount: target.account ?? null,
      paymentAccount: recordedAccountForLog(payment),
    },
  );
  return false;
};

/** A new purchase: the cart's store, through the routing document. A cart with no store is an unmapped store. */
export const resolveForStore = async (storeKey: string | undefined): Promise<Resolution> => {
  if (!multiAccount()) return resolved(DEFAULT_TARGET);
  const snapshot = await loadConfiguration();
  if (snapshot.refuseAll) return refused(snapshot.refuseAll);
  const entry = storeKey === undefined ? undefined : snapshot.stores.get(storeKey);
  if (!entry) return snapshot.defaultAccountForUnmappedStores ? resolved(DEFAULT_TARGET) : refused('unmapped-store');
  if (entry.status === 'refused') return refused(entry.reason);
  const set = snapshot.sets.get(entry.setRef);
  return set ? resolved(onSet(set, entry.account)) : refused('set-unavailable');
};

const byRef = (a: CredentialSet, b: CredentialSet): number => {
  if (a.ref === b.ref) return 0;
  return a.ref < b.ref ? -1 : 1;
};

/**
 * Every account the connector may call: each set's own account, then each connected account a platform set
 * lists. Routing adds none. Sets are taken sorted by ref, because the snapshot's order follows how the
 * documents were found; an account already present is never replaced, so a set's own account wins over a
 * listing and an account listed under two platform sets goes to the first by ref.
 */
const configuredAccounts = (snapshot: ConfigurationSnapshot): Map<string, StripeTarget> => {
  const sets = [...snapshot.sets.values()].sort(byRef);
  const accounts = new Map<string, StripeTarget>();
  for (const set of sets) {
    if (!accounts.has(set.account)) accounts.set(set.account, { set, account: set.account });
  }
  for (const set of sets) {
    for (const account of set.connectedAccounts) {
      if (!accounts.has(account)) accounts.set(account, onSet(set, account));
    }
  }
  return accounts;
};

/** An account recorded on an object: used only when configured, never replaced by another account. */
const resolveRecordedAccount = async (account: unknown): Promise<Resolution> => {
  if (typeof account !== 'string' || !ACCOUNT.test(account)) return refused('invalid-recorded-account');
  const target = configuredAccounts(await loadConfiguration()).get(account);
  return target ? resolved(target) : refused('account-not-configured');
};

/**
 * An existing payment: the account recorded on its first transaction, the one created with the Payment.
 * None recorded: the Payment predates multi-account mode, so the default account; never the store's routing.
 * A renewal payment of a subscription is resolved through the subscription's originating Payment.
 */
export const resolveForPayment = async (payment: Pick<Payment, 'transactions'>): Promise<Resolution> => {
  if (!multiAccount()) return resolved(DEFAULT_TARGET);
  const recorded = recordedValueOf(payment);
  return recorded === undefined ? resolved(DEFAULT_TARGET) : resolveRecordedAccount(recorded);
};

/**
 * A webhook event verified with this set's signing secret, judged against the same read of the configuration the
 * secret came from: its own account, or a connected account it lists (a standalone set lists none).
 */
export const resolveEventOnSet = (set: CredentialSet, eventAccount: string | undefined): Resolution => {
  const account = eventAccount ?? set.account;
  if (account === set.account || set.connectedAccounts.includes(account)) return resolved(onSet(set, account));
  return refused('account-not-configured');
};

/**
 * A webhook event verified with the set `setRef`; no setRef is the default endpoint, /stripe/webhooks.
 * A set accepts its own account and the connected accounts it lists (a standalone set lists none).
 */
export const resolveForEvent = async (
  setRef: string | undefined,
  eventAccount: string | undefined,
): Promise<Resolution> => {
  if (!multiAccount()) return resolved(DEFAULT_TARGET);
  if (setRef === undefined) {
    return eventAccount === undefined ? resolved(DEFAULT_TARGET) : refused('account-not-configured');
  }
  const set = (await loadConfiguration()).sets.get(setRef);
  return set ? resolveEventOnSet(set, eventAccount) : refused('unknown-set');
};

/** A credential set at deploy: its own account. */
export const resolveForSet = async (ref: string): Promise<Resolution> => {
  if (!multiAccount()) return resolved(DEFAULT_TARGET);
  const set = (await loadConfiguration()).sets.get(ref);
  return set ? resolved({ set, account: set.account }) : refused('unknown-set');
};

/**
 * The customer map key of a target: the customer scope, which in this delivery is the account. Never used for the
 * default target, whose customer stays in the single stripeCustomerId field and never appears in the map.
 */
export const customerMapKey = (target: StripeTarget): string => target.account as string;

/** The stored field as an object, or undefined with one warning that names no value. Absent or blank: {}. */
export const parseMapObject = (raw: unknown): Record<string, unknown> | undefined => {
  if (raw === undefined || raw === null || raw === '') return {};
  let parsed: unknown;
  try {
    parsed = typeof raw === 'string' ? JSON.parse(raw) : undefined;
  } catch {
    parsed = undefined;
  }
  if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  log.warn(`${MAP_TAG} The customer map field is not a JSON object. Read as empty.`);
  return undefined;
};

/**
 * The customer map field: { "acct_…": "cus_…" }. Written by other clients too, so anything that is not that shape
 * reads as absent, with one warning per read that names no value (a count at most). Keys are accounts (the
 * account scope); any other key, store-scope keys included (not built in this delivery), is skipped.
 * Absent or empty reads as an empty map with no warning.
 */
export const readCustomerIdsByAccount = (raw: unknown): Map<string, string> => {
  const object = parseMapObject(raw);
  const byAccount = new Map<string, string>();
  if (!object) return byAccount;
  const entries = Object.entries(object);
  for (const [account, customerId] of entries) {
    if (ACCOUNT.test(account) && typeof customerId === 'string' && CUSTOMER.test(customerId)) {
      byAccount.set(account, customerId);
    }
  }
  const skipped = entries.length - byAccount.size;
  if (skipped > 0) {
    log.warn(`${MAP_TAG} The customer map field has entries that are not an account and a customer id. Skipped.`, {
      skipped,
    });
  }
  return byAccount;
};

/**
 * Where a customer's subscriptions may live, in the order to look: the store's account when a storeKey is given
 * (a hint only), each configured account of the customer map, then the default account with the single
 * stripeCustomerId field. An account appears once. A map account that is not configured is skipped and logged
 * as [STRIPE_ACCOUNT_IGNORED] with the account only, once per configuration snapshot.
 */
export const resolveCustomerAccounts = async (customer: {
  storeKey?: string;
  defaultCustomerId?: string;
  customerIdsByAccount?: unknown;
}): Promise<CustomerAccount[]> => {
  const fallback = defaultCandidate(customer.defaultCustomerId);
  if (!multiAccount()) return fallback;
  const byAccount = readCustomerIdsByAccount(customer.customerIdsByAccount);
  const snapshot = await loadConfiguration();
  followSnapshot(snapshot);
  const configured = configuredAccounts(snapshot);
  return uniqueByAccount([
    ...(await hintCandidate(customer.storeKey, byAccount, customer.defaultCustomerId)),
    ...mapCandidates(byAccount, configured),
    ...fallback,
  ]);
};

/** The default account's customer, from the single stripeCustomerId field, read as today (not re-validated). */
const defaultCandidate = (customerId: string | undefined): CustomerAccount[] =>
  customerId ? [{ target: DEFAULT_TARGET, customerId }] : [];

/**
 * The storeKey hint: the store's resolution for a new purchase. A store routed to an account gives the map's id
 * for that account; a store sent to the default account (option on) gives the default customer id; a refused
 * store gives nothing and logs nothing (the walk goes on).
 */
const hintCandidate = async (
  storeKey: string | undefined,
  byAccount: ReadonlyMap<string, string>,
  defaultCustomerId: string | undefined,
): Promise<CustomerAccount[]> => {
  if (storeKey === undefined) return [];
  const hint = await resolveForStore(storeKey);
  if (!hint.ok) return [];
  if (hint.target.account === undefined) return defaultCandidate(defaultCustomerId);
  const customerId = byAccount.get(hint.target.account);
  return customerId ? [{ target: hint.target, customerId }] : [];
};

const mapCandidates = (
  byAccount: ReadonlyMap<string, string>,
  configured: ReadonlyMap<string, StripeTarget>,
): CustomerAccount[] =>
  [...byAccount].flatMap(([account, customerId]) => {
    const target = configured.get(account);
    if (target) return [{ target, customerId }];
    if (!ignoredAccounts.has(account)) {
      ignoredAccounts.add(account);
      log.warn('[STRIPE_ACCOUNT_IGNORED] The customer map names an account that is not configured. Skipped.', {
        account,
      });
    }
    return [];
  });

/** One candidate per account, the first kept; the default account has no id, so it is keyed as ''. */
const uniqueByAccount = (candidates: CustomerAccount[]): CustomerAccount[] => {
  const seen = new Set<string>();
  return candidates.filter(({ target }) => {
    const key = target.account ?? '';
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/*
 * NOT SUPPORTED IN THIS DELIVERY (SB3-208): Stripe Tax through the Stripe Tax connector for commercetools for a store on another
 * account than the default one. That connector creates its tax calculation with its own single Stripe key, so the
 * calculation lives in the default account, and a PaymentIntent of another account cannot reference it. Not tied to
 * the subscription rules below: it stays until tax calculations are made on the store's account.
 */

/**
 * Whether a purchase that sends a tax calculation reference must be refused: any target other than the default
 * account. The reference is never dropped to charge without tax instead, which would record no tax liability on a
 * taxed sale. Logged at error with the store key and the set ref, never the reference or a credential.
 */
export const taxCalculationAccountNotSupported = (
  target: StripeTarget,
  storeKey: string | undefined,
  sendsTaxCalculation: boolean,
): boolean => {
  if (!sendsTaxCalculation || target.account === undefined) return false;
  log.error(
    '[STRIPE_TAX_CALCULATION_ACCOUNT_NOT_SUPPORTED] A purchase with a Stripe Tax calculation was requested from a store whose payments go to another Stripe account than the default one. Refused before any Stripe call.',
    { storeKey: storeKey ?? null, set: target.set?.ref ?? null },
  );
  return true;
};
