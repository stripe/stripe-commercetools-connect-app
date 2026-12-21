import { ErrorAuthErrorResponse } from '@commercetools/connect-payments-sdk';
import {
  ACCEPTED_PAYMENT_INTERFACES_ENV,
  acceptedPaymentInterfaces,
  getCtSessionIdFromContext,
  getPaymentInterfaceFromContext,
  getProcessorUrlFromContext,
} from '../context/context';
import { log } from '../../logger';
import { getSessionApplicationKey } from '../../../services/commerce-tools/session-client';

/** The env var that lists the processor URLs this deployment also answers to (merchant domains). ADR-033. */
export const ACCEPTED_PROCESSOR_URLS_ENV = 'STRIPE_ACCEPTED_PROCESSOR_URLS';
/** The env var that lists the commercetools applicationKeys whose sessions this deployment serves. ADR-033. */
export const ACCEPTED_APPLICATION_KEYS_ENV = 'STRIPE_ACCEPTED_APPLICATION_KEYS';

const LOGGED_VALUE_MAX = 200;

/**
 * A URL reduced to what identifies a deployment: scheme, host (lower case, default port dropped) and path without a
 * trailing slash; query, fragment and userinfo are dropped. A value that does not parse as a URL is kept as given,
 * trimmed, so it still compares unequal.
 */
export const normalizeProcessorUrl = (value: string): string => {
  try {
    const url = new URL(value.trim());
    return `${url.protocol}//${url.host.toLowerCase()}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return value.trim();
  }
};

const isUrl = (value: string): boolean => {
  try {
    new URL(value.trim());
    return true;
  } catch {
    return false;
  }
};

const csv = (raw: string | undefined): string[] =>
  (raw ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');

/** Warnings about the deployment's configuration, logged once per process. */
const warnedOnce = new Set<string>();
const warnOnce = (key: string, message: string, fields?: object): void => {
  if (warnedOnce.has(key)) return;
  warnedOnce.add(key);
  log.warn(message, fields);
};
/** Forgets which configuration warnings were logged. For tests. */
export const resetSessionAudienceWarnings = (): void => warnedOnce.clear();

/**
 * The processor URLs this deployment answers to, normalized: CONNECT_SERVICE_URL plus every comma-separated entry
 * of STRIPE_ACCEPTED_PROCESSOR_URLS (a merchant serving the processor behind its own domain). Blank entries are
 * ignored; an entry that is not a URL is kept (it never matches) and logged once. Read on every request.
 */
export const acceptedProcessorUrls = (
  thisProcessorUrl: string | undefined = process.env.CONNECT_SERVICE_URL,
  allowlist: string | undefined = process.env[ACCEPTED_PROCESSOR_URLS_ENV],
): string[] => {
  const entries = csv(allowlist);
  const malformed = entries.filter((entry) => !isUrl(entry));
  if (malformed.length > 0) {
    warnOnce(
      `malformed:${malformed.join(',')}`,
      `[SESSION_AUDIENCE_CONFIG] ${ACCEPTED_PROCESSOR_URLS_ENV} has entries that are not URLs (scheme included, comma-separated); they never match.`,
      { entries: malformed },
    );
  }
  return [thisProcessorUrl, ...entries]
    .filter((url): url is string => typeof url === 'string' && url.trim() !== '')
    .map(normalizeProcessorUrl);
};

/** The applicationKeys this deployment serves: the comma-separated entries of STRIPE_ACCEPTED_APPLICATION_KEYS, exact. */
export const acceptedApplicationKeys = (
  raw: string | undefined = process.env[ACCEPTED_APPLICATION_KEYS_ENV],
): string[] => csv(raw);

export type SessionAudienceMismatch = { sessionProcessorUrl: string; acceptedProcessorUrls: string[] };

const truncate = (value: string): string =>
  value.length > LOGGED_VALUE_MAX ? `${value.slice(0, LOGGED_VALUE_MAX)}…` : value;

/**
 * The processorUrl axis (ADR-033). The session's declared audience when it names a processor this deployment does
 * not answer to. Undefined when the session declares no processorUrl (absent or blank), when the deployment has no
 * URL to compare with (no CONNECT_SERVICE_URL and an empty allowlist), or when the session's URL is accepted. A
 * declared value that is not a string is a mismatch: session metadata values are strings.
 */
export const sessionAudienceMismatch = (
  accepted: string[] = acceptedProcessorUrls(),
): SessionAudienceMismatch | undefined => {
  const declared: unknown = getProcessorUrlFromContext();
  if (declared === undefined || declared === null) return undefined;
  if (typeof declared === 'string' && declared.trim() === '') return undefined;
  if (accepted.length === 0) {
    warnOnce(
      'no-url-reference',
      `[SESSION_AUDIENCE_CONFIG] Neither CONNECT_SERVICE_URL nor ${ACCEPTED_PROCESSOR_URLS_ENV} is set: the processorUrl of a session is not checked.`,
    );
    return undefined;
  }
  if (typeof declared === 'string' && accepted.includes(normalizeProcessorUrl(declared))) return undefined;
  return { sessionProcessorUrl: truncate(String(declared)), acceptedProcessorUrls: accepted };
};

/** True when the session declares a processorUrl this deployment answers to. */
const declaresAcceptedProcessorUrl = (accepted: string[]): boolean => {
  const declared: unknown = getProcessorUrlFromContext();
  return typeof declared === 'string' && declared.trim() !== '' && accepted.includes(normalizeProcessorUrl(declared));
};

export type PaymentInterfaceMismatch = { sessionPaymentInterface: string; acceptedPaymentInterfaces: string[] };

/**
 * The paymentInterface axis (ADR-033). The session's paymentInterface when it is not one of this connector's names
 * ('stripe' plus STRIPE_ACCEPTED_PAYMENT_INTERFACES). Undefined when the session declares none (absent or blank: the
 * connector writes 'stripe') or a listed one. A declared value that is not a string is a mismatch.
 */
export const paymentInterfaceMismatch = (
  accepted: string[] = acceptedPaymentInterfaces(),
): PaymentInterfaceMismatch | undefined => {
  const declared: unknown = getPaymentInterfaceFromContext();
  if (declared === undefined || declared === null) return undefined;
  if (typeof declared === 'string' && declared.trim() === '') return undefined;
  if (typeof declared === 'string' && accepted.includes(declared)) return undefined;
  return { sessionPaymentInterface: truncate(String(declared)), acceptedPaymentInterfaces: accepted };
};

const reject = (reason: string, fields: object, hint: string): never => {
  log.warn(
    `[SESSION_AUDIENCE_MISMATCH] The commercetools session was not issued for this processor (${reason}); rejected with 401 (ADR-033). ${hint}`,
    fields,
  );
  throw new ErrorAuthErrorResponse('Session was not issued for this processor', {
    privateMessage: `session audience mismatch: ${reason}`,
  });
};

/**
 * Rejects (401), before the route handler runs, a session issued for another processor, another connector or another
 * commercetools application (ADR-033). Three axes:
 * - processorUrl: a declared processorUrl that is neither CONNECT_SERVICE_URL nor in STRIPE_ACCEPTED_PROCESSOR_URLS.
 * - paymentInterface: a declared paymentInterface that is neither 'stripe' nor in STRIPE_ACCEPTED_PAYMENT_INTERFACES,
 *   so a session-supplied foreign name is never written on a Payment.
 * - applicationKey, only when STRIPE_ACCEPTED_APPLICATION_KEYS is set: the session's applicationKey (read from the
 *   Sessions API, cached) is not listed; or the session has no applicationKey and declares no accepted processorUrl.
 * With STRIPE_ACCEPTED_APPLICATION_KEYS unset, the applicationKey axis is off and that is logged once: a session of
 * another application of the same project that declares no processorUrl is then served.
 */
export const rejectForeignSessionAudience = async (): Promise<void> => {
  const urls = acceptedProcessorUrls();
  const mismatch = sessionAudienceMismatch(urls);
  if (mismatch) {
    reject(
      'processorUrl',
      mismatch,
      `If this URL is this deployment behind your own domain, add it to ${ACCEPTED_PROCESSOR_URLS_ENV}.`,
    );
  }

  const interfaceMismatch = paymentInterfaceMismatch();
  if (interfaceMismatch) {
    reject(
      'paymentInterface',
      interfaceMismatch,
      `If this paymentInterface is this connector's in your project, add it to ${ACCEPTED_PAYMENT_INTERFACES_ENV}.`,
    );
  }

  const keys = acceptedApplicationKeys();
  if (keys.length === 0) {
    warnOnce(
      'application-key-axis-off',
      `[SESSION_AUDIENCE_APPLICATION_KEY_OFF] ${ACCEPTED_APPLICATION_KEYS_ENV} is not set: a session created for another commercetools application of this project is served when it declares no processorUrl. Set it to this storefront's applicationKey(s) to reject them (ADR-033).`,
    );
    return;
  }

  const applicationKey = await getSessionApplicationKey(getCtSessionIdFromContext());
  if (applicationKey !== undefined) {
    if (!keys.includes(applicationKey)) {
      reject(
        'applicationKey',
        { sessionApplicationKey: applicationKey, acceptedApplicationKeys: keys },
        `If this application is yours, add its key to ${ACCEPTED_APPLICATION_KEYS_ENV}.`,
      );
    }
    return;
  }
  if (!declaresAcceptedProcessorUrl(urls)) {
    reject(
      'no applicationKey and no accepted processorUrl',
      { acceptedApplicationKeys: keys },
      `A session must carry an applicationKey listed in ${ACCEPTED_APPLICATION_KEYS_ENV} or a processorUrl this deployment answers to.`,
    );
  }
};
