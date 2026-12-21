/**
 * The connector's own read of a session's applicationKey (ADR-033): one Sessions API read per session id, cached;
 * an expired token is refreshed once; a failed read fails closed and is not cached.
 */
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { ErrorGeneral } from '@commercetools/connect-payments-sdk';
import { paymentSDK } from '../../../src/payment-sdk';
import {
  SESSION_READ_TIMEOUT_MS,
  SESSION_APPLICATION_KEY_CACHE_MAX,
  SESSION_APPLICATION_KEY_TTL_MS,
  resetSessionApplicationKeyCache,
  getSessionApplicationKey,
} from '../../../src/services/commerce-tools/session-client';

jest.mock('../../../src/libs/logger/index');

const sessionResponse = (metadata: Record<string, unknown> | undefined, status = 200) =>
  new Response(JSON.stringify({ id: 's', state: 'ACTIVE', metadata }), { status });

describe('getSessionApplicationKey', () => {
  let fetchSpy: ReturnType<typeof jest.spyOn>;
  let tokenSpy: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    resetSessionApplicationKeyCache();
    tokenSpy = jest
      .spyOn(paymentSDK.ctAuthorizationService, 'getAccessToken')
      .mockResolvedValue({ access_token: 'token-1', token_type: 'Bearer' } as never);
    fetchSpy = jest.spyOn(global, 'fetch');
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  test("reads the session's metadata.applicationKey from the Sessions API, with a bearer token", async () => {
    fetchSpy.mockResolvedValue(sessionResponse({ applicationKey: 'checkout-app' }) as never);
    await expect(getSessionApplicationKey('session-1')).resolves.toBe('checkout-app');
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/\/sessions\/session-1$/);
    expect(url).not.toMatch(/[^:]\/\//);
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer token-1');
  });

  test.each([[undefined], [{}], [{ applicationKey: '' }], [{ applicationKey: 42 }]])(
    'a session without a string applicationKey (%p) has none',
    async (metadata) => {
      fetchSpy.mockResolvedValue(sessionResponse(metadata as Record<string, unknown> | undefined) as never);
      await expect(getSessionApplicationKey('session-1')).resolves.toBeUndefined();
    },
  );

  test('caches per session id: the second call does not read again, another session does', async () => {
    fetchSpy.mockImplementation((async () => sessionResponse({ applicationKey: 'app' })) as never);
    await getSessionApplicationKey('session-1');
    await getSessionApplicationKey('session-1');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await getSessionApplicationKey('session-2');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(tokenSpy).toHaveBeenCalledTimes(1);
  });

  test('caches "no applicationKey" too', async () => {
    fetchSpy.mockImplementation((async () => sessionResponse({})) as never);
    await getSessionApplicationKey('session-1');
    await getSessionApplicationKey('session-1');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  test('reads again after the TTL', async () => {
    jest.useFakeTimers({ now: 1_000_000, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    fetchSpy.mockImplementation((async () => sessionResponse({ applicationKey: 'app' })) as never);
    await getSessionApplicationKey('session-1');
    jest.setSystemTime(1_000_000 + SESSION_APPLICATION_KEY_TTL_MS + 1);
    await getSessionApplicationKey('session-1');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  test('evicts the oldest entry when full', async () => {
    fetchSpy.mockImplementation((async () => sessionResponse({ applicationKey: 'app' })) as never);
    for (let i = 0; i < SESSION_APPLICATION_KEY_CACHE_MAX; i++) await getSessionApplicationKey(`s-${i}`);
    await getSessionApplicationKey('s-new');
    const reads = fetchSpy.mock.calls.length;
    await getSessionApplicationKey('s-1');
    expect(fetchSpy.mock.calls.length).toBe(reads);
    await getSessionApplicationKey('s-0');
    expect(fetchSpy.mock.calls.length).toBe(reads + 1);
  });

  test.each([401, 403])('refreshes the token once and retries on %i', async (status) => {
    fetchSpy
      .mockResolvedValueOnce(new Response('', { status }) as never)
      .mockResolvedValueOnce(sessionResponse({ applicationKey: 'app' }) as never);
    tokenSpy
      .mockResolvedValueOnce({ access_token: 'old' } as never)
      .mockResolvedValueOnce({ access_token: 'new' } as never);
    await expect(getSessionApplicationKey('session-1')).resolves.toBe('app');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const [, retry] = fetchSpy.mock.calls[1] as [string, RequestInit];
    expect((retry.headers as Record<string, string>).Authorization).toBe('Bearer new');
  });

  test.each([404, 500, 503])('a %i fails closed with ErrorGeneral and is not cached', async (status) => {
    fetchSpy.mockResolvedValueOnce(new Response('', { status }) as never);
    await expect(getSessionApplicationKey('session-1')).rejects.toBeInstanceOf(ErrorGeneral);
    fetchSpy.mockResolvedValueOnce(sessionResponse({ applicationKey: 'app' }) as never);
    await expect(getSessionApplicationKey('session-1')).resolves.toBe('app');
  });

  test(`every Sessions API call carries a ${SESSION_READ_TIMEOUT_MS} ms timeout signal`, async () => {
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    fetchSpy.mockResolvedValue(sessionResponse({ applicationKey: 'app' }) as never);
    await getSessionApplicationKey('session-1');
    expect(timeout).toHaveBeenCalledWith(SESSION_READ_TIMEOUT_MS);
    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  test('a read that times out fails closed with ErrorGeneral and is not cached', async () => {
    fetchSpy.mockRejectedValueOnce(
      new DOMException('The operation was aborted due to timeout', 'TimeoutError') as never,
    );
    await expect(getSessionApplicationKey('session-1')).rejects.toBeInstanceOf(ErrorGeneral);
    fetchSpy.mockResolvedValueOnce(sessionResponse({ applicationKey: 'app' }) as never);
    await expect(getSessionApplicationKey('session-1')).resolves.toBe('app');
  });

  test('concurrent requests for the same uncached session share one read', async () => {
    let release: (r: Response) => void = () => undefined;
    fetchSpy.mockImplementationOnce((() => new Promise<Response>((resolve) => (release = resolve))) as never);
    const first = getSessionApplicationKey('session-1');
    const second = getSessionApplicationKey('session-1');
    await new Promise((resolve) => setImmediate(resolve));
    release(sessionResponse({ applicationKey: 'app' }));
    await expect(Promise.all([first, second])).resolves.toEqual(['app', 'app']);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  test('a response that is not JSON fails closed with ErrorGeneral', async () => {
    fetchSpy.mockResolvedValueOnce(new Response('not json', { status: 200 }) as never);
    await expect(getSessionApplicationKey('session-1')).rejects.toBeInstanceOf(ErrorGeneral);
  });

  test('a network error fails closed with ErrorGeneral', async () => {
    fetchSpy.mockRejectedValueOnce(new TypeError('fetch failed') as never);
    await expect(getSessionApplicationKey('session-1')).rejects.toBeInstanceOf(ErrorGeneral);
  });

  test('a token failure fails closed with ErrorGeneral', async () => {
    tokenSpy.mockRejectedValueOnce(new Error('auth down') as never);
    await expect(getSessionApplicationKey('session-1')).rejects.toBeInstanceOf(ErrorGeneral);
  });
});
