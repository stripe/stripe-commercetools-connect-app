import Stripe from 'stripe';
import { describe, test, expect, jest, afterEach, beforeEach, it } from '@jest/globals';
import * as Actions from '../../src/connectors/actions';
import * as WebhookEndpoints from '../../src/clients/stripe-webhook-endpoints';
import * as Logger from '../../src/libs/logger';
import {
  mock_CustomType_withLaunchpadPurchaseOrderNumber,
  mock_Product,
  mock_ProductType,
  mock_Stripe_retrieveWebhookEnpoints_response,
  mock_Stripe_updateWebhookEnpoints_response,
} from '../utils/mock-actions-data';
import { paymentSDK } from '../../src/payment-sdk';
import { createLaunchpadPurchaseOrderNumberCustomType } from '../../src/connectors/actions';
import * as CustomTypeHelper from '../../src/services/commerce-tools/custom-type-helper';
import * as CustomTypeClient from '../../src/services/commerce-tools/custom-type-client';
import * as ProductTypeClient from '../../src/services/commerce-tools/product-type-client';
import { Type } from '@commercetools/platform-sdk';
import {
  stripeAccountFieldName,
  stripeCartIdFieldName,
  stripeCustomerIdFieldName,
  stripeCustomerIdsByAccountCustomType,
  stripeCustomerIdsByAccountFieldName,
  transactionStripeAccountCustomType,
} from '../../src/custom-types/custom-types';

jest.mock('../../src/libs/logger');
jest.mock('stripe', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    webhookEndpoints: {
      retrieve: jest
        .fn<() => Promise<Stripe.Response<Stripe.WebhookEndpoint>>>()
        .mockResolvedValue(mock_Stripe_retrieveWebhookEnpoints_response),
      update: jest
        .fn<() => Promise<Stripe.Response<Stripe.WebhookEndpoint>>>()
        .mockResolvedValue(mock_Stripe_updateWebhookEnpoints_response),
    },
  })),
}));

describe('Actions test', () => {
  beforeEach(() => {
    jest.setTimeout(10000);
    jest.resetAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('ensureDefaultWebhookEndpoint (KI-042)', () => {
    const URL = 'https://myApp.com/stripe/webhooks';
    const ALL = [...WebhookEndpoints.WEBHOOK_ENABLED_EVENTS];
    const endpoint = (url: string, enabled_events: string[]) =>
      ({
        id: 'we_11111',
        object: 'webhook_endpoint',
        url,
        enabled_events,
      }) as unknown as Stripe.Response<Stripe.WebhookEndpoint>;
    let retrieve: jest.Mock;
    let update: jest.Mock;

    beforeEach(() => {
      retrieve = jest.fn();
      update = jest.fn();
      Stripe.prototype.webhookEndpoints = { retrieve, update } as unknown as Stripe.WebhookEndpointsResource;
    });

    test('the connector subscribes to the refund events that own the Refund transaction (ADR-034)', () => {
      expect(ALL).toEqual(expect.arrayContaining(['refund.created', 'refund.updated', 'refund.failed']));
    });

    test('leaves an endpoint alone when its URL and events are already current', async () => {
      retrieve.mockResolvedValue(endpoint(URL, ALL) as never);

      await Actions.ensureDefaultWebhookEndpoint('we_11111', URL);

      expect(update).not.toHaveBeenCalled();
    });

    test('adds a missing event on an endpoint whose URL did not change, keeping the events the merchant added', async () => {
      // The KI-042 case: an endpoint deployed before refund.created / refund.updated were added to the list. Before,
      // only a URL change updated it, so it never received them and, under ADR-034, would record no refund at all.
      const deployedEarlier = ['charge.refunded', 'payment_intent.succeeded', 'customer.created'];
      retrieve.mockResolvedValue(endpoint(URL, deployedEarlier) as never);
      update.mockImplementation(
        async (_id, params) => endpoint(URL, (params as { enabled_events: string[] }).enabled_events) as never,
      );

      await Actions.ensureDefaultWebhookEndpoint('we_11111', URL);

      expect(update).toHaveBeenCalledTimes(1);
      const params = update.mock.calls[0][1] as { url: string; enabled_events: string[] };
      expect(params.url).toBe(URL);
      expect(params.enabled_events).toEqual(expect.arrayContaining([...ALL, 'customer.created']));
      expect(new Set(params.enabled_events).size).toBe(params.enabled_events.length);
    });

    test('updates the URL when it differs, with every event', async () => {
      retrieve.mockResolvedValue(endpoint('https://old.example.com/stripe/webhooks', ALL) as never);
      update.mockResolvedValue(endpoint(URL, ALL) as never);

      await Actions.ensureDefaultWebhookEndpoint('we_11111', URL);

      expect(update).toHaveBeenCalledWith('we_11111', { url: URL, enabled_events: expect.arrayContaining(ALL) });
    });

    test('an endpoint that receives every event is not given a list', async () => {
      retrieve.mockResolvedValue(endpoint('https://old.example.com/stripe/webhooks', ['*']) as never);
      update.mockResolvedValue(endpoint(URL, ['*']) as never);

      await Actions.ensureDefaultWebhookEndpoint('we_11111', URL);

      expect(update).toHaveBeenCalledWith('we_11111', { url: URL, enabled_events: ['*'] });
    });

    test.each([
      ['the endpoint cannot be read', () => retrieve.mockRejectedValue(new Error('No such webhook endpoint') as never)],
      [
        'the update fails',
        () => {
          retrieve.mockResolvedValue(endpoint(URL, ['charge.refunded']) as never);
          update.mockRejectedValue(new Error('Stripe is down') as never);
        },
      ],
      [
        'the endpoint still lacks an event after the update',
        () => {
          retrieve.mockResolvedValue(endpoint(URL, ['charge.refunded']) as never);
          update.mockResolvedValue(endpoint(URL, ['charge.refunded']) as never);
        },
      ],
    ])('fails closed — throws, failing the deploy — when %s', async (_case, arrange) => {
      arrange();
      await expect(Actions.ensureDefaultWebhookEndpoint('we_11111', URL)).rejects.toThrow();
    });

    test.each([
      ['already up to date', URL, ALL],
      ['with a stale URL and missing events', 'https://old.example.com/stripe/webhooks', ['charge.refunded']],
    ])(
      'a disabled endpoint fails the deploy and is left unchanged, never re-enabled (ADR-029, ADR-034 §6) — %s',
      async (_case, url, events) => {
        retrieve.mockResolvedValue({ ...endpoint(url, events), status: 'disabled' } as never);

        await expect(Actions.ensureDefaultWebhookEndpoint('we_11111', URL)).rejects.toThrow(
          /webhook endpoint we_11111 is disabled.*Re-enable it in the Stripe Dashboard, or point STRIPE_WEBHOOK_ID/,
        );
        expect(update).not.toHaveBeenCalled();
      },
    );

    test('missingWebhookEvents names what an endpoint lacks; none for a wildcard endpoint', () => {
      expect(Actions.missingWebhookEvents(ALL)).toEqual([]);
      expect(Actions.missingWebhookEvents(['*'])).toEqual([]);
      expect(Actions.missingWebhookEvents(ALL.filter((e) => e !== 'refund.created'))).toEqual(['refund.created']);
    });
  });

  describe('setWebhookUrl', () => {
    test.each([
      ['https://connector.example.net', 'https://connector.example.net/stripe/webhooks/eu'],
      ['https://connector.example.net/', 'https://connector.example.net/stripe/webhooks/eu'],
      [' https://connector.example.net/ ', 'https://connector.example.net/stripe/webhooks/eu'],
    ])('%j gives the set URL', (serviceUrl, expected) => {
      expect(WebhookEndpoints.setWebhookUrl(serviceUrl, 'eu')).toBe(expected);
    });

    test.each([[undefined], [''], ['   ']])('%j gives no URL, never a placeholder', (serviceUrl) => {
      expect(WebhookEndpoints.setWebhookUrl(serviceUrl, 'eu')).toBeUndefined();
    });
  });

  describe('createLaunchpadPurchaseOrderNumberCustomType', () => {
    it('should log the founded purchase order number custom type', async () => {
      const getTypeMock = jest
        .spyOn(CustomTypeClient, 'getTypeByKey')
        .mockResolvedValue(mock_CustomType_withLaunchpadPurchaseOrderNumber);

      await createLaunchpadPurchaseOrderNumberCustomType();
      expect(getTypeMock).toHaveBeenCalled();
      expect(Logger.log.info).toHaveBeenCalledWith(
        'Launchpad purchase order number custom type already exists. Skipping creation.',
      );
    });

    it('should log the founded purchase order number custom type', async () => {
      const executeMock = jest.fn().mockReturnValue(Promise.resolve({ body: { results: [] } }));
      const client = paymentSDK.ctAPI.client;
      client.types = jest.fn(() => ({
        get: jest.fn(() => ({
          execute: executeMock,
        })),
      })) as never;

      await createLaunchpadPurchaseOrderNumberCustomType();

      expect(Logger.log.info).not.toHaveBeenCalledWith(
        'Launchpad purchase order number custom type already exists. Skipping creation.',
      );
    });

    it('should handle case when purchase order number custom type is not found', async () => {
      const getTypeMock = jest.spyOn(CustomTypeClient, 'getTypeByKey').mockResolvedValue(undefined);

      await createLaunchpadPurchaseOrderNumberCustomType();
      expect(getTypeMock).toHaveBeenCalled();
      expect(Logger.log.info).not.toHaveBeenCalledWith(
        'Launchpad purchase order number custom type already exists. Skipping creation.',
      );
    });

    /*it('should return undefined when not found', async () => {
      const executeMock = jest.fn().mockReturnValue(Promise.resolve({ body: { results: [undefined] } }));
      const client = paymentSDK.ctAPI.client;
      client.types = jest.fn(() => ({
        get: jest.fn(() => ({
          execute: executeMock,
        })),
      })) as never;

      const result = await getTypeByKey('type-key');
      expect(result).toEqual(undefined);
    });*/
  });

  describe('handleRequest', () => {
    test('should call the function successfully', async () => {
      const loggerId = '[TEST_LOGGER_ID]';
      const startMessage = 'Starting test process';
      const fn = jest.fn<() => void>();
      await Actions.handleRequest({ loggerId, startMessage, fn });

      expect(Logger.log.info).toHaveBeenCalledWith(`${loggerId} ${startMessage}`);
      expect(fn).toHaveBeenCalled();
    });

    test('should log error and throw when throwError is true', async () => {
      const loggerId = '[TEST_LOGGER_ID]';
      const startMessage = 'Starting test process';
      const error = new Error('Test error');
      const fn = jest.fn<() => Promise<void>>().mockReturnValue(Promise.reject(error));

      await expect(Actions.handleRequest({ loggerId, startMessage, fn })).rejects.toThrow('Test error');
      expect(Logger.log.error).toHaveBeenCalledWith(loggerId, {
        error: expect.objectContaining({ name: 'Error', message: 'Test error' }),
      });
    });

    test('should log error and not throw when throwError is false', async () => {
      const loggerId = '[TEST_LOGGER_ID]';
      const startMessage = 'Starting test process';
      const error = new Error('Test error');
      const fn = jest.fn<() => Promise<void>>().mockReturnValue(Promise.reject(error));

      await expect(Actions.handleRequest({ loggerId, startMessage, throwError: false, fn })).resolves.toBeUndefined();
      expect(Logger.log.error).toHaveBeenCalledWith(loggerId, {
        error: expect.objectContaining({ name: 'Error', message: 'Test error' }),
      });
    });
  });

  describe('createCustomerCustomType', () => {
    test('should create Customer custom type ', async () => {
      const addOrUpdateCustomTypeMock = jest
        .spyOn(CustomTypeHelper, 'addOrUpdateCustomType')
        .mockReturnValue(Promise.resolve());

      await Actions.createCustomerCustomType();
      expect(addOrUpdateCustomTypeMock).toHaveBeenCalled();
      expect(Logger.log.info).toHaveBeenCalled();
    });
  });

  describe('createLineItemCustomType', () => {
    test('should create Line Item custom type ', async () => {
      const addOrUpdateCustomTypeMock = jest
        .spyOn(CustomTypeHelper, 'addOrUpdateCustomType')
        .mockReturnValue(Promise.resolve());

      await Actions.createLineItemCustomType();
      expect(addOrUpdateCustomTypeMock).toHaveBeenCalled();
      expect(Logger.log.info).toHaveBeenCalled();
    });
  });

  describe('removeLineItemCustomType', () => {
    test('should remove Line Item custom type ', async () => {
      const deleteOrUpdateCustomTypeMock = jest
        .spyOn(CustomTypeHelper, 'deleteOrUpdateCustomType')
        .mockReturnValue(Promise.resolve());

      await Actions.removeLineItemCustomType();
      expect(deleteOrUpdateCustomTypeMock).toHaveBeenCalled();
      expect(Logger.log.info).toHaveBeenCalled();
    });
  });

  describe('removeCustomerCustomType', () => {
    test('should remove Line Item custom type ', async () => {
      const deleteOrUpdateCustomTypeMock = jest
        .spyOn(CustomTypeHelper, 'deleteOrUpdateCustomType')
        .mockReturnValue(Promise.resolve());

      await Actions.removeCustomerCustomType();
      expect(deleteOrUpdateCustomTypeMock).toHaveBeenCalled();
      expect(Logger.log.info).toHaveBeenCalled();
    });
  });

  describe('createProductTypeSubscription', () => {
    test('should not create Product type Subscription', async () => {
      const getProductTypeByKeyMock = jest
        .spyOn(ProductTypeClient, 'getProductTypeByKey')
        .mockResolvedValue(mock_ProductType);
      const getProductsByProductTypeIdMock = jest
        .spyOn(ProductTypeClient, 'getProductsByProductTypeId')
        .mockResolvedValue([]);
      const updateProductTypeMock = jest
        .spyOn(ProductTypeClient, 'updateProductType')
        .mockResolvedValue(mock_ProductType);

      await Actions.createProductTypeSubscription();
      expect(getProductTypeByKeyMock).toHaveBeenCalled();
      expect(getProductsByProductTypeIdMock).toHaveBeenCalled();
      expect(Logger.log.info).toHaveBeenCalledWith(
        'Product type "payment-connector-subscription-information" already exists. Checking if update is needed...',
      );
      expect(Logger.log.info).toHaveBeenCalledWith(
        'Product type subscription attributes differ from desired. Updating attributes...',
      );
      expect(updateProductTypeMock).toHaveBeenCalled();
    });

    test('should create Product type Subscription successfully', async () => {
      const getProductTypeByKeyMock = jest.spyOn(ProductTypeClient, 'getProductTypeByKey').mockResolvedValue(undefined);
      const createProductTypeMock = jest
        .spyOn(ProductTypeClient, 'createProductType')
        .mockResolvedValue(mock_ProductType);

      await Actions.createProductTypeSubscription();
      expect(getProductTypeByKeyMock).toHaveBeenCalled();
      expect(createProductTypeMock).toHaveBeenCalled();
      expect(Logger.log.info).toHaveBeenCalledWith(
        'Product type "payment-connector-subscription-information" does not exist. Creating new product type...',
      );
      expect(Logger.log.info).toHaveBeenCalledWith(
        'Product Type "payment-connector-subscription-information" created successfully.',
      );
    });

    test('should handle error when creating Product type Subscription', async () => {
      const getProductTypeByKeyMock = jest.spyOn(ProductTypeClient, 'getProductTypeByKey').mockResolvedValue(undefined);
      const createProductTypeMock = jest
        .spyOn(ProductTypeClient, 'createProductType')
        .mockRejectedValue(new Error('Creation failed'));

      await expect(Actions.createProductTypeSubscription()).rejects.toThrow('Creation failed');
      expect(getProductTypeByKeyMock).toHaveBeenCalled();
      expect(createProductTypeMock).toHaveBeenCalled();
      expect(Logger.log.error).toHaveBeenCalledWith(
        'Failed to create product type "payment-connector-subscription-information":',
        { error: expect.objectContaining({ name: 'Error', message: 'Creation failed' }) },
      );
    });

    test('should handle error when updating Product type Subscription', async () => {
      const getProductTypeByKeyMock = jest
        .spyOn(ProductTypeClient, 'getProductTypeByKey')
        .mockResolvedValue(mock_ProductType);
      const getProductsByProductTypeIdMock = jest
        .spyOn(ProductTypeClient, 'getProductsByProductTypeId')
        .mockResolvedValue([]);
      const updateProductTypeMock = jest
        .spyOn(ProductTypeClient, 'updateProductType')
        .mockRejectedValue(new Error('Update failed'));

      await expect(Actions.createProductTypeSubscription()).rejects.toThrow('Update failed');
      expect(getProductTypeByKeyMock).toHaveBeenCalled();
      expect(getProductsByProductTypeIdMock).toHaveBeenCalled();
      expect(updateProductTypeMock).toHaveBeenCalled();
      expect(Logger.log.error).toHaveBeenCalledWith(
        'Failed to update product type "payment-connector-subscription-information":',
        { error: expect.objectContaining({ name: 'Error', message: 'Update failed' }) },
      );
    });
  });

  describe('removeProductTypeSubscription', () => {
    test('should not create Product type Subscription, is already deleted', async () => {
      const getProductTypeByKeyMock = jest.spyOn(ProductTypeClient, 'getProductTypeByKey').mockResolvedValue(undefined);

      await Actions.removeProductTypeSubscription();
      expect(getProductTypeByKeyMock).toHaveBeenCalled();
      expect(Logger.log.info).toHaveBeenCalled();
    });

    test('should not create Product type Subscription, is in use', async () => {
      const getProductTypeByKeyMock = jest
        .spyOn(ProductTypeClient, 'getProductTypeByKey')
        .mockResolvedValue(mock_ProductType);
      const getProductsByProductTypeIdMock = jest
        .spyOn(ProductTypeClient, 'getProductsByProductTypeId')
        .mockResolvedValue([mock_Product]);

      await Actions.removeProductTypeSubscription();
      expect(getProductTypeByKeyMock).toHaveBeenCalled();
      expect(getProductsByProductTypeIdMock).toHaveBeenCalled();
      expect(Logger.log.warn).toHaveBeenCalled();
    });

    test('should create Product type Subscription successfully', async () => {
      const getProductTypeByKeyMock = jest
        .spyOn(ProductTypeClient, 'getProductTypeByKey')
        .mockResolvedValue(mock_ProductType);
      const getProductsByProductTypeIdMock = jest
        .spyOn(ProductTypeClient, 'getProductsByProductTypeId')
        .mockResolvedValue([]);
      const deleteProductTypeMock = jest
        .spyOn(ProductTypeClient, 'deleteProductType')
        .mockReturnValue(Promise.resolve());

      await Actions.removeProductTypeSubscription();
      expect(getProductTypeByKeyMock).toHaveBeenCalled();
      expect(getProductsByProductTypeIdMock).toHaveBeenCalled();
      expect(deleteProductTypeMock).toHaveBeenCalled();
      expect(Logger.log.info).toHaveBeenCalled();
    });

    test('should delete Product type when no products are using it', async () => {
      const getProductTypeByKeyMock = jest
        .spyOn(ProductTypeClient, 'getProductTypeByKey')
        .mockResolvedValue(mock_ProductType);
      const getProductsByProductTypeIdMock = jest
        .spyOn(ProductTypeClient, 'getProductsByProductTypeId')
        .mockResolvedValue([]);
      const deleteProductTypeMock = jest
        .spyOn(ProductTypeClient, 'deleteProductType')
        .mockReturnValue(Promise.resolve());

      await Actions.removeProductTypeSubscription();
      expect(getProductTypeByKeyMock).toHaveBeenCalled();
      expect(getProductsByProductTypeIdMock).toHaveBeenCalled();
      expect(deleteProductTypeMock).toHaveBeenCalled();
      expect(Logger.log.info).toHaveBeenCalledWith(
        'Product Type "payment-connector-subscription-information" deleted successfully.',
      );
    });

    test('should handle error when deleting Product type Subscription', async () => {
      const getProductTypeByKeyMock = jest
        .spyOn(ProductTypeClient, 'getProductTypeByKey')
        .mockResolvedValue(mock_ProductType);
      const getProductsByProductTypeIdMock = jest
        .spyOn(ProductTypeClient, 'getProductsByProductTypeId')
        .mockResolvedValue([]);
      const deleteProductTypeMock = jest
        .spyOn(ProductTypeClient, 'deleteProductType')
        .mockRejectedValue(new Error('Deletion failed'));

      await expect(Actions.removeProductTypeSubscription()).rejects.toThrow('Deletion failed');
      expect(getProductTypeByKeyMock).toHaveBeenCalled();
      expect(getProductsByProductTypeIdMock).toHaveBeenCalled();
      expect(deleteProductTypeMock).toHaveBeenCalled();
    });
  });
  describe('createMultiAccountCustomTypes', () => {
    const transactionType = (overrides: Partial<Type> = {}): Type =>
      ({
        id: 'type-id',
        version: 3,
        key: transactionStripeAccountCustomType.key,
        name: { en: 'Stripe Transaction' },
        resourceTypeIds: ['transaction'],
        fieldDefinitions: transactionStripeAccountCustomType.fieldDefinitions,
        createdAt: '2026-11-20T00:00:00.000Z',
        lastModifiedAt: '2026-11-20T00:00:00.000Z',
        ...overrides,
      }) as Type;

    let addOrUpdate: jest.SpiedFunction<typeof CustomTypeHelper.addOrUpdateCustomType>;
    let getTypeByKey: jest.SpiedFunction<typeof CustomTypeClient.getTypeByKey>;
    let create: jest.SpiedFunction<typeof CustomTypeClient.createCustomType>;
    let update: jest.SpiedFunction<typeof CustomTypeClient.updateCustomTypeByKey>;
    let byResource: jest.SpiedFunction<typeof CustomTypeClient.getTypesByResourceTypeId>;

    beforeEach(() => {
      addOrUpdate = jest.spyOn(CustomTypeHelper, 'addOrUpdateCustomType').mockResolvedValue();
      getTypeByKey = jest.spyOn(CustomTypeClient, 'getTypeByKey').mockResolvedValue(transactionType());
      create = jest.spyOn(CustomTypeClient, 'createCustomType').mockResolvedValue('type-id');
      update = jest.spyOn(CustomTypeClient, 'updateCustomTypeByKey').mockResolvedValue();
      byResource = jest.spyOn(CustomTypeClient, 'getTypesByResourceTypeId').mockResolvedValue([]);
    });

    test('adds the customer map field through addOrUpdateCustomType', async () => {
      await Actions.createMultiAccountCustomTypes();
      expect(addOrUpdate).toHaveBeenCalledWith(stripeCustomerIdsByAccountCustomType);
      expect(stripeCustomerIdsByAccountCustomType.resourceTypeIds).toEqual(['customer']);
    });

    test('creates the transaction type by its own key when missing', async () => {
      getTypeByKey.mockResolvedValue(undefined);
      await Actions.createMultiAccountCustomTypes();
      expect(getTypeByKey).toHaveBeenCalledWith(transactionStripeAccountCustomType.key);
      expect(create).toHaveBeenCalledWith(transactionStripeAccountCustomType);
      expect(update).not.toHaveBeenCalled();
    });

    test('completes the transaction type when both fields are missing', async () => {
      getTypeByKey.mockResolvedValue(transactionType({ fieldDefinitions: [] }));
      await Actions.createMultiAccountCustomTypes();
      expect(create).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledWith({
        key: transactionStripeAccountCustomType.key,
        version: 3,
        actions: [
          {
            action: 'addFieldDefinition',
            fieldDefinition: expect.objectContaining({ name: stripeAccountFieldName }),
          },
          {
            action: 'addFieldDefinition',
            fieldDefinition: expect.objectContaining({ name: stripeCartIdFieldName }),
          },
        ],
      });
    });

    test('a type deployed with the account field only gets the cart id field, and only it', async () => {
      const accountFieldOnly = (transactionStripeAccountCustomType.fieldDefinitions ?? []).filter(
        ({ name }) => name === stripeAccountFieldName,
      );
      getTypeByKey.mockResolvedValue(transactionType({ fieldDefinitions: accountFieldOnly } as Partial<Type>));
      await Actions.createMultiAccountCustomTypes();
      expect(create).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledWith({
        key: transactionStripeAccountCustomType.key,
        version: 3,
        actions: [
          {
            action: 'addFieldDefinition',
            fieldDefinition: {
              type: { name: 'String' },
              name: stripeCartIdFieldName,
              label: { en: 'commercetools Cart ID' },
              required: false,
              inputHint: 'SingleLine',
            },
          },
        ],
      });
    });

    test('leaves a complete transaction type alone', async () => {
      await Actions.createMultiAccountCustomTypes();
      expect(create).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    });

    test('fails when its key belongs to a type of another resource, naming the variable to change', async () => {
      getTypeByKey.mockResolvedValue(transactionType({ resourceTypeIds: ['order'] }));
      await expect(Actions.createMultiAccountCustomTypes()).rejects.toThrow('CT_CUSTOM_TYPE_STRIPE_TRANSACTION_KEY');
      expect(update).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    });

    test('fails when the type holds the account field with a type other than String, naming the type and the field', async () => {
      getTypeByKey.mockResolvedValue(
        transactionType({
          fieldDefinitions: [
            {
              name: stripeAccountFieldName,
              type: { name: 'Number' },
              label: { en: 'Stripe Account ID' },
              required: false,
              inputHint: 'SingleLine',
            },
          ],
        }),
      );
      const deploy = Actions.createMultiAccountCustomTypes();
      await expect(deploy).rejects.toThrow(transactionStripeAccountCustomType.key);
      await expect(deploy).rejects.toThrow(`${stripeAccountFieldName}" is Number, not String`);
      expect(update).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    });

    describe('the customer map field on existing customer types', () => {
      const customerType = (key: string, fields: Record<string, string>): Type =>
        ({
          id: `id-${key}`,
          version: 1,
          key,
          name: { en: key },
          resourceTypeIds: ['customer'],
          fieldDefinitions: Object.entries(fields).map(([name, type]) => ({
            name,
            type: { name: type },
            label: { en: name },
            required: false,
          })),
          createdAt: '2026-11-20T00:00:00.000Z',
          lastModifiedAt: '2026-11-20T00:00:00.000Z',
        }) as Type;

      test('fails the deploy when a customer type holds it with a type other than String, naming the type and the field', async () => {
        byResource.mockResolvedValue([
          customerType('connector-customer', { [stripeCustomerIdsByAccountFieldName]: 'String' }),
          customerType('merchant-customer', { [stripeCustomerIdsByAccountFieldName]: 'Number' }),
        ]);
        const deploy = Actions.createMultiAccountCustomTypes();
        await expect(deploy).rejects.toThrow('"merchant-customer"');
        await expect(deploy).rejects.toThrow(`${stripeCustomerIdsByAccountFieldName}" is Number, not String`);
        expect(byResource).toHaveBeenCalledWith('customer');
        expect(addOrUpdate).not.toHaveBeenCalled();
        expect(getTypeByKey).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
      });

      test('passes when every customer type holding it holds it as String, or does not hold it yet', async () => {
        byResource.mockResolvedValue([
          customerType('connector-customer', { [stripeCustomerIdsByAccountFieldName]: 'String' }),
          customerType('merchant-customer', { [stripeCustomerIdFieldName]: 'String' }),
        ]);
        await Actions.createMultiAccountCustomTypes();
        expect(addOrUpdate).toHaveBeenCalledWith(stripeCustomerIdsByAccountCustomType);
      });

      test('checks only the map field: the existing customer id field is not judged here', async () => {
        byResource.mockResolvedValue([customerType('merchant-customer', { [stripeCustomerIdFieldName]: 'Number' })]);
        await Actions.createMultiAccountCustomTypes();
        expect(addOrUpdate).toHaveBeenCalledWith(stripeCustomerIdsByAccountCustomType);
      });
    });

    test('never reads or changes another transaction type', async () => {
      getTypeByKey.mockResolvedValue(transactionType({ fieldDefinitions: [] }));
      await Actions.createMultiAccountCustomTypes();
      expect(byResource).not.toHaveBeenCalledWith('transaction');
      expect(update).toHaveBeenCalledTimes(1);
      expect(update.mock.calls[0][0].key).toBe(transactionStripeAccountCustomType.key);
    });
  });
});
