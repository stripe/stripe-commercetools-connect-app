import { CustomObject, CustomObjectDraft } from '@commercetools/platform-sdk';
import { Errorx } from '@commercetools/connect-payments-sdk';
import { getConfig } from '../../config/config';
import { log } from '../../libs/logger';
import { isConcurrentModificationError } from '../../utils';
import { getCustomObjectsInContainer, writeCustomObject } from '../commerce-tools/custom-object-client';
import { ACCOUNT, CONFIGURATION_CONTAINER, Claimant } from './configuration-store';
import { signDocument, verifyDocument } from './credentials-crypto';

/*
 * The storage side of every admin write (ADR-029): one fresh read of the container, a signed write with optimistic
 * concurrency, the ownership checks of "one account, one set" and the audit line. No Stripe here.
 * The admin endpoint is the only writer of the container, so it is also the only way back from a broken document.
 */

type Payload = Record<string, unknown>;

/** A stored document. `payload` only when its current version verifies; never the base of a write otherwise. */
export type StoredDocument = {
  key: string;
  id: string;
  version: number;
  payload?: Payload;
  reason?: 'unsigned' | 'unknown-key' | 'mismatch';
};
export type StoredConfiguration = ReadonlyMap<string, StoredDocument>;

/** A refusal: a JSON path of the request and a reason code, never the submitted value. */
export type Problem = { path: string; reason: string; message?: string };

/** What a set claims of the accounts, as the reader counts it. */
export type SetClaim = Claimant & { ref: string };

const SET_PREFIX = 'set-';

export const invalid = (problems: Problem[]): Errorx =>
  new Errorx({
    code: 'InvalidConfiguration',
    httpErrorStatus: 400,
    message:
      problems.find((problem) => problem.message)?.message ?? 'The configuration was refused. Nothing was written.',
    fields: { problems },
    skipLog: true,
  });

const conflict = (key: string, details: { reason?: string; path?: string } = {}): Errorx =>
  new Errorx({
    code: 'ConfigurationConflict',
    httpErrorStatus: 409,
    message:
      details.reason === 'account-in-several-sets'
        ? `${CONFIGURATION_CONTAINER}/${key} was written, but another set now claims one of its accounts: every store routed to it is refused until one set drops it.`
        : `${CONFIGURATION_CONTAINER}/${key} changed while it was being written. Read the configuration again and retry.`,
    fields: { key, ...details },
    skipLog: true,
  });

export const unverified = (document: StoredDocument): Errorx =>
  new Errorx({
    code: 'DocumentUnverified',
    httpErrorStatus: 409,
    message:
      document.reason === 'unsigned'
        ? `${CONFIGURATION_CONTAINER}/${document.key} is not signed. It may be an interrupted write of this endpoint (created, not yet signed): resend the same request with replaceUnverified: true.`
        : `${CONFIGURATION_CONTAINER}/${document.key} does not verify (${document.reason}), so it is not used. Replace it with a full request carrying replaceUnverified: true.`,
    fields: { key: document.key, reason: document.reason },
    skipLog: true,
  });

const unreadable = (reason: 'read-failed' | 'truncated' | 'write-failed', cause?: unknown): Errorx =>
  new Errorx({
    code: 'ConfigurationUnreadable',
    httpErrorStatus: 503,
    message: `${CONFIGURATION_CONTAINER} could not be ${reason === 'write-failed' ? 'written' : 'read'} (${reason}). Nothing more was written; retry.`,
    fields: { reason },
    cause,
  });

const assertMultiAccount = (): void => {
  if (!getConfig().multiAccountEnabled) {
    throw new Error('Multi-account mode is off: the configuration is not written.');
  }
};

/** One fresh read of the container, never the reader's cache: a write must start from what is stored now. */
export const readStoredConfiguration = async (): Promise<StoredConfiguration> => {
  assertMultiAccount();
  let page;
  try {
    page = await getCustomObjectsInContainer(CONFIGURATION_CONTAINER);
  } catch (error) {
    throw unreadable('read-failed', error);
  }
  // A page cut at the limit is a failed read, never the absence of the documents it left out (as the reader does).
  if (page.total === undefined || page.total > page.results.length) throw unreadable('truncated');
  return new Map(page.results.map((object) => [object.key, stored(object)]));
};

const stored = (object: CustomObject): StoredDocument => {
  const address = { container: CONFIGURATION_CONTAINER, key: object.key, id: object.id, version: object.version };
  const verified = verifyDocument(address, object.value);
  const base = { key: object.key, id: object.id, version: object.version };
  return verified.ok ? { ...base, payload: verified.payload } : { ...base, reason: verified.reason };
};

/**
 * Writes one document signed, with optimistic concurrency against the version read. A document that does not exist
 * has no id to sign with, so it is created first (create-only) and signed by its first update. A 409 at any step is
 * answered as a 409, never retried here: the caller re-reads and decides.
 */
export const writeDocument = async (
  key: string,
  current: StoredDocument | undefined,
  payload: Payload,
): Promise<StoredDocument> => {
  const base = current ?? (await createEmpty(key));
  const value = signDocument(
    { container: CONFIGURATION_CONTAINER, key, id: base.id, version: base.version + 1 },
    payload,
  );
  const written = await write({ container: CONFIGURATION_CONTAINER, key, value, version: base.version });
  return { key, id: written.id, version: written.version, payload };
};

const createEmpty = async (key: string): Promise<StoredDocument> => {
  const created = await write({ container: CONFIGURATION_CONTAINER, key, value: {}, version: 0 });
  // A create that did not produce version 1 replaced a document someone else wrote: never sign over it.
  if (created.version !== 1) throw conflict(key);
  return { key, id: created.id, version: created.version };
};

const write = async (draft: CustomObjectDraft): Promise<CustomObject> => {
  try {
    return await writeCustomObject(draft);
  } catch (error) {
    throw isConcurrentModificationError(error) ? conflict(draft.key) : unreadable('write-failed', error);
  }
};

export type AuditDetails = {
  fields?: string[];
  stores?: string[];
  countries?: string[];
  added?: number;
  removedFromList?: number;
  replaceUnverified?: true;
  webhookEndpoint?: string;
  defaultAccountForUnmappedStores?: { before: boolean | null | 'unknown'; after: boolean | null };
};

/** `warn` for a write that changes where money settles, so it can be alerted on apart from the rest. */
export type AuditLevel = 'info' | 'warn';

/**
 * Who changed which document and which fields (ADR-029); never a secret or an account id. Store keys, country codes
 * and set refs are names; the unmapped-store option is a boolean, logged before and after.
 */
export const audit = (
  actor: string,
  operation: string,
  written: StoredDocument,
  details: AuditDetails,
  level: AuditLevel = 'info',
): void => {
  log[level](`[STRIPE_CONFIG_CHANGED] ${operation} wrote ${CONFIGURATION_CONTAINER}/${written.key}.`, {
    actor,
    operation,
    container: CONFIGURATION_CONTAINER,
    key: written.key,
    version: written.version,
    ...details,
  });
};

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === 'string' && ACCOUNT.test(entry));

/** A verified set payload as the reader would read its claims, or undefined where the reader would reject it. */
const claimOf = (ref: string, payload: Payload): SetClaim | undefined => {
  const { account, mode, connectedAccounts } = payload;
  if (typeof account !== 'string' || !ACCOUNT.test(account)) return undefined;
  if (mode === 'standalone') return { ref, account, mode, connectedAccounts: [] };
  if (mode !== 'platform') return undefined;
  if (connectedAccounts === undefined) return { ref, account, mode, connectedAccounts: [] };
  return isStringList(connectedAccounts)
    ? { ref, account, mode, connectedAccounts: [...new Set(connectedAccounts)] }
    : undefined;
};

/**
 * What each set claims, excluding `exceptRef`: a verified set as stored; one that does not verify (or no longer
 * exists) as its last valid version in this process (`lastValid`, from the reader), as the reader counts it; a set
 * the reader never saw valid claims nothing, as in the reader.
 */
export const setClaims = (
  configuration: StoredConfiguration,
  lastValid: ReadonlyMap<string, SetClaim>,
  exceptRef?: string,
): SetClaim[] => {
  const claims = new Map<string, SetClaim>();
  for (const document of configuration.values()) {
    if (!document.key.startsWith(SET_PREFIX)) continue;
    const ref = document.key.slice(SET_PREFIX.length);
    const claim = (document.payload && claimOf(ref, document.payload)) || lastValid.get(ref);
    if (claim) claims.set(ref, claim);
  }
  for (const [ref, claim] of lastValid) {
    if (!configuration.has(`${SET_PREFIX}${ref}`)) claims.set(ref, claim);
  }
  if (exceptRef !== undefined) claims.delete(exceptRef);
  return [...claims.values()];
};

const ownerOf = (claims: readonly SetClaim[], account: string): boolean =>
  claims.some((claim) => claim.account === account);
const listerOf = (claims: readonly SetClaim[], account: string): boolean =>
  claims.some((claim) => claim.mode === 'platform' && claim.connectedAccounts.includes(account));

const claimProblem = (claims: readonly SetClaim[], account: string, path: string): Problem | undefined => {
  if (ownerOf(claims, account)) return { path, reason: 'account-owned-by-set' };
  if (listerOf(claims, account)) return { path, reason: 'account-listed-by-another-set' };
  return undefined;
};

/**
 * One account, one set, checked at write time over the other sets' claims: the set's own account (checked when
 * `ownPath` is given) and the accounts it lists. An account belongs to exactly one set, or a purchase could go out
 * on one set's key while later operations follow another's; refusing it here shows the conflict when configuring,
 * not at purchase time.
 */
export const ownershipProblems = (
  claims: readonly SetClaim[],
  ownAccount: string,
  listed: readonly { account: string; path: string }[],
  ownPath?: string,
): Problem[] => {
  const problems: Problem[] = [];
  const own = ownPath === undefined ? undefined : claimProblem(claims, ownAccount, ownPath);
  if (own) problems.push(own);
  for (const { account, path } of listed) {
    const problem =
      account === ownAccount ? { path, reason: 'own-account-listed' } : claimProblem(claims, account, path);
    if (problem) problems.push(problem);
  }
  return problems;
};

/**
 * After a write that added claims, read again: an added account another set now claims is a 409
 * account-in-several-sets. Two admins racing always leave at least one of them with it, because the later write's
 * re-read sees the earlier one. The write stays (the reader then refuses every routing entry naming the account,
 * fail closed); the caller writes nothing else.
 */
export const recheckClaims = async (
  ref: string,
  added: readonly { account: string; path: string }[],
  lastValid: ReadonlyMap<string, SetClaim>,
): Promise<void> => {
  if (added.length === 0) return;
  const claims = setClaims(await readStoredConfiguration(), lastValid, ref);
  const claimed = added.find(({ account }) => ownerOf(claims, account) || listerOf(claims, account));
  if (claimed) {
    throw conflict(`${SET_PREFIX}${ref}`, { reason: 'account-in-several-sets', path: claimed.path });
  }
};
