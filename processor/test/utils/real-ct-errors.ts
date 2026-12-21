/**
 * SB3-287: the REAL rejection value the shipped commercetools client (@commercetools/ts-client, built like
 * connect-payments-sdk's root API: client credentials → correlation id → http with enableRetry) yields for an
 * order POST that fails with each shape, against a local HTTP server on 127.0.0.1. No real credentials, no
 * external network. Tests of the retry classifier feed it these values instead of hand-built mocks, so the
 * discriminating fields (an Error's `statusCode`, a network failure's plain `{ body, error }` wrapper with
 * `statusCode: 0`) are the ones the SDK really produces.
 */
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { ClientBuilder } from '@commercetools/ts-client';
import { createApiBuilderFromCtpClient } from '@commercetools/platform-sdk';

export type Shape = '409' | '429' | '500' | '502' | '503' | '504' | '400' | 'socket-reset' | 'conn-refused' | 'timeout';

const ctBody = (statusCode: number, code: string, message: string) =>
  JSON.stringify({ statusCode, message, errors: [{ code, message }] });

const RESPONSES: Record<string, { status: number; body: string }> = {
  '409': {
    status: 409,
    body: ctBody(
      409,
      'ConcurrentModification',
      'Object abc has a different version than expected. Expected: 9 - Actual: 10.',
    ),
  },
  '429': { status: 429, body: ctBody(429, 'TooManyRequests', 'Too many requests.') },
  '500': { status: 500, body: ctBody(500, 'General', 'Internal Server Error') },
  '502': { status: 502, body: '<html>Bad Gateway</html>' },
  '503': { status: 503, body: ctBody(503, 'ServiceUnavailable', 'Service Unavailable') },
  '504': { status: 504, body: '<html>Gateway Timeout</html>' },
  '400': { status: 400, body: ctBody(400, 'InvalidField', 'The value "XX" is not valid for field "state".') },
};

export const captureRealCtRejection = async (shape: Shape): Promise<unknown> => {
  const server = http.createServer((req, res) => {
    if (req.url?.startsWith('/oauth/token')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'local-test-token', expires_in: 3600, token_type: 'Bearer', scope: 'x' }));
      return;
    }
    if (shape === 'timeout') return; // never answers: the client's own request timeout aborts it
    if (shape === 'socket-reset') {
      req.socket.destroy(); // genuine mid-request socket reset
      return;
    }
    const r = RESPONSES[shape];
    res.writeHead(r.status, { 'content-type': r.body.startsWith('{') ? 'application/json' : 'text/html' });
    res.end(r.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  // conn-refused: auth succeeds against the live server, the API host points at a closed port.
  const apiHost = shape === 'conn-refused' ? 'http://127.0.0.1:1' : base;

  const client = new ClientBuilder()
    .withClientCredentialsFlow({
      host: base,
      projectKey: 'p',
      credentials: { clientId: 'local', clientSecret: 'local' },
    })
    .withCorrelationIdMiddleware({ generate: () => 'real-ct-errors' })
    // SDK default chain (enableRetry: true). retryDelay is shortened only so the 503 case is fast; the retry
    // count and delay do not change the final rejection's shape.
    .withHttpMiddleware({
      host: apiHost,
      enableRetry: true,
      maskSensitiveHeaderData: true,
      retryConfig: { retryDelay: 1, maxRetries: 2 },
      ...(shape === 'timeout' ? { timeout: 50 } : {}),
    })
    .build();
  const api = createApiBuilderFromCtpClient(client).withProjectKey({ projectKey: 'p' });

  try {
    await api
      .orders()
      .post({
        body: {
          cart: { id: 'c', typeId: 'cart' },
          version: 9,
          orderState: 'Open',
          shipmentState: 'Pending',
          paymentState: 'Paid',
        },
      })
      .execute();
    throw new Error('expected the order POST to reject');
  } catch (e) {
    return e;
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
};
