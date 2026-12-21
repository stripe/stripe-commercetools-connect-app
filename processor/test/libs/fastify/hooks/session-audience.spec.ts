/**
 * The session audience check (ADR-033), three axes:
 * - processorUrl: a declared processorUrl that is neither CONNECT_SERVICE_URL nor in STRIPE_ACCEPTED_PROCESSOR_URLS
 *   is rejected with 401; a session with no processorUrl passes this axis.
 * - paymentInterface: a declared paymentInterface that is neither 'stripe' nor in STRIPE_ACCEPTED_PAYMENT_INTERFACES
 *   is rejected with 401; a session with none passes this axis (the connector writes 'stripe').
 * - applicationKey, only when STRIPE_ACCEPTED_APPLICATION_KEYS is set: an applicationKey not listed is rejected; a
 *   session without one passes only with an accepted processorUrl. Unset, the axis is off and that is logged once.
 */
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { ErrorAuthErrorResponse } from '@commercetools/connect-payments-sdk';
import * as Context from '../../../../src/libs/fastify/context/context';
import * as ApplicationKey from '../../../../src/services/commerce-tools/session-client';
import { log } from '../../../../src/libs/logger';
import {
  ACCEPTED_APPLICATION_KEYS_ENV,
  ACCEPTED_PROCESSOR_URLS_ENV,
  acceptedApplicationKeys,
  paymentInterfaceMismatch,
  acceptedProcessorUrls,
  normalizeProcessorUrl,
  rejectForeignSessionAudience,
  resetSessionAudienceWarnings,
  sessionAudienceMismatch,
} from '../../../../src/libs/fastify/hooks/session-audience';

jest.mock('../../../../src/libs/logger/index');

const OWN = 'https://service-abc123.europe-west1.gcp.commercetools.app/';
const OWN_NORMALIZED = 'https://service-abc123.europe-west1.gcp.commercetools.app';
const FOREIGN = 'https://adyen-processor.example.invalid';
const MERCHANT = 'https://payments.mitienda.com';
const OUR_APP = 'stripe-composable-storefront';
const OTHER_APP = 'checkout-app';
const ENV_NAMES = [
  'CONNECT_SERVICE_URL',
  ACCEPTED_PROCESSOR_URLS_ENV,
  ACCEPTED_APPLICATION_KEYS_ENV,
  Context.ACCEPTED_PAYMENT_INTERFACES_ENV,
];

const warnMessages = () => (log.warn as jest.Mock).mock.calls.map(([message]) => String(message));

const thrownBy = async (fn: () => Promise<unknown>): Promise<unknown> => {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  return undefined;
};

describe('session audience (ADR-033, processorUrl + paymentInterface + applicationKey)', () => {
  const saved = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]));
  const sessionUrl = (value: unknown) =>
    jest.spyOn(Context, 'getProcessorUrlFromContext').mockReturnValue(value as string);
  const sessionInterface = (value: unknown) =>
    jest.spyOn(Context, 'getPaymentInterfaceFromContext').mockReturnValue(value as string);
  let readApplicationKey: ReturnType<typeof jest.spyOn>;
  const sessionApplicationKey = (value: string | undefined) => readApplicationKey.mockResolvedValue(value as never);

  beforeEach(() => {
    jest.resetAllMocks();
    resetSessionAudienceWarnings();
    ENV_NAMES.forEach((name) => delete process.env[name]);
    process.env.CONNECT_SERVICE_URL = OWN;
    jest.spyOn(Context, 'getCtSessionIdFromContext').mockReturnValue('session-1');
    readApplicationKey = jest.spyOn(ApplicationKey, 'getSessionApplicationKey').mockResolvedValue(undefined as never);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    ENV_NAMES.forEach((name) => {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    });
  });

  describe('normalizeProcessorUrl', () => {
    test.each([
      ['https://Service-ABC.example.com/', 'https://service-abc.example.com'],
      ['https://service-abc.example.com', 'https://service-abc.example.com'],
      ['https://service-abc.example.com/base//', 'https://service-abc.example.com/base'],
      ['  https://service-abc.example.com/  ', 'https://service-abc.example.com'],
      ['https://service-abc.example.com:443/', 'https://service-abc.example.com'],
      ['http://service-abc.example.com:80', 'http://service-abc.example.com'],
      ['https://service-abc.example.com:8443/', 'https://service-abc.example.com:8443'],
      ['https://service-abc.example.com/?a=1#frag', 'https://service-abc.example.com'],
      ['https://user:pass@service-abc.example.com/', 'https://service-abc.example.com'],
      ['not a url ', 'not a url'],
    ])('%s → %s', (input, expected) => {
      expect(normalizeProcessorUrl(input)).toBe(expected);
    });

    test('http and https of the same host are different deployments', () => {
      expect(normalizeProcessorUrl('http://a.example.com')).not.toBe(normalizeProcessorUrl('https://a.example.com'));
    });
  });

  describe('acceptedProcessorUrls', () => {
    test('is CONNECT_SERVICE_URL alone when the allowlist is not set', () => {
      expect(acceptedProcessorUrls()).toEqual([OWN_NORMALIZED]);
    });

    test('adds every comma-separated allowlist entry, normalized, and ignores blank entries', () => {
      process.env[ACCEPTED_PROCESSOR_URLS_ENV] = ' https://Payments.MiTienda.com/ ,, https://pay.other.example/base/ ,';
      expect(acceptedProcessorUrls()).toEqual([
        OWN_NORMALIZED,
        'https://payments.mitienda.com',
        'https://pay.other.example/base',
      ]);
      expect(log.warn).not.toHaveBeenCalled();
    });

    test('an entry that is not a URL is kept (it never matches) and logged once', () => {
      process.env[ACCEPTED_PROCESSOR_URLS_ENV] = 'payments.mitienda.com;https://pay.other.example';
      acceptedProcessorUrls();
      acceptedProcessorUrls();
      expect(warnMessages().filter((m) => m.includes('[SESSION_AUDIENCE_CONFIG]'))).toHaveLength(1);
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining(ACCEPTED_PROCESSOR_URLS_ENV), {
        entries: ['payments.mitienda.com;https://pay.other.example'],
      });
    });

    test('is the allowlist alone when CONNECT_SERVICE_URL is not set', () => {
      delete process.env.CONNECT_SERVICE_URL;
      process.env[ACCEPTED_PROCESSOR_URLS_ENV] = MERCHANT;
      expect(acceptedProcessorUrls()).toEqual([MERCHANT]);
    });

    test('is empty when neither is set', () => {
      delete process.env.CONNECT_SERVICE_URL;
      expect(acceptedProcessorUrls()).toEqual([]);
    });
  });

  describe('acceptedApplicationKeys', () => {
    test('is the trimmed, non-blank, comma-separated entries, exact', () => {
      expect(acceptedApplicationKeys(' a , ,B,')).toEqual(['a', 'B']);
    });

    test('is empty when the variable is not set', () => {
      expect(acceptedApplicationKeys()).toEqual([]);
    });
  });

  describe('sessionAudienceMismatch (processorUrl axis)', () => {
    test('a session issued for another processor is a mismatch', () => {
      sessionUrl(FOREIGN);
      expect(sessionAudienceMismatch()).toEqual({
        sessionProcessorUrl: FOREIGN,
        acceptedProcessorUrls: [OWN_NORMALIZED],
      });
    });

    test('this deployment, spelled with another case, default port or without the trailing slash, is not a mismatch', () => {
      sessionUrl('https://SERVICE-abc123.europe-west1.gcp.commercetools.app:443');
      expect(sessionAudienceMismatch()).toBeUndefined();
    });

    test('this host over http, or on another port, is a mismatch', () => {
      sessionUrl('http://service-abc123.europe-west1.gcp.commercetools.app');
      expect(sessionAudienceMismatch()).toBeDefined();
      sessionUrl('https://service-abc123.europe-west1.gcp.commercetools.app:8443');
      expect(sessionAudienceMismatch()).toBeDefined();
    });

    test.each([undefined, null, '', '   '])(
      'a session that declares no processorUrl (%p) is not a mismatch',
      (value) => {
        sessionUrl(value);
        expect(sessionAudienceMismatch()).toBeUndefined();
      },
    );

    test.each([42, {}, ['https://x.example']])(
      'a declared processorUrl that is not a string (%p) is a mismatch',
      (value) => {
        sessionUrl(value);
        expect(sessionAudienceMismatch()?.sessionProcessorUrl).toBe(String(value));
      },
    );

    test('a long processorUrl is logged truncated', () => {
      sessionUrl(`https://foreign.example/${'a'.repeat(500)}`);
      expect(sessionAudienceMismatch()?.sessionProcessorUrl.length).toBe(201);
    });

    test('with no CONNECT_SERVICE_URL and no allowlist there is nothing to compare, and that is logged once', () => {
      delete process.env.CONNECT_SERVICE_URL;
      sessionUrl(FOREIGN);
      expect(sessionAudienceMismatch()).toBeUndefined();
      expect(sessionAudienceMismatch()).toBeUndefined();
      expect(warnMessages().filter((m) => m.includes('Neither CONNECT_SERVICE_URL'))).toHaveLength(1);
    });

    test('a merchant domain that is not allowlisted is a mismatch', () => {
      sessionUrl(MERCHANT);
      expect(sessionAudienceMismatch()).toEqual({
        sessionProcessorUrl: MERCHANT,
        acceptedProcessorUrls: [OWN_NORMALIZED],
      });
    });

    test('a merchant domain in the allowlist is not a mismatch, in any spelling', () => {
      process.env[ACCEPTED_PROCESSOR_URLS_ENV] = 'https://payments.mitienda.com/';
      sessionUrl('https://PAYMENTS.mitienda.com');
      expect(sessionAudienceMismatch()).toBeUndefined();
    });

    test('the allowlist does not make every URL acceptable: a foreign processor is still a mismatch', () => {
      process.env[ACCEPTED_PROCESSOR_URLS_ENV] = MERCHANT;
      sessionUrl(FOREIGN);
      expect(sessionAudienceMismatch()?.sessionProcessorUrl).toBe(FOREIGN);
    });
  });

  describe('paymentInterfaceMismatch (paymentInterface axis)', () => {
    test.each([undefined, null, '', '   '])('a session that declares none (%p) is not a mismatch', (value) => {
      sessionInterface(value);
      expect(paymentInterfaceMismatch()).toBeUndefined();
    });

    test("'stripe' is never a mismatch, with or without the setting", () => {
      sessionInterface('stripe');
      expect(paymentInterfaceMismatch()).toBeUndefined();
      process.env[Context.ACCEPTED_PAYMENT_INTERFACES_ENV] = 'stripe-eu';
      expect(paymentInterfaceMismatch()).toBeUndefined();
    });

    test("another connector's paymentInterface is a mismatch", () => {
      sessionInterface('adyen');
      expect(paymentInterfaceMismatch()).toEqual({
        sessionPaymentInterface: 'adyen',
        acceptedPaymentInterfaces: ['stripe'],
      });
    });

    test('a name listed in the setting is not a mismatch; the match is exact', () => {
      process.env[Context.ACCEPTED_PAYMENT_INTERFACES_ENV] = ' stripe-eu , ,stripe-us';
      sessionInterface('stripe-eu');
      expect(paymentInterfaceMismatch()).toBeUndefined();
      sessionInterface('stripe-us');
      expect(paymentInterfaceMismatch()).toBeUndefined();
      sessionInterface('Stripe-EU');
      expect(paymentInterfaceMismatch()).toEqual({
        sessionPaymentInterface: 'Stripe-EU',
        acceptedPaymentInterfaces: ['stripe', 'stripe-eu', 'stripe-us'],
      });
    });

    test('a value that is not a string is a mismatch', () => {
      sessionInterface(42);
      expect(paymentInterfaceMismatch()).toEqual({
        sessionPaymentInterface: '42',
        acceptedPaymentInterfaces: ['stripe'],
      });
    });

    test('a long paymentInterface is logged truncated', () => {
      sessionInterface('x'.repeat(500));
      expect(paymentInterfaceMismatch()?.sessionPaymentInterface).toHaveLength(201);
    });
  });

  describe('rejectForeignSessionAudience', () => {
    const expect401 = async (reasonFragment: string) => {
      const thrown = await thrownBy(() => rejectForeignSessionAudience());
      expect(thrown).toBeInstanceOf(ErrorAuthErrorResponse);
      expect((thrown as ErrorAuthErrorResponse).httpErrorStatus).toBe(401);
      expect((thrown as ErrorAuthErrorResponse).message).toBe('Session was not issued for this processor');
      expect(warnMessages().some((m) => m.includes('[SESSION_AUDIENCE_MISMATCH]') && m.includes(reasonFragment))).toBe(
        true,
      );
    };
    const expectPass = async () => {
      await expect(rejectForeignSessionAudience()).resolves.toBeUndefined();
      expect(warnMessages().some((m) => m.includes('[SESSION_AUDIENCE_MISMATCH]'))).toBe(false);
    };

    describe('applicationKey axis off (STRIPE_ACCEPTED_APPLICATION_KEYS not set)', () => {
      test('rejects a foreign processorUrl, naming the allowlist variable', async () => {
        sessionUrl(FOREIGN);
        await expect401('processorUrl');
        expect(warnMessages().some((m) => m.includes(ACCEPTED_PROCESSOR_URLS_ENV))).toBe(true);
      });

      test('serves a session with no processorUrl without reading it, and logs once that the axis is off', async () => {
        sessionUrl(undefined);
        await expectPass();
        await expectPass();
        expect(readApplicationKey).not.toHaveBeenCalled();
        expect(warnMessages().filter((m) => m.includes('[SESSION_AUDIENCE_APPLICATION_KEY_OFF]'))).toHaveLength(1);
        expect(warnMessages().some((m) => m.includes(ACCEPTED_APPLICATION_KEYS_ENV))).toBe(true);
      });

      test("rejects another connector's paymentInterface with no processorUrl, naming the setting (AC-3)", async () => {
        sessionUrl(undefined);
        sessionInterface('adyen');
        await expect401('paymentInterface');
        expect(log.warn).toHaveBeenCalledWith(expect.stringContaining(Context.ACCEPTED_PAYMENT_INTERFACES_ENV), {
          sessionPaymentInterface: 'adyen',
          acceptedPaymentInterfaces: ['stripe'],
        });
        expect(readApplicationKey).not.toHaveBeenCalled();
      });

      test("serves 'stripe', no paymentInterface, and a name listed in the setting", async () => {
        sessionUrl(OWN);
        sessionInterface('stripe');
        await expectPass();
        sessionInterface(undefined);
        await expectPass();
        process.env[Context.ACCEPTED_PAYMENT_INTERFACES_ENV] = 'stripe-eu';
        sessionInterface('stripe-eu');
        await expectPass();
      });

      test('serves a session of this deployment and an allowlisted merchant domain', async () => {
        sessionUrl(OWN);
        await expectPass();
        process.env[ACCEPTED_PROCESSOR_URLS_ENV] = MERCHANT;
        sessionUrl(MERCHANT);
        await expectPass();
      });
    });

    describe('applicationKey axis on', () => {
      beforeEach(() => {
        process.env[ACCEPTED_APPLICATION_KEYS_ENV] = `${OUR_APP}, shared-app`;
      });

      test('rejects a session of another application with no processorUrl (the live SB3-289 repro)', async () => {
        sessionUrl(undefined);
        sessionApplicationKey(OTHER_APP);
        await expect401('applicationKey');
        expect(readApplicationKey).toHaveBeenCalledWith('session-1');
        expect(log.warn).toHaveBeenCalledWith(expect.stringContaining(ACCEPTED_APPLICATION_KEYS_ENV), {
          sessionApplicationKey: OTHER_APP,
          acceptedApplicationKeys: [OUR_APP, 'shared-app'],
        });
      });

      test.each([OUR_APP, 'shared-app'])('serves a session whose applicationKey is listed (%s)', async (key) => {
        sessionUrl(undefined);
        sessionApplicationKey(key);
        await expectPass();
      });

      test('the applicationKey match is exact (case-sensitive)', async () => {
        sessionUrl(undefined);
        sessionApplicationKey(OUR_APP.toUpperCase());
        await expect401('applicationKey');
      });

      test('rejects a listed applicationKey that declares a foreign processorUrl, without reading the session', async () => {
        sessionUrl(FOREIGN);
        sessionApplicationKey(OUR_APP);
        await expect401('processorUrl');
        expect(readApplicationKey).not.toHaveBeenCalled();
      });

      test("rejects a listed application's session that carries another connector's paymentInterface", async () => {
        sessionUrl(undefined);
        sessionInterface('adyen');
        sessionApplicationKey(OUR_APP);
        await expect401('paymentInterface');
        expect(readApplicationKey).not.toHaveBeenCalled();
      });

      test('rejects an allowlisted processorUrl whose applicationKey is not listed', async () => {
        process.env[ACCEPTED_PROCESSOR_URLS_ENV] = MERCHANT;
        sessionUrl(MERCHANT);
        sessionApplicationKey(OTHER_APP);
        await expect401('applicationKey');
      });

      test('serves a session with no applicationKey that declares an accepted processorUrl', async () => {
        sessionUrl(OWN);
        sessionApplicationKey(undefined);
        await expectPass();
        process.env[ACCEPTED_PROCESSOR_URLS_ENV] = MERCHANT;
        sessionUrl(MERCHANT);
        await expectPass();
      });

      test('rejects a session with neither an applicationKey nor a processorUrl', async () => {
        sessionUrl(undefined);
        sessionApplicationKey(undefined);
        await expect401('no applicationKey');
      });

      test('a failed session read is not a pass: the error propagates', async () => {
        sessionUrl(undefined);
        readApplicationKey.mockRejectedValue(new Error('read failed') as never);
        await expect(rejectForeignSessionAudience()).rejects.toThrow('read failed');
      });

      test('does not log that the axis is off', async () => {
        sessionUrl(undefined);
        sessionApplicationKey(OUR_APP);
        await expectPass();
        expect(warnMessages().some((m) => m.includes('[SESSION_AUDIENCE_APPLICATION_KEY_OFF]'))).toBe(false);
      });
    });
  });
});
