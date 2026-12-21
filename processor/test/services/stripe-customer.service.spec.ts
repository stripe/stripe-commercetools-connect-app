import Stripe from 'stripe';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { DefaultCartService } from '@commercetools/connect-payments-sdk/dist/commercetools/services/ct-cart.service';
import { DefaultPaymentService } from '@commercetools/connect-payments-sdk/dist/commercetools/services/ct-payment.service';
import { Cart, Customer } from '@commercetools/platform-sdk';
import { paymentSDK } from '../../src/payment-sdk';
import {
  mockGetCartResult,
  mockGetCartWithoutCustomerIdResult,
  mockGetCartWithStoreKey,
} from '../utils/mock-cart-data';
import {
  mockCreateSessionResult,
  mockCtCustomerData,
  mockCtCustomerId,
  mockCustomerData,
  mockEphemeralKeyResult,
  mockEphemeralKeySecret,
  mockSearchCustomerResponse,
  mockStripeCustomerId,
} from '../utils/mock-customer-data';
import { StripeCustomerService } from '../../src/services/stripe-customer.service';
import { mock_SetCustomTypeActions } from '../utils/mock-actions-data';
import * as Logger from '../../src/libs/logger/index';
import * as CustomerClient from '../../src/services/commerce-tools/customer-client';
import * as CustomTypeHelper from '../../src/services/commerce-tools/custom-type-helper';
import * as Context from '../../src/libs/fastify/context/context';
import * as Config from '../../src/config/config';
import * as ConfigurationStore from '../../src/services/credentials/configuration-store';
import * as StripeClient from '../../src/clients/stripe.client';
import { ErrorInvalidOperation } from '@commercetools/connect-payments-sdk';
import type { StripeTarget } from '../../src/services/credentials/account-resolver';
import { stripeCustomerIdCustomType, stripeCustomerIdsByAccountCustomType } from '../../src/custom-types/custom-types';
import {
  CONNECTED_TARGET,
  CONNECTOR_CLIENT_ID,
  fakeStripeClient,
  FakeStripeClient,
  foreignPayment,
  OTHER_CONNECTED_TARGET,
  OWN_TARGET,
  ownPayment,
  REASSIGNED_STORES,
  shopperPayment,
  snapshotOf,
  withPayments,
} from '../utils/mock-credentials-data';

jest.mock('stripe', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => {}),
}));
jest.mock('../../src/libs/logger');

describe('stripe-customer.service', () => {
  const ctCartService = paymentSDK.ctCartService;
  const stripeCustomerService: StripeCustomerService = new StripeCustomerService(
    ctCartService,
    paymentSDK.ctPaymentService,
  );

  beforeEach(() => {
    jest.setTimeout(10000);
    jest.resetAllMocks();
    // These tests call the service with no request context; the cart-id getter rejects a session without a
    // cart (401, ADR-028), so the session cart is supplied here. getCart is mocked per test.
    jest.spyOn(Context, 'getCartIdFromContext').mockReturnValue('session-cart-id');
    Stripe.prototype.customers = {
      create: jest.fn(),
      retrieve: jest.fn(),
      search: jest.fn(),
    } as unknown as Stripe.CustomersResource;
    Stripe.prototype.ephemeralKeys = {
      create: jest.fn(),
    } as unknown as Stripe.EphemeralKeysResource;
    Stripe.prototype.customerSessions = {
      create: jest.fn(),
    } as unknown as Stripe.CustomerSessionsResource;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('method getCustomerSession', () => {
    test('should return the customer session', async () => {
      const getCartMock = jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockReturnValue(Promise.resolve(mockGetCartResult()));
      const getCtCustomerMock = jest
        .spyOn(StripeCustomerService.prototype, 'getCtCustomer')
        .mockResolvedValue(mockCtCustomerData);
      const retrieveOrCreateStripeCustomerIdMock = jest
        .spyOn(StripeCustomerService.prototype, 'retrieveOrCreateStripeCustomerId')
        .mockResolvedValue(mockStripeCustomerId);
      const createEphemeralKeyMock = jest
        .spyOn(StripeCustomerService.prototype, 'createEphemeralKey')
        .mockResolvedValue(mockEphemeralKeySecret);
      const createSessionMock = jest
        .spyOn(StripeCustomerService.prototype, 'createSession')
        .mockResolvedValue(mockCreateSessionResult);

      const result = await stripeCustomerService.getCustomerSession();

      expect(result).toStrictEqual({
        stripeCustomerId: mockStripeCustomerId,
        ephemeralKey: mockEphemeralKeySecret,
        sessionId: mockCreateSessionResult.client_secret,
      });
      expect(result).toBeDefined();
      expect(getCartMock).toHaveBeenCalled();
      expect(getCtCustomerMock).toHaveBeenCalled();
      expect(retrieveOrCreateStripeCustomerIdMock).toHaveBeenCalled();
      expect(createEphemeralKeyMock).toHaveBeenCalled();
      expect(createSessionMock).toHaveBeenCalled();
    });

    test('should return and skip customer creation', async () => {
      const getCartMock = jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockReturnValue(Promise.resolve(mockGetCartWithoutCustomerIdResult()));

      await stripeCustomerService.getCustomerSession();

      expect(Logger.log.warn).toHaveBeenCalled();
      expect(getCartMock).toHaveBeenCalled();
    });

    test('should fail to find customer and return', async () => {
      const getCartMock = jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(mockGetCartResult());
      const getCtCustomerMock = jest
        .spyOn(StripeCustomerService.prototype, 'getCtCustomer')
        .mockResolvedValue(undefined);

      await stripeCustomerService.getCustomerSession();

      expect(Logger.log.info).toHaveBeenCalled();
      expect(getCartMock).toHaveBeenCalled();
      expect(getCtCustomerMock).toHaveBeenCalled();
    });

    test('should fail to get stripe customer id', async () => {
      const getCartMock = jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockReturnValue(Promise.resolve(mockGetCartResult()));
      const getCtCustomerMock = jest
        .spyOn(StripeCustomerService.prototype, 'getCtCustomer')
        .mockResolvedValue(mockCtCustomerData);
      const retrieveOrCreateStripeCustomerIdMock = jest
        .spyOn(StripeCustomerService.prototype, 'retrieveOrCreateStripeCustomerId')
        .mockResolvedValue(undefined);

      try {
        await stripeCustomerService.getCustomerSession();
      } catch (e) {
        expect(e).toStrictEqual('Failed to get stripe customer id.');
      }

      expect(getCartMock).toHaveBeenCalled();
      expect(getCtCustomerMock).toHaveBeenCalled();
      expect(retrieveOrCreateStripeCustomerIdMock).toHaveBeenCalled();
    });

    test('should fail to create ephemeral key', async () => {
      const getCartMock = jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockReturnValue(Promise.resolve(mockGetCartResult()));
      const getCtCustomerMock = jest
        .spyOn(StripeCustomerService.prototype, 'getCtCustomer')
        .mockResolvedValue(mockCtCustomerData);
      const getStripeCustomerIdMock = jest
        .spyOn(StripeCustomerService.prototype, 'retrieveOrCreateStripeCustomerId')
        .mockResolvedValue(mockStripeCustomerId);
      const createEphemeralKeyMock = jest
        .spyOn(StripeCustomerService.prototype, 'createEphemeralKey')
        .mockResolvedValue(undefined);

      try {
        await stripeCustomerService.getCustomerSession();
      } catch (e) {
        expect(e).toStrictEqual('Failed to create ephemeral key.');
      }

      expect(getCartMock).toHaveBeenCalled();
      expect(getCtCustomerMock).toHaveBeenCalled();
      expect(getStripeCustomerIdMock).toHaveBeenCalled();
      expect(createEphemeralKeyMock).toHaveBeenCalled();
    });

    test('should fail to create session', async () => {
      const getCartMock = jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockReturnValue(Promise.resolve(mockGetCartResult()));
      const getCustomerMock = jest
        .spyOn(StripeCustomerService.prototype, 'getCtCustomer')
        .mockResolvedValue(mockCtCustomerData);
      const getStripeCustomerIdMock = jest
        .spyOn(StripeCustomerService.prototype, 'retrieveOrCreateStripeCustomerId')
        .mockResolvedValue(mockStripeCustomerId);
      const createEphemeralKeyMock = jest
        .spyOn(StripeCustomerService.prototype, 'createEphemeralKey')
        .mockResolvedValue(mockEphemeralKeySecret);
      const createSessionMock = jest
        .spyOn(StripeCustomerService.prototype, 'createSession')
        .mockResolvedValue(undefined);

      try {
        await stripeCustomerService.getCustomerSession();
      } catch (e) {
        expect(e).toStrictEqual('Failed to create session.');
      }

      expect(getCartMock).toHaveBeenCalled();
      expect(getCustomerMock).toHaveBeenCalled();
      expect(getStripeCustomerIdMock).toHaveBeenCalled();
      expect(createEphemeralKeyMock).toHaveBeenCalled();
      expect(createSessionMock).toHaveBeenCalled();
    });
  });

  describe('method retrieveOrCreateStripeCustomerId', () => {
    test('should have passed a valid stripe customer id', async () => {
      const cart = mockGetCartResult();
      const validateStripeCustomerIdMock = jest
        .spyOn(StripeCustomerService.prototype, 'validateStripeCustomerId')
        .mockResolvedValue(true);
      const result = await stripeCustomerService.retrieveOrCreateStripeCustomerId(
        cart,
        mockCtCustomerData,
        mockStripeCustomerId,
      );

      expect(result).toStrictEqual(mockStripeCustomerId);
      expect(result).toBeDefined();
      expect(validateStripeCustomerIdMock).toHaveBeenCalled();
    });

    test('should have a valid stripe customer id in custom field', async () => {
      const cart = mockGetCartResult();
      const validateStripeCustomerIdMock = jest
        .spyOn(StripeCustomerService.prototype, 'validateStripeCustomerId')
        .mockResolvedValue(true);

      const result = await stripeCustomerService.retrieveOrCreateStripeCustomerId(cart, mockCtCustomerData);

      expect(result).toStrictEqual(mockStripeCustomerId);
      expect(result).toBeDefined();
      expect(validateStripeCustomerIdMock).toHaveBeenCalled();
    });

    test('should save stripe customer id successfully', async () => {
      const cart = mockGetCartResult();
      const validateStripeCustomerIdMock = jest
        .spyOn(StripeCustomerService.prototype, 'validateStripeCustomerId')
        .mockResolvedValue(true);

      const result = await stripeCustomerService.retrieveOrCreateStripeCustomerId(cart, mockCtCustomerData);

      expect(result).toStrictEqual(mockStripeCustomerId);
      expect(result).toBeDefined();
      expect(validateStripeCustomerIdMock).toHaveBeenCalled();
    });

    test('should find the Stripe customer and update the ctCustomer', async () => {
      const cart = mockGetCartResult();
      const validateStripeCustomerIdMock = jest
        .spyOn(StripeCustomerService.prototype, 'validateStripeCustomerId')
        .mockResolvedValue(false);
      const findCustomerMock = jest
        .spyOn(StripeCustomerService.prototype, 'findStripeCustomer')
        .mockResolvedValue(mockCustomerData);
      const saveCustomerMock = jest.spyOn(StripeCustomerService.prototype, 'saveStripeCustomerId').mockResolvedValue();

      const result = await stripeCustomerService.retrieveOrCreateStripeCustomerId(cart, mockCtCustomerData);

      expect(result).toStrictEqual(mockStripeCustomerId);
      expect(result).toBeDefined();
      expect(validateStripeCustomerIdMock).toHaveBeenCalled();
      expect(findCustomerMock).toHaveBeenCalled();
      expect(saveCustomerMock).toHaveBeenCalled();
    });

    test('should create customer successfully', async () => {
      const cart = mockGetCartResult();
      const validateStripeCustomerIdMock = jest
        .spyOn(StripeCustomerService.prototype, 'validateStripeCustomerId')
        .mockResolvedValue(false);
      const findCustomerMock = jest
        .spyOn(StripeCustomerService.prototype, 'findStripeCustomer')
        .mockResolvedValue(undefined);
      const createStripeCustomerMock = jest
        .spyOn(StripeCustomerService.prototype, 'createStripeCustomer')
        .mockResolvedValue(mockCustomerData);
      const saveCustomerMock = jest.spyOn(StripeCustomerService.prototype, 'saveStripeCustomerId').mockResolvedValue();

      const result = await stripeCustomerService.retrieveOrCreateStripeCustomerId(cart, mockCtCustomerData);

      expect(result).toStrictEqual(mockStripeCustomerId);
      expect(result).toBeDefined();
      expect(validateStripeCustomerIdMock).toHaveBeenCalled();
      expect(findCustomerMock).toHaveBeenCalled();
      expect(createStripeCustomerMock).toHaveBeenCalled();
      expect(saveCustomerMock).toHaveBeenCalled();
    });

    test('should fail when creating customer', async () => {
      const cart = mockGetCartResult();
      const validateStripeCustomerIdMock = jest
        .spyOn(StripeCustomerService.prototype, 'validateStripeCustomerId')
        .mockResolvedValue(false);
      const findCustomerMock = jest
        .spyOn(StripeCustomerService.prototype, 'findStripeCustomer')
        .mockResolvedValue(undefined);
      const createStripeCustomerMock = jest
        .spyOn(StripeCustomerService.prototype, 'createStripeCustomer')
        .mockResolvedValue(undefined);

      try {
        await stripeCustomerService.retrieveOrCreateStripeCustomerId(cart, mockCtCustomerData);
      } catch (e) {
        expect(e).toStrictEqual('Failed to create stripe customer.');
      }

      expect(validateStripeCustomerIdMock).toHaveBeenCalled();
      expect(findCustomerMock).toHaveBeenCalled();
      expect(createStripeCustomerMock).toHaveBeenCalled();
    });
  });

  describe('method validateStripeCustomerId', () => {
    test('should validate stripe customer successfully', async () => {
      const mockRetrieveCustomer = jest
        .spyOn(Stripe.prototype.customers, 'retrieve')
        .mockResolvedValue(mockCustomerData);

      const result = await stripeCustomerService.validateStripeCustomerId(mockStripeCustomerId, mockCtCustomerId);

      expect(result).toStrictEqual(true);
      expect(result).toBeDefined();
      expect(mockRetrieveCustomer).toHaveBeenCalled();
    });

    test('should not find stripe customer, it does not exists', async () => {
      const mockRetrieveCustomer = jest
        .spyOn(Stripe.prototype.customers, 'retrieve')
        .mockReturnValue(Promise.reject(new Error('No such customer')));

      try {
        await stripeCustomerService.validateStripeCustomerId(mockStripeCustomerId, 'failedCustomerId');
      } catch (e) {
        expect(e).toStrictEqual(false);
      }
      expect(mockRetrieveCustomer).toHaveBeenCalled();
    });

    test('should fail when retrieving customer', async () => {
      const mockRetrieveCustomer = jest
        .spyOn(Stripe.prototype.customers, 'retrieve')
        .mockReturnValue(Promise.reject(new Error('Something failed')));

      try {
        await stripeCustomerService.validateStripeCustomerId(mockStripeCustomerId, 'failedCustomerId');
      } catch (e) {
        expect(e).toBeDefined();
      }
      expect(mockRetrieveCustomer).toHaveBeenCalled();
    });
  });

  describe('method findStripeCustomer', () => {
    test('should find stripe customer', async () => {
      const mockRetrieveCustomer = jest
        .spyOn(Stripe.prototype.customers, 'search')
        .mockReturnValue(Promise.resolve(mockSearchCustomerResponse) as Stripe.ApiSearchResultPromise<Stripe.Customer>);

      const result = await stripeCustomerService.findStripeCustomer(mockCtCustomerId);

      expect(result).toStrictEqual(mockCustomerData);
      expect(result).toBeDefined();
      expect(mockRetrieveCustomer).toHaveBeenCalled();
    });

    test('should fail to find stripe customer', async () => {
      const mockRetrieveCustomer = jest
        .spyOn(Stripe.prototype.customers, 'search')
        .mockReturnValue(Promise.reject() as Stripe.ApiSearchResultPromise<Stripe.Customer>);

      const result = await stripeCustomerService.findStripeCustomer(mockCtCustomerId);

      expect(result).toStrictEqual(undefined);
      expect(result).toBeUndefined();
      expect(mockRetrieveCustomer).toHaveBeenCalled();
    });

    test('should return undefined due to incorrect ctCustomerId', async () => {
      const result = await stripeCustomerService.findStripeCustomer('wrongId');
      expect(Logger.log.warn).toHaveBeenCalled();
      expect(result).toBeUndefined();
    });
  });

  describe('method createStripeCustomer', () => {
    test('should create stripe customer with Cart info', async () => {
      const mockCreateCustomer = jest
        .spyOn(Stripe.prototype.customers, 'create')
        .mockReturnValue(Promise.resolve(mockCustomerData));

      const result = await stripeCustomerService.createStripeCustomer(mockGetCartResult(), mockCtCustomerData);

      expect(result).toStrictEqual(mockCustomerData);
      expect(result).toBeDefined();
      expect(mockCreateCustomer).toHaveBeenCalled();
    });

    test('should create stripe customer with shipping address email and without metadata', async () => {
      const cart = mockGetCartResult();
      const mockCart: Cart = {
        ...cart,
        customerId: undefined,
        customerEmail: undefined,
      };
      const mockCtCustomer: Customer = {
        ...mockCtCustomerData,
        firstName: '',
        lastName: '',
        email: '',
      };
      const mockCreateCustomer = jest
        .spyOn(Stripe.prototype.customers, 'create')
        .mockReturnValue(Promise.resolve(mockCustomerData));

      const result = await stripeCustomerService.createStripeCustomer(mockCart, mockCtCustomer);

      expect(result).toStrictEqual(mockCustomerData);
      expect(result).toBeDefined();
      expect(mockCreateCustomer).toHaveBeenCalled();
    });

    test('keys the creation on the commercetools customer and a digest of the request', async () => {
      const mockCreateCustomer = jest
        .spyOn(Stripe.prototype.customers, 'create')
        .mockReturnValue(Promise.resolve(mockCustomerData));
      const cart = mockGetCartResult();

      await stripeCustomerService.createStripeCustomer(cart, mockCtCustomerData);
      await stripeCustomerService.createStripeCustomer(cart, mockCtCustomerData);
      await stripeCustomerService.createStripeCustomer(cart, { ...mockCtCustomerData, firstName: 'Other' });

      const keyOf = (call: number) =>
        (mockCreateCustomer.mock.calls[call][1] as { idempotencyKey: string }).idempotencyKey;
      expect(keyOf(0)).toMatch(new RegExp(`^customer-${mockCtCustomerData.id}-[0-9a-f]{32}$`));
      expect(keyOf(1)).toBe(keyOf(0));
      expect(keyOf(2)).not.toBe(keyOf(0));
    });
  });

  describe('method saveStripeCustomerId', () => {
    test('should save stripe customer id successfully', async () => {
      const getCustomFieldUpdateActionsMock = jest
        .spyOn(CustomTypeHelper, 'getCustomFieldUpdateActions')
        .mockResolvedValue(mock_SetCustomTypeActions);
      const updateCustomerByIdMock = jest
        .spyOn(CustomerClient, 'updateCustomerById')
        .mockResolvedValue(mockCtCustomerData);

      await stripeCustomerService.saveStripeCustomerId('mockStripeCustomerId', mockCtCustomerData);
      expect(getCustomFieldUpdateActionsMock).toHaveBeenCalled();
      expect(updateCustomerByIdMock).toHaveBeenCalled();
      expect(Logger.log.info).toHaveBeenCalled();
    });
  });

  describe('method createSession', () => {
    test('should create stripe customer', async () => {
      const mockCreateCustomer = jest
        .spyOn(Stripe.prototype.customerSessions, 'create')
        .mockReturnValue(Promise.resolve(mockCreateSessionResult));

      const result = await stripeCustomerService.createSession(mockStripeCustomerId);

      expect(result).toStrictEqual(mockCreateSessionResult);
      expect(result).toBeDefined();
      expect(mockCreateCustomer).toHaveBeenCalled();
    });
  });

  describe('method createEphemeralKey', () => {
    test('should create ehpemeral key', async () => {
      const mockCreateEphemeralKey = jest
        .spyOn(Stripe.prototype.ephemeralKeys, 'create')
        .mockReturnValue(Promise.resolve(mockEphemeralKeyResult));

      const result = await stripeCustomerService.createEphemeralKey(mockStripeCustomerId);

      expect(result).toStrictEqual(mockEphemeralKeySecret);
      expect(result).toBeDefined();
      expect(mockCreateEphemeralKey).toHaveBeenCalled();
    });
  });

  describe('method getCtCustomer', () => {
    test('should return ct customer successfully', async () => {
      const getCtCustomerMock = jest.spyOn(CustomerClient, 'getCustomerById').mockResolvedValue(mockCtCustomerData);
      const result = await stripeCustomerService.getCtCustomer(mockCtCustomerId);

      expect(getCtCustomerMock).toHaveBeenCalled();
      expect(result).toEqual(mockCtCustomerData);
    });

    test('should fail to find customer', async () => {
      const getCtCustomerMock = jest.spyOn(CustomerClient, 'getCustomerById').mockReturnValue(Promise.reject());
      const result = await stripeCustomerService.getCtCustomer(mockCtCustomerId);

      expect(getCtCustomerMock).toHaveBeenCalled();
      expect(Logger.log.warn).toHaveBeenCalled();
      expect(result).toBeUndefined();
    });
  });

  describe('method getStripeAddress', () => {
    test('should return stripe address successfully', async () => {
      const result = await stripeCustomerService.getStripeCustomerAddress(
        mockGetCartResult().shippingAddress,
        mockCtCustomerData.addresses[0],
      );
      expect(result).toStrictEqual(mockCustomerData.shipping);
    });

    test('should return stripe address successfully with mobile', async () => {
      const cart = mockGetCartResult();
      const mockCartData: Cart = {
        ...cart,
        shippingAddress: {
          ...cart.shippingAddress,
          phone: undefined,
          mobile: '+312345678',
          country: 'US',
        },
      };
      const result = await stripeCustomerService.getStripeCustomerAddress(
        mockCartData.shippingAddress,
        mockCtCustomerData.addresses[0],
      );
      expect(result).toStrictEqual(mockCustomerData.shipping);
    });

    test('should return undefined', async () => {
      const result = await stripeCustomerService.getStripeCustomerAddress(undefined, undefined);
      expect(result).toBeUndefined();
    });
  });

  describe('method getBillingAddress', () => {
    test('should return billing address successfully', async () => {
      const result = await stripeCustomerService.getBillingAddress(mockGetCartResult());
      expect(result).toBeDefined();
    });

    test('should return empty string values', async () => {
      const cart = mockGetCartResult();
      const mockCart = {
        ...cart,
        shippingAddress: {
          ...cart.shippingAddress,
          city: undefined,
        },
      };
      const result = await stripeCustomerService.getBillingAddress(mockCart as Cart);
      expect(result).toBeDefined();
    });

    test('should return undefined', async () => {
      const mockCart: Cart = { ...mockGetCartResult(), shippingAddress: undefined, billingAddress: undefined };
      const result = await stripeCustomerService.getBillingAddress(mockCart);
      expect(result).toBeUndefined();
    });
  });

  // SB3-208: the customer of a new purchase lives in the account the cart's store routes to.
  describe('multi-account mode', () => {
    const MAP_FIELD = 'stripeConnector_stripeCustomerIdsByAccount';
    let setClient: FakeStripeClient;
    let loadConfiguration: jest.SpiedFunction<typeof ConfigurationStore.loadConfiguration>;

    const switchTo = (multiAccountEnabled: boolean) =>
      jest.spyOn(Config, 'getConfig').mockReturnValue({
        multiAccountEnabled,
        stripeSavedPaymentMethodConfig: { payment_method_save: 'enabled' },
        stripeApiVersion: '2025-01-01',
        clientId: CONNECTOR_CLIENT_ID,
      } as unknown as ReturnType<typeof Config.getConfig>);

    const customerWith = (fields: Record<string, unknown>, version = 1): Customer => ({
      ...mockCtCustomerData,
      version,
      custom: { type: { typeId: 'type', id: 'mock-type-id' }, fields },
    });

    const conflict = () => Object.assign(new Error('version conflict'), { statusCode: 409 });

    beforeEach(() => {
      switchTo(true);
      loadConfiguration = jest.spyOn(ConfigurationStore, 'loadConfiguration').mockResolvedValue(snapshotOf());
      setClient = fakeStripeClient();
      jest.spyOn(StripeClient, 'stripeClientForSet').mockReturnValue(setClient as unknown as Stripe);
    });

    /** A cart of this store with no Payment: a new purchase. */
    const newCartOf = (storeKey: string) => withPayments(mockGetCartWithStoreKey(storeKey));

    describe('resolveCartTarget', () => {
      test("a store routed to a connected account: that account's target", async () => {
        await expect(stripeCustomerService.resolveCartTarget(newCartOf('store-de'))).resolves.toEqual(CONNECTED_TARGET);
      });

      test('a refused store is refused before any Stripe call, logged with the store key, cart and reason', async () => {
        const cart = newCartOf('store-x');

        await expect(stripeCustomerService.resolveCartTarget(cart)).rejects.toBeInstanceOf(ErrorInvalidOperation);

        expect(Logger.log.error).toHaveBeenCalledWith(expect.stringContaining('[STRIPE_STORE_REFUSED]'), {
          ctCartId: cart.id,
          storeKey: 'store-x',
          reason: 'account-not-in-set',
        });
      });

      test('an unmapped store is refused unless routing sends unmapped stores to the default account', async () => {
        const cart = newCartOf('store-unmapped');
        await expect(stripeCustomerService.resolveCartTarget(cart)).rejects.toBeInstanceOf(ErrorInvalidOperation);

        loadConfiguration.mockResolvedValue(snapshotOf({ defaultAccountForUnmappedStores: true }));
        await expect(stripeCustomerService.resolveCartTarget(cart)).resolves.toEqual({});
      });

      test('with the switch off, the default target and nothing is read', async () => {
        switchTo(false);
        await expect(stripeCustomerService.resolveCartTarget(mockGetCartWithStoreKey('store-x'))).resolves.toEqual({});
        expect(loadConfiguration).not.toHaveBeenCalled();
      });
    });

    describe('getCustomerSession', () => {
      test("the customer, the ephemeral key and the session are on the store's account", async () => {
        const cart = newCartOf('store-de');
        jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(cart);
        jest.spyOn(StripeCustomerService.prototype, 'getCtCustomer').mockResolvedValue(mockCtCustomerData);
        const findOrCreate = jest
          .spyOn(StripeCustomerService.prototype, 'retrieveOrCreateStripeCustomerId')
          .mockResolvedValue('cus_1Connected');
        setClient.ephemeralKeys.create.mockResolvedValue(mockEphemeralKeyResult as never);
        setClient.customerSessions.create.mockResolvedValue(mockCreateSessionResult as never);

        const result = await stripeCustomerService.getCustomerSession();

        expect(result).toEqual({
          stripeCustomerId: 'cus_1Connected',
          ephemeralKey: mockEphemeralKeySecret,
          sessionId: mockCreateSessionResult.client_secret,
        });
        expect(findOrCreate).toHaveBeenCalledWith(cart, mockCtCustomerData, undefined, CONNECTED_TARGET);
        expect(setClient.ephemeralKeys.create).toHaveBeenCalledWith(
          { customer: 'cus_1Connected' },
          { apiVersion: '2025-01-01', stripeAccount: 'acct_1Connected' },
        );
        expect(setClient.customerSessions.create).toHaveBeenCalledWith(
          expect.objectContaining({ customer: 'cus_1Connected' }),
          {
            stripeAccount: 'acct_1Connected',
          },
        );
        expect(Stripe.prototype.customerSessions.create).not.toHaveBeenCalled();
      });

      test('a refused store: our refusal passes through unchanged and nothing is created anywhere', async () => {
        jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(newCartOf('store-x'));
        jest.spyOn(StripeCustomerService.prototype, 'getCtCustomer').mockResolvedValue(mockCtCustomerData);
        const findOrCreate = jest.spyOn(StripeCustomerService.prototype, 'retrieveOrCreateStripeCustomerId');

        await expect(stripeCustomerService.getCustomerSession()).rejects.toBeInstanceOf(ErrorInvalidOperation);

        expect(findOrCreate).not.toHaveBeenCalled();
        expect(setClient.customerSessions.create).not.toHaveBeenCalled();
        expect(Stripe.prototype.customerSessions.create).not.toHaveBeenCalled();
        expect(Logger.log.error).not.toHaveBeenCalledWith(
          expect.stringContaining('Unexpected error calling Stripe API'),
          expect.anything(),
        );
      });
    });

    // A cart that already has a Payment this connector created for it stays on the account recorded on its Payments
    // (ADR-029, Reassigning a store), whatever its store's routing says now.
    describe('resolveCartTarget — a cart that already has a payment', () => {
      let getPayment: jest.SpiedFunction<typeof DefaultPaymentService.prototype.getPayment>;
      const payments: Record<string, unknown> = {};

      beforeEach(() => {
        // store-de now routes to acct_1Other; it routed to acct_1Connected when the cart's first attempt was made.
        loadConfiguration.mockResolvedValue(snapshotOf({ stores: REASSIGNED_STORES }));
        for (const key of Object.keys(payments)) delete payments[key];
        getPayment = jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockImplementation(async ({ id }) => {
          const payment = payments[id];
          if (payment instanceof Error) throw payment;
          return payment as never;
        });
      });

      const cartOf = (storeKey: string, ids: string[]) => withPayments(mockGetCartWithStoreKey(storeKey), ids);
      const refusedLines = () =>
        (Logger.log.error as jest.Mock).mock.calls.filter(([m]) => String(m).includes('[STRIPE_CART_ACCOUNT_REFUSED]'));

      test("a Payment recording a configured account: that account, not the store's current routing", async () => {
        payments['p1'] = ownPayment('p1', 'acct_1Connected');

        await expect(stripeCustomerService.resolveCartTarget(cartOf('store-de', ['p1']))).resolves.toEqual(
          CONNECTED_TARGET,
        );
        expect(getPayment).toHaveBeenCalledWith({ id: 'p1' });
      });

      test('a new cart of the same store follows its current routing', async () => {
        await expect(stripeCustomerService.resolveCartTarget(cartOf('store-de', []))).resolves.toEqual(
          OTHER_CONNECTED_TARGET,
        );
        expect(getPayment).not.toHaveBeenCalled();
      });

      test('a Payment with no recorded account: the default account, though the store routes to a connected one', async () => {
        payments['p1'] = ownPayment('p1');

        await expect(stripeCustomerService.resolveCartTarget(cartOf('store-de', ['p1']))).resolves.toEqual({});
      });

      test.each([
        ['an account that is no longer configured', 'acct_1Gone', 'account-not-configured'],
        ['a value that is not an account', 'not-an-account', 'invalid-recorded-account'],
      ])("%s: refused, never sent to the store's account", async (_, recorded, reason) => {
        payments['p1'] = ownPayment('p1', recorded);
        const cart = cartOf('store-de', ['p1']);

        await expect(stripeCustomerService.resolveCartTarget(cart)).rejects.toBeInstanceOf(ErrorInvalidOperation);

        expect(refusedLines()).toEqual([[expect.any(String), { ctCartId: cart.id, storeKey: 'store-de', reason }]]);
        expect(Logger.log.error).not.toHaveBeenCalledWith(
          expect.stringContaining('[STRIPE_STORE_REFUSED]'),
          expect.anything(),
        );
      });

      test('two Payments recording different accounts: refused', async () => {
        payments['p1'] = ownPayment('p1', 'acct_1Connected');
        payments['p2'] = ownPayment('p2', 'acct_1Other');
        const cart = cartOf('store-de', ['p1', 'p2']);

        await expect(stripeCustomerService.resolveCartTarget(cart)).rejects.toBeInstanceOf(ErrorInvalidOperation);

        expect(refusedLines()).toEqual([
          [expect.any(String), { ctCartId: cart.id, storeKey: 'store-de', reason: 'cart-payments-disagree' }],
        ]);
      });

      test('two Payments recording the same account: that account', async () => {
        payments['p1'] = ownPayment('p1', 'acct_1Connected');
        payments['p2'] = ownPayment('p2', 'acct_1Connected');

        await expect(stripeCustomerService.resolveCartTarget(cartOf('store-de', ['p1', 'p2']))).resolves.toEqual(
          CONNECTED_TARGET,
        );
      });

      test("a Payment that cannot be read: the read error, one line with ids only, never the store's account", async () => {
        const readError = Object.assign(new Error('Service Unavailable'), { statusCode: 503 });
        payments['p1'] = readError;
        const cart = cartOf('store-de', ['p1']);

        await expect(stripeCustomerService.resolveCartTarget(cart)).rejects.toBe(readError);

        const lines = (Logger.log.error as jest.Mock).mock.calls.filter(([m]) =>
          String(m).includes('[STRIPE_CART_PAYMENT_UNREADABLE]'),
        );
        expect(lines).toEqual([
          [expect.any(String), { ctCartId: cart.id, ctPaymentId: 'p1', error: expect.any(Object) }],
        ]);
        expect(loadConfiguration).not.toHaveBeenCalled();
      });

      test.each([
        ['a refused store', 'store-x', {}],
        ['an unmapped store', 'store-unmapped', {}],
        ['refuseAll', 'store-de', { refuseAll: 'configuration-invalid' }],
      ])('%s does not refuse a cart with a Payment on a configured account', async (_, storeKey, extra) => {
        loadConfiguration.mockResolvedValue({ ...snapshotOf({ stores: REASSIGNED_STORES }), ...extra });
        payments['p1'] = ownPayment('p1', 'acct_1Connected');

        await expect(stripeCustomerService.resolveCartTarget(cartOf(storeKey, ['p1']))).resolves.toEqual(
          CONNECTED_TARGET,
        );
        expect(Logger.log.error).not.toHaveBeenCalledWith(
          expect.stringContaining('[STRIPE_STORE_REFUSED]'),
          expect.anything(),
        );
      });

      test("a cart whose only Payment is another connector's (a gift card) follows its store's routing", async () => {
        payments['gift'] = foreignPayment('gift');

        await expect(stripeCustomerService.resolveCartTarget(cartOf('store-de', ['gift']))).resolves.toEqual(
          OTHER_CONNECTED_TARGET,
        );
      });

      test("a gift card and this connector's Payment on a connected account: the connector's Payment decides", async () => {
        payments['gift'] = foreignPayment('gift');
        payments['p1'] = ownPayment('p1', 'acct_1Connected');

        await expect(stripeCustomerService.resolveCartTarget(cartOf('store-de', ['gift', 'p1']))).resolves.toEqual(
          CONNECTED_TARGET,
        );
      });

      // paymentInterface can be written by any client; only a Payment commercetools records as created by the
      // connector's own API client counts, so a shopper cannot choose the account of their cart.
      describe('a Payment the connector did not create does not count', () => {
        const STOREFRONT = { clientId: 'storefront-client' };

        test.each([
          ['made by a shopper, no account recorded', shopperPayment('s1', undefined, STOREFRONT)],
          ['made by a shopper, naming another configured account', shopperPayment('s1', 'acct_1Connected', STOREFRONT)],
          ['with no creator recorded', shopperPayment('s1', 'acct_1Connected')],
          ['with a creator but no client id', shopperPayment('s1', 'acct_1Connected', { anonymousId: 'anon-1' })],
        ])("%s: the cart follows its store's routing", async (_, payment) => {
          payments['s1'] = payment;

          await expect(stripeCustomerService.resolveCartTarget(cartOf('store-de', ['s1']))).resolves.toEqual(
            OTHER_CONNECTED_TARGET,
          );
          expect(refusedLines()).toEqual([]);
        });

        test("a shopper's Payment beside the connector's: the connector's Payment decides", async () => {
          payments['s1'] = shopperPayment('s1', 'acct_1Other', STOREFRONT);
          payments['p1'] = ownPayment('p1', 'acct_1Connected');

          await expect(stripeCustomerService.resolveCartTarget(cartOf('store-de', ['s1', 'p1']))).resolves.toEqual(
            CONNECTED_TARGET,
          );
        });

        test.each([
          ['a refused store', 'store-x', {}, 'account-not-in-set'],
          ['an unmapped store', 'store-unmapped', {}, 'unmapped-store'],
          ['refuseAll', 'store-de', { refuseAll: 'configuration-invalid' }, 'configuration-invalid'],
        ])("%s: a shopper's Payment does not get past the refusal", async (_, storeKey, extra, reason) => {
          loadConfiguration.mockResolvedValue({ ...snapshotOf({ stores: REASSIGNED_STORES }), ...extra });
          payments['s1'] = shopperPayment('s1', 'acct_1Connected', STOREFRONT);
          const cart = cartOf(storeKey, ['s1']);

          await expect(stripeCustomerService.resolveCartTarget(cart)).rejects.toBeInstanceOf(ErrorInvalidOperation);

          expect(Logger.log.error).toHaveBeenCalledWith(expect.stringContaining('[STRIPE_STORE_REFUSED]'), {
            ctCartId: cart.id,
            storeKey,
            reason,
          });
        });
      });

      // A Payment counts only on the cart the connector created it for: a shopper can move an uncharged Payment from
      // one of their carts to another, which would carry the first cart's account to a cart of another store.
      describe('a Payment counts only on the cart it was created for', () => {
        const CART_A = 'cart-a';
        const CART_B = 'cart-b';
        const cartWithId = (storeKey: string, ids: string[], cartId: string) =>
          withPayments(mockGetCartWithStoreKey(storeKey), ids, cartId);

        test("on cart A, the Payment counts: cart A stays on its recorded account after its store's reassignment", async () => {
          payments['p1'] = ownPayment('p1', 'acct_1Connected', CART_A);

          await expect(
            stripeCustomerService.resolveCartTarget(cartWithId('store-de', ['p1'], CART_A)),
          ).resolves.toEqual(CONNECTED_TARGET);
        });

        test("moved to cart B of another store: ignored, cart B follows its own store's routing", async () => {
          payments['p1'] = ownPayment('p1', 'acct_1Connected', CART_A);

          await expect(
            stripeCustomerService.resolveCartTarget(cartWithId('store-mx', ['p1'], CART_B)),
          ).resolves.toEqual(OWN_TARGET);
          expect(refusedLines()).toEqual([]);
        });

        test.each([
          ['a refused store', 'store-x', {}, 'account-not-in-set'],
          ['refuseAll', 'store-mx', { refuseAll: 'configuration-invalid' }, 'configuration-invalid'],
        ])(
          'moved to a cart B of %s: ignored, so cart B is refused as its store is',
          async (_, storeKey, extra, reason) => {
            loadConfiguration.mockResolvedValue({ ...snapshotOf({ stores: REASSIGNED_STORES }), ...extra });
            payments['p1'] = ownPayment('p1', 'acct_1Connected', CART_A);
            const cart = cartWithId(storeKey, ['p1'], CART_B);

            await expect(stripeCustomerService.resolveCartTarget(cart)).rejects.toBeInstanceOf(ErrorInvalidOperation);

            expect(Logger.log.error).toHaveBeenCalledWith(expect.stringContaining('[STRIPE_STORE_REFUSED]'), {
              ctCartId: CART_B,
              storeKey,
              reason,
            });
            expect(refusedLines()).toEqual([]);
          },
        );

        test("a default-account Payment (no account field, the cart recorded) moved to a non-default store's cart: ignored", async () => {
          payments['p1'] = ownPayment('p1', undefined, CART_A);

          await expect(
            stripeCustomerService.resolveCartTarget(cartWithId('store-de', ['p1'], CART_B)),
          ).resolves.toEqual(OTHER_CONNECTED_TARGET);
        });

        test.each([
          ['from before the connector recorded anything on it (no account, no cart)', undefined],
          ['recording an account but no cart', 'acct_1Connected'],
        ])("a Payment %s: ignored, the cart follows its store's routing", async (_, account) => {
          payments['p1'] = ownPayment('p1', account, null);

          await expect(stripeCustomerService.resolveCartTarget(cartOf('store-de', ['p1']))).resolves.toEqual(
            OTHER_CONNECTED_TARGET,
          );
          expect(refusedLines()).toEqual([]);
        });

        test('a moved Payment beside the cart own Payment on another account: ignored, never a disagreement', async () => {
          payments['moved'] = ownPayment('moved', 'acct_1Other', CART_A);
          payments['p1'] = ownPayment('p1', 'acct_1Connected', CART_B);

          await expect(
            stripeCustomerService.resolveCartTarget(cartWithId('store-de', ['moved', 'p1'], CART_B)),
          ).resolves.toEqual(CONNECTED_TARGET);
          expect(refusedLines()).toEqual([]);
        });
      });

      test('with the switch off: the default target; no Payment and no configuration is read', async () => {
        switchTo(false);
        payments['p1'] = ownPayment('p1', 'acct_1Connected');

        await expect(stripeCustomerService.resolveCartTarget(cartOf('store-de', ['p1']))).resolves.toEqual({});
        expect(getPayment).not.toHaveBeenCalled();
        expect(loadConfiguration).not.toHaveBeenCalled();
      });

      test("getCustomerSession: a retried cart's customer, ephemeral key and session stay on its first account", async () => {
        payments['p1'] = ownPayment('p1', 'acct_1Connected');
        const cart = cartOf('store-de', ['p1']);
        jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(cart);
        jest.spyOn(StripeCustomerService.prototype, 'getCtCustomer').mockResolvedValue(mockCtCustomerData);
        const findOrCreate = jest
          .spyOn(StripeCustomerService.prototype, 'retrieveOrCreateStripeCustomerId')
          .mockResolvedValue('cus_1Connected');
        setClient.ephemeralKeys.create.mockResolvedValue(mockEphemeralKeyResult as never);
        setClient.customerSessions.create.mockResolvedValue(mockCreateSessionResult as never);

        await stripeCustomerService.getCustomerSession();

        expect(findOrCreate).toHaveBeenCalledWith(cart, mockCtCustomerData, undefined, CONNECTED_TARGET);
        expect(setClient.ephemeralKeys.create).toHaveBeenCalledWith(
          { customer: 'cus_1Connected' },
          { apiVersion: '2025-01-01', stripeAccount: 'acct_1Connected' },
        );
        expect(setClient.customerSessions.create).toHaveBeenCalledWith(expect.anything(), {
          stripeAccount: 'acct_1Connected',
        });
        expect(JSON.stringify(setClient.customerSessions.create.mock.calls)).not.toContain('acct_1Other');
      });
    });

    describe('stripeCustomerIdForPurchase', () => {
      const stored = customerWith({ stripeConnector_stripeCustomerId: 'cus_Stored' });

      test('no customer: undefined, nothing called', async () => {
        const findOrCreate = jest.spyOn(StripeCustomerService.prototype, 'retrieveOrCreateStripeCustomerId');
        await expect(
          stripeCustomerService.stripeCustomerIdForPurchase(mockGetCartResult(), undefined, CONNECTED_TARGET),
        ).resolves.toBeUndefined();
        expect(findOrCreate).not.toHaveBeenCalled();
      });

      // SB3-250 (KI-082): with the switch off the stored id is a shopper-writable cache, so it is used only once Stripe
      // says it is this customer; otherwise the purchase is refused and nothing is searched, created or saved.
      describe('with the switch off: the stored id is used only when Stripe says it is this customer (SB3-250)', () => {
        const retrieve = () => Stripe.prototype.customers.retrieve as jest.Mock;
        let findOrCreate: jest.SpiedFunction<typeof StripeCustomerService.prototype.retrieveOrCreateStripeCustomerId>;
        let save: jest.SpiedFunction<typeof StripeCustomerService.prototype.saveStripeCustomerId>;

        beforeEach(() => {
          switchTo(false);
          findOrCreate = jest.spyOn(StripeCustomerService.prototype, 'retrieveOrCreateStripeCustomerId');
          save = jest.spyOn(StripeCustomerService.prototype, 'saveStripeCustomerId').mockResolvedValue();
        });

        const expectNothingElseTouched = () => {
          expect(findOrCreate).not.toHaveBeenCalled();
          expect(Stripe.prototype.customers.search).not.toHaveBeenCalled();
          expect(Stripe.prototype.customers.create).not.toHaveBeenCalled();
          expect(save).not.toHaveBeenCalled();
          expect(setClient.customers.retrieve).not.toHaveBeenCalled();
        };

        test("the owner's stored id: returned as today, after one check in the default account", async () => {
          retrieve().mockResolvedValue({ id: 'cus_Stored', metadata: { ct_customer_id: mockCtCustomerId } } as never);

          await expect(
            stripeCustomerService.stripeCustomerIdForPurchase(mockGetCartResult(), stored, {}),
          ).resolves.toBe('cus_Stored');

          expect(retrieve()).toHaveBeenCalledTimes(1);
          expect(retrieve()).toHaveBeenCalledWith('cus_Stored');
          expectNothingElseTouched();
        });

        test('no stored id: undefined as today, no Stripe call', async () => {
          await expect(
            stripeCustomerService.stripeCustomerIdForPurchase(mockGetCartResult(), customerWith({}), {}),
          ).resolves.toBeUndefined();

          expect(retrieve()).not.toHaveBeenCalled();
          expectNothingElseTouched();
        });

        test.each([
          [
            "another customer's id (the shopper wrote a victim's cus_)",
            { metadata: { ct_customer_id: 'victim-ct-id' } },
          ],
          ['a customer with no ct_customer_id', { metadata: {} }],
          ['a deleted customer', { deleted: true }],
        ])('%s: refused before any Stripe object is created', async (_, stripeCustomer) => {
          retrieve().mockResolvedValue({ id: 'cus_Stored', ...stripeCustomer } as never);

          await expect(
            stripeCustomerService.stripeCustomerIdForPurchase(mockGetCartResult(), stored, {}),
          ).rejects.toBeInstanceOf(ErrorInvalidOperation);

          expectNothingElseTouched();
          expect(
            (Logger.log.error as jest.Mock).mock.calls.some(([m]) => String(m).includes('[STRIPE_CUSTOMER_NOT_OWNED]')),
          ).toBe(true);
        });

        test('an id Stripe does not have: refused, logged as missing rather than not owned', async () => {
          // Stripe's real shape for a missing customer (stripe-node StripeInvalidRequestError).
          retrieve().mockRejectedValue(
            Object.assign(new Error("No such customer: 'cus_Stored'"), {
              type: 'StripeInvalidRequestError',
              statusCode: 404,
              code: 'resource_missing',
            }),
          );

          await expect(
            stripeCustomerService.stripeCustomerIdForPurchase(mockGetCartResult(), stored, {}),
          ).rejects.toBeInstanceOf(ErrorInvalidOperation);
          expectNothingElseTouched();
          const [message] = (Logger.log.error as jest.Mock).mock.calls.find(([m]) =>
            String(m).includes('[STRIPE_CUSTOMER_NOT_OWNED]'),
          ) as [string];
          expect(message).toContain('does not exist in Stripe');
        });

        test('a Stripe failure that is not an answer: the purchase fails with it, nothing created', async () => {
          const outage = Object.assign(new Error('socket hang up'), { type: 'StripeConnectionError' });
          retrieve().mockRejectedValue(outage);

          await expect(stripeCustomerService.stripeCustomerIdForPurchase(mockGetCartResult(), stored, {})).rejects.toBe(
            outage,
          );
          expectNothingElseTouched();
        });
      });

      test("with the switch on: find-or-create on the target's account", async () => {
        const cart = mockGetCartResult();
        const findOrCreate = jest
          .spyOn(StripeCustomerService.prototype, 'retrieveOrCreateStripeCustomerId')
          .mockResolvedValue('cus_1Connected');

        await expect(stripeCustomerService.stripeCustomerIdForPurchase(cart, stored, CONNECTED_TARGET)).resolves.toBe(
          'cus_1Connected',
        );
        expect(findOrCreate).toHaveBeenCalledWith(cart, stored, undefined, CONNECTED_TARGET);
      });
    });

    // A saved id is replaced only when Stripe says it no longer exists. The management API reads the saved id to find a
    // customer's older subscriptions, so a failure that is not an answer, or a customer that still exists, never
    // replaces it. One-time payments and subscriptions both get their customer here.
    describe('stripeCustomerIdForPurchase — a saved id is replaced only when Stripe no longer has it', () => {
      const MAP_ENTRY = JSON.stringify({ acct_1Connected: 'cus_1Saved' });
      const accounts: [string, StripeTarget, () => FakeStripeClient['customers'], Record<string, unknown>][] = [
        [
          'the default account',
          {},
          () => Stripe.prototype.customers as unknown as FakeStripeClient['customers'],
          { stripeConnector_stripeCustomerId: 'cus_1Saved' },
        ],
        ['a connected account', CONNECTED_TARGET, () => setClient.customers, { [MAP_FIELD]: MAP_ENTRY }],
      ];
      const missing = () => Object.assign(new Error('No such customer'), { code: 'resource_missing', statusCode: 404 });
      const notFound = () => Object.assign(new Error('Not found'), { statusCode: 404 });
      const serverError = () => Object.assign(new Error('Internal error'), { type: 'StripeAPIError', statusCode: 500 });
      const networkError = () => Object.assign(new Error('socket hang up'), { type: 'StripeConnectionError' });
      const tagged = (tag: string) =>
        (Logger.log.warn as jest.Mock).mock.calls.filter(([m]) => String(m).includes(tag));

      let save: jest.SpiedFunction<typeof StripeCustomerService.prototype.saveStripeCustomerId>;

      beforeEach(() => {
        save = jest.spyOn(StripeCustomerService.prototype, 'saveStripeCustomerId').mockResolvedValue();
      });

      const purchase = (target: StripeTarget, fields: Record<string, unknown>) =>
        stripeCustomerService.stripeCustomerIdForPurchase(mockGetCartResult(), customerWith(fields), target);

      test.each(accounts)(
        '%s: a saved id that is this customer is used, nothing searched or saved',
        async (_, target, customers, fields) => {
          customers().retrieve.mockResolvedValue({
            id: 'cus_1Saved',
            metadata: { ct_customer_id: mockCtCustomerId },
          } as never);

          await expect(purchase(target, fields)).resolves.toBe('cus_1Saved');

          expect(customers().search).not.toHaveBeenCalled();
          expect(save).not.toHaveBeenCalled();
        },
      );

      test.each(
        accounts.flatMap(([name, target, customers, fields]) => [
          [
            `${name}, resource_missing`,
            target,
            customers,
            fields,
            () => customers().retrieve.mockRejectedValue(missing()),
          ],
          [`${name}, a 404`, target, customers, fields, () => customers().retrieve.mockRejectedValue(notFound())],
          [
            `${name}, a deleted customer`,
            target,
            customers,
            fields,
            () => customers().retrieve.mockResolvedValue({ id: 'cus_1Saved', deleted: true } as never),
          ],
        ]) as [string, StripeTarget, () => FakeStripeClient['customers'], Record<string, unknown>, () => void][],
      )(
        '%s: the id is gone, so the customer found instead replaces it',
        async (_, target, customers, fields, arrange) => {
          arrange();
          customers().search.mockResolvedValue({ data: [{ id: 'cus_1Found' }] } as never);

          await expect(purchase(target, fields)).resolves.toBe('cus_1Found');

          expect(save).toHaveBeenCalledWith('cus_1Found', expect.anything(), target);
        },
      );

      test.each(
        accounts.flatMap(([name, target, customers, fields]) => [
          [`${name}, a 500`, target, customers, fields, serverError()],
          [`${name}, a network error`, target, customers, fields, networkError()],
        ]) as [string, StripeTarget, () => FakeStripeClient['customers'], Record<string, unknown>, Error][],
      )(
        '%s: the purchase fails with the error; nothing searched, created or saved',
        async (_, target, customers, fields, error) => {
          customers().retrieve.mockRejectedValue(error);

          await expect(purchase(target, fields)).rejects.toBe(error);

          expect(customers().search).not.toHaveBeenCalled();
          expect(customers().create).not.toHaveBeenCalled();
          expect(save).not.toHaveBeenCalled();
          expect(tagged('[STRIPE_SAVED_CUSTOMER_CHECK_FAILED]')).toEqual([
            [
              expect.any(String),
              { ctCustomerId: mockCtCustomerId, account: target.account ?? null, error: expect.anything() },
            ],
          ]);
        },
      );

      test.each(accounts)(
        '%s: a saved id that is another customer in Stripe is not used and not overwritten',
        async (_, target, customers, fields) => {
          customers().retrieve.mockResolvedValue({
            id: 'cus_1Saved',
            metadata: { ct_customer_id: 'someone-else' },
          } as never);
          customers().search.mockResolvedValue({ data: [] } as never);
          customers().create.mockResolvedValue({ id: 'cus_1New' } as never);

          await expect(purchase(target, fields)).resolves.toBe('cus_1New');

          expect(save).not.toHaveBeenCalled();
          expect(tagged('[STRIPE_SAVED_CUSTOMER_NOT_THIS_CUSTOMER]')).toEqual([
            [
              expect.any(String),
              { ctCustomerId: mockCtCustomerId, account: target.account ?? null, stripeCustomerId: 'cus_1Saved' },
            ],
          ]);
        },
      );

      // A saved id whose ct_customer_id is absent is not this customer on every account, the default one included: the
      // shopper can write the saved-id field, so the metadata is what ties a Stripe customer to them.
      test.each(accounts)(
        '%s: a saved id with no ct_customer_id is not used and not overwritten',
        async (_, target, customers, fields) => {
          customers().retrieve.mockResolvedValue({ id: 'cus_1Saved', metadata: {} } as never);
          customers().search.mockResolvedValue({ data: [] } as never);
          customers().create.mockResolvedValue({ id: 'cus_1New' } as never);

          await expect(purchase(target, fields)).resolves.toBe('cus_1New');

          expect(save).not.toHaveBeenCalled();
          expect(tagged('[STRIPE_SAVED_CUSTOMER_NOT_THIS_CUSTOMER]')).toEqual([
            [
              expect.any(String),
              { ctCustomerId: mockCtCustomerId, account: target.account ?? null, stripeCustomerId: 'cus_1Saved' },
            ],
          ]);
        },
      );

      describe('getCustomerSession on the default account', () => {
        const savedOnDefault = customerWith({ stripeConnector_stripeCustomerId: 'cus_1Saved' });

        beforeEach(() => {
          // An unmapped store sent to the default account.
          loadConfiguration.mockResolvedValue(snapshotOf({ defaultAccountForUnmappedStores: true }));
          jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(newCartOf('store-unmapped'));
          jest.spyOn(StripeCustomerService.prototype, 'getCtCustomer').mockResolvedValue(savedOnDefault);
          (Stripe.prototype.ephemeralKeys.create as jest.Mock).mockResolvedValue(mockEphemeralKeyResult as never);
          (Stripe.prototype.customerSessions.create as jest.Mock).mockResolvedValue(mockCreateSessionResult as never);
        });

        const sessionCustomers = () => [
          ...(Stripe.prototype.ephemeralKeys.create as jest.Mock).mock.calls.map(([params]) => params),
          ...(Stripe.prototype.customerSessions.create as jest.Mock).mock.calls.map(([params]) => params),
        ];

        test.each([
          ['found by its commercetools id', [{ id: 'cus_1Found' }], 'cus_1Found'],
          ['created', [], 'cus_1New'],
        ])(
          'a saved id with no ct_customer_id: not used and not overwritten; the customer %s gets the session',
          async (_, found, expected) => {
            (Stripe.prototype.customers.retrieve as jest.Mock).mockResolvedValue({
              id: 'cus_1Saved',
              metadata: {},
            } as never);
            (Stripe.prototype.customers.search as jest.Mock).mockResolvedValue({ data: found } as never);
            (Stripe.prototype.customers.create as jest.Mock).mockResolvedValue({ id: 'cus_1New' } as never);

            const result = await stripeCustomerService.getCustomerSession();

            expect(result?.stripeCustomerId).toBe(expected);
            expect(sessionCustomers()).toEqual([
              { customer: expected },
              expect.objectContaining({ customer: expected }),
            ]);
            expect(JSON.stringify(sessionCustomers())).not.toContain('cus_1Saved');
            expect(save).not.toHaveBeenCalled();
            expect(tagged('[STRIPE_SAVED_CUSTOMER_NOT_THIS_CUSTOMER]')).toEqual([
              [expect.any(String), { ctCustomerId: mockCtCustomerId, account: null, stripeCustomerId: 'cus_1Saved' }],
            ]);
          },
        );

        test('a saved id whose ct_customer_id is this customer: used for the session, nothing searched or saved', async () => {
          (Stripe.prototype.customers.retrieve as jest.Mock).mockResolvedValue({
            id: 'cus_1Saved',
            metadata: { ct_customer_id: mockCtCustomerId },
          } as never);

          const result = await stripeCustomerService.getCustomerSession();

          expect(result?.stripeCustomerId).toBe('cus_1Saved');
          expect(sessionCustomers()).toEqual([
            { customer: 'cus_1Saved' },
            expect.objectContaining({ customer: 'cus_1Saved' }),
          ]);
          expect(Stripe.prototype.customers.search).not.toHaveBeenCalled();
          expect(Stripe.prototype.customers.create).not.toHaveBeenCalled();
          expect(save).not.toHaveBeenCalled();
        });
      });

      test('with the switch off, getCustomerSession still treats any failure as invalid and replaces the id, as before', async () => {
        switchTo(false);
        (Stripe.prototype.customers.retrieve as jest.Mock).mockRejectedValue(serverError() as never);
        (Stripe.prototype.customers.search as jest.Mock).mockResolvedValue({ data: [{ id: 'cus_1Found' }] } as never);
        const customer = customerWith({ stripeConnector_stripeCustomerId: 'cus_1Saved' });

        await expect(
          stripeCustomerService.retrieveOrCreateStripeCustomerId(mockGetCartResult(), customer),
        ).resolves.toBe('cus_1Found');

        expect(save).toHaveBeenCalledWith('cus_1Found', customer, {});
        expect(Logger.log.warn).toHaveBeenCalledWith('Error validating Stripe customer ID', {
          error: expect.anything(),
        });
        expect(tagged('[STRIPE_SAVED_CUSTOMER')).toEqual([]);
      });
    });

    describe('retrieveOrCreateStripeCustomerId on a non-default account', () => {
      beforeEach(() => {
        jest.spyOn(CustomTypeHelper, 'getCustomFieldUpdateActions').mockResolvedValue(mock_SetCustomTypeActions);
        jest.spyOn(CustomerClient, 'updateCustomerById').mockResolvedValue(mockCtCustomerData);
      });

      test("a valid map entry for the account is used, validated on that account's client", async () => {
        const customer = customerWith({ [MAP_FIELD]: JSON.stringify({ acct_1Connected: 'cus_1Connected' }) });
        setClient.customers.retrieve.mockResolvedValue({
          id: 'cus_1Connected',
          metadata: { ct_customer_id: mockCtCustomerId },
        } as never);

        const id = await stripeCustomerService.retrieveOrCreateStripeCustomerId(
          mockGetCartResult(),
          customer,
          undefined,
          CONNECTED_TARGET,
        );

        expect(id).toBe('cus_1Connected');
        expect(setClient.customers.retrieve).toHaveBeenCalledWith('cus_1Connected', {
          stripeAccount: 'acct_1Connected',
        });
        expect(CustomerClient.updateCustomerById).not.toHaveBeenCalled();
      });

      test('the default field is never a fallback for another account: search, then save into the map', async () => {
        const customer = customerWith({ stripeConnector_stripeCustomerId: mockStripeCustomerId });
        setClient.customers.search.mockResolvedValue({ data: [{ id: 'cus_1Found' }] } as never);

        const id = await stripeCustomerService.retrieveOrCreateStripeCustomerId(
          mockGetCartResult(),
          customer,
          undefined,
          CONNECTED_TARGET,
        );

        expect(id).toBe('cus_1Found');
        expect(setClient.customers.retrieve).not.toHaveBeenCalled();
        expect(Stripe.prototype.customers.retrieve).not.toHaveBeenCalled();
        expect(setClient.customers.search).toHaveBeenCalledWith(
          { query: `metadata['ct_customer_id']:'${mockCtCustomerId}'` },
          { stripeAccount: 'acct_1Connected' },
        );
        expect(CustomTypeHelper.getCustomFieldUpdateActions).toHaveBeenCalledWith({
          fields: { [MAP_FIELD]: JSON.stringify({ acct_1Connected: 'cus_1Found' }) },
          customFields: customer.custom,
          customType: stripeCustomerIdsByAccountCustomType,
        });
      });

      test('a new customer is created on the account, its key naming the account', async () => {
        setClient.customers.search.mockResolvedValue({ data: [] } as never);
        setClient.customers.create.mockResolvedValue({ id: 'cus_1New' } as never);

        const id = await stripeCustomerService.retrieveOrCreateStripeCustomerId(
          mockGetCartResult(),
          customerWith({}),
          undefined,
          CONNECTED_TARGET,
        );

        expect(id).toBe('cus_1New');
        expect(setClient.customers.create).toHaveBeenCalledWith(expect.anything(), {
          idempotencyKey: expect.stringMatching(
            new RegExp(`^customer-${mockCtCustomerId}-[0-9a-f]{32}-acct_1Connected$`),
          ),
          stripeAccount: 'acct_1Connected',
        });
        expect(Stripe.prototype.customers.create).not.toHaveBeenCalled();
      });

      test("a set's own account: the set's client, no Stripe-Account header, the account in the key", async () => {
        setClient.customers.search.mockResolvedValue({ data: [] } as never);
        setClient.customers.create.mockResolvedValue({ id: 'cus_1Own' } as never);

        await stripeCustomerService.retrieveOrCreateStripeCustomerId(
          mockGetCartResult(),
          customerWith({}),
          undefined,
          OWN_TARGET,
        );

        expect(setClient.customers.search.mock.calls[0]).toHaveLength(1);
        expect(setClient.customers.create).toHaveBeenCalledWith(expect.anything(), {
          idempotencyKey: expect.stringMatching(/-acct_1Merchant$/),
        });
      });
    });

    describe('saveStripeCustomerId', () => {
      let actions: jest.SpiedFunction<typeof CustomTypeHelper.getCustomFieldUpdateActions>;
      let update: jest.SpiedFunction<typeof CustomerClient.updateCustomerById>;

      beforeEach(() => {
        actions = jest
          .spyOn(CustomTypeHelper, 'getCustomFieldUpdateActions')
          .mockResolvedValue(mock_SetCustomTypeActions);
        update = jest.spyOn(CustomerClient, 'updateCustomerById').mockResolvedValue(mockCtCustomerData);
      });

      test("sets only this account's entry and keeps every other entry as stored, even one the reader skips", async () => {
        const stored = { acct_1Other: 'cus_1Other', 'store:de': 'cus_1Store', junk: 5 };
        const customer = customerWith({
          [MAP_FIELD]: JSON.stringify(stored),
          stripeConnector_stripeCustomerId: 'cus_D',
        });

        await stripeCustomerService.saveStripeCustomerId('cus_1New', customer, CONNECTED_TARGET);

        expect(actions).toHaveBeenCalledWith({
          fields: { [MAP_FIELD]: JSON.stringify({ ...stored, acct_1Connected: 'cus_1New' }) },
          customFields: customer.custom,
          customType: stripeCustomerIdsByAccountCustomType,
        });
        expect(update).toHaveBeenCalledWith({ id: customer.id, version: 1, actions: mock_SetCustomTypeActions });
      });

      test('a 409 on the map write re-reads the customer and tries once more, keeping what the re-read holds', async () => {
        const fresh = customerWith({ [MAP_FIELD]: JSON.stringify({ acct_1Other: 'cus_1Other' }) }, 7);
        const getCustomer = jest.spyOn(CustomerClient, 'getCustomerById').mockResolvedValue(fresh);
        update.mockRejectedValueOnce(conflict()).mockResolvedValueOnce(mockCtCustomerData);

        await stripeCustomerService.saveStripeCustomerId('cus_1New', customerWith({}), CONNECTED_TARGET);

        expect(getCustomer).toHaveBeenCalledWith(mockCtCustomerData.id);
        expect(update).toHaveBeenCalledTimes(2);
        expect(update).toHaveBeenLastCalledWith({ id: fresh.id, version: 7, actions: mock_SetCustomTypeActions });
        expect(actions).toHaveBeenLastCalledWith(
          expect.objectContaining({
            fields: { [MAP_FIELD]: JSON.stringify({ acct_1Other: 'cus_1Other', acct_1Connected: 'cus_1New' }) },
          }),
        );
      });

      test('a second 409 propagates', async () => {
        jest.spyOn(CustomerClient, 'getCustomerById').mockResolvedValue(customerWith({}, 2));
        update.mockRejectedValue(conflict());

        await expect(
          stripeCustomerService.saveStripeCustomerId('cus_1New', customerWith({}), CONNECTED_TARGET),
        ).rejects.toThrow('version conflict');
        expect(update).toHaveBeenCalledTimes(2);
      });

      test('an error other than a 409 is not retried', async () => {
        const getCustomer = jest.spyOn(CustomerClient, 'getCustomerById');
        update.mockRejectedValue(new Error('commercetools down'));

        await expect(
          stripeCustomerService.saveStripeCustomerId('cus_1New', customerWith({}), CONNECTED_TARGET),
        ).rejects.toThrow('commercetools down');
        expect(getCustomer).not.toHaveBeenCalled();
      });

      test('the default target writes the single field, as before', async () => {
        await stripeCustomerService.saveStripeCustomerId('cus_1Default', mockCtCustomerData, {});

        expect(actions).toHaveBeenCalledWith({
          fields: { stripeConnector_stripeCustomerId: 'cus_1Default' },
          customFields: mockCtCustomerData.custom,
          customType: stripeCustomerIdCustomType,
        });
      });
    });
  });
});
