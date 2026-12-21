import { describe, test, expect, jest, afterEach, beforeEach } from '@jest/globals';
import * as Actions from '../../src/connectors/actions';
import * as PostDeploy from '../../src/connectors/post-deploy';
import * as Config from '../../src/config/config';
import * as Admin from '../../src/services/credentials/configuration-admin';
import * as Logger from '../../src/libs/logger/index';

jest.mock('../../src/connectors/actions');
jest.mock('../../src/libs/logger/index');
jest.mock('../../src/services/credentials/configuration-admin', () => ({ reconcileWebhookEndpoints: jest.fn() }));

describe('runPostDeployScripts', () => {
  beforeEach(() => {
    jest.setTimeout(10000);
    jest.resetAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('brings the default webhook endpoint up to date on every deploy, with the deployed URL (KI-042)', async () => {
    process.env = {
      CONNECT_SERVICE_URL: 'https://yourApp.com/',
      STRIPE_WEBHOOK_ID: 'we_11111',
    };

    const ensureWe = jest.spyOn(Actions, 'ensureDefaultWebhookEndpoint').mockResolvedValue();
    const createProductTypeSubscriptionMock = jest.spyOn(Actions, 'createProductTypeSubscription').mockResolvedValue();
    const createLineItemCustomTypeMock = jest.spyOn(Actions, 'createLineItemCustomType').mockResolvedValue();
    const createCustomerCustomTypeMock = jest.spyOn(Actions, 'createCustomerCustomType').mockResolvedValue();

    await PostDeploy.runPostDeployScripts();

    // Called whether or not the URL changed: before, only a URL change updated the endpoint, so an event added to the
    // list never reached an endpoint deployed earlier.
    expect(ensureWe).toHaveBeenCalledWith('we_11111', 'https://yourApp.com/stripe/webhooks');
    expect(createProductTypeSubscriptionMock).toHaveBeenCalled();
    expect(createLineItemCustomTypeMock).toHaveBeenCalled();
    expect(createCustomerCustomTypeMock).toHaveBeenCalled();
  });

  test.each([
    ['it still lacks an event', 'webhook endpoint we_11111 still lacks the events refund.created after the update'],
    [
      'it is disabled (ADR-029, ADR-034 §6)',
      'webhook endpoint we_11111 is disabled: it receives no event, so no refund would be recorded. Re-enable it in the Stripe Dashboard, or point STRIPE_WEBHOOK_ID at the endpoint in use, then deploy again',
    ],
  ])('fails the deploy when the default webhook endpoint cannot be brought up to date — %s', async (_case, message) => {
    process.env = { CONNECT_SERVICE_URL: 'https://yourApp.com/', STRIPE_WEBHOOK_ID: 'we_11111' };
    process.exitCode = '0';

    const exitCodeMock = jest.fn();

    Object.defineProperty(process, 'exitCode', {
      configurable: true,
      get: () => undefined,
      set: exitCodeMock,
    });

    const mockError = new Error(message);
    const ensureWe = jest.spyOn(Actions, 'ensureDefaultWebhookEndpoint').mockRejectedValueOnce(mockError);
    const writeSpy = jest.spyOn(process.stderr, 'write');

    await PostDeploy.runPostDeployScripts();

    expect(ensureWe).toHaveBeenCalled();
    expect(writeSpy).toHaveBeenCalledWith(`Post-deploy failed: ${mockError.message}\n`);
    expect(exitCodeMock).toHaveBeenCalledWith(1);
    Object.defineProperty(process, 'exitCode', { configurable: true, writable: true, value: '0' });
  });

  test('with multi-account mode off, creates no multi-account field', async () => {
    process.env = { CONNECT_SERVICE_URL: 'https://myApp.com/', STRIPE_WEBHOOK_ID: 'we_11111' };
    jest.spyOn(Config, 'getConfig').mockReturnValue({ ...Config.config, multiAccountEnabled: false });
    const createCustomerCustomTypeMock = jest.spyOn(Actions, 'createCustomerCustomType').mockResolvedValue();
    const createMultiAccountMock = jest.spyOn(Actions, 'createMultiAccountCustomTypes').mockResolvedValue();

    await PostDeploy.runPostDeployScripts();

    expect(createCustomerCustomTypeMock).toHaveBeenCalled();
    expect(createMultiAccountMock).not.toHaveBeenCalled();
  });

  test('with multi-account mode on, creates the multi-account fields after the customer type', async () => {
    process.env = { CONNECT_SERVICE_URL: 'https://myApp.com/', STRIPE_WEBHOOK_ID: 'we_11111' };
    jest.spyOn(Config, 'getConfig').mockReturnValue({ ...Config.config, multiAccountEnabled: true });
    const createCustomerCustomTypeMock = jest.spyOn(Actions, 'createCustomerCustomType').mockResolvedValue();
    const createMultiAccountMock = jest.spyOn(Actions, 'createMultiAccountCustomTypes').mockResolvedValue();
    jest.mocked(Admin.reconcileWebhookEndpoints).mockResolvedValue([]);

    await PostDeploy.runPostDeployScripts();

    expect(createMultiAccountMock).toHaveBeenCalledTimes(1);
    expect(createMultiAccountMock.mock.invocationCallOrder[0]).toBeGreaterThan(
      createCustomerCustomTypeMock.mock.invocationCallOrder[0],
    );
  });

  test('warns, naming the refund events, when the STRIPE_WEBHOOK_ID var is not assigned (warn-only, ADR-034 §6)', async () => {
    process.env = { CONNECT_SERVICE_URL: 'https://yourApp.com/' };

    const mockErrorMessage = `Post-deploy failed: STRIPE_WEBHOOK_ID var is not assigned. Add the connector URL manually on the Stripe Webhook Dashboard and subscribe it to refund.created, refund.updated, refund.failed: refunds are recorded only from these events (ADR-034), so without them no refund reaches commercetools.\n`;
    const writeSpy = jest.spyOn(process.stderr, 'write');
    const createCustomerCustomTypeMock = jest.spyOn(Actions, 'createCustomerCustomType').mockResolvedValue();

    await PostDeploy.runPostDeployScripts();

    expect(createCustomerCustomTypeMock).toHaveBeenCalled();
    expect(writeSpy).toHaveBeenCalledWith(mockErrorMessage);
  });

  describe('STRIPE_ACCEPTED_APPLICATION_KEYS (ADR-033)', () => {
    const warning = expect.stringContaining('STRIPE_ACCEPTED_APPLICATION_KEYS is not set');

    test.each([undefined, '', '  '])(
      'warns, naming the variable, and continues the deploy when it is %p',
      async (value) => {
        process.env = { CONNECT_SERVICE_URL: 'https://yourApp.com/', STRIPE_WEBHOOK_ID: 'we_11111' };
        if (value !== undefined) process.env.STRIPE_ACCEPTED_APPLICATION_KEYS = value;
        jest.spyOn(Actions, 'ensureDefaultWebhookEndpoint').mockResolvedValue();
        const writeSpy = jest.spyOn(process.stderr, 'write');
        const createCustomerCustomTypeMock = jest.spyOn(Actions, 'createCustomerCustomType').mockResolvedValue();

        await PostDeploy.runPostDeployScripts();

        expect(writeSpy).toHaveBeenCalledWith(warning);
        expect(createCustomerCustomTypeMock).toHaveBeenCalled();
      },
    );

    test('does not warn when it is set', async () => {
      process.env = {
        CONNECT_SERVICE_URL: 'https://yourApp.com/',
        STRIPE_WEBHOOK_ID: 'we_11111',
        STRIPE_ACCEPTED_APPLICATION_KEYS: 'my-storefront',
      };
      jest.spyOn(Actions, 'ensureDefaultWebhookEndpoint').mockResolvedValue();
      const writeSpy = jest.spyOn(process.stderr, 'write');

      await PostDeploy.runPostDeployScripts();

      expect(writeSpy).not.toHaveBeenCalledWith(warning);
    });
  });

  describe("every credential set's webhook endpoint", () => {
    const exitCode = jest.fn();

    beforeEach(() => {
      process.env = {
        CONNECT_SERVICE_URL: 'https://myApp.com/',
        STRIPE_WEBHOOK_ID: 'we_11111',
        STRIPE_ACCEPTED_APPLICATION_KEYS: 'my-storefront',
      };
      jest.spyOn(Actions, 'ensureDefaultWebhookEndpoint').mockResolvedValue();
      Object.defineProperty(process, 'exitCode', { configurable: true, get: () => undefined, set: exitCode });
    });

    afterEach(() => {
      Object.defineProperty(process, 'exitCode', { configurable: true, writable: true, value: undefined });
    });

    test('with multi-account mode off, nothing is reconciled', async () => {
      jest.spyOn(Config, 'getConfig').mockReturnValue({ ...Config.config, multiAccountEnabled: false });

      await PostDeploy.runPostDeployScripts();

      expect(Admin.reconcileWebhookEndpoints).not.toHaveBeenCalled();
    });

    test('with multi-account mode on, every set is reconciled after the multi-account fields', async () => {
      jest.spyOn(Config, 'getConfig').mockReturnValue({ ...Config.config, multiAccountEnabled: true });
      const createMultiAccountMock = jest.spyOn(Actions, 'createMultiAccountCustomTypes').mockResolvedValue();
      const reconcile = jest.mocked(Admin.reconcileWebhookEndpoints).mockResolvedValue([
        { ref: 'eu', status: 'updated' },
        { ref: 'mx', status: 'created' },
      ]);
      const writeSpy = jest.spyOn(process.stderr, 'write');

      await PostDeploy.runPostDeployScripts();

      expect(reconcile).toHaveBeenCalledTimes(1);
      expect(reconcile.mock.invocationCallOrder[0]).toBeGreaterThan(createMultiAccountMock.mock.invocationCallOrder[0]);
      expect(writeSpy).not.toHaveBeenCalled();
      expect(exitCode).not.toHaveBeenCalled();
      expect(Logger.log.info).toHaveBeenCalledWith(
        '[RECONCILE_WEBHOOK_ENDPOINTS] credential set eu: endpoint updated.',
      );
      expect(Logger.log.info).toHaveBeenCalledWith(
        '[RECONCILE_WEBHOOK_ENDPOINTS] credential set mx: endpoint created.',
      );
    });

    test('a set that fails fails the deploy, naming every failed set and its reason', async () => {
      jest.spyOn(Config, 'getConfig').mockReturnValue({ ...Config.config, multiAccountEnabled: true });
      jest.mocked(Admin.reconcileWebhookEndpoints).mockResolvedValue([
        { ref: 'eu', status: 'failed', reason: 'endpoint-disabled' },
        { ref: 'us', status: 'updated' },
        { ref: 'mx', status: 'failed', reason: 'service-url-missing' },
      ]);
      const writeSpy = jest.spyOn(process.stderr, 'write');

      await PostDeploy.runPostDeployScripts();

      expect(writeSpy).toHaveBeenCalledWith(
        'Post-deploy failed: the webhook endpoint of 2 credential set(s) could not be reconciled: eu (endpoint-disabled), mx (service-url-missing)\n',
      );
      expect(exitCode).toHaveBeenCalledWith(1);
    });
  });
});
