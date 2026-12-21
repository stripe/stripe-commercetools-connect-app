import { CustomObject } from '@commercetools/platform-sdk';
import { getConfig, RuleSource, validateBehaviorRule } from '../../config/config';
import { log } from '../../libs/logger';
import { redactError } from '../../utils';
import { getCustomObjectsInContainer } from '../commerce-tools/custom-object-client';
import type { PaymentBehaviorConfig } from '../payment-behavior-resolver';
import { decryptField, isValidSetRef, verifyDocument } from './credentials-crypto';

/*
 * The multi-account configuration (ADR-029): container `stripe-connector` holds `routing` (store
 * → credential set and account), `rules` (per-store and per-country behavior) and one `set-{ref}` per
 * credential set. Every document is signed; the Stripe secrets in a set are also encrypted per field.
 *
 * FAILS CLOSED. A document that does not verify, is missing or cannot be read keeps its last valid version and
 * raises an alert; with no valid version, the stores it affects are refused. Nothing here ever falls back to
 * the single-account configuration. What "refused" means for a payment is decided by the caller.
 */

export const CONFIGURATION_CONTAINER = 'stripe-connector';
export const ROUTING_KEY = 'routing';
export const RULES_KEY = 'rules';
const SET_PREFIX = 'set-';
export const setKey = (ref: string): string => `${SET_PREFIX}${ref}`;

// ADR-029: a change is visible on every instance within about 5 s, with no redeploy.
const CACHE_TTL_MS = 5_000;

const ALERT_TAG = '[STRIPE_CONFIG_INVALID]';
const STORE_SUBJECT = 'store:';
const RECOVERED_TAG = '[STRIPE_CONFIG_RECOVERED]';

// Exported for the admin writer (configuration-admin.ts): it refuses what this reader would reject.
export const ACCOUNT = /^acct_[A-Za-z0-9]+$/;
export const PUBLISHABLE_KEY = /^pk_(test|live)_/;
export const SECRET_KEY = /^(sk|rk)_(test|live)_/;
export const WEBHOOK_SIGNING_SECRET = /^whsec_/;
const WEBHOOK_ENDPOINT_ID = /^we_/;

export type CredentialSet = {
  ref: string;
  /** The set's own account: the platform for a platform set, the merchant's for a standalone one. */
  account: string;
  mode: 'platform' | 'standalone';
  /**
   * A platform set's connected accounts, declared by the merchant (ADR-029); empty for a standalone set.
   * With each set's own account, these are the accounts the connector may call. Routing chooses among them and
   * never adds one.
   */
  connectedAccounts: readonly string[];
  publishableKey: string;
  // Functions, not strings: JSON.stringify drops them and util.inspect prints [Function], so logging a
  // snapshot or a set never prints a secret.
  secretKey: () => string;
  webhookSigningSecret?: () => string;
  webhookEndpointId?: string;
  capabilities: { multiOperations: boolean };
};

export type StoreEntry = { status: 'routed'; setRef: string; account: string } | { status: 'refused'; reason: string };

export type ConfigurationSnapshot = {
  /** Set when routing or rules has no valid version: every store is refused. It never means single-account. */
  refuseAll?: string;
  /** Stores with a routing entry. A store absent here is unmapped; what that means is the caller's to decide. */
  stores: ReadonlyMap<string, StoreEntry>;
  sets: ReadonlyMap<string, CredentialSet>;
  /** Routing's option: a store with no routing entry pays into the default account instead of being refused. */
  defaultAccountForUnmappedStores: boolean;
  /**
   * Whether routing has a valid version, current or last valid. Without one, the option above is not a value
   * read but the default; absent means this was not recorded, and is read the same way.
   */
  routingInForce?: boolean;
  /**
   * Whether rules has a valid version, current or last valid. Without one, `rules` below is empty by substitution,
   * not by the merchant's choice, and a purchase that reads it is refused. Absent is read the same way.
   */
  rulesInForce?: boolean;
  /** Two namespaces, because a store key may equal a country code: looked up store, then country, then environment. */
  rules: { stores: PaymentBehaviorConfig; countries: PaymentBehaviorConfig };
};

type Parsed<T> = { ok: true; value: T } | { ok: false; reason: string; error?: Record<string, unknown> };
type Payload = Record<string, unknown>;
type Parser<T> = (payload: Payload, key: string) => Parsed<T>;
type RoutingEntry = { set: unknown; account: unknown };
type Routing = { stores: ReadonlyMap<string, RoutingEntry>; defaultAccountForUnmappedStores: boolean };
type Rules = ConfigurationSnapshot['rules'];

// Per document key: the version last seen and what it parsed to, so each (key, id, version) is verified,
// decrypted and parsed once; and the last valid value.
const seen = new Map<string, { id: string; version: number; result: Parsed<unknown> }>();
const lastValid = new Map<string, unknown>();
// Per alert subject (a document, a refused store, the container read): what was last alerted. Kept in memory,
// so a failure that outlives a restart alerts again once in the new process.
const alerted = new Map<string, string>();
let lastRead: ConfigurationSnapshot | undefined;
let cached: { at: number; value: ConfigurationSnapshot } | undefined;
let inFlight: Promise<ConfigurationSnapshot> | undefined;

const isRecord = (value: unknown): value is Payload =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

/**
 * The verified, decrypted configuration, at most 5 s old. Throws with the switch off: then nothing may read
 * the store, and an empty answer could be mistaken for a configured one.
 */
export const loadConfiguration = async (): Promise<ConfigurationSnapshot> => {
  if (!getConfig().multiAccountEnabled) {
    throw new Error('Multi-account mode is off: the configuration store is not read.');
  }
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;
  inFlight ??= refresh().finally(() => {
    inFlight = undefined;
  });
  return inFlight;
};

const refresh = async (): Promise<ConfigurationSnapshot> => {
  let objects: CustomObject[];
  try {
    const page = await getCustomObjectsInContainer(CONFIGURATION_CONTAINER);
    // A page cut at the limit is a failed read, never the absence of the documents it left out.
    if (page.total === undefined || page.total > page.results.length) {
      return readFailed('truncated', { total: page.total ?? null, returned: page.results.length });
    }
    objects = page.results;
  } catch (error) {
    return readFailed('read-failed', { error: redactError(error) });
  }
  recover('read', `${RECOVERED_TAG} ${CONFIGURATION_CONTAINER} is read again.`, {});
  const byKey = new Map(objects.map((object) => [object.key, object]));
  const routing = resolveDocument(ROUTING_KEY, byKey.get(ROUTING_KEY), parseRouting);
  const rules = resolveDocument(RULES_KEY, byKey.get(RULES_KEY), parseRules);
  const sets = resolveSets(routing, byKey);
  const refuseAll = refusalOfAll(routing, rules);
  const value: ConfigurationSnapshot = {
    refuseAll,
    stores: routeStores(routing, sets, refuseAll),
    sets,
    defaultAccountForUnmappedStores: routing?.defaultAccountForUnmappedStores ?? false,
    routingInForce: routing !== undefined,
    rulesInForce: rules !== undefined,
    rules: rules ?? { stores: {}, countries: {} },
  };
  lastRead = value;
  cached = { at: Date.now(), value };
  return value;
};

const refusalOfAll = (routing: Routing | undefined, rules: Rules | undefined): string | undefined => {
  if (!routing) return 'no valid routing document';
  if (!rules) return 'no valid rules document';
  return undefined;
};

const refusedEverywhere = (reason: string): ConfigurationSnapshot => ({
  refuseAll: reason,
  stores: new Map(),
  sets: new Map(),
  defaultAccountForUnmappedStores: false,
  routingInForce: false,
  rulesInForce: false,
  rules: { stores: {}, countries: {} },
});

/**
 * A read that failed or came back truncated: keep the whole last snapshot; with none, refuse every store.
 * Alerts once per episode: the first failure after a success, or after the process starts; the failures that
 * follow it in a row do not. Details are counts or the redacted error, never a value.
 */
const readFailed = (reason: 'read-failed' | 'truncated', details: Payload): ConfigurationSnapshot => {
  const keptLastValid = lastRead !== undefined;
  const outcome = keptLastValid ? 'Using the last snapshot.' : 'No snapshot yet: every store is refused.';
  alert('read', 'failing', `${ALERT_TAG} ${CONFIGURATION_CONTAINER} could not be read (${reason}). ${outcome}`, {
    container: CONFIGURATION_CONTAINER,
    reason,
    keptLastValid,
    details,
  });
  const value = lastRead ?? refusedEverywhere(`the configuration could not be read (${reason})`);
  cached = { at: Date.now(), value }; // retry after the TTL, not on every request
  return value;
};

/** Logs once per change of what is wrong with one subject; the same failure on every refresh stays silent. */
const alert = (subject: string, signature: string, message: string, meta: Payload): void => {
  if (alerted.get(subject) === signature) return;
  alerted.set(subject, signature);
  log.error(message, meta);
};

/** Ends an alerted failure: logs once at info, so the episode has a visible end, and re-arms the alert. */
const recover = (subject: string, message: string, meta: Payload): void => {
  if (alerted.delete(subject)) log.info(message, meta);
};

/**
 * The document's value when its current version verifies and parses; otherwise its last valid version, with
 * an alert; otherwise undefined, with an alert.
 */
const resolveDocument = <T>(key: string, object: CustomObject | undefined, parse: Parser<T>): T | undefined => {
  const current: Parsed<T> = object ? parseOnce(key, object, parse) : fail('missing');
  const subject = `document:${key}`;
  if (current.ok) {
    lastValid.set(key, current.value);
    recover(subject, `${RECOVERED_TAG} ${CONFIGURATION_CONTAINER}/${key} is valid again.`, {
      container: CONFIGURATION_CONTAINER,
      key,
    });
    return current.value;
  }
  alertRejected(key, object, current);
  return lastValid.get(key) as T | undefined;
};

/** Once per (key, id, version, reason): a document left broken is one line, not one every refresh. */
const alertRejected = (
  key: string,
  object: CustomObject | undefined,
  { reason, error }: { reason: string; error?: Payload },
): void => {
  const keptLastValid = lastValid.has(key);
  const outcome = keptLastValid
    ? 'Using the last valid version.'
    : 'No valid version: the stores it affects are refused.';
  alert(
    `document:${key}`,
    object ? `${object.id}:${object.version}:${reason}` : reason,
    `${ALERT_TAG} ${CONFIGURATION_CONTAINER}/${key} was rejected (${reason}). ${outcome}`,
    { container: CONFIGURATION_CONTAINER, key, reason, keptLastValid, ...(error ? { error } : {}) },
  );
};

const parseOnce = <T>(key: string, object: CustomObject, parse: Parser<T>): Parsed<T> => {
  const previous = seen.get(key);
  if (previous?.id === object.id && previous.version === object.version) return previous.result as Parsed<T>;
  const result = verifyAndParse(key, object, parse);
  seen.set(key, { id: object.id, version: object.version, result });
  return result;
};

/** Verify, decrypt and parse of one document: an unexpected exception rejects that document, never the refresh. */
const verifyAndParse = <T>(key: string, object: CustomObject, parse: Parser<T>): Parsed<T> => {
  try {
    const address = { container: CONFIGURATION_CONTAINER, key, id: object.id, version: object.version };
    const verified = verifyDocument(address, object.value);
    return verified.ok ? parse(verified.payload, key) : fail(verified.reason);
  } catch (error) {
    return { ok: false, reason: 'invalid', error: redactError(error) };
  }
};

/** Sets referenced by routing, present in the container, or valid before: each resolves the same way. */
const resolveSets = (
  routing: Routing | undefined,
  byKey: ReadonlyMap<string, CustomObject>,
): Map<string, CredentialSet> => {
  const refs = new Set<string>();
  for (const entry of routing?.stores.values() ?? []) {
    if (isValidSetRef(entry.set)) refs.add(entry.set);
  }
  for (const key of [...byKey.keys(), ...lastValid.keys()]) {
    if (key.startsWith(SET_PREFIX)) refs.add(key.slice(SET_PREFIX.length));
  }
  const sets = new Map<string, CredentialSet>();
  for (const ref of refs) {
    const set = isValidSetRef(ref) ? resolveDocument(setKey(ref), byKey.get(setKey(ref)), parseSet) : refuseRef(ref);
    if (set) sets.set(ref, set);
  }
  return sets;
};

/** A set document whose ref is outside the charset is never read: the ref is part of what its secrets are bound to. */
const refuseRef = (ref: string): undefined => {
  const key = setKey(ref);
  alert(
    `document:${key}`,
    'invalid-ref',
    `${ALERT_TAG} ${CONFIGURATION_CONTAINER}/${key} was rejected (invalid-ref).`,
    {
      container: CONFIGURATION_CONTAINER,
      key,
      reason: 'invalid-ref',
      keptLastValid: false,
    },
  );
  return undefined;
};

/** An entry that cannot be honoured is refused, never removed: a removed entry would read as an unmapped store. */
const routeStores = (
  routing: Routing | undefined,
  sets: ReadonlyMap<string, CredentialSet>,
  refuseAll: string | undefined,
): Map<string, StoreEntry> => {
  const stores = new Map<string, StoreEntry>();
  for (const [store, entry] of routing?.stores ?? []) {
    stores.set(store, routeStore(store, entry, sets, refuseAll));
  }
  if (routing) forgetRemovedStores(routing.stores);
  return stores;
};

const routeStore = (
  store: string,
  entry: RoutingEntry,
  sets: ReadonlyMap<string, CredentialSet>,
  refuseAll: string | undefined,
): StoreEntry => {
  const subject = `${STORE_SUBJECT}${store}`;
  const reason = routingRefusal(entry, sets);
  if (reason) {
    alert(
      subject,
      reason,
      `${ALERT_TAG} ${CONFIGURATION_CONTAINER}/${ROUTING_KEY} store '${store}' is refused (${reason}).`,
      {
        container: CONFIGURATION_CONTAINER,
        key: ROUTING_KEY,
        store,
        reason,
      },
    );
    return { status: 'refused', reason };
  }
  // While every store is refused, a store is not routable whatever its entry says: the alert stays armed.
  if (!refuseAll) {
    recover(subject, `${RECOVERED_TAG} ${CONFIGURATION_CONTAINER}/${ROUTING_KEY} store '${store}' is routable again.`, {
      container: CONFIGURATION_CONTAINER,
      key: ROUTING_KEY,
      store,
    });
  }
  return { status: 'routed', setRef: entry.set as string, account: entry.account as string };
};

/** A store whose entry is gone forgets its alert, so the same failure on a returning entry alerts again. */
const forgetRemovedStores = (stores: ReadonlyMap<string, RoutingEntry>): void => {
  for (const subject of alerted.keys()) {
    if (subject.startsWith(STORE_SUBJECT) && !stores.has(subject.slice(STORE_SUBJECT.length))) alerted.delete(subject);
  }
};

/** What the routing rules read of a set: the admin writer passes its own view of the sets, with the same fields. */
export type Claimant = Pick<CredentialSet, 'mode' | 'account' | 'connectedAccounts'>;

/** Exported for the admin writer: it never writes a routing entry this reader would refuse. */
export const routingRefusal = (
  { set, account }: RoutingEntry,
  sets: ReadonlyMap<string, Claimant>,
): string | undefined => {
  if (!isValidSetRef(set)) return 'invalid-set-ref';
  if (typeof account !== 'string' || !ACCOUNT.test(account)) return 'invalid-account';
  const credentials = sets.get(set);
  if (!credentials) return 'set-unavailable';
  if (credentials.mode === 'standalone' && credentials.account !== account) return 'account-mismatch';
  const refusal = ownershipRefusal(account, credentials, sets);
  if (refusal) return refusal;
  // A platform set's only webhook endpoint is a connect endpoint: it never receives the platform's own events, so a
  // payment on that account would never have its outcome processed. Under a platform set, only a listed account.
  return credentials.mode === 'platform' && account === credentials.account
    ? 'platform-own-account-not-routable'
    : undefined;
};

/**
 * An account belongs to exactly one set (ADR-029), or a purchase could go out on one set's key while later
 * operations follow another's. So:
 * - an account that is the own account of more than one set, or that more than one platform set lists, is
 *   ambiguous: every routing entry naming it is refused, whichever set the entry names (account-in-several-sets);
 * - another set's own account is never routed through this one, listed here or not (account-owned-by-set);
 * - under a platform set, routing may name only an account its set lists: routing chooses among trusted accounts
 *   and never makes one trusted (account-not-in-set; a standalone set's list is empty); the platform's own
 *   account is refused by routingRefusal (platform-own-account-not-routable).
 * Only valid sets count, as they are the only ones read: while a set has never had a valid version in this
 * process, its account counts as no one's, so an entry another set lists for it is routable, and it is refused
 * from the first refresh the owning set is valid. A set once valid keeps its last valid version, so a later
 * broken version does not make the entry routable again.
 */
const ownershipRefusal = (
  account: string,
  credentials: Claimant,
  sets: ReadonlyMap<string, Claimant>,
): string | undefined => {
  const { owners, listers } = claimsOn(account, sets);
  if (owners > 1 || listers > 1) return 'account-in-several-sets';
  if (account === credentials.account) return undefined;
  if (owners > 0) return 'account-owned-by-set';
  return credentials.connectedAccounts.includes(account) ? undefined : 'account-not-in-set';
};

/** How many valid sets own the account, and how many platform sets list it as a connected account of theirs. */
const claimsOn = (account: string, sets: ReadonlyMap<string, Claimant>): { owners: number; listers: number } => {
  let owners = 0;
  let listers = 0;
  for (const set of sets.values()) {
    // A set listing its own account claims it once, as its owner.
    if (set.account === account) owners += 1;
    else if (set.connectedAccounts.includes(account)) listers += 1;
  }
  return { owners, listers };
};

/** Reports, never rejects: an unknown field is ignored (ADR-012), and the signature covers it either way. */
const reportUnknownFields = (key: string, payload: Payload, known: readonly string[]): void => {
  for (const field of Object.keys(payload).filter((name) => !known.includes(name))) {
    log.warn(`${ALERT_TAG} ${CONFIGURATION_CONTAINER}/${key} has unknown field '${field}'. Ignoring this field.`, {
      container: CONFIGURATION_CONTAINER,
      key,
      field,
    });
  }
};

/** A field that degrades: reported, and read as absent or as its default. Never a value in the line. */
const reportField = (key: string, field: string, reason: string, outcome: string): void => {
  log.warn(`${ALERT_TAG} ${CONFIGURATION_CONTAINER}/${key}.${field} is not usable (${reason}). ${outcome}`, {
    container: CONFIGURATION_CONTAINER,
    key,
    field,
    reason,
  });
};

const parseRouting: Parser<Routing> = (payload) => {
  reportUnknownFields(ROUTING_KEY, payload, ['stores', 'defaultAccountForUnmappedStores']);
  const { stores } = payload;
  if (!isRecord(stores) || !Object.values(stores).every(isRecord)) return fail('structure');
  const entries = Object.entries(stores as Record<string, Payload>);
  return {
    ok: true,
    value: {
      stores: new Map(entries.map(([store, entry]) => [store, { set: entry.set, account: entry.account }])),
      defaultAccountForUnmappedStores: optionalUnmappedDefault(payload),
    },
  };
};

/** Off unless exactly true: any other value is reported and read as off, so unmapped stores stay refused. */
const optionalUnmappedDefault = ({ defaultAccountForUnmappedStores: value }: Payload): boolean => {
  if (value === undefined || typeof value === 'boolean') return value === true;
  reportField(
    ROUTING_KEY,
    'defaultAccountForUnmappedStores',
    'format',
    'Read as false: stores with no routing entry are refused. The rest of the document is used.',
  );
  return false;
};

const ruleSource = (namespace: keyof Rules, key: string): RuleSource => ({
  prefix: `${CONFIGURATION_CONTAINER}/${RULES_KEY}.${namespace}["${key}"]`,
  report: (message) => log.warn(message),
  tag: ALERT_TAG,
  continues: 'The rest of the document is used.',
});

const isRuleMap = (map: unknown): map is Record<string, Payload> => isRecord(map) && Object.values(map).every(isRecord);

// Object.fromEntries rather than assignment: a key named __proto__ stays a key.
const validateRuleMap = (namespace: keyof Rules, map: Record<string, Payload>): PaymentBehaviorConfig =>
  Object.fromEntries(
    Object.entries(map).map(([key, rule]) => [key, validateBehaviorRule(ruleSource(namespace, key), rule)]),
  );

/** A missing map reads as empty; a map or a rule that is not an object rejects the document. Fields degrade one by one. */
const parseRules: Parser<Rules> = (payload) => {
  reportUnknownFields(RULES_KEY, payload, ['stores', 'countries']);
  const { stores = {}, countries = {} } = payload;
  if (!isRuleMap(stores) || !isRuleMap(countries)) return fail('structure');
  return {
    ok: true,
    value: { stores: validateRuleMap('stores', stores), countries: validateRuleMap('countries', countries) },
  };
};

const SET_FIELDS = [
  'account',
  'mode',
  'connectedAccounts',
  'publishableKey',
  'secretKey',
  'webhookSigningSecret',
  'webhookEndpointId',
  'capabilities',
];

type Secret = { ok: true; value: () => string } | { ok: false; reason: string };

/** The secret as a function that returns it, so the plaintext is never a field anything can serialize. */
const decryptSecret = (key: string, field: string, stored: unknown, format: RegExp): Secret => {
  const decrypted = decryptField({ container: CONFIGURATION_CONTAINER, key, field }, stored);
  if (!decrypted.ok) return decrypted;
  if (!format.test(decrypted.value)) return fail('format');
  const plaintext = decrypted.value;
  return { ok: true, value: () => plaintext };
};

type RequiredSetFields = Pick<CredentialSet, 'account' | 'mode' | 'publishableKey' | 'secretKey'>;

/** The account never degrades: any of these failing rejects the whole set. */
const parseRequiredSetFields = (payload: Payload, key: string): Parsed<RequiredSetFields> => {
  const { account, mode, publishableKey } = payload;
  if (typeof account !== 'string' || !ACCOUNT.test(account)) return fail('invalid-account');
  if (mode !== 'platform' && mode !== 'standalone') return fail('invalid-mode');
  if (typeof publishableKey !== 'string' || !PUBLISHABLE_KEY.test(publishableKey))
    return fail('invalid-publishableKey');
  const secretKey = decryptSecret(key, 'secretKey', payload.secretKey, SECRET_KEY);
  if (!secretKey.ok) return fail(`secretKey-${secretKey.reason}`);
  return { ok: true, value: { account, mode, publishableKey, secretKey: secretKey.value } };
};

const optionalSigningSecret = (payload: Payload, key: string): (() => string) | undefined => {
  if (payload.webhookSigningSecret === undefined) return undefined;
  const secret = decryptSecret(key, 'webhookSigningSecret', payload.webhookSigningSecret, WEBHOOK_SIGNING_SECRET);
  if (secret.ok) return secret.value;
  reportField(key, 'webhookSigningSecret', secret.reason, 'Read as absent. The rest of the document is used.');
  return undefined;
};

const optionalEndpointId = ({ webhookEndpointId }: Payload, key: string): string | undefined => {
  if (webhookEndpointId === undefined) return undefined;
  if (typeof webhookEndpointId === 'string' && WEBHOOK_ENDPOINT_ID.test(webhookEndpointId)) return webhookEndpointId;
  reportField(key, 'webhookEndpointId', 'format', 'Read as absent. The rest of the document is used.');
  return undefined;
};

const optionalMultiOperations = ({ capabilities }: Payload, key: string): boolean => {
  if (capabilities === undefined) return false;
  const value = isRecord(capabilities) ? capabilities.multiOperations : null;
  if (value === undefined || typeof value === 'boolean') return value === true;
  reportField(key, 'capabilities.multiOperations', 'format', 'Read as false. The rest of the document is used.');
  return false;
};

/**
 * A platform set's connected accounts (ADR-029). Absent reads as empty. A value that is not an array, or any
 * entry that is not an acct_ id, rejects the set like any other field it cannot do without: the list decides
 * which accounts may be called, so a damaged one is never read in part. A standalone set has none: a list
 * there is reported and read as empty, so it can never widen what is trusted nor block the set's own payments.
 */
const parseConnectedAccounts = (
  payload: Payload,
  key: string,
  mode: CredentialSet['mode'],
): Parsed<readonly string[]> => {
  const { connectedAccounts: list } = payload;
  if (list === undefined) return { ok: true, value: [] };
  if (mode === 'standalone') {
    reportField(
      key,
      'connectedAccounts',
      'standalone-set',
      'Ignored: a standalone set has no connected accounts. The rest of the document is used.',
    );
    return { ok: true, value: [] };
  }
  const valid = Array.isArray(list) && list.every((account) => typeof account === 'string' && ACCOUNT.test(account));
  return valid ? { ok: true, value: [...new Set<string>(list)] } : fail('invalid-connectedAccounts');
};

const parseSet: Parser<CredentialSet> = (payload, key) => {
  reportUnknownFields(key, payload, SET_FIELDS);
  const required = parseRequiredSetFields(payload, key);
  if (!required.ok) return required;
  const connectedAccounts = parseConnectedAccounts(payload, key, required.value.mode);
  if (!connectedAccounts.ok) return connectedAccounts;
  return {
    ok: true,
    value: {
      ref: key.slice(SET_PREFIX.length),
      ...required.value,
      connectedAccounts: connectedAccounts.value,
      webhookSigningSecret: optionalSigningSecret(payload, key),
      webhookEndpointId: optionalEndpointId(payload, key),
      capabilities: { multiOperations: optionalMultiOperations(payload, key) },
    },
  };
};
