import { ErrorGeneral } from '@commercetools/connect-payments-sdk';
import { config } from '../../config/config';
import { paymentSDK } from '../../payment-sdk';

/**
 * commercetools Sessions API client: the applicationKey a session was created with (`metadata.applicationKey`), for
 * the session audience hook (libs/fastify/hooks/session-audience.ts). The connector reads it itself: the SDK session
 * hook fetches the session but keeps only a principal without it, and its session service is not exported (ADR-033). Called only when the applicationKey audience axis is on (STRIPE_ACCEPTED_APPLICATION_KEYS).
 *
 * Cached per session id (TTL 5 min, at most 10 000 entries, oldest evicted): the storefront calls several session
 * routes per checkout and only the first pays the read. The applicationKey is set when the merchant's backend creates
 * the session; a shopper cannot change it. A failed read is not cached and fails closed (500), never as "no key".
 * Each Sessions API call times out after 5 s. The limit is per call, not per request: the token request and the one
 * retry after a 401/403 can add to it. Concurrent requests for the same uncached session share one read.
 */
export const SESSION_APPLICATION_KEY_TTL_MS = 5 * 60 * 1000;
export const SESSION_APPLICATION_KEY_CACHE_MAX = 10_000;
export const SESSION_READ_TIMEOUT_MS = 5_000;

type CacheEntry = { applicationKey: string | undefined; expiresAt: number };
const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<string | undefined>>();
let accessToken: string | undefined;

/** Clears the cache and the token. For tests. */
export const resetSessionApplicationKeyCache = (): void => {
  cache.clear();
  inFlight.clear();
  accessToken = undefined;
};

const refreshToken = async (): Promise<string> => {
  accessToken = (await paymentSDK.ctAuthorizationService.getAccessToken()).access_token;
  return accessToken;
};

const getSession = (sessionId: string, token: string): Promise<Response> =>
  fetch(`${config.sessionUrl.replace(/\/+$/, '')}/${config.projectKey}/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(SESSION_READ_TIMEOUT_MS),
  });

const remember = (sessionId: string, applicationKey: string | undefined): void => {
  if (cache.size >= SESSION_APPLICATION_KEY_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(sessionId, { applicationKey, expiresAt: Date.now() + SESSION_APPLICATION_KEY_TTL_MS });
};

const readApplicationKey = async (sessionId: string): Promise<string | undefined> => {
  let response: Response;
  try {
    response = await getSession(sessionId, accessToken ?? (await refreshToken()));
    // An expired token: get a new one and retry once, as the SDK's own session read does.
    if (response.status === 401 || response.status === 403)
      response = await getSession(sessionId, await refreshToken());
  } catch (cause) {
    throw new ErrorGeneral('Could not verify the commercetools session', {
      privateMessage: 'session read for the applicationKey audience check failed',
      cause,
    });
  }
  if (!response.ok) {
    throw new ErrorGeneral('Could not verify the commercetools session', {
      privateMessage: 'session read for the applicationKey audience check failed',
      privateFields: { status: response.status },
    });
  }
  let session: { metadata?: Record<string, unknown> } | undefined;
  try {
    session = (await response.json()) as { metadata?: Record<string, unknown> };
  } catch (cause) {
    throw new ErrorGeneral('Could not verify the commercetools session', {
      privateMessage: 'session read for the applicationKey audience check returned no JSON',
      cause,
    });
  }
  const value = session?.metadata?.applicationKey;
  const applicationKey = typeof value === 'string' && value.trim() !== '' ? value : undefined;
  remember(sessionId, applicationKey);
  return applicationKey;
};

export const getSessionApplicationKey = async (sessionId: string): Promise<string | undefined> => {
  const hit = cache.get(sessionId);
  if (hit && hit.expiresAt > Date.now()) return hit.applicationKey;
  if (hit) cache.delete(sessionId);
  const pending = inFlight.get(sessionId);
  if (pending) return pending;
  const read = readApplicationKey(sessionId).finally(() => inFlight.delete(sessionId));
  inFlight.set(sessionId, read);
  return read;
};
