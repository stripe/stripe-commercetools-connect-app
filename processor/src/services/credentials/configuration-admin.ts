import Stripe from 'stripe';
import { Errorx } from '@commercetools/connect-payments-sdk';
import { stripeApi, stripeClientForSet } from '../../clients/stripe.client';
import { getConfig, RuleSource, validateBehaviorRule } from '../../config/config';
import { setWebhookUrl, WEBHOOK_ENABLED_EVENTS } from '../../clients/stripe-webhook-endpoints';
import { log } from '../../libs/logger';
import { idempotencyKey, isTransientStripeError, paramsDigest, redactError } from '../../utils';
import type { PaymentBehaviorRule } from '../payment-behavior-resolver';
import {
  ACCOUNT,
  CONFIGURATION_CONTAINER,
  ConfigurationSnapshot,
  loadConfiguration,
  PUBLISHABLE_KEY,
  ROUTING_KEY,
  routingRefusal,
  RULES_KEY,
  SECRET_KEY,
  setKey,
  WEBHOOK_SIGNING_SECRET,
} from './configuration-store';
import { decryptField, encryptField, isValidSetRef } from './credentials-crypto';
import {
  audit,
  AuditDetails,
  AuditLevel,
  invalid,
  ownershipProblems,
  Problem,
  readStoredConfiguration,
  recheckClaims,
  SetClaim,
  setClaims,
  StoredConfiguration,
  StoredDocument,
  unverified,
  writeDocument,
} from './configuration-writer';

/*
 * The operations of the admin endpoint (ADR-029): read the configuration, load or reload a credential set, rotate one
 * of its secrets, and apply routing and rules; and, at deploy, bring every set's webhook endpoint to the deployment.
 * This module is the only writer of the container: through the endpoint, and through post-deploy's reconciliation,
 * which stores a recreated endpoint's id and signing secret on its set. Every refusal names a path and a reason,
 * never a submitted value; a secret leaves this module only as its last 4 characters. Every write that changes where
 * money settles (a set, its secrets, a store's routing, the unmapped-store option) or replaces the rules is logged at
 * warn, so it can be alerted on.
 */

type Payload = Record<string, unknown>;
type Mode = 'platform' | 'standalone';
type Listed = { account: string; path: string };

export type SetView = {
  ref: string;
  version: number;
  account: string;
  mode: string;
  connectedAccounts: string[];
  publishableKey: string;
  secretKeyLast4: string | null;
  webhookSigningSecretLast4: string | null;
  webhookEndpointId: string | null;
  capabilities: { multiOperations: boolean };
};

export type ConfigurationView = {
  documents: { key: string; version: number; verified: boolean; reason?: string }[];
  sets: SetView[];
  routing: unknown;
  rules: unknown;
  inForce: {
    refuseAll: string | null;
    defaultAccountForUnmappedStores: boolean;
    refusedStores: { store: string; reason: string }[];
  };
};

type EndpointAction = 'would-create' | 'would-update' | 'pending-deploy' | 'not-updated';
type EndpointStatus = 'created' | 'updated' | 'pending-deploy' | 'not-updated';

type Replacement = { removedFromList: number; storesRoutedToRemoved: string[]; lastValid: 'present' | 'absent' };

export type SetChanges = {
  ref: string;
  operation: 'load-set' | 'reload-set';
  added: number;
  webhookEndpoint: EndpointAction;
} & Partial<Replacement>;

export type SetLoadResult =
  | { preview: true; changes: SetChanges }
  | ({
      preview: false;
      set: SetView;
      webhookEndpoint: { id: string | null; status: EndpointStatus };
      added: number;
    } & Partial<Replacement>);

export type RotationResult = {
  set: SetView;
  webhookEndpoint?: { id: string | null; status: 'checked' | 'missing' | 'not-checked' };
};

export type ApplyChanges = {
  sets: { ref: string; added: number }[];
  routing: {
    added: string[];
    changed: string[];
    unchanged: number;
    defaultAccountForUnmappedStores: { before: boolean | null | 'unknown'; after: boolean | null };
  };
  rules: {
    stores: { added: string[]; changed: string[] };
    countries: { added: string[]; changed: string[] };
  };
  documentsCreated: string[];
  storesLosingRouting?: string[];
  /** Rule keys of the last valid rules that a replaced rules document would drop. */
  rulesLost?: { stores: string[]; countries: string[] };
};

export type ApplyResult = { preview: boolean; changes: ApplyChanges; written?: { key: string; version: number }[] };

export type SetBody = {
  account: string;
  mode: string;
  publishableKey: string;
  secretKey: string;
  connectedAccounts?: string[];
  capabilities?: { multiOperations?: boolean };
  replaceUnverified?: boolean;
  preview?: boolean;
};

export type ApplyBody = {
  stores?: Record<string, { set: string; account: string }>;
  rules?: { stores?: Record<string, Payload>; countries?: Record<string, Payload> };
  defaultAccountForUnmappedStores?: boolean;
  preview?: boolean;
  replaceUnverified?: boolean;
};

const SET_FIELDS = [
  'account',
  'mode',
  'publishableKey',
  'secretKey',
  'connectedAccounts',
  'capabilities',
  'replaceUnverified',
  'preview',
];
const APPLY_FIELDS = ['stores', 'rules', 'defaultAccountForUnmappedStores', 'preview', 'replaceUnverified'];
const STORE_ENTRY_FIELDS = ['set', 'account'];
const RULES_FIELDS = ['stores', 'countries'];
const STORE_KEY = /^[A-Za-z0-9_-]{2,256}$/; // the commercetools key format
const COUNTRY = /^[A-Z]{2}$/;
const SET_PREFIX = 'set-';

// Every field validateBehaviorRule accepts. A Record over the rule's keys, so a field added to the rule type and not
// here fails to compile instead of being refused as unknown.
const RULE_FIELDS: Record<keyof PaymentBehaviorRule, true> = {
  flowType: true,
  captureMethod: true,
  setupFutureUsage: true,
  euBankTransferCountry: true,
};
const RULE_FIELDS_IGNORED_HERE = ['collectBillingAddress'];

const MESSAGES: Record<string, string> = {
  'secret-key-rejected': 'Stripe rejected the secret key.',
  'secret-key-cannot-read-account': 'A restricted key needs read access to its own account.',
  'secret-key-cannot-write-webhook-endpoints': 'A restricted key needs Webhook Endpoints: Write.',
  'connected-account-not-accessible':
    'Not connected to this platform, or the key lacks read access to connected accounts.',
};

const problem = (path: string, reason: string): Problem =>
  MESSAGES[reason] ? { path, reason, message: MESSAGES[reason] } : { path, reason };

const isRecord = (value: unknown): value is Payload =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const setNotFound = (ref: string): Errorx =>
  new Errorx({
    code: 'SetNotFound',
    httpErrorStatus: 404,
    message: `No credential set '${ref}'.`,
    fields: { ref },
    skipLog: true,
  });

const stripeUnavailable = (): Errorx =>
  new Errorx({
    code: 'StripeUnavailable',
    httpErrorStatus: 502,
    message: 'Stripe could not be reached or failed. Nothing was written; retry.',
    skipLog: true,
  });

const defaultAccountUnreadable = (): Errorx =>
  new Errorx({
    code: 'DefaultAccountUnreadable',
    httpErrorStatus: 502,
    message: 'The default account could not be read, so this set cannot be checked against it. Nothing was written.',
    fields: { reason: 'default-account-unreadable' },
    skipLog: true,
  });

const unknownFields = (body: Payload, known: readonly string[], prefix = ''): Problem[] =>
  Object.keys(body)
    .filter((field) => !known.includes(field))
    .map((field) => problem(`${prefix}${field}`, 'unknown-field'));

const throwIf = (problems: Problem[]): void => {
  if (problems.length > 0) throw invalid(problems);
};

// ---------------------------------------------------------------------------------------------------------------
// Stripe

type StripeErrorShape = { type?: string; code?: string; statusCode?: number; requestId?: string };

/**
 * What is logged of a Stripe error: its kind and its ids, never its message. On these paths the message can quote an
 * account id or part of the key that was sent, so it stays out of the logs as it stays out of the answers.
 */
const stripeErrorFields = (error: unknown): Record<string, string | number> => {
  const { type, code, statusCode, requestId } = (error ?? {}) as StripeErrorShape;
  return Object.fromEntries(
    Object.entries({ type, code, statusCode, requestId }).filter(([, value]) => value !== undefined),
  ) as Record<string, string | number>;
};

/**
 * Stripe errors become admin answers: a rejected or under-privileged key is the caller's 400, with a reason;
 * anything transient is a 502 and nothing is written.
 */
const stripeFailure = (error: unknown, permissionReason: string, path: string): Errorx => {
  log.warn('[STRIPE_CONFIG_ADMIN] A Stripe call of the admin endpoint failed.', { error: stripeErrorFields(error) });
  const { type } = (error ?? {}) as StripeErrorShape;
  if (type === 'StripeAuthenticationError') return invalid([problem('secretKey', 'secret-key-rejected')]);
  if (type === 'StripePermissionError') return invalid([problem(path, permissionReason)]);
  if (isTransientStripeError(error)) return stripeUnavailable();
  return invalid([problem(path, 'stripe-request-refused')]);
};

const isMissing = (error: unknown): boolean => (error as StripeErrorShape | undefined)?.code === 'resource_missing';

const stripeCall = async <T>(call: () => Promise<T>, permissionReason: string, path = 'secretKey'): Promise<T> => {
  try {
    return await call();
  } catch (error) {
    throw stripeFailure(error, permissionReason, path);
  }
};

/** The key works and is the declared account's: a set whose key and account disagree would charge one, record another. */
const checkKeyAccount = async (client: Stripe, account: string): Promise<void> => {
  const current = await stripeCall(() => client.accounts.retrieveCurrent(), 'secret-key-cannot-read-account');
  if (current.id !== account) throw invalid([problem('secretKey', 'secret-key-other-account')]);
};

/**
 * Each account newly listed under a platform set is connected to that platform: a load or an apply is refused when
 * one is not, rather than a store being routed to an account the set cannot charge. A permission or not-found
 * error is one reason, connected-account-not-accessible: Stripe is assumed to answer "not connected" and "the key
 * cannot read connected accounts" alike, which is not verified. Authentication and transient errors keep their own.
 */
const checkConnected = async (client: Stripe, listed: readonly Listed[]): Promise<void> => {
  const problems: Problem[] = [];
  for (const { account, path } of listed) {
    try {
      await client.accounts.retrieve(account);
    } catch (error) {
      const { type } = (error ?? {}) as StripeErrorShape;
      if (type !== 'StripePermissionError' && !isMissing(error))
        throw stripeFailure(error, 'secret-key-rejected', path);
      log.warn('[STRIPE_CONFIG_ADMIN] A listed account is not accessible.', { path, error: stripeErrorFields(error) });
      problems.push(problem(path, 'connected-account-not-accessible'));
    }
  }
  throwIf(problems);
};

// The default account (the STRIPE_* keys), kept only after a successful read: a failure is never cached.
let defaultAccountId: string | undefined;

/** Without a default key there is no default account to compare against (STRIPE_SECRET_KEY absent or blank). */
const hasDefaultKey = (): boolean => {
  const secretKey = getConfig().stripeSecretKey.trim();
  return secretKey !== '' && secretKey !== 'stripeSecretKey';
};

const readDefaultAccount = async (): Promise<string> => {
  if (defaultAccountId) return defaultAccountId;
  try {
    defaultAccountId = (await stripeApi().accounts.retrieveCurrent()).id;
    return defaultAccountId;
  } catch (error) {
    log.warn('[STRIPE_CONFIG_ADMIN] The default account could not be read.', { error: stripeErrorFields(error) });
    throw defaultAccountUnreadable();
  }
};

/**
 * No set takes the default account as a standalone set's own account or as a listed one: that account already has
 * the default endpoint, so every event would arrive twice. Fails closed: an unreadable default account refuses the
 * write; with no default key configured the check does not apply.
 */
const checkNotDefaultAccount = async (candidates: readonly Listed[]): Promise<void> => {
  if (candidates.length === 0 || !hasDefaultKey()) return;
  const defaultAccount = await readDefaultAccount();
  throwIf(
    candidates
      .filter(({ account }) => account === defaultAccount)
      .map(({ path }) => problem(path, 'account-is-default')),
  );
};

// ---------------------------------------------------------------------------------------------------------------
// Reading

const decryptLastFour = (key: string, field: string, ciphertext: unknown): string | null => {
  if (ciphertext === undefined) return null;
  const decrypted = decryptField({ container: CONFIGURATION_CONTAINER, key, field }, ciphertext);
  return decrypted.ok ? decrypted.value.slice(-4) : null;
};

const stringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];

/** A set without its secrets: the last 4 characters of each, or null when one does not decrypt. */
const setView = (document: StoredDocument): SetView => {
  const payload = document.payload ?? {};
  const capabilities = isRecord(payload.capabilities) ? payload.capabilities : {};
  return {
    ref: document.key.slice(SET_PREFIX.length),
    version: document.version,
    account: String(payload.account),
    mode: String(payload.mode),
    connectedAccounts: stringList(payload.connectedAccounts),
    publishableKey: String(payload.publishableKey),
    secretKeyLast4: decryptLastFour(document.key, 'secretKey', payload.secretKey),
    webhookSigningSecretLast4: decryptLastFour(document.key, 'webhookSigningSecret', payload.webhookSigningSecret),
    webhookEndpointId: typeof payload.webhookEndpointId === 'string' ? payload.webhookEndpointId : null,
    capabilities: { multiOperations: capabilities.multiOperations === true },
  };
};

const refusedStores = (snapshot: ConfigurationSnapshot): { store: string; reason: string }[] =>
  [...snapshot.stores].flatMap(([store, entry]) =>
    entry.status === 'refused' ? [{ store, reason: entry.reason }] : [],
  );

export const readConfigurationView = async (): Promise<ConfigurationView> => {
  const stored = await readStoredConfiguration();
  const inForce = await loadConfiguration(); // what this instance uses, at most 5 s old
  const documents = [...stored.values()];
  return {
    documents: documents.map(({ key, version, payload, reason }) => ({
      key,
      version,
      verified: payload !== undefined,
      ...(reason ? { reason } : {}),
    })),
    sets: documents.filter((document) => document.key.startsWith(SET_PREFIX) && document.payload).map(setView),
    routing: stored.get(ROUTING_KEY)?.payload ?? null,
    rules: stored.get(RULES_KEY)?.payload ?? null,
    inForce: {
      refuseAll: inForce.refuseAll ?? null,
      defaultAccountForUnmappedStores: inForce.defaultAccountForUnmappedStores,
      refusedStores: refusedStores(inForce),
    },
  };
};

/** The reader's sets as claims: used to compare and to count, never as the content of a write. */
const lastValidClaims = (snapshot: ConfigurationSnapshot): Map<string, SetClaim> =>
  new Map(
    [...snapshot.sets.values()].map(({ ref, account, mode, connectedAccounts }) => [
      ref,
      { ref, account, mode, connectedAccounts },
    ]),
  );

const missingInForce = (key: string): Errorx =>
  new Errorx({
    code: 'DocumentMissing',
    httpErrorStatus: 409,
    message: `${CONFIGURATION_CONTAINER}/${key} is missing, but its last valid version is still in force. Replace it with a full request carrying replaceUnverified: true.`,
    fields: { key, reason: 'missing' },
    skipLog: true,
  });

/**
 * Whether a write replaces what is in force rather than building on it: the stored document does not verify, or it
 * is missing while this process holds its last valid version (`inForce`). A deleted document is never an easier way
 * to repoint a set, drop routing or reset the rules than a tampered one.
 */
const isReplacement = (document: StoredDocument | undefined, inForce: boolean): boolean =>
  document ? document.payload === undefined : inForce;

/**
 * The base of a write: a stored document that verifies, or none. A replacement (see isReplacement) is a 409 unless
 * the request carries `replace`; then nothing read from the stored document is carried, merged or signed.
 */
const baseOf = (
  key: string,
  document: StoredDocument | undefined,
  inForce: boolean,
  replace: boolean | undefined,
): StoredDocument | undefined => {
  if (!replace && isReplacement(document, inForce)) throw document ? unverified(document) : missingInForce(key);
  return document;
};

// ---------------------------------------------------------------------------------------------------------------
// Set load

const keyMode = (key: string): string | undefined => /_(test|live)_/.exec(key)?.[1];

const validateSetShape = (ref: string, body: SetBody): Problem[] => {
  if (!isValidSetRef(ref)) return [problem('ref', 'invalid-set-ref')];
  const problems = unknownFields(body as unknown as Payload, SET_FIELDS);
  const format = (path: string, value: unknown, pattern: RegExp) => {
    if (typeof value !== 'string' || !pattern.test(value)) problems.push(problem(path, 'invalid-format'));
  };
  format('account', body.account, ACCOUNT);
  format('publishableKey', body.publishableKey, PUBLISHABLE_KEY);
  format('secretKey', body.secretKey, SECRET_KEY);
  if (body.mode !== 'platform' && body.mode !== 'standalone') problems.push(problem('mode', 'invalid-value'));
  problems.push(...listShape(body), ...capabilitiesShape(body.capabilities), ...flagShape(body as unknown as Payload));
  if (problems.length === 0 && keyMode(body.publishableKey) !== keyMode(body.secretKey)) {
    problems.push(problem('secretKey', 'key-mode-mismatch'));
  }
  return problems;
};

const listShape = ({ mode, connectedAccounts }: SetBody): Problem[] => {
  if (connectedAccounts === undefined) return [];
  if (!Array.isArray(connectedAccounts)) return [problem('connectedAccounts', 'invalid-value')];
  if (mode === 'standalone' && connectedAccounts.length > 0) return [problem('connectedAccounts', 'standalone-set')];
  return connectedAccounts.flatMap((account, i) =>
    typeof account === 'string' && ACCOUNT.test(account) ? [] : [problem(`connectedAccounts[${i}]`, 'invalid-format')],
  );
};

const capabilitiesShape = (capabilities: unknown): Problem[] => {
  if (capabilities === undefined) return [];
  if (!isRecord(capabilities)) return [problem('capabilities', 'invalid-value')];
  const problems = unknownFields(capabilities, ['multiOperations'], 'capabilities.');
  const { multiOperations } = capabilities;
  if (multiOperations !== undefined && typeof multiOperations !== 'boolean') {
    problems.push(problem('capabilities.multiOperations', 'invalid-value'));
  }
  return problems;
};

const flagShape = (body: Payload): Problem[] =>
  ['replaceUnverified', 'preview']
    .filter((flag) => body[flag] !== undefined && typeof body[flag] !== 'boolean')
    .map((flag) => problem(flag, 'invalid-value'));

/** A set as the request asks for it, measured against what is trusted of the stored one. */
type SetRequest = {
  ref: string;
  body: SetBody;
  current?: StoredDocument; // the stored document, verified or replaced
  trusted?: Payload; // its payload, only when it verifies
  replacing: boolean; // an unverified or deleted document replaced under replaceUnverified
  compare?: SetClaim; // what account, mode and list are compared with
  list: string[]; // the list to write
  newlyListed: Listed[];
  checked: Listed[]; // checked against the other sets and the default account, before and after the write
  removed: string[];
};

const listedIn = (body: SetBody): Listed[] =>
  (body.connectedAccounts ?? []).map((account, i) => ({ account, path: `connectedAccounts[${i}]` }));

const firstOccurrences = (listed: readonly Listed[]): Listed[] =>
  listed.filter((entry, i) => listed.findIndex((other) => other.account === entry.account) === i);

const buildSetRequest = (
  ref: string,
  body: SetBody,
  current: StoredDocument | undefined,
  lastValid: ReadonlyMap<string, SetClaim>,
): SetRequest => {
  const replacing = isReplacement(current, lastValid.has(ref));
  const trusted = current?.payload;
  const compare = replacing ? lastValid.get(ref) : trusted && claimFromPayload(ref, trusted);
  const requested = firstOccurrences(listedIn(body));
  const previous = compare?.connectedAccounts ?? [];
  const newlyListed = requested.filter(({ account }) => !previous.includes(account));
  const requestedAccounts = requested.map(({ account }) => account);
  const list = replacing ? requestedAccounts : [...previous, ...newlyListed.map(({ account }) => account)];
  const removed = replacing ? previous.filter((account) => !requestedAccounts.includes(account)) : [];
  // Replacing a document that does not verify, or is gone, trusts nothing from before, not even the accounts its last
  // valid version listed: every listed account is checked again, kept or new. Otherwise only the new ones are.
  const checked = replacing ? requested : newlyListed;
  return { ref, body, current, trusted, replacing, compare, list, newlyListed, checked, removed };
};

const claimFromPayload = (ref: string, payload: Payload): SetClaim => ({
  ref,
  account: String(payload.account),
  mode: payload.mode as Mode,
  connectedAccounts: payload.mode === 'platform' ? stringList(payload.connectedAccounts) : [],
});

/** Repointing a set is unsupported (ADR-029), and a webhook endpoint's connect flag is fixed at creation. */
const reloadProblems = ({ body, compare }: SetRequest): Problem[] => {
  if (!compare) return [];
  const problems: Problem[] = [];
  if (body.account !== compare.account) problems.push(problem('account', 'account-change-unsupported'));
  if (body.mode !== compare.mode) problems.push(problem('mode', 'mode-change-unsupported'));
  return problems;
};

const defaultCandidates = ({ body, checked }: SetRequest): Listed[] =>
  body.mode === 'standalone' ? [{ account: body.account, path: 'account' }] : checked;

const endpointAction = (request: SetRequest): EndpointAction => {
  const previousId = endpointIdOf(request.trusted);
  if (!setWebhookUrl(process.env.CONNECT_SERVICE_URL, request.ref))
    return previousId ? 'not-updated' : 'pending-deploy';
  return previousId ? 'would-update' : 'would-create';
};

const endpointIdOf = (payload: Payload | undefined): string | undefined =>
  typeof payload?.webhookEndpointId === 'string' ? payload.webhookEndpointId : undefined;

const replacement = (request: SetRequest, inForce: ConfigurationSnapshot): Partial<Replacement> => {
  if (!request.replacing) return {};
  const storesRoutedToRemoved = [...inForce.stores]
    .filter(
      ([, entry]) =>
        entry.status === 'routed' && entry.setRef === request.ref && request.removed.includes(entry.account),
    )
    .map(([store]) => store);
  return {
    removedFromList: request.removed.length,
    storesRoutedToRemoved,
    lastValid: request.compare ? 'present' : 'absent',
  };
};

export const loadCredentialSet = async (ref: string, body: SetBody, actor: string): Promise<SetLoadResult> => {
  throwIf(validateSetShape(ref, body));
  const stored = await readStoredConfiguration();
  const inForce = await loadConfiguration(); // last valid sets and routing: compared and counted, never written
  const lastValid = lastValidClaims(inForce);
  const current = baseOf(setKey(ref), stored.get(setKey(ref)), lastValid.has(ref), body.replaceUnverified);
  const request = buildSetRequest(ref, body, current, lastValid);
  const claims = setClaims(stored, lastValid, ref);
  throwIf([...reloadProblems(request), ...ownershipProblems(claims, body.account, request.checked, 'account')]);

  const client = stripeClientForSet({ ref, secretKey: () => body.secretKey });
  await checkKeyAccount(client, body.account);
  await checkNotDefaultAccount(defaultCandidates(request));
  await checkConnected(client, request.newlyListed);
  const operation = current || request.replacing ? 'reload-set' : 'load-set';
  const added = request.newlyListed.length;
  const replaced = replacement(request, inForce);
  if (body.preview) {
    return { preview: true, changes: { ref, operation, added, webhookEndpoint: endpointAction(request), ...replaced } };
  }

  const endpoint = await ensureWebhookEndpoint(client, request);
  const written = await writeDocument(setKey(ref), current, setPayload(request, endpoint));
  audit(
    actor,
    operation,
    written,
    {
      fields: changedSetFields(body, endpoint),
      added,
      webhookEndpoint: endpoint.status,
      ...(request.replacing
        ? { replaceUnverified: true, removedFromList: request.removed.length, stores: replaced.storesRoutedToRemoved }
        : {}),
    },
    'warn',
  );
  await recheckClaims(ref, [{ account: body.account, path: 'account' }, ...request.checked], lastValid);
  return {
    preview: false,
    set: setView(written),
    webhookEndpoint: { id: endpoint.id ?? null, status: endpoint.status },
    added,
    ...replaced,
  };
};

const changedSetFields = (body: SetBody, endpoint: Endpoint): string[] => [
  ...Object.keys(body).filter((field) => field !== 'replaceUnverified' && field !== 'preview'),
  ...(endpoint.secret ? ['webhookEndpointId', 'webhookSigningSecret'] : []),
];

type Endpoint = { status: EndpointStatus; id?: string; secret?: string };

/** The set's document: the request's content, what Stripe returned now, and only verified stored values. */
const setPayload = ({ ref, body, trusted, list }: SetRequest, endpoint: Endpoint): Payload => {
  const key = setKey(ref);
  const capabilities = body.capabilities ?? trusted?.capabilities;
  const signingSecret = endpoint.secret
    ? encryptField({ container: CONFIGURATION_CONTAINER, key, field: 'webhookSigningSecret' }, endpoint.secret)
    : trusted?.webhookSigningSecret;
  return {
    account: body.account,
    mode: body.mode,
    publishableKey: body.publishableKey,
    secretKey: encryptField({ container: CONFIGURATION_CONTAINER, key, field: 'secretKey' }, body.secretKey),
    ...(body.mode === 'platform' ? { connectedAccounts: list } : {}),
    ...(signingSecret !== undefined ? { webhookSigningSecret: signingSecret } : {}),
    ...(endpoint.id ? { webhookEndpointId: endpoint.id } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
  };
};

/**
 * Creates or updates the set's webhook endpoint, so its account's events reach the connector. Without a service URL
 * nothing is created: never at a placeholder host, which would receive this account's signed events; the next
 * deploy creates it.
 */
const ensureWebhookEndpoint = async (client: Stripe, request: SetRequest): Promise<Endpoint> => {
  const url = setWebhookUrl(process.env.CONNECT_SERVICE_URL, request.ref);
  const previousId = endpointIdOf(request.trusted);
  if (!url) return previousId ? { status: 'not-updated', id: previousId } : { status: 'pending-deploy' };
  if (previousId && (await updateEndpoint(client, previousId, url))) return { status: 'updated', id: previousId };
  return createEndpoint(
    client,
    { ref: request.ref, mode: request.body.mode, account: request.body.account },
    url,
    previousId,
  );
};

/**
 * False when the endpoint no longer exists in Stripe. No idempotency key: the update sends the same url and events
 * every time, so a repeat leaves the endpoint as the first call did.
 */
const updateEndpoint = async (client: Stripe, id: string, url: string): Promise<boolean> => {
  try {
    await client.webhookEndpoints.update(id, { url, enabled_events: [...WEBHOOK_ENABLED_EVENTS] });
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw stripeFailure(error, 'secret-key-cannot-write-webhook-endpoints', 'secretKey');
  }
};

/** The set an endpoint is created for. */
type EndpointOwner = { ref: string; mode: string; account: string };

const createEndpoint = async (
  client: Stripe,
  owner: EndpointOwner,
  url: string,
  replacedId?: string,
): Promise<Endpoint> => {
  const params: Stripe.WebhookEndpointCreateParams = {
    url,
    enabled_events: [...WEBHOOK_ENABLED_EVENTS],
    connect: owner.mode === 'platform',
    api_version: getConfig().stripeApiVersion as Stripe.WebhookEndpointCreateParams.ApiVersion,
    description: `commercetools Stripe connector, credential set ${owner.ref}`,
    // Which set the endpoint was created for. Stripe never returns `connect`, so post-deploy checks these instead,
    // before it touches a stored endpoint (ADR-029, Webhooks per credential set).
    metadata: { ref: owner.ref, mode: owner.mode },
  };
  // A load (or a deploy) that created the endpoint and then failed to write commercetools is retried with the same key,
  // and Stripe replays the same endpoint and secret (24 h) instead of creating a second endpoint whose secret nobody
  // has. A load and a deploy of the same set send the same parameters, so they share the key too.
  const parts = [owner.ref, ...(replacedId ? [replacedId] : []), paramsDigest(params)];
  const options = { idempotencyKey: idempotencyKey('webhook-endpoint-create', parts, owner.account) };
  const created = await stripeCall(
    () => client.webhookEndpoints.create(params, options),
    'secret-key-cannot-write-webhook-endpoints',
  );
  if (!created.secret) throw stripeUnavailable(); // never stored empty
  return { status: 'created', id: created.id, secret: created.secret };
};

// ---------------------------------------------------------------------------------------------------------------
// Deploy: every set's webhook endpoint

export type EndpointReconciliation =
  | { ref: string; status: 'updated' | 'created' }
  | { ref: string; status: 'failed'; reason: string };

/**
 * Brings every stored credential set's webhook endpoint to this deployment, for post-deploy. A stored endpoint is read
 * first and left untouched unless its metadata names this set and its mode and it is enabled. The update always sends
 * the deployed URL and the connector's events, so a list changed in code reaches every set's endpoint, not only one
 * whose URL moved. A set with no endpoint yet (loaded while the service URL was unknown), or whose endpoint is gone
 * from Stripe, gets one, and its secret is stored as a load stores it. The connect flag is never sent: Stripe fixes it
 * at creation and does not return it, and the connector created the endpoint from the set's mode, which no reload
 * changes. Every set is tried; the caller fails the deploy if any failed. Reasons are codes, never a value or a Stripe
 * message.
 */
export const reconcileWebhookEndpoints = async (): Promise<EndpointReconciliation[]> => {
  const stored = await readStoredConfiguration();
  const results: EndpointReconciliation[] = [];
  for (const document of stored.values()) {
    if (document.key.startsWith(SET_PREFIX)) results.push(await reconcileSetEndpoint(document));
  }
  return results;
};

/** Why a stored set cannot be reconciled, or undefined. A document that does not verify is never trusted. */
const unreconcilable = (ref: string, document: StoredDocument): string | undefined => {
  if (!isValidSetRef(ref)) return 'invalid-set-ref';
  if (!document.payload) return `unverified-${document.reason}`;
  const { account, mode } = document.payload;
  if (typeof account !== 'string' || !ACCOUNT.test(account)) return 'invalid-account';
  if (mode !== 'platform' && mode !== 'standalone') return 'invalid-mode';
  return setWebhookUrl(process.env.CONNECT_SERVICE_URL, ref) ? undefined : 'service-url-missing';
};

const reconcileSetEndpoint = async (document: StoredDocument): Promise<EndpointReconciliation> => {
  const ref = document.key.slice(SET_PREFIX.length);
  const unusable = unreconcilable(ref, document);
  if (unusable) return { ref, status: 'failed', reason: unusable };
  const payload = document.payload as Payload;
  const address = { container: CONFIGURATION_CONTAINER, key: document.key, field: 'secretKey' };
  const decrypted = decryptField(address, payload.secretKey);
  if (!decrypted.ok) return { ref, status: 'failed', reason: `secretKey-${decrypted.reason}` };
  const secretKey = decrypted.value;
  const client = stripeClientForSet({ ref, secretKey: () => secretKey });
  const url = setWebhookUrl(process.env.CONNECT_SERVICE_URL, ref) as string;
  const owner: EndpointOwner = { ref, mode: String(payload.mode), account: String(payload.account) };
  try {
    const id = endpointIdOf(payload);
    // Read before any write: an endpoint that is not this set's, or is disabled, is reported and never changed.
    const existing = id ? await retrieveEndpoint(client, id) : undefined;
    if (existing) {
      const refusal = endpointRefusal(existing, owner);
      if (refusal) return { ref, status: 'failed', reason: refusal };
      warnApiVersion(ref, existing);
      if (await updateEndpoint(client, existing.id, url)) return { ref, status: 'updated' };
    }
    await storeCreatedEndpoint(document, payload, await createEndpoint(client, owner, url, id));
    return { ref, status: 'created' };
  } catch (error) {
    // The result keeps a reason code only; the cause (a commercetools write that failed, an unexpected exception)
    // is logged here, redacted, so the operator can act on it. A Stripe error was already logged by stripeFailure.
    log.error('[RECONCILE_WEBHOOK_ENDPOINTS] A credential set endpoint could not be reconciled.', {
      set: ref,
      error: redactError(error),
    });
    return { ref, status: 'failed', reason: failureReason(error) };
  }
};

/** The stored endpoint as Stripe returns it; undefined when it is gone (then a new one is created, as a load does). */
const retrieveEndpoint = async (client: Stripe, id: string): Promise<Stripe.WebhookEndpoint | undefined> => {
  try {
    return await client.webhookEndpoints.retrieve(id);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw stripeFailure(error, 'secret-key-cannot-write-webhook-endpoints', 'secretKey');
  }
};

/**
 * Why the deploy must leave a stored endpoint alone, or undefined. Its metadata must name this set and its mode, as
 * createEndpoint writes them; absent metadata is a mismatch too, since the stored id is then not an endpoint created
 * for this set. A disabled endpoint receives nothing, and the connector does not undo a disable it cannot attribute
 * (Stripe's, after deliveries kept failing, or a person's): the operator fixes the cause, re-enables it in the Stripe
 * Dashboard and deploys again.
 */
const endpointRefusal = (endpoint: Stripe.WebhookEndpoint, owner: EndpointOwner): string | undefined => {
  if (endpoint.metadata?.ref !== owner.ref || endpoint.metadata?.mode !== owner.mode)
    return 'endpoint-metadata-mismatch';
  if (endpoint.status === 'disabled') return 'endpoint-disabled';
  return undefined;
};

/** An update cannot change api_version; a difference is reported, never a failure (an SDK upgrade would fail every deploy). */
const warnApiVersion = (ref: string, endpoint: Stripe.WebhookEndpoint): void => {
  const configured = getConfig().stripeApiVersion;
  if (endpoint.api_version === configured) return;
  log.warn('[RECONCILE_WEBHOOK_ENDPOINTS] A credential set endpoint has another API version than STRIPE_API_VERSION.', {
    set: ref,
    endpointApiVersion: endpoint.api_version,
    configuredApiVersion: configured,
  });
};

/** The new endpoint's id and secret, written into its set signed against the version read; audited without values. */
const storeCreatedEndpoint = async (document: StoredDocument, payload: Payload, endpoint: Endpoint): Promise<void> => {
  const field = { container: CONFIGURATION_CONTAINER, key: document.key, field: 'webhookSigningSecret' };
  const written = await writeDocument(document.key, document, {
    ...payload,
    webhookSigningSecret: encryptField(field, endpoint.secret as string),
    webhookEndpointId: endpoint.id,
  });
  audit(
    'post-deploy',
    'deploy-create-webhook-endpoint',
    written,
    { fields: ['webhookEndpointId', 'webhookSigningSecret'], webhookEndpoint: 'created' },
    'warn',
  );
};

/** The reason code an admin error carries; never its message, which may quote a value. */
const failureReason = (error: unknown): string => {
  const { code, fields } = (error ?? {}) as { code?: string; fields?: { reason?: string; problems?: Problem[] } };
  return fields?.problems?.[0]?.reason ?? fields?.reason ?? code ?? 'failed';
};

// ---------------------------------------------------------------------------------------------------------------
// Rotations

const rotationShape = (ref: string, body: Payload, field: string, pattern: RegExp): Problem[] => {
  if (!isValidSetRef(ref)) return [problem('ref', 'invalid-set-ref')];
  const problems = unknownFields(body, [field, 'replaceUnverified']);
  // A rotation would re-sign the stored fields next to the new secret: it never replaces an unverified document.
  if (body.replaceUnverified !== undefined) problems.push(problem('replaceUnverified', 'not-allowed-on-rotation'));
  if (typeof body[field] !== 'string' || !pattern.test(body[field] as string))
    problems.push(problem(field, 'invalid-format'));
  return problems;
};

/** The set to rotate: it must exist and verify. */
const storedSet = async (ref: string): Promise<StoredDocument & { payload: Payload }> => {
  const document = (await readStoredConfiguration()).get(setKey(ref));
  if (!document) throw setNotFound(ref);
  if (!document.payload) throw unverified(document);
  return document as StoredDocument & { payload: Payload };
};

const rotate = async (
  document: StoredDocument & { payload: Payload },
  field: 'secretKey' | 'webhookSigningSecret',
  plaintext: string,
  actor: string,
): Promise<StoredDocument> => {
  const ciphertext = encryptField({ container: CONFIGURATION_CONTAINER, key: document.key, field }, plaintext);
  const written = await writeDocument(document.key, document, { ...document.payload, [field]: ciphertext });
  const operation = field === 'secretKey' ? 'rotate-secret-key' : 'rotate-webhook-signing-secret';
  audit(actor, operation, written, { fields: [field] }, 'warn');
  return written;
};

/**
 * Proves the new key can write the set's webhook endpoint, with an update that changes nothing: the endpoint's
 * current url and events, as Stripe returns them, resent unchanged. Otherwise a key that cannot write it would be
 * found only when the deploy reconciles the endpoint.
 */
const checkEndpointWrite = async (
  client: Stripe,
  id: string | undefined,
): Promise<RotationResult['webhookEndpoint']> => {
  if (!id) return { id: null, status: 'not-checked' };
  try {
    const current = await client.webhookEndpoints.retrieve(id);
    await client.webhookEndpoints.update(id, {
      url: current.url,
      enabled_events: current.enabled_events as Stripe.WebhookEndpointUpdateParams.EnabledEvent[],
    });
    return { id, status: 'checked' };
  } catch (error) {
    if (isMissing(error)) return { id, status: 'missing' };
    throw stripeFailure(error, 'secret-key-cannot-write-webhook-endpoints', 'secretKey');
  }
};

export const rotateSecretKey = async (
  ref: string,
  body: { secretKey: string },
  actor: string,
): Promise<RotationResult> => {
  throwIf(rotationShape(ref, body, 'secretKey', SECRET_KEY));
  const document = await storedSet(ref);
  if (keyMode(String(document.payload.publishableKey)) !== keyMode(body.secretKey)) {
    throw invalid([problem('secretKey', 'key-mode-mismatch')]);
  }
  const client = stripeClientForSet({ ref, secretKey: () => body.secretKey });
  await checkKeyAccount(client, String(document.payload.account));
  const webhookEndpoint = await checkEndpointWrite(client, endpointIdOf(document.payload));
  const written = await rotate(document, 'secretKey', body.secretKey, actor);
  return { set: setView(written), webhookEndpoint };
};

export const rotateWebhookSigningSecret = async (
  ref: string,
  body: { webhookSigningSecret: string },
  actor: string,
): Promise<RotationResult> => {
  throwIf(rotationShape(ref, body, 'webhookSigningSecret', WEBHOOK_SIGNING_SECRET));
  const document = await storedSet(ref);
  const written = await rotate(document, 'webhookSigningSecret', body.webhookSigningSecret, actor);
  return { set: setView(written) };
};

// ---------------------------------------------------------------------------------------------------------------
// Apply: routing, rules and the option for unmapped stores

type Entry = { set: string; account: string };
type RuleMaps = { stores: Record<string, Payload>; countries: Record<string, Payload> };
type Addition = Listed & { ref: string };
type ApplyPlan = {
  writesRouting: boolean;
  writesRules: boolean;
  replacesRouting: boolean;
  replacesRules: boolean;
  routing?: StoredDocument;
  rules?: StoredDocument;
  routingPayload: Payload;
  rulesPayload: RuleMaps;
  additions: Addition[];
  changes: ApplyChanges;
};

const storePath = (store: string) => `stores["${store}"]`;

const storeShape = (stores: unknown): Problem[] => {
  if (stores === undefined) return [];
  if (!isRecord(stores)) return [problem('stores', 'invalid-value')];
  return Object.entries(stores).flatMap(([store, entry], i) => {
    if (!STORE_KEY.test(store)) return [problem(`stores[${i}]`, 'invalid-store-key')];
    const path = storePath(store);
    if (!isRecord(entry)) return [problem(path, 'invalid-value')];
    const problems = unknownFields(entry, STORE_ENTRY_FIELDS, `${path}.`);
    if (!isValidSetRef(entry.set)) problems.push(problem(`${path}.set`, 'invalid-set-ref'));
    if (typeof entry.account !== 'string' || !ACCOUNT.test(entry.account))
      problems.push(problem(`${path}.account`, 'invalid-format'));
    return problems;
  });
};

const SILENT: RuleSource = { prefix: '', report: () => undefined, tag: '', continues: '' };

/** Why the validator dropped a requested field. Its messages contain the value, so they are never used. */
const droppedReason = (field: string, validated: PaymentBehaviorRule): string => {
  if (RULE_FIELDS_IGNORED_HERE.includes(field)) return 'ignored-field';
  if (!Object.hasOwn(RULE_FIELDS, field)) return 'unknown-field';
  return field === 'setupFutureUsage' && validated.flowType === 'pi_first' ? 'conflicting-fields' : 'invalid-value';
};

/** One rule through the existing validator; any field it drops is refused by path, and its output is what is stored. */
const validateRule = (path: string, rule: unknown): { rule?: PaymentBehaviorRule; problems: Problem[] } => {
  if (!isRecord(rule)) return { problems: [problem(path, 'invalid-value')] };
  const validated = validateBehaviorRule(SILENT, rule);
  const problems = Object.keys(rule)
    .filter((field) => !Object.hasOwn(validated, field))
    .map((field) => problem(`${path}.${field}`, droppedReason(field, validated)));
  return { rule: validated, problems };
};

const ruleMapShape = (
  namespace: 'stores' | 'countries',
  map: unknown,
  pattern: RegExp,
  keyReason: string,
): { rules: Record<string, Payload>; problems: Problem[] } => {
  if (map === undefined) return { rules: {}, problems: [] };
  if (!isRecord(map)) return { rules: {}, problems: [problem(`rules.${namespace}`, 'invalid-value')] };
  const problems: Problem[] = [];
  const rules: [string, Payload][] = [];
  Object.entries(map).forEach(([key, rule], i) => {
    if (!pattern.test(key)) return problems.push(problem(`rules.${namespace}[${i}]`, keyReason));
    const validated = validateRule(`rules.${namespace}["${key}"]`, rule);
    problems.push(...validated.problems);
    if (validated.rule) rules.push([key, validated.rule as Payload]);
  });
  // Object.fromEntries rather than assignment: a key named __proto__ stays a key.
  return { rules: Object.fromEntries(rules), problems };
};

const rulesShape = (rules: unknown): { rules: RuleMaps; problems: Problem[] } => {
  if (rules === undefined) return { rules: { stores: {}, countries: {} }, problems: [] };
  if (!isRecord(rules)) return { rules: { stores: {}, countries: {} }, problems: [problem('rules', 'invalid-value')] };
  const stores = ruleMapShape('stores', rules.stores, STORE_KEY, 'invalid-store-key');
  const countries = ruleMapShape('countries', rules.countries, COUNTRY, 'invalid-country');
  return {
    rules: { stores: stores.rules, countries: countries.rules },
    problems: [...unknownFields(rules, RULES_FIELDS, 'rules.'), ...stores.problems, ...countries.problems],
  };
};

const applyShape = (body: ApplyBody): { rules: RuleMaps; problems: Problem[] } => {
  const asPayload = body as unknown as Payload;
  const rules = rulesShape(body.rules);
  const option = body.defaultAccountForUnmappedStores;
  const problems = [
    ...unknownFields(asPayload, APPLY_FIELDS),
    ...storeShape(body.stores),
    ...rules.problems,
    ...flagShape(asPayload),
    ...(option !== undefined && typeof option !== 'boolean'
      ? [problem('defaultAccountForUnmappedStores', 'invalid-value')]
      : []),
  ];
  return { rules: rules.rules, problems };
};

/** The sets an apply may route to: verified stored sets the reader would read. */
const availableSets = (stored: StoredConfiguration): Map<string, SetClaim> =>
  new Map(
    [...stored.values()]
      .filter((document) => document.key.startsWith(SET_PREFIX) && document.payload)
      .map((document) => {
        const ref = document.key.slice(SET_PREFIX.length);
        return [ref, claimFromPayload(ref, document.payload as Payload)] as const;
      })
      .filter(([, claim]) => ACCOUNT.test(claim.account) && (claim.mode === 'platform' || claim.mode === 'standalone')),
  );

/**
 * A store routed under a platform set to an account it does not list adds that account to the list first, because
 * routing only chooses among listed accounts and never makes one trusted by itself. Each addition is subject to one
 * account, one set; the platform's own account is never an addition.
 */
const listAdditions = (
  entries: readonly [string, Entry][],
  available: ReadonlyMap<string, SetClaim>,
  claims: readonly SetClaim[],
): { additions: Addition[]; problems: Problem[] } => {
  const additions: Addition[] = [];
  const problems: Problem[] = [];
  for (const [store, { set, account }] of entries) {
    const claim = available.get(set);
    if (!claim) {
      problems.push(problem(`${storePath(store)}.set`, 'set-unavailable'));
      continue;
    }
    const isAddition =
      claim.mode === 'platform' &&
      account !== claim.account &&
      !claim.connectedAccounts.includes(account) &&
      !additions.some((addition) => addition.ref === set && addition.account === account);
    if (!isAddition) continue;
    const path = `${storePath(store)}.account`;
    const others = claims.filter((other) => other.ref !== set);
    const refused = ownershipProblems(others, claim.account, [{ account, path }]);
    if (refused.length > 0) problems.push(...refused);
    else additions.push({ ref: set, account, path });
  }
  return { additions, problems };
};

/** The sets as they will be after the request: every claim, with the additions applied. */
const setsAfter = (claims: readonly SetClaim[], additions: readonly Addition[]): Map<string, SetClaim> =>
  new Map(
    claims.map((claim) => {
      const added = additions.filter((addition) => addition.ref === claim.ref).map(({ account }) => account);
      return [
        claim.ref,
        added.length ? { ...claim, connectedAccounts: [...claim.connectedAccounts, ...added] } : claim,
      ];
    }),
  );

/** Every routing entry of the request passes the reader's own rule, so the writer never writes what it refuses. */
const routingProblems = (
  entries: readonly [string, Entry][],
  after: ReadonlyMap<string, SetClaim>,
  refused: readonly Problem[],
): Problem[] =>
  entries.flatMap(([store, entry]) => {
    const path = storePath(store);
    if (refused.some((other) => other.path.startsWith(path))) return [];
    const reason = routingRefusal(entry, after);
    return reason ? [problem(path, reason)] : [];
  });

const recordOf = (value: unknown): Payload => (isRecord(value) ? value : {});

/** Upsert: the entries sent replace those entries; nothing absent from the request is removed. */
const merged = (base: Payload, update: Payload): Payload =>
  Object.fromEntries([...Object.entries(base), ...Object.entries(update)]);

const keyChanges = (base: Payload, update: Payload): { added: string[]; changed: string[] } => {
  const added = Object.keys(update).filter((key) => !Object.hasOwn(base, key));
  const changed = Object.keys(update).filter(
    (key) => Object.hasOwn(base, key) && JSON.stringify(base[key]) !== JSON.stringify(update[key]),
  );
  return { added, changed };
};

const optionOf = (routing: Payload): boolean | null =>
  typeof routing.defaultAccountForUnmappedStores === 'boolean' ? routing.defaultAccountForUnmappedStores : null;

/**
 * The option before the write. A replaced routing's base is empty, so its option is taken from the configuration in
 * force, the last valid version this process holds: read for the audit, never written. Without one it is unknown.
 */
const optionBefore = (
  base: Payload,
  replacing: boolean,
  inForce: ConfigurationSnapshot,
): boolean | null | 'unknown' => {
  if (!replacing) return optionOf(base);
  return inForce.routingInForce ? inForce.defaultAccountForUnmappedStores : 'unknown';
};

const routingChanges = (
  base: Payload,
  payload: Payload,
  optionBeforeWrite: boolean | null | 'unknown',
): ApplyChanges['routing'] => {
  const before = recordOf(base.stores);
  const after = recordOf(payload.stores);
  const { added, changed } = keyChanges(before, after);
  return {
    added,
    changed,
    unchanged: Object.keys(after).length - added.length - changed.length,
    defaultAccountForUnmappedStores: { before: optionBeforeWrite, after: optionOf(payload) },
  };
};

const additionCounts = (additions: readonly Addition[]): { ref: string; added: number }[] =>
  [...new Set(additions.map(({ ref }) => ref))].map((ref) => ({
    ref,
    added: additions.filter((addition) => addition.ref === ref).length,
  }));

/** The stores of the last valid routing that a replaced routing would leave unmapped. */
const storesLosingRouting = (body: ApplyBody, inForce: ConfigurationSnapshot): string[] =>
  [...inForce.stores.keys()].filter((store) => !Object.hasOwn(body.stores ?? {}, store));

/** The store and country keys of the last valid rules that a replaced rules document would leave out. */
const rulesLost = (rules: RuleMaps, inForce: ConfigurationSnapshot): { stores: string[]; countries: string[] } => ({
  stores: Object.keys(inForce.rules.stores).filter((key) => !Object.hasOwn(rules.stores, key)),
  countries: Object.keys(inForce.rules.countries).filter((key) => !Object.hasOwn(rules.countries, key)),
});

const documentPayloads = (body: ApplyBody, rules: RuleMaps, routingBase: Payload, rulesBase: Payload) => {
  const option = body.defaultAccountForUnmappedStores;
  const routingPayload = {
    ...routingBase,
    stores: merged(recordOf(routingBase.stores), (body.stores ?? {}) as Payload),
    ...(option !== undefined ? { defaultAccountForUnmappedStores: option } : {}),
  };
  const rulesPayload: RuleMaps = {
    stores: merged(recordOf(rulesBase.stores), rules.stores) as RuleMaps['stores'],
    countries: merged(recordOf(rulesBase.countries), rules.countries) as RuleMaps['countries'],
  };
  return { routingPayload, rulesPayload };
};

const planApply = (
  body: ApplyBody,
  rules: RuleMaps,
  stored: StoredConfiguration,
  inForce: ConfigurationSnapshot,
): ApplyPlan => {
  const writesRouting =
    body.stores !== undefined || body.defaultAccountForUnmappedStores !== undefined || !stored.has(ROUTING_KEY);
  const writesRules = body.rules !== undefined || !stored.has(RULES_KEY);
  // Only the documents this request writes are taken as bases: an unverified one it does not write blocks nothing.
  // A missing document whose last valid version is still in force is a replacement for both: deleting rules is never
  // an easier way to reset every store's capture timing than tampering with them.
  const routingInForce = inForce.routingInForce === true;
  const routingStored = stored.get(ROUTING_KEY);
  const routing = writesRouting
    ? baseOf(ROUTING_KEY, routingStored, routingInForce, body.replaceUnverified)
    : undefined;
  const rulesInForce = inForce.rulesInForce === true;
  const rulesStored = stored.get(RULES_KEY);
  const rulesDocument = writesRules ? baseOf(RULES_KEY, rulesStored, rulesInForce, body.replaceUnverified) : undefined;

  const claims = setClaims(stored, lastValidClaims(inForce));
  const entries = Object.entries(body.stores ?? {});
  const { additions, problems } = listAdditions(entries, availableSets(stored), claims);
  throwIf([...problems, ...routingProblems(entries, setsAfter(claims, additions), problems)]);

  const routingBase = routing?.payload ?? {}; // a replaced document's base is empty, never its content
  const rulesBase = rulesDocument?.payload ?? {};
  const { routingPayload, rulesPayload } = documentPayloads(body, rules, routingBase, rulesBase);
  const replacingRouting = writesRouting && isReplacement(routingStored, routingInForce);
  const replacingRules = writesRules && isReplacement(rulesStored, rulesInForce);
  const changes: ApplyChanges = {
    sets: additionCounts(additions),
    routing: routingChanges(routingBase, routingPayload, optionBefore(routingBase, replacingRouting, inForce)),
    rules: {
      stores: keyChanges(recordOf(rulesBase.stores), rules.stores),
      countries: keyChanges(recordOf(rulesBase.countries), rules.countries),
    },
    documentsCreated: [
      writesRules && !rulesDocument ? RULES_KEY : '',
      writesRouting && !routing ? ROUTING_KEY : '',
    ].filter(Boolean),
    ...(replacingRouting ? { storesLosingRouting: storesLosingRouting(body, inForce) } : {}),
    ...(replacingRules ? { rulesLost: rulesLost(rules, inForce) } : {}),
  };
  return {
    writesRouting,
    writesRules,
    replacesRouting: replacingRouting,
    replacesRules: replacingRules,
    routing,
    rules: rulesDocument,
    routingPayload,
    rulesPayload,
    additions,
    changes,
  };
};

/** Each account added to a platform set's list is checked with that set's key, and against the default account. */
const checkAdditions = async (additions: readonly Addition[], stored: StoredConfiguration): Promise<void> => {
  if (additions.length === 0) return;
  await checkNotDefaultAccount(additions);
  for (const ref of new Set(additions.map((addition) => addition.ref))) {
    const document = stored.get(setKey(ref)) as StoredDocument & { payload: Payload };
    const decrypted = decryptField(
      { container: CONFIGURATION_CONTAINER, key: document.key, field: 'secretKey' },
      document.payload.secretKey,
    );
    if (!decrypted.ok)
      throw invalid(additions.filter((a) => a.ref === ref).map(({ path }) => problem(path, 'set-unavailable')));
    const secretKey = decrypted.value;
    await checkConnected(
      stripeClientForSet({ ref, secretKey: () => secretKey }),
      additions.filter((a) => a.ref === ref),
    );
  }
};

/** Sets whose list grows first, each re-checked; then rules; then routing. Each write is audited. */
const writeApply = async (
  plan: ApplyPlan,
  stored: StoredConfiguration,
  lastValid: ReadonlyMap<string, SetClaim>,
  actor: string,
): Promise<{ key: string; version: number }[]> => {
  const written: { key: string; version: number }[] = [];
  for (const { ref, added } of plan.changes.sets) {
    const document = stored.get(setKey(ref)) as StoredDocument & { payload: Payload };
    const additions = plan.additions.filter((addition) => addition.ref === ref);
    const list = [...stringList(document.payload.connectedAccounts), ...additions.map(({ account }) => account)];
    const result = await writeDocument(document.key, document, { ...document.payload, connectedAccounts: list });
    // A list grows here only to route a store to the new account: a change of where money settles.
    audit(actor, 'apply', result, { fields: ['connectedAccounts'], added }, 'warn');
    written.push({ key: result.key, version: result.version });
    await recheckClaims(ref, additions, lastValid);
  }
  if (plan.writesRules) {
    const rulesWrite = { ...rulesAudit(plan.changes), replaced: plan.replacesRules };
    written.push(await writeAndAudit(RULES_KEY, plan.rules, plan.rulesPayload, actor, rulesWrite));
  }
  if (plan.writesRouting) {
    const routingWrite = { ...routingAudit(plan.changes), replaced: plan.replacesRouting };
    written.push(await writeAndAudit(ROUTING_KEY, plan.routing, plan.routingPayload, actor, routingWrite));
  }
  return written;
};

type DocumentAudit = { details: AuditDetails; level: AuditLevel };

const namedFields = (named: Record<string, boolean>): string[] =>
  Object.entries(named)
    .filter(([, changed]) => changed)
    .map(([field]) => field);

/**
 * What a routing write changed: the stores added, changed or, when routing is replaced, left out; and the
 * unmapped-store option, before and after, when it changed or its value before is unknown. Any of these changes
 * where money settles, so the line is logged at warn; a write that changes none of them (routing created empty) at
 * info.
 */
const routingAudit = ({ routing, storesLosingRouting }: ApplyChanges): DocumentAudit => {
  const stores = [...routing.added, ...routing.changed, ...(storesLosingRouting ?? [])];
  const option = routing.defaultAccountForUnmappedStores;
  const optionChanged = option.before !== option.after;
  return {
    details: {
      fields: namedFields({ stores: stores.length > 0, defaultAccountForUnmappedStores: optionChanged }),
      stores,
      ...(optionChanged ? { defaultAccountForUnmappedStores: option } : {}),
    },
    level: stores.length > 0 || optionChanged || storesLosingRouting !== undefined ? 'warn' : 'info',
  };
};

/**
 * What a rules write changed: the store and country keys whose rule was added or changed, and, when rules are
 * replaced, those left out. A replacement can change a store's capture timing, so it is logged at warn.
 */
const rulesAudit = ({ rules, rulesLost: lost }: ApplyChanges): DocumentAudit => {
  const stores = [...rules.stores.added, ...rules.stores.changed, ...(lost?.stores ?? [])];
  const countries = [...rules.countries.added, ...rules.countries.changed, ...(lost?.countries ?? [])];
  return {
    details: { fields: namedFields({ stores: stores.length > 0, countries: countries.length > 0 }), stores, countries },
    level: lost !== undefined ? 'warn' : 'info',
  };
};

const writeAndAudit = async (
  key: string,
  current: StoredDocument | undefined,
  payload: Payload,
  actor: string,
  { details, level, replaced }: DocumentAudit & { replaced: boolean },
): Promise<{ key: string; version: number }> => {
  const result = await writeDocument(key, current, payload);
  audit(actor, 'apply', result, { ...details, ...(replaced ? { replaceUnverified: true } : {}) }, level);
  return { key: result.key, version: result.version };
};

/**
 * Routing, rules and the unmapped-store option, one entry or a whole mapping: validated as a whole
 * before any write or Stripe call, applied with the same writer and signatures as every other write. An upsert:
 * nothing is removed. With `preview`, the changes are returned and nothing is written.
 */
export const applyConfiguration = async (body: ApplyBody, actor: string): Promise<ApplyResult> => {
  const shape = applyShape(body);
  throwIf(shape.problems);
  const stored = await readStoredConfiguration();
  const inForce = await loadConfiguration(); // last valid sets and routing: compared and counted, never written
  const plan = planApply(body, shape.rules, stored, inForce);
  await checkAdditions(plan.additions, stored);
  if (body.preview) return { preview: true, changes: plan.changes };
  const written = await writeApply(plan, stored, lastValidClaims(inForce), actor);
  return { preview: false, changes: plan.changes, written };
};
