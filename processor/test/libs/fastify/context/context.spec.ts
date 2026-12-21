import { describe, test, expect, afterEach, jest, beforeEach } from '@jest/globals';
import { ErrorAuthErrorResponse, SessionAuthentication, SessionPrincipal } from '@commercetools/connect-payments-sdk';
import * as Context from '../../../../src/libs/fastify/context/context';

describe('context', () => {
  const sessionId: string = '123456-123456-123456-123456';
  const principal: SessionPrincipal = {
    cartId: '123456',
    allowedPaymentMethods: [],
    processorUrl: 'http://127.0.0.1',
    paymentInterface: 'dummyPaymentInterface',
    merchantReturnUrl: 'https://merchant.return.url',
  };

  const mockSessionAuthentication: SessionAuthentication = new SessionAuthentication(sessionId, principal);

  beforeEach(() => {
    jest.setTimeout(10000);
    jest.resetAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('getCtSessionIdFromContext', async () => {
    const mockRequestContext = {
      authentication: mockSessionAuthentication,
    };
    jest.spyOn(Context, 'getRequestContext').mockReturnValue(mockRequestContext);
    const result = Context.getCtSessionIdFromContext();
    expect(result).toStrictEqual(sessionId);
  });

  test('getAllowedPaymentMethodsFromContext', async () => {
    const mockRequestContext = {
      authentication: mockSessionAuthentication,
    };
    jest.spyOn(Context, 'getRequestContext').mockReturnValue(mockRequestContext);
    const result = Context.getAllowedPaymentMethodsFromContext();
    expect(result).toHaveLength(0);
  });

  test('getCartIdFromContext', async () => {
    const mockRequestContext = {
      authentication: mockSessionAuthentication,
    };
    jest.spyOn(Context, 'getRequestContext').mockReturnValue(mockRequestContext);
    const result = Context.getCartIdFromContext();
    expect(result).toStrictEqual('123456');
  });

  describe('getCartIdFromContext — cart-bound session guard', () => {
    test('returns the cartId of a principal that also carries a paymentId (1.5.0 shape)', () => {
      const authentication = new SessionAuthentication(sessionId, { ...principal, paymentId: 'payment-1' });
      jest.spyOn(Context, 'getRequestContext').mockReturnValue({ authentication });
      expect(Context.getCartIdFromContext()).toStrictEqual('123456');
    });

    test('throws a 401 "Session is not active" when the principal has no cartId', () => {
      const authentication = new SessionAuthentication(sessionId, {
        ...principal,
        cartId: undefined,
        paymentId: 'payment-1',
      });
      jest.spyOn(Context, 'getRequestContext').mockReturnValue({ authentication });
      expect.assertions(3);
      expect(() => Context.getCartIdFromContext()).toThrow(ErrorAuthErrorResponse);
      try {
        Context.getCartIdFromContext();
      } catch (e) {
        expect((e as ErrorAuthErrorResponse).httpErrorStatus).toBe(401);
        expect((e as ErrorAuthErrorResponse).message).toBe('Session is not active');
      }
    });

    test('throws the same 401 when the request context carries no authentication', () => {
      jest.spyOn(Context, 'getRequestContext').mockReturnValue({});
      expect(() => Context.getCartIdFromContext()).toThrow(ErrorAuthErrorResponse);
    });
  });

  test('getMerchantReturnUrlFromContext', async () => {
    const mockRequestContext = {
      authentication: mockSessionAuthentication,
    };
    jest.spyOn(Context, 'getRequestContext').mockReturnValue(mockRequestContext);
    const result = Context.getMerchantReturnUrlFromContext();
    expect(result).toStrictEqual('https://merchant.return.url');
  });

  test('getProcessorUrlFromContext', async () => {
    const mockRequestContext = {
      authentication: mockSessionAuthentication,
    };
    jest.spyOn(Context, 'getRequestContext').mockReturnValue(mockRequestContext);
    const result = Context.getProcessorUrlFromContext();
    expect(result).toStrictEqual('http://127.0.0.1');
  });
  // ADR-033: the paymentInterface this connector writes is never a session-supplied name it does not own.
  describe('acceptedPaymentInterfaces / paymentInterfaceOfThisConnector', () => {
    const ENV = Context.ACCEPTED_PAYMENT_INTERFACES_ENV;
    const saved = process.env[ENV];
    const withInterface = (paymentInterface: unknown) =>
      jest.spyOn(Context, 'getRequestContext').mockReturnValue({
        authentication: new SessionAuthentication(sessionId, { ...principal, paymentInterface } as SessionPrincipal),
      });
    beforeEach(() => delete process.env[ENV]);
    afterEach(() => {
      if (saved === undefined) delete process.env[ENV];
      else process.env[ENV] = saved;
    });

    test("is 'stripe' alone when the setting is not set", () => {
      expect(Context.acceptedPaymentInterfaces()).toEqual(['stripe']);
    });

    test("adds the setting's trimmed, non-blank entries, once each", () => {
      expect(Context.acceptedPaymentInterfaces(' stripe-eu, ,stripe,stripe-eu ')).toEqual(['stripe', 'stripe-eu']);
    });

    test("writes 'stripe' when the session names none", () => {
      withInterface(undefined);
      expect(Context.paymentInterfaceOfThisConnector()).toBe('stripe');
      withInterface('');
      expect(Context.paymentInterfaceOfThisConnector()).toBe('stripe');
    });

    test("writes the session's name when it is listed", () => {
      process.env[ENV] = 'stripe-eu';
      withInterface('stripe-eu');
      expect(Context.paymentInterfaceOfThisConnector()).toBe('stripe-eu');
    });

    test("never writes a name that is not listed: 'stripe' instead", () => {
      withInterface('adyen');
      expect(Context.paymentInterfaceOfThisConnector()).toBe('stripe');
      withInterface(42);
      expect(Context.paymentInterfaceOfThisConnector()).toBe('stripe');
    });
  });
});
