import Stripe from 'stripe';
import { StripeInvoiceExpanded } from '../../src/services/types/stripe-subscription.type';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import * as StatusHandler from '@commercetools/connect-payments-sdk/dist/api/handlers/status.handler';
import { DefaultPaymentService } from '@commercetools/connect-payments-sdk/dist/commercetools/services/ct-payment.service';
import { DefaultCartService } from '@commercetools/connect-payments-sdk/dist/commercetools/services/ct-cart.service';
import { HealthCheckResult } from '@commercetools/connect-payments-sdk';
import { Cart, Customer } from '@commercetools/platform-sdk';
import { ConfigResponse, ModifyPayment, StatusResponse } from '../../src/services/types/operation.type';
import { paymentSDK } from '../../src/payment-sdk';
import {
  mockGetPaymentAmount,
  mockGetPaymentResult,
  mockStripeCancelPaymentResult,
  mockStripeCapturePaymentResult,
  mockStripeCreatePaymentResult,
  mockStripeCreateRefundResult,
  mockStripePaymentMethodsList,
  mockStripeRetrievePaymentResult,
  mockStripeUpdatePaymentResult,
  mockUpdatePaymentResult,
} from '../utils/mock-payment-results';
import {
  mockEvent__invoice_paid__Expanded_Paymnet_intent__amount_paid,
  mockFindPaymentsByInterfaceId__Charge_Failure,
  mockStripeInvoicesRetrievedExpanded,
  mockEvent__charge_succeeded__with_invoice,
} from '../utils/mock-subscription-data';
import {
  mockEvent__charge_succeeded_notCaptured,
  mockEvent__paymentIntent_succeeded_captureMethodManual,
} from '../utils/mock-routes-data';
import {
  mockGetCartResult,
  mockGetCartWithBillingCountryOnly,
  mockGetCartWithCountry,
  mockGetCartWithShippingCountryOnly,
  mockGetCartWithStoreKey,
  orderMock,
} from '../utils/mock-cart-data';
import { PaymentStatus, StripePaymentServiceOptions } from '../../src/services/types/stripe-payment.type';
import { AbstractPaymentService } from '../../src/services/abstract-payment.service';
import { StripePaymentService } from '../../src/services/stripe-payment.service';
import { SupportedPaymentComponentsSchemaDTO } from '../../src/dtos/operations/payment-componets.dto';
import { StripeEventConverter } from '../../src/services/converters/stripeEventConverter';
import { PaymentModificationStatus, PaymentTransactions } from '../../src/dtos/operations/payment-intents.dto';
import * as Config from '../../src/config/config';
import * as Logger from '../../src/libs/logger/index';
import { CtPaymentCreationService } from '../../src/services/ct-payment-creation.service';
import { StripeSubscriptionService } from '../../src/services/stripe-subscription.service';
import * as CartClient from '../../src/services/commerce-tools/cart-client';
import * as OrderClient from '../../src/services/commerce-tools/order-client';
import { StripeCustomerService } from '../../src/services/stripe-customer.service';
import { mockCtCustomerData, mockCtCustomerId, mockStripeCustomerId } from '../utils/mock-customer-data';
import * as StripeClient from '../../src/clients/stripe.client';
import { CT_CUSTOM_FIELD_TAX_CALCULATIONS, STOREFRONT_PAYMENT_METHOD_OPTIONS } from '../../src/constants';
import * as Context from '../../src/libs/fastify/context/context';
import * as ConfigurationStore from '../../src/services/credentials/configuration-store';
import { ErrorInvalidOperation } from '@commercetools/connect-payments-sdk';
import {
  CART_ID,
  CONNECTED_TARGET,
  CONNECTOR_CLIENT_ID,
  EU_SET,
  fakeStripeClient,
  FakeStripeClient,
  MX_SET,
  OWN_TARGET,
  ownPayment,
  REASSIGNED_STORES,
  recordedOn,
  snapshotOf,
  STORES,
  withPayments,
} from '../utils/mock-credentials-data';

jest.mock('stripe', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    paymentIntents: {
      cancel: jest
        .fn<() => Promise<Stripe.Response<Stripe.PaymentIntent>>>()
        .mockResolvedValue(mockStripeCancelPaymentResult),
      retrieve: jest
        .fn<() => Promise<Stripe.Response<Stripe.PaymentIntent>>>()
        .mockResolvedValue(mockStripeRetrievePaymentResult),
      create: jest
        .fn<() => Promise<Stripe.Response<Stripe.PaymentIntent>>>()
        .mockResolvedValue(mockStripeCreatePaymentResult),
      update: jest
        .fn<() => Promise<Stripe.Response<Stripe.PaymentIntent>>>()
        .mockResolvedValue(mockStripeUpdatePaymentResult),
      capture: jest
        .fn<() => Promise<Stripe.Response<Stripe.PaymentIntent>>>()
        .mockResolvedValue(mockStripeCapturePaymentResult),
    },
    refunds: {
      create: jest.fn<() => Promise<Stripe.Response<Stripe.Refund>>>().mockResolvedValue(mockStripeCreateRefundResult),
    },
    paymentMethods: {
      list: jest
        .fn<() => Promise<Stripe.ApiList<Stripe.PaymentMethod>>>()
        .mockResolvedValue(mockStripePaymentMethodsList),
    },
    invoices: {
      retrieve: jest
        .fn<() => Promise<Stripe.Response<Stripe.Invoice>>>()
        .mockResolvedValue(mockStripeInvoicesRetrievedExpanded),
    },
    subscriptions: {
      update: jest
        .fn<() => Promise<Stripe.Response<Stripe.Subscription>>>()
        .mockResolvedValue({} as Stripe.Response<Stripe.Subscription>),
    },
  })),
}));
jest.mock('../../src/libs/logger');

interface FlexibleConfig {
  [key: string]: string | number | boolean | Config.PaymentFeatures;
}

function setupMockConfig(keysAndValues: Record<string, string>) {
  const mockConfig: FlexibleConfig = {};
  Object.keys(keysAndValues).forEach((key) => {
    mockConfig[key] = keysAndValues[key];
  });

  jest.spyOn(Config, 'getConfig').mockReturnValue(mockConfig as ReturnType<typeof Config.getConfig>);
}

// createPaymentIntent reads the cart's payments to count its ended attempts. The mock carts carry one payment
// ('paymentId'); it backs no PaymentIntent of these tests and has not ended, so creation goes on as before.
function mockCartPaymentReads() {
  return jest
    .spyOn(DefaultPaymentService.prototype, 'getPayment')
    .mockResolvedValue({ ...mockGetPaymentResult, id: 'paymentId' });
}

describe('stripe-payment.service', () => {
  const opts: StripePaymentServiceOptions = {
    ctCartService: paymentSDK.ctCartService,
    ctPaymentService: paymentSDK.ctPaymentService,
    ctOrderService: paymentSDK.ctOrderService,
  };
  const paymentService: AbstractPaymentService = new StripePaymentService(opts);
  const stripePaymentService: StripePaymentService = new StripePaymentService(opts);
  const subscriptionService: StripeSubscriptionService = new StripeSubscriptionService(opts);

  beforeEach(() => {
    jest.setTimeout(10000);
    jest.resetAllMocks();
    // SB3-250: a purchase checks the stored Stripe customer in Stripe before using it; this is that customer.
    Stripe.prototype.customers = {
      retrieve: jest
        .fn()
        .mockResolvedValue({ id: mockStripeCustomerId, metadata: { ct_customer_id: mockCtCustomerId } }),
    } as unknown as Stripe.CustomersResource;
    // These tests call the service with no request context; the cart-id getter rejects a session without a
    // cart (401, ADR-028), so the session cart is supplied here. getCart is mocked per test.
    jest.spyOn(Context, 'getCartIdFromContext').mockReturnValue('session-cart-id');
    Stripe.prototype.paymentIntents = {
      create: jest.fn(),
      update: jest.fn(),
      cancel: jest.fn(),
      capture: jest.fn(),
      retrieve: jest.fn(),
    } as unknown as Stripe.PaymentIntentsResource;
    Stripe.prototype.refunds = {
      create: jest.fn(),
      list: jest.fn(),
    } as unknown as Stripe.RefundsResource;
    Stripe.prototype.subscriptions = {
      update: jest.fn(),
    } as unknown as Stripe.SubscriptionsResource;
    Stripe.prototype.charges = {
      retrieve: jest.fn(),
    } as unknown as Stripe.ChargesResource;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('method getConfig', () => {
    test('should return the Stripe configuration successfully', async () => {
      // Setup mock config for a system using `clientKey`
      setupMockConfig({ stripePublishableKey: '', mockEnvironment: 'TEST' });

      const result: ConfigResponse = await paymentService.config();

      // Assertions can remain the same or be adapted based on the abstracted access
      expect(result?.publishableKey).toStrictEqual('');
      expect(result?.environment).toStrictEqual('TEST');
    });
  });

  describe('method getSupportedPaymentComponents', () => {
    test('should return supported payment components successfully', async () => {
      const result: SupportedPaymentComponentsSchemaDTO = await paymentService.getSupportedPaymentComponents();
      expect(result?.dropins).toHaveLength(1);
      expect(result?.dropins[0]?.type).toStrictEqual('embedded');
    });
  });

  describe('method status', () => {
    test.each([
      [false, []],
      [true, ['manage_key_value_documents']],
    ])('with multi-account mode %p the permissions check requires the seven of today plus %j', async (on, extra) => {
      jest
        .spyOn(Config, 'getConfig')
        .mockReturnValue({ ...Config.config, multiAccountEnabled: on } as ReturnType<typeof Config.getConfig>);
      const check = jest
        .spyOn(StatusHandler, 'healthCheckCommercetoolsPermissions')
        .mockReturnValue(async () => ({ name: 'CoCo Permissions', status: 'UP', details: {} }) as HealthCheckResult);
      Stripe.prototype.paymentMethods = {
        list: jest
          .fn<() => Promise<Stripe.ApiList<Stripe.PaymentMethod>>>()
          .mockResolvedValue(mockStripePaymentMethodsList),
      } as unknown as Stripe.PaymentMethodsResource;

      await new StripePaymentService(opts).status();

      expect(check.mock.calls[0][0].requiredPermissions).toEqual([
        'manage_payments',
        'view_sessions',
        'view_api_clients',
        'manage_orders',
        'introspect_oauth_tokens',
        'manage_checkout_payment_intents',
        'manage_types',
        ...extra,
      ]);
    });

    test('should return Stripe status successfully', async () => {
      const mockHealthCheckFunction: () => Promise<HealthCheckResult> = async () => {
        const result: HealthCheckResult = {
          name: 'CoCo Permissions',
          status: 'DOWN',
          message: 'CoCo Permissions are not available',
          details: {},
        };
        return result;
      };
      Stripe.prototype.paymentMethods = {
        list: jest
          .fn<() => Promise<Stripe.ApiList<Stripe.PaymentMethod>>>()
          .mockResolvedValue(mockStripePaymentMethodsList),
      } as unknown as Stripe.PaymentMethodsResource;

      jest.spyOn(StatusHandler, 'healthCheckCommercetoolsPermissions').mockReturnValue(mockHealthCheckFunction);
      const paymentService: AbstractPaymentService = new StripePaymentService(opts);
      const result: StatusResponse = await paymentService.status();

      expect(result?.status).toBeDefined();
      expect(result?.checks).toHaveLength(2);
      expect(result?.status).toStrictEqual('Partially Available');
      expect(result?.checks[0]?.name).toStrictEqual('CoCo Permissions');
      expect(result?.checks[0]?.status).toStrictEqual('DOWN');
      expect(result?.checks[0]?.details).toStrictEqual({});
      expect(result?.checks[0]?.message).toBeDefined();
      expect(result?.checks[1]?.name).toStrictEqual('Stripe Status check');
      expect(result?.checks[1]?.status).toStrictEqual('UP');
      expect(result?.checks[1]?.details).toBeDefined();
      expect(result?.checks[1]?.message).toBeDefined();
    });

    test('redacts the Stripe DOWN-branch details.error, leaking no client_secret (SB3-237)', async () => {
      // The /operations/status DOWN branch now serializes `details.error` through `redactError`
      // (ADR-023 amendment): it must carry the diagnostic whitelist, never the raw thrown value's
      // `payment_intent`/`client_secret`. Reproduce the stripe-node leak shape so this fails on a revert.
      const SENTINEL_SECRET = 'pi_SENTINEL_secret_DO_NOT_LOG';
      const stripeError = Object.assign(new Error('Stripe is down.'), {
        type: 'StripeAPIError',
        code: 'api_error',
        statusCode: 500,
        requestId: 'req_down123',
        payment_intent: { id: 'pi_down', client_secret: SENTINEL_SECRET, status: 'requires_payment_method' },
        raw: { payment_intent: { id: 'pi_down', client_secret: SENTINEL_SECRET } },
      });

      // CoCo permissions UP so only the Stripe check goes DOWN.
      const mockHealthCheckFunction: () => Promise<HealthCheckResult> = async () => ({
        name: 'CoCo Permissions',
        status: 'UP',
        message: 'CoCo Permissions are available',
        details: {},
      });
      jest.spyOn(StatusHandler, 'healthCheckCommercetoolsPermissions').mockReturnValue(mockHealthCheckFunction);
      Stripe.prototype.paymentMethods = {
        list: jest.fn<() => Promise<Stripe.ApiList<Stripe.PaymentMethod>>>().mockRejectedValue(stripeError),
      } as unknown as Stripe.PaymentMethodsResource;

      const paymentService: AbstractPaymentService = new StripePaymentService(opts);
      const result: StatusResponse = await paymentService.status();

      const stripeCheck = result?.checks?.find((check) => check?.name === 'Stripe Status check');
      expect(stripeCheck?.status).toStrictEqual('DOWN');
      const details = stripeCheck?.details as { error: Record<string, unknown> };
      // Redacted whitelist shape, not the raw thrown value.
      expect(details.error.message).toBe('Stripe is down.');
      expect(details.error.statusCode).toBe(500);
      expect(details.error).not.toHaveProperty('payment_intent');
      expect(details.error).not.toHaveProperty('raw');
      expect(JSON.stringify(details.error)).not.toContain(SENTINEL_SECRET);
    });
  });

  describe('method modifyPayment', () => {
    test('should cancel a payment successfully', async () => {
      const modifyPaymentOpts: ModifyPayment = {
        paymentId: 'dummy-paymentId',
        data: {
          actions: [
            {
              action: 'cancelPayment',
            },
          ],
        },
      };

      const getPaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'getPayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockUpdatePaymentResult));
      const stripeApiMock = jest
        .spyOn(Stripe.prototype.paymentIntents, 'cancel')
        .mockReturnValue(Promise.resolve(mockStripeCancelPaymentResult));

      const result = await paymentService.modifyPayment(modifyPaymentOpts);
      expect(result?.outcome).toStrictEqual('approved');
      expect(getPaymentMock).toHaveBeenCalled();
      expect(updatePaymentMock).toHaveBeenCalledTimes(0);
      expect(stripeApiMock).toHaveBeenCalled();
    });

    test('should cancel a payment rejected', async () => {
      const modifyPaymentOpts: ModifyPayment = {
        paymentId: 'dummy-paymentId',
        data: {
          actions: [
            {
              action: 'cancelPayment',
            },
          ],
        },
      };

      const getPaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'getPayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockUpdatePaymentResult));
      const stripeApiMock = jest.spyOn(Stripe.prototype.paymentIntents, 'cancel').mockImplementation(() => {
        throw new Error('Unexpected error calling Stripe API');
      });

      const result = await paymentService.modifyPayment(modifyPaymentOpts);
      expect(result?.outcome).toStrictEqual('rejected');
      expect(getPaymentMock).toHaveBeenCalled();
      expect(updatePaymentMock).toHaveBeenCalledTimes(0);
      expect(stripeApiMock).toHaveBeenCalled();
    });

    test('should cancel a payment successfully', async () => {
      const modifyPaymentOpts: ModifyPayment = {
        paymentId: 'dummy-paymentId',
        data: {
          actions: [
            {
              action: 'reversePayment',
            },
          ],
        },
      };

      const getPaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'getPayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockUpdatePaymentResult));
      const stripeApiMock = jest
        .spyOn(Stripe.prototype.paymentIntents, 'cancel')
        .mockReturnValue(Promise.resolve(mockStripeCancelPaymentResult));
      const mockHasTransactionInState = jest
        .spyOn(DefaultPaymentService.prototype, 'hasTransactionInState')
        .mockImplementation(({ payment, transactionType, states }) => {
          if (transactionType === PaymentTransactions.CHARGE) {
            return false;
          } else if (transactionType === PaymentTransactions.REFUND) {
            return false;
          } else if (transactionType === PaymentTransactions.CANCEL_AUTHORIZATION) {
            return false;
          } else if (transactionType === PaymentTransactions.AUTHORIZATION) {
            return true;
          }
          console.log(`${payment} ${transactionType} ${states}`);
          return false;
        });

      const result = await paymentService.modifyPayment(modifyPaymentOpts);
      expect(result?.outcome).toStrictEqual('approved');
      expect(getPaymentMock).toHaveBeenCalled();
      expect(updatePaymentMock).toHaveBeenCalledTimes(0);
      expect(stripeApiMock).toHaveBeenCalled();
      expect(mockHasTransactionInState).toHaveBeenCalledTimes(4);
    });

    test('should cancel a payment rejected', async () => {
      const modifyPaymentOpts: ModifyPayment = {
        paymentId: 'dummy-paymentId',
        data: {
          actions: [
            {
              action: 'reversePayment',
            },
          ],
        },
      };

      const getPaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'getPayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockUpdatePaymentResult));
      const stripeApiMock = jest.spyOn(Stripe.prototype.paymentIntents, 'cancel').mockImplementation(() => {
        throw new Error('Unexpected error calling Stripe API');
      });
      const mockHasTransactionInState = jest
        .spyOn(DefaultPaymentService.prototype, 'hasTransactionInState')
        .mockImplementation(({ payment, transactionType, states }) => {
          if (transactionType === PaymentTransactions.CHARGE) {
            return false;
          } else if (transactionType === PaymentTransactions.REFUND) {
            return false;
          } else if (transactionType === PaymentTransactions.CANCEL_AUTHORIZATION) {
            return false;
          } else if (transactionType === PaymentTransactions.AUTHORIZATION) {
            return true;
          }
          console.log(`${payment} ${transactionType} ${states}`);
          return false;
        });

      const result = await paymentService.modifyPayment(modifyPaymentOpts);
      expect(result?.outcome).toStrictEqual('rejected');
      expect(getPaymentMock).toHaveBeenCalled();
      expect(updatePaymentMock).toHaveBeenCalledTimes(0);
      expect(stripeApiMock).toHaveBeenCalled();
      expect(mockHasTransactionInState).toHaveBeenCalledTimes(4);
    });

    test('should capture a payment successfully', async () => {
      //Given
      const modifyPaymentOpts: ModifyPayment = {
        paymentId: 'dummy-paymentId',
        data: {
          actions: [
            {
              action: 'capturePayment',
              amount: {
                centAmount: 150000,
                currencyCode: 'GBP',
              },
            },
          ],
        },
      };

      const getPaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'getPayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));
      const stripeRetrieveMock = jest
        .spyOn(Stripe.prototype.paymentIntents, 'retrieve')
        .mockReturnValue(Promise.resolve({ ...mockStripeCapturePaymentResult, amount_received: 0 }));
      const stripeApiMock = jest
        .spyOn(Stripe.prototype.paymentIntents, 'capture')
        .mockReturnValue(Promise.resolve(mockStripeCapturePaymentResult));

      const result = await paymentService.modifyPayment(modifyPaymentOpts);
      expect(result?.outcome).toStrictEqual('approved');
      expect(getPaymentMock).toHaveBeenCalled();
      expect(updatePaymentMock).toHaveBeenCalledTimes(0);
      expect(stripeRetrieveMock).toHaveBeenCalled();
      expect(stripeApiMock).toHaveBeenCalled();
    });

    test('should capture a payment requires_action', async () => {
      //Given
      const modifyPaymentOpts: ModifyPayment = {
        paymentId: 'dummy-paymentId',
        data: {
          actions: [
            {
              action: 'capturePayment',
              amount: {
                centAmount: 150000,
                currencyCode: 'GBP',
              },
            },
          ],
        },
      };

      const getPaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'getPayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));
      const stripeRetrieveMock = jest
        .spyOn(Stripe.prototype.paymentIntents, 'retrieve')
        .mockReturnValue(Promise.resolve({ ...mockStripeCapturePaymentResult, amount_received: 0 }));
      const stripeApiMock = jest
        .spyOn(Stripe.prototype.paymentIntents, 'capture')
        .mockReturnValue(Promise.resolve({ ...mockStripeCapturePaymentResult, status: 'requires_capture' }));

      const result = await paymentService.modifyPayment(modifyPaymentOpts);
      expect(result?.outcome).toStrictEqual('approved');
      expect(getPaymentMock).toHaveBeenCalled();
      expect(updatePaymentMock).toHaveBeenCalledTimes(0);
      expect(stripeRetrieveMock).toHaveBeenCalled();
      expect(stripeApiMock).toHaveBeenCalled();
    });

    test('should capture a payment rejected', async () => {
      //Given
      const modifyPaymentOpts: ModifyPayment = {
        paymentId: 'dummy-paymentId',
        data: {
          actions: [
            {
              action: 'capturePayment',
              amount: {
                centAmount: 150000,
                currencyCode: 'GBP',
              },
            },
          ],
        },
      };

      const getPaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'getPayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));
      const stripeRetrieveMock = jest.spyOn(Stripe.prototype.paymentIntents, 'retrieve').mockImplementation(() => {
        throw new Error('Unexpected error calling Stripe API');
      });

      const result = await paymentService.modifyPayment(modifyPaymentOpts);
      expect(result?.outcome).toStrictEqual('rejected');
      expect(getPaymentMock).toHaveBeenCalled();
      expect(updatePaymentMock).toHaveBeenCalledTimes(0);
      expect(stripeRetrieveMock).toHaveBeenCalled();
    });

    test('redacts a Stripe error client_secret from the capture failure log while preserving classification (SB3-237)', async () => {
      // A real stripe-node StripeError attaches `payment_intent` / `raw` as OWN-ENUMERABLE props (so a
      // naive `{ error }` or `JSON.stringify(error)` serializes `client_secret`) while keeping `message`
      // NON-ENUMERABLE (so it is dropped). Reproduce that exact shape so this test fails if the sink ever
      // serializes the raw error again — the quote-free sentinel detects even a JSON-escaped revert.
      const SENTINEL_SECRET = 'pi_SENTINEL_secret_DO_NOT_LOG';
      const stripeError = Object.assign(new Error('Your card was declined.'), {
        type: 'StripeCardError',
        code: 'card_declined',
        decline_code: 'generic_decline',
        param: 'payment_method',
        doc_url: 'https://stripe.com/docs/error-codes/card-declined',
        statusCode: 402,
        requestId: 'req_abc123',
        // own-enumerable sub-objects stripe-node copies onto the error instance → the leak vector
        payment_intent: { id: 'pi_123', client_secret: SENTINEL_SECRET, status: 'requires_payment_method' },
        raw: {
          message: 'Your card was declined.',
          type: 'card_error',
          code: 'card_declined',
          payment_intent: { id: 'pi_123', client_secret: SENTINEL_SECRET },
        },
      });

      const modifyPaymentOpts: ModifyPayment = {
        paymentId: 'dummy-paymentId',
        data: {
          actions: [{ action: 'capturePayment', amount: { centAmount: 150000, currencyCode: 'GBP' } }],
        },
      };

      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockReturnValue(Promise.resolve(mockGetPaymentResult));
      jest.spyOn(Stripe.prototype.paymentIntents, 'retrieve').mockImplementation(() => {
        throw stripeError;
      });

      const result = await paymentService.modifyPayment(modifyPaymentOpts);

      // Behaviour unchanged: the capture is still rejected.
      expect(result?.outcome).toStrictEqual('rejected');

      // The sink fired...
      expect(Logger.log.error).toHaveBeenCalledWith('Error capturing payment in Stripe', expect.any(Object));

      // ...but NO log call carries the client_secret (would FAIL with the pre-fix `{ error }`).
      const loggedBlob = (Logger.log.error as jest.Mock).mock.calls.map((args) => JSON.stringify(args)).join('\n');
      expect(loggedBlob).not.toContain(SENTINEL_SECRET);

      // ...and classification is preserved — downstream reads code/statusCode off the error.
      const sinkCall = (Logger.log.error as jest.Mock).mock.calls.find(
        (args) => args[0] === 'Error capturing payment in Stripe',
      );
      const logged = (sinkCall?.[1] as { error: Record<string, unknown> }).error;
      expect(logged.code).toBe('card_declined');
      expect(logged.statusCode).toBe(402);
      expect(logged.type).toBe('StripeCardError');
      expect(logged.decline_code).toBe('generic_decline');
      expect(logged.message).toBe('Your card was declined.');
      // The secret-bearing raw props never reach the whitelist.
      expect(logged).not.toHaveProperty('payment_intent');
      expect(logged).not.toHaveProperty('raw');

      // The live error object is NOT mutated — classification downstream still sees the live fields.
      expect(
        (stripeError as unknown as { payment_intent: { client_secret: string } }).payment_intent.client_secret,
      ).toBe(SENTINEL_SECRET);
    });

    test('should refund a payment successfully', async () => {
      const modifyPaymentOpts: ModifyPayment = {
        paymentId: 'dummy-paymentId',
        data: {
          actions: [
            {
              action: 'refundPayment',
              amount: {
                centAmount: 150000,
                currencyCode: 'GBP',
              },
            },
          ],
        },
      };

      const getPaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'getPayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockUpdatePaymentResult));
      const stripeApiMock = jest
        .spyOn(Stripe.prototype.refunds, 'create')
        .mockReturnValue(Promise.resolve(mockStripeCreateRefundResult));

      const result = await paymentService.modifyPayment(modifyPaymentOpts);
      expect(result?.outcome).toStrictEqual('received');
      expect(getPaymentMock).toHaveBeenCalled();
      expect(updatePaymentMock).toHaveBeenCalledTimes(1);
      // Recorded at once with the refund's own id and amount, so the next refund's sequence counts it (SB3-293 N-1).
      expect(updatePaymentMock).toHaveBeenCalledWith(
        expect.objectContaining({
          transaction: expect.objectContaining({
            type: 'Refund',
            interactionId: 're_11111',
            amount: { centAmount: 1000, currencyCode: 'USD' },
          }),
        }),
      );
      expect(stripeApiMock).toHaveBeenCalled();
    });

    test('should refund a payment rejected', async () => {
      const modifyPaymentOpts: ModifyPayment = {
        paymentId: 'dummy-paymentId',
        data: {
          actions: [
            {
              action: 'refundPayment',
              amount: {
                centAmount: 150000,
                currencyCode: 'GBP',
              },
            },
          ],
        },
      };

      const getPaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'getPayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockUpdatePaymentResult));
      const stripeApiMock = jest.spyOn(Stripe.prototype.refunds, 'create').mockImplementation(() => {
        throw new Error('Unexpected error calling Stripe API');
      });

      const result = await paymentService.modifyPayment(modifyPaymentOpts);
      expect(result?.outcome).toStrictEqual('rejected');
      expect(getPaymentMock).toHaveBeenCalled();
      expect(updatePaymentMock).toHaveBeenCalledTimes(0);
      expect(stripeApiMock).toHaveBeenCalled();
    });

    test('should reverse refund a payment successfully', async () => {
      const modifyPaymentOpts: ModifyPayment = {
        paymentId: 'dummy-paymentId',
        data: {
          actions: [
            {
              action: 'reversePayment',
            },
          ],
        },
      };

      const getPaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'getPayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockUpdatePaymentResult));
      const stripeApiMock = jest
        .spyOn(Stripe.prototype.refunds, 'create')
        .mockReturnValue(Promise.resolve(mockStripeCreateRefundResult));
      const mockHasTransactionInState = jest
        .spyOn(DefaultPaymentService.prototype, 'hasTransactionInState')
        .mockImplementation(({ payment, transactionType, states }) => {
          if (transactionType === PaymentTransactions.CHARGE) {
            return true;
          } else if (transactionType === PaymentTransactions.REFUND) {
            return false;
          } else if (transactionType === PaymentTransactions.CANCEL_AUTHORIZATION) {
            return false;
          }
          console.log(`${payment} ${transactionType} ${states}`);
          return false;
        });

      const result = await paymentService.modifyPayment(modifyPaymentOpts);
      expect(result?.outcome).toStrictEqual('received');
      expect(getPaymentMock).toHaveBeenCalled();
      expect(updatePaymentMock).toHaveBeenCalledTimes(1);
      expect(stripeApiMock).toHaveBeenCalled();
      expect(mockHasTransactionInState).toHaveBeenCalledTimes(3);
    });

    test('should reverse refund a payment rejected', async () => {
      const modifyPaymentOpts: ModifyPayment = {
        paymentId: 'dummy-paymentId',
        data: {
          actions: [
            {
              action: 'reversePayment',
            },
          ],
        },
      };

      const getPaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'getPayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockUpdatePaymentResult));
      const stripeApiMock = jest.spyOn(Stripe.prototype.refunds, 'create').mockImplementation(() => {
        throw new Error('Unexpected error calling Stripe API');
      });
      const mockHasTransactionInState = jest
        .spyOn(DefaultPaymentService.prototype, 'hasTransactionInState')
        .mockImplementation(({ payment, transactionType, states }) => {
          if (transactionType === PaymentTransactions.CHARGE) {
            return true;
          } else if (transactionType === PaymentTransactions.REFUND) {
            return false;
          } else if (transactionType === PaymentTransactions.CANCEL_AUTHORIZATION) {
            return false;
          }
          console.log(`${payment} ${transactionType} ${states}`);
          return false;
        });

      const result = await paymentService.modifyPayment(modifyPaymentOpts);
      expect(result?.outcome).toStrictEqual('rejected');
      expect(getPaymentMock).toHaveBeenCalled();
      expect(updatePaymentMock).toHaveBeenCalledTimes(0);
      expect(stripeApiMock).toHaveBeenCalled();
      expect(mockHasTransactionInState).toHaveBeenCalledTimes(3);
    });
  });

  describe('method updatePaymentIntentStripeSuccessful', () => {
    // A Payment this connector created (its paymentInterface, its API client as creator): a confirmation refuses any
    // other, whatever the multi-account mode (ADR-008 Addendum).
    const matchingPayment = {
      ...mockGetPaymentResult,
      interfaceId: 'paymentId',
      paymentMethodInfo: { ...mockGetPaymentResult.paymentMethodInfo, paymentInterface: 'stripe' },
      createdBy: { clientId: Config.getConfig().clientId },
    };
    // The session's cart. Every PaymentIntent the connector creates names its cart in cart_id metadata, and the
    // confirmation refuses one that names another cart (KI-076), so the retrieved PaymentIntent names this one.
    const SESSION_CART_ID = 'session-cart';

    // Build a retrieved PaymentIntent whose amount/currency match the CT payment's amountPlanned
    // (GBP / 120000) so amount/currency validation passes unless a test overrides it.
    const mockRetrievedPI = (overrides: Partial<Stripe.PaymentIntent>) =>
      Promise.resolve({
        ...mockStripeRetrievePaymentResult,
        status: 'succeeded',
        amount: matchingPayment.amountPlanned.centAmount,
        currency: matchingPayment.amountPlanned.currencyCode.toLowerCase(),
        metadata: { ...mockStripeRetrievePaymentResult.metadata, cart_id: SESSION_CART_ID },
        ...overrides,
      } as Stripe.Response<Stripe.PaymentIntent>);

    // getPaymentAmount is stubbed to the SAME figure as the payment's amountPlanned so the existing
    // cases keep passing. That equality is the normal state, not a shortcut: the gate now compares
    // Stripe against the CART'S CURRENT total rather than the payment snapshot, and the two only
    // diverge when the cart was edited after the PaymentIntent was created. The divergence case has
    // its own test below.
    // The cart's OWN total is what the gate compares against — not getPaymentAmount, which validates
    // payability and throws once the cart is paid, and not the payment's amountPlanned snapshot.
    // Defaulting it to the payment's amount keeps the existing cases passing; that equality is the
    // normal state and only breaks when the cart was edited after the PaymentIntent was created,
    // which has its own test below.
    const stubCartAndPayment = (cartAmount = matchingPayment.amountPlanned) => {
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue({
        ...mockGetCartResult(),
        id: SESSION_CART_ID,
        totalPrice: cartAmount,
        taxedPrice: undefined,
      } as Cart);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockReturnValue(Promise.resolve(matchingPayment));
      jest.spyOn(CartClient, 'freezeCart').mockResolvedValue(mockGetCartResult());
    };

    test('should write Authorization/Success and return APPROVED when the PaymentIntent succeeded', async () => {
      stubCartAndPayment();
      const retrieveMock = jest
        .spyOn(Stripe.prototype.paymentIntents, 'retrieve')
        .mockReturnValue(mockRetrievedPI({ status: 'succeeded' }));
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));

      const result = await stripePaymentService.updatePaymentIntentStripeSuccessful('paymentId', 'paymentReference');

      expect(result).toBe(PaymentModificationStatus.APPROVED);
      expect(retrieveMock).toHaveBeenCalledWith('paymentId');
      expect(updatePaymentMock).toHaveBeenCalledWith(
        expect.objectContaining({
          transaction: expect.objectContaining({ type: PaymentTransactions.AUTHORIZATION }),
        }),
      );
    });

    test('should return APPROVED when the PaymentIntent is requires_capture (manual capture)', async () => {
      stubCartAndPayment();
      jest
        .spyOn(Stripe.prototype.paymentIntents, 'retrieve')
        .mockReturnValue(mockRetrievedPI({ status: 'requires_capture', capture_method: 'manual' }));
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));

      const result = await stripePaymentService.updatePaymentIntentStripeSuccessful('paymentId', 'paymentReference');

      expect(result).toBe(PaymentModificationStatus.APPROVED);
      expect(updatePaymentMock).toHaveBeenCalled();
    });

    // A held authorisation on a PaymentIntent the merchant did not create with manual capture can only come from a
    // per-method option overriding the merchant's policy (SB3-312). Nobody would capture it, so it is not a success.
    test.each(['automatic', 'automatic_async'] as const)(
      'should reject requires_capture when the PaymentIntent capture_method is %s, before any freeze or write',
      async (captureMethod) => {
        stubCartAndPayment();
        jest
          .spyOn(Stripe.prototype.paymentIntents, 'retrieve')
          .mockReturnValue(mockRetrievedPI({ status: 'requires_capture', capture_method: captureMethod }));
        const updatePaymentMock = jest
          .spyOn(DefaultPaymentService.prototype, 'updatePayment')
          .mockReturnValue(Promise.resolve(mockGetPaymentResult));

        await expect(
          stripePaymentService.updatePaymentIntentStripeSuccessful('paymentId', 'paymentReference'),
        ).rejects.toThrow('Invalid PaymentIntent: requires_capture without manual capture');

        expect(updatePaymentMock).not.toHaveBeenCalled();
        expect(CartClient.freezeCart).not.toHaveBeenCalled();
        expect(Logger.log.warn).toHaveBeenCalledWith(
          'updatePaymentIntentStripeSuccessful: requires_capture on a PaymentIntent without manual capture',
          expect.objectContaining({ paymentIntentId: 'paymentId', captureMethod }),
        );
      },
    );

    test('should write Authorization/Pending and return PENDING when the PaymentIntent is processing (async settlement)', async () => {
      stubCartAndPayment();
      jest
        .spyOn(Stripe.prototype.paymentIntents, 'retrieve')
        .mockReturnValue(mockRetrievedPI({ status: 'processing' }));
      const hasTxnMock = jest.spyOn(DefaultPaymentService.prototype, 'hasTransactionInState').mockReturnValue(false);
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));

      const result = await stripePaymentService.updatePaymentIntentStripeSuccessful('paymentId', 'paymentReference');

      expect(result).toBe(PaymentModificationStatus.PENDING);
      expect(hasTxnMock).toHaveBeenCalled();
      expect(updatePaymentMock).toHaveBeenCalledWith(
        expect.objectContaining({
          transaction: expect.objectContaining({
            type: PaymentTransactions.AUTHORIZATION,
            state: PaymentStatus.PENDING,
          }),
        }),
      );
    });

    test('should NOT write a duplicate when processing but a Pending/Charge-Success transaction already exists', async () => {
      stubCartAndPayment();
      jest
        .spyOn(Stripe.prototype.paymentIntents, 'retrieve')
        .mockReturnValue(mockRetrievedPI({ status: 'processing' }));
      jest.spyOn(DefaultPaymentService.prototype, 'hasTransactionInState').mockReturnValue(true);
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));

      const result = await stripePaymentService.updatePaymentIntentStripeSuccessful('paymentId', 'paymentReference');

      expect(result).toBe(PaymentModificationStatus.PENDING);
      expect(updatePaymentMock).not.toHaveBeenCalled();
    });

    test('should throw and not write when the PaymentIntent status is not allowed', async () => {
      stubCartAndPayment();
      jest
        .spyOn(Stripe.prototype.paymentIntents, 'retrieve')
        .mockReturnValue(mockRetrievedPI({ status: 'requires_payment_method' }));
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));

      await expect(
        stripePaymentService.updatePaymentIntentStripeSuccessful('paymentId', 'paymentReference'),
      ).rejects.toThrow(/status "requires_payment_method" is not allowed/);
      expect(updatePaymentMock).not.toHaveBeenCalled();
    });

    test('should throw on amount mismatch between Stripe and the CT payment', async () => {
      stubCartAndPayment();
      jest
        .spyOn(Stripe.prototype.paymentIntents, 'retrieve')
        .mockReturnValue(mockRetrievedPI({ status: 'succeeded', amount: 999 }));
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));

      await expect(
        stripePaymentService.updatePaymentIntentStripeSuccessful('paymentId', 'paymentReference'),
      ).rejects.toThrow(/amount\/currency mismatch/);
      expect(updatePaymentMock).not.toHaveBeenCalled();
    });

    test('should throw on currency mismatch between Stripe and the CT payment', async () => {
      stubCartAndPayment();
      jest
        .spyOn(Stripe.prototype.paymentIntents, 'retrieve')
        .mockReturnValue(mockRetrievedPI({ status: 'succeeded', currency: 'usd' }));

      await expect(
        stripePaymentService.updatePaymentIntentStripeSuccessful('paymentId', 'paymentReference'),
      ).rejects.toThrow(/amount\/currency mismatch/);
    });

    test('should fail closed (throw) when retrieving the PaymentIntent from Stripe fails', async () => {
      stubCartAndPayment();
      const retrieveMock = jest.spyOn(Stripe.prototype.paymentIntents, 'retrieve').mockImplementation(() => {
        throw new Error('Stripe unavailable');
      });
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));

      await expect(
        stripePaymentService.updatePaymentIntentStripeSuccessful('paymentId', 'paymentReference'),
      ).rejects.toThrow(/could not retrieve from Stripe/);
      expect(retrieveMock).toHaveBeenCalled();
      expect(updatePaymentMock).not.toHaveBeenCalled();
    });

    test('should reject before calling Stripe when paymentIntentId does not match CT payment interfaceId', async () => {
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockReturnValue(Promise.resolve(mockGetCartResult()));
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockReturnValue(Promise.resolve(mockGetPaymentResult));
      const retrieveMock = jest.spyOn(Stripe.prototype.paymentIntents, 'retrieve');
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));

      await expect(
        stripePaymentService.updatePaymentIntentStripeSuccessful('paymentId', 'paymentReference'),
      ).rejects.toThrow(/PaymentIntent mismatch/);

      expect(retrieveMock).not.toHaveBeenCalled();
      expect(updatePaymentMock).not.toHaveBeenCalled();
      expect(Logger.log.error).toHaveBeenCalledWith(
        'PaymentIntent ID does not match CT Payment interfaceId — rejecting update to avoid wrong PI to wrong CT payment.',
        expect.objectContaining({
          paymentReference: 'paymentReference',
          requestPaymentIntentId: 'paymentId',
          ctPaymentInterfaceId: mockGetPaymentResult.interfaceId,
        }),
      );
    });

    test('should propagate errors from cart retrieval', async () => {
      const getCartMock = jest.spyOn(DefaultCartService.prototype, 'getCart').mockImplementation(() => {
        throw new Error('Cart retrieval failed');
      });

      await expect(
        stripePaymentService.updatePaymentIntentStripeSuccessful('paymentId', 'paymentReference'),
      ).rejects.toThrow('Cart retrieval failed');
      expect(getCartMock).toHaveBeenCalled();
    });
  });

  describe('method createPaymentIntentStripe', () => {
    beforeEach(() => mockCartPaymentReads());

    test('should createPaymentIntent successful', async () => {
      const getCartMock = jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(mockGetCartResult());
      const getCtCustomerMock = jest
        .spyOn(StripeCustomerService.prototype, 'getCtCustomer')
        .mockResolvedValue(mockCtCustomerData);
      const getPaymentAmountMock = jest
        .spyOn(DefaultCartService.prototype, 'getPaymentAmount')
        .mockResolvedValue(mockGetPaymentAmount);
      const stripeCreatePaymentIntentMock = jest
        .spyOn(Stripe.prototype.paymentIntents, 'create')
        .mockReturnValue(Promise.resolve(mockStripeCreatePaymentResult));
      const handleCtPaymentCreationMock = jest
        .spyOn(CtPaymentCreationService.prototype, 'handleCtPaymentCreation')
        .mockResolvedValue(mockGetPaymentResult.id);

      const result = await stripePaymentService.createPaymentIntent();

      expect(result.clientSecret).toStrictEqual(mockStripeCreatePaymentResult.client_secret);
      expect(result).toBeDefined();
      expect(getCartMock).toHaveBeenCalled();
      expect(getCtCustomerMock).toHaveBeenCalled();
      expect(getPaymentAmountMock).toHaveBeenCalled();
      expect(stripeCreatePaymentIntentMock).toHaveBeenCalled();
      expect(handleCtPaymentCreationMock).toHaveBeenCalled();
    });

    // SB3-250: the one-time path shares stripeCustomerIdForPurchase; a shopper-written victim id is refused before
    // any PaymentIntent exists.
    test('a shopper-written victim Stripe customer is refused before any PaymentIntent is created (SB3-250)', async () => {
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(mockGetCartResult());
      jest.spyOn(StripeCustomerService.prototype, 'getCtCustomer').mockResolvedValue(mockCtCustomerData);
      jest.spyOn(DefaultCartService.prototype, 'getPaymentAmount').mockResolvedValue(mockGetPaymentAmount);
      (Stripe.prototype.customers.retrieve as jest.Mock).mockResolvedValue({
        id: mockStripeCustomerId,
        metadata: { ct_customer_id: 'victim-ct-customer-id' },
      } as never);
      const create = jest.spyOn(Stripe.prototype.paymentIntents, 'create');
      const ctPayment = jest.spyOn(CtPaymentCreationService.prototype, 'handleCtPaymentCreation');

      await expect(stripePaymentService.createPaymentIntent()).rejects.toBeInstanceOf(ErrorInvalidOperation);

      expect(Stripe.prototype.customers.retrieve).toHaveBeenCalledWith(mockStripeCustomerId);
      expect(create).not.toHaveBeenCalled();
      expect(ctPayment).not.toHaveBeenCalled();
    });

    test('should fail to create the payment intent', async () => {
      const error = new Error('Unexpected error calling Stripe API');
      const getCartMock = jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(mockGetCartResult());
      const getCtCustomerMock = jest
        .spyOn(StripeCustomerService.prototype, 'getCtCustomer')
        .mockResolvedValue(mockCtCustomerData);
      const getPaymentAmountMock = jest
        .spyOn(DefaultCartService.prototype, 'getPaymentAmount')
        .mockResolvedValue(mockGetPaymentAmount);
      const stripeApiMock = jest.spyOn(Stripe.prototype.paymentIntents, 'create').mockImplementation(() => {
        throw error;
      });
      const wrapStripeError = jest.spyOn(StripeClient, 'wrapStripeError').mockReturnValue(error);

      try {
        await stripePaymentService.createPaymentIntent();
      } catch (e) {
        expect(wrapStripeError).toHaveBeenCalledWith(e);
      }

      expect(getCartMock).toHaveBeenCalled();
      expect(getCtCustomerMock).toHaveBeenCalled();
      expect(getPaymentAmountMock).toHaveBeenCalled();
      expect(stripeApiMock).toHaveBeenCalled();
    });
  });

  /**
   * RELEASE GATE for the bank transfer feature (SB3-207).
   *
   * These tests pin the exact PaymentIntent create params produced when no bank transfer is
   * involved. Card, crypto, Boleto, Cash App and subscription flows all go through this same
   * call, so any unintended drift here is a regression in every existing payment method.
   *
   * Two assertions per case, deliberately:
   *   1. the exact KEY SET, via Object.keys — because toHaveBeenCalledWith/toEqual treat a key
   *      whose value is undefined as equal to an absent key. Without this, dropping
   *      `setup_future_usage: undefined` would pass silently.
   *   2. the VALUES, via toEqual.
   */
  describe('createPaymentIntent — PaymentIntent params (release gate)', () => {
    beforeEach(() => mockCartPaymentReads());

    type CreateParams = Stripe.PaymentIntentCreateParams;

    const BASE_KEYS = [
      'amount',
      'automatic_payment_methods',
      'capture_method',
      'currency',
      'customer',
      'metadata',
      'payment_method_options',
      'setup_future_usage',
    ].sort();

    // stripePaymentFlow is 'deferred', not omitted: in production the config IIFE always resolves to
    // 'deferred' when STRIPE_PAYMENT_FLOW is unset, never to undefined. Omitting it would run these
    // pins with flowType === undefined — a state the applyPiFirstOverride signature declares
    // impossible, reachable only through the cast below — leaving them correct by accident. Adding it
    // must not change a single assertion; if one moves, 'deferred' and undefined are not equivalent
    // and that is a finding, not a test detail.
    const mockConfig = (overrides: Partial<ReturnType<typeof Config.getConfig>> = {}) => {
      jest.spyOn(Config, 'getConfig').mockReturnValue({
        projectKey: 'test-project',
        stripeCaptureMethod: 'automatic',
        stripePaymentFlow: 'deferred',
        ...overrides,
      } as ReturnType<typeof Config.getConfig>);
    };

    const arrangeCreatePaymentIntent = (cart = mockGetCartResult()) => {
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(cart);
      jest.spyOn(StripeCustomerService.prototype, 'getCtCustomer').mockResolvedValue(mockCtCustomerData);
      jest.spyOn(DefaultCartService.prototype, 'getPaymentAmount').mockResolvedValue(mockGetPaymentAmount);
      jest
        .spyOn(CtPaymentCreationService.prototype, 'handleCtPaymentCreation')
        .mockResolvedValue(mockGetPaymentResult.id);
      return jest.spyOn(Stripe.prototype.paymentIntents, 'create').mockResolvedValue(mockStripeCreatePaymentResult);
    };

    const capturedParams = (createMock: ReturnType<typeof arrangeCreatePaymentIntent>): CreateParams =>
      createMock.mock.calls[0][0] as CreateParams;

    test('pins the default params — no behavior rules, no bank transfer', async () => {
      mockConfig();
      const createMock = arrangeCreatePaymentIntent();

      await stripePaymentService.createPaymentIntent();

      const params = capturedParams(createMock);
      expect(Object.keys(params).sort()).toEqual(BASE_KEYS);
      expect(params).toEqual({
        customer: mockStripeCustomerId,
        setup_future_usage: undefined,
        amount: 150000,
        currency: 'USD',
        automatic_payment_methods: { enabled: true },
        capture_method: 'automatic',
        metadata: {
          cart_id: expect.any(String),
          ct_project_key: 'test-project',
          ct_customer_id: mockCtCustomerId,
        },
        payment_method_options: { card: {} },
      });
      expect(createMock).toHaveBeenCalledWith(expect.anything(), { idempotencyKey: expect.any(String) });
    });

    test('pins that setup_future_usage stays PRESENT with an undefined value when a Stripe customer exists', async () => {
      // Composable keeps `setup_future_usage` in the object even when the value is undefined,
      // because it lives inside the `stripeCustomerId &&` spread rather than its own guard.
      // checkout guards it separately. Aligning the two is a deliberate non-goal of this change:
      // this assertion fails if anyone "tidies" composable into checkout's shape.
      mockConfig();
      const createMock = arrangeCreatePaymentIntent();

      await stripePaymentService.createPaymentIntent();

      const params = capturedParams(createMock);
      expect(Object.keys(params)).toContain('setup_future_usage');
      expect(params.setup_future_usage).toBeUndefined();
    });

    test('pins that setup_future_usage carries the global saved-payment-method value', async () => {
      mockConfig({ stripeSavedPaymentMethodConfig: { payment_method_save_usage: 'off_session' } });
      const createMock = arrangeCreatePaymentIntent();

      await stripePaymentService.createPaymentIntent();

      expect(capturedParams(createMock).setup_future_usage).toBe('off_session');
    });

    test('pins that no customer means neither customer nor setup_future_usage is sent', async () => {
      mockConfig();
      const createMock = arrangeCreatePaymentIntent();
      jest.spyOn(StripeCustomerService.prototype, 'getCtCustomer').mockResolvedValue(undefined);

      await stripePaymentService.createPaymentIntent();

      const params = capturedParams(createMock);
      expect(Object.keys(params).sort()).toEqual(
        BASE_KEYS.filter((k) => k !== 'customer' && k !== 'setup_future_usage'),
      );
    });

    test('pins the multicapture default inside payment_method_options', async () => {
      mockConfig({ stripeEnableMultiOperations: true });
      const createMock = arrangeCreatePaymentIntent();

      await stripePaymentService.createPaymentIntent();

      expect(capturedParams(createMock).payment_method_options).toEqual({
        card: { request_multicapture: 'if_available' },
      });
    });

    test('pins that a single tax calculation adds hooks and nothing else', async () => {
      mockConfig();
      const cart = mockGetCartResult();
      cart.custom = {
        type: { typeId: 'type', id: 'tax-type' },
        fields: { [CT_CUSTOM_FIELD_TAX_CALCULATIONS]: ['taxcalc_123'] },
      };
      const createMock = arrangeCreatePaymentIntent(cart);

      await stripePaymentService.createPaymentIntent();

      const params = capturedParams(createMock);
      expect(Object.keys(params).sort()).toEqual([...BASE_KEYS, 'hooks'].sort());
      expect(params.hooks).toEqual({ inputs: { tax: { calculation: 'taxcalc_123' } } });
    });

    test('pins that a client card.request_multicapture cannot replace the backend default', async () => {
      mockConfig({ stripeEnableMultiOperations: true });
      const createMock = arrangeCreatePaymentIntent();

      await stripePaymentService.createPaymentIntent({
        paymentMethodOptions: { card: { request_multicapture: 'never' } },
      });

      expect(capturedParams(createMock).payment_method_options).toEqual({
        card: { request_multicapture: 'if_available' },
      });
    });

    test('pins that the backend value wins when a kept storefront option shares its key with a backend default', async () => {
      // The storefront filter keeps no card option today, so the test above cannot tell the merge order apart.
      // This calls the merge directly with a kept option under the same key, so reverting the spread order fails.
      mockConfig({ stripeEnableMultiOperations: true });
      const merge = (
        stripePaymentService as unknown as {
          mergePaymentMethodOptions: (
            options?: Record<string, Record<string, unknown>>,
          ) => Stripe.PaymentIntentCreateParams.PaymentMethodOptions;
        }
      ).mergePaymentMethodOptions.bind(stripePaymentService);

      expect(merge({ card: { request_multicapture: 'never', extra: 1 } })).toEqual({
        card: { request_multicapture: 'if_available', extra: 1 },
      });
    });

    test('pins the exact payment_method_options for the allowed PIX and Boleto options, with no warning', async () => {
      // The creation idempotency key digests JSON.stringify of the params (ADR-030), so key order matters: a request
      // that sends only allowed options must produce the same bytes as before the storefront filter existed.
      mockConfig();
      const createMock = arrangeCreatePaymentIntent();

      await stripePaymentService.createPaymentIntent({
        paymentMethodOptions: { pix: { expires_after_seconds: 3600 }, boleto: { expires_after_days: 15 } },
      });

      expect(JSON.stringify(capturedParams(createMock).payment_method_options)).toBe(
        '{"card":{},"pix":{"expires_after_seconds":3600},"boleto":{"expires_after_days":15}}',
      );
      expect(Logger.log.warn).not.toHaveBeenCalledWith(
        'Removed payment method options a storefront request may not set.',
        expect.anything(),
      );
    });
  });

  /**
   * SB3-312: the POST /payments body comes from whoever holds the shopper's session. Only the allowlisted
   * pairs reach Stripe; everything else is removed with a warning that names it, and the request goes on.
   */
  describe('createPaymentIntent — storefront payment method options', () => {
    beforeEach(() => mockCartPaymentReads());

    const REMOVED_WARNING = 'Removed payment method options a storefront request may not set.';

    const mockConfig = (overrides: Partial<ReturnType<typeof Config.getConfig>> = {}) => {
      jest.spyOn(Config, 'getConfig').mockReturnValue({
        projectKey: 'test-project',
        stripeCaptureMethod: 'automatic',
        stripePaymentFlow: 'deferred',
        ...overrides,
      } as ReturnType<typeof Config.getConfig>);
    };

    const arrange = (cart = mockGetCartResult()) => {
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(cart);
      jest.spyOn(StripeCustomerService.prototype, 'getCtCustomer').mockResolvedValue(mockCtCustomerData);
      jest.spyOn(DefaultCartService.prototype, 'getPaymentAmount').mockResolvedValue(mockGetPaymentAmount);
      jest
        .spyOn(CtPaymentCreationService.prototype, 'handleCtPaymentCreation')
        .mockResolvedValue(mockGetPaymentResult.id);
      return jest.spyOn(Stripe.prototype.paymentIntents, 'create').mockResolvedValue(mockStripeCreatePaymentResult);
    };

    const paramsOf = (createMock: ReturnType<typeof arrange>) =>
      createMock.mock.calls[0][0] as Stripe.PaymentIntentCreateParams;

    const removedWarning = () =>
      (Logger.log.warn as jest.Mock).mock.calls.find(([message]) => message === REMOVED_WARNING)?.[1] as
        | { cartId: string; removedCount: number; removed: string[] }
        | undefined;

    test('a card.capture_method manual does not reach Stripe, and the merchant capture policy stays', async () => {
      mockConfig();
      const createMock = arrange();

      await stripePaymentService.createPaymentIntent({
        paymentMethodOptions: { card: { capture_method: 'manual' } },
      });

      expect(createMock).toHaveBeenCalled();
      const params = paramsOf(createMock);
      expect(params.capture_method).toBe('automatic');
      expect(params.payment_method_options).toEqual({ card: {} });
    });

    test.each([
      ['setup_future_usage', 'off_session'],
      ['moto', true],
      ['request_three_d_secure', 'any'],
      ['request_overcapture', 'if_available'],
      ['request_extended_authorization', 'if_available'],
      ['request_incremental_authorization', 'if_available'],
    ])('removes card.%s', async (option, value) => {
      mockConfig();
      const createMock = arrange();

      await stripePaymentService.createPaymentIntent({ paymentMethodOptions: { card: { [option]: value } } });

      expect(paramsOf(createMock).payment_method_options).toEqual({ card: {} });
      expect(removedWarning()?.removed).toEqual([`card.${option}`]);
    });

    test('removes klarna.preferred_locale and leaves no klarna key', async () => {
      mockConfig();
      const createMock = arrange();

      await stripePaymentService.createPaymentIntent({
        paymentMethodOptions: { klarna: { preferred_locale: 'de-DE' } },
      });

      expect(paramsOf(createMock).payment_method_options).not.toHaveProperty('klarna');
      expect(paramsOf(createMock).payment_method_options).toEqual({ card: {} });
    });

    test.each([
      ['a string', '3600'],
      ['an object', { nested: 1 }],
    ])('removes pix.expires_after_seconds given as %s', async (_kind, value) => {
      mockConfig();
      const createMock = arrange();

      await stripePaymentService.createPaymentIntent({
        paymentMethodOptions: { pix: { expires_after_seconds: value } },
      });

      expect(paramsOf(createMock).payment_method_options).toEqual({ card: {} });
      expect(removedWarning()?.removed).toEqual(['pix.expires_after_seconds']);
    });

    test('inherited names such as __proto__ and constructor match nothing and cause no error', async () => {
      mockConfig();
      const createMock = arrange();
      const paymentMethodOptions = JSON.parse(
        '{"__proto__":{"capture_method":"manual"},"constructor":{"prototype":1},"pix":{"hasOwnProperty":1,"expires_after_seconds":3600}}',
      ) as Record<string, Record<string, unknown>>;

      await expect(stripePaymentService.createPaymentIntent({ paymentMethodOptions })).resolves.toBeDefined();

      expect(paramsOf(createMock).payment_method_options).toEqual({ card: {}, pix: { expires_after_seconds: 3600 } });
      expect(({} as Record<string, unknown>).capture_method).toBeUndefined();
      expect(removedWarning()?.removed).toEqual([
        '__proto__.capture_method',
        'constructor.prototype',
        '(unrecognised name)',
      ]);
    });

    // The route schema checks a method's value only for names its pattern matches, and a name with a line
    // break escapes it: such a body answers 200 at the route and reaches the service as it is.
    test.each([
      ['null', null],
      ['a string', 'manual'],
      ['a number', 7],
      ['a boolean', true],
      ['a one-element array', ['manual']],
    ])('a method whose value is %s is removed and the request still succeeds', async (_kind, value) => {
      mockConfig();
      const createMock = arrange();
      const paymentMethodOptions = {
        'a\nb': value,
        pix: { expires_after_seconds: 3600 },
      } as unknown as Record<string, Record<string, unknown>>;

      await expect(stripePaymentService.createPaymentIntent({ paymentMethodOptions })).resolves.toBeDefined();

      expect(paramsOf(createMock).payment_method_options).toEqual({ card: {}, pix: { expires_after_seconds: 3600 } });
      expect(removedWarning()).toEqual({
        cartId: expect.any(String),
        removedCount: 1,
        removed: ['(unrecognised name)'],
      });
    });

    test('logs one warning with the cart id and the removed names, never their values', async () => {
      mockConfig();
      const cart = mockGetCartResult();
      arrange(cart);

      await stripePaymentService.createPaymentIntent({
        paymentMethodOptions: {
          card: { capture_method: 'manual', setup_future_usage: 'off_session' },
          pix: { expires_after_seconds: 3600 },
        },
      });

      expect(Logger.log.warn).toHaveBeenCalledWith(REMOVED_WARNING, {
        cartId: cart.id,
        removedCount: 2,
        removed: ['card.capture_method', 'card.setup_future_usage'],
      });
      const logged = JSON.stringify((Logger.log.warn as jest.Mock).mock.calls);
      expect(logged).not.toContain('manual');
      expect(logged).not.toContain('off_session');
    });

    test('caps the logged names at 20 and keeps only plain names of at most 64 characters per part', async () => {
      mockConfig();
      arrange();
      const many = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`opt_${i}`, 1]));

      await stripePaymentService.createPaymentIntent({ paymentMethodOptions: { card: many } });

      expect(removedWarning()?.removedCount).toBe(25);
      expect(removedWarning()?.removed).toHaveLength(20);

      jest.mocked(Logger.log.warn).mockClear();
      await stripePaymentService.createPaymentIntent({
        paymentMethodOptions: {
          card: { 'line\nbreak': 1, ['x'.repeat(65)]: 1 },
          card_present: { request_incremental_authorization_support: true },
        },
      });

      expect(removedWarning()?.removed).toEqual([
        '(unrecognised name)',
        '(unrecognised name)',
        'card_present.request_incremental_authorization_support',
      ]);
    });

    test('the allowlist holds no option that decides when or whether the money is collected', () => {
      const chargePolicyOptions = [
        'capture_method',
        'setup_future_usage',
        'moto',
        'request_multicapture',
        'request_overcapture',
        'request_extended_authorization',
        'request_incremental_authorization',
        'request_three_d_secure',
      ];

      for (const [, options] of STOREFRONT_PAYMENT_METHOD_OPTIONS) {
        for (const option of options) {
          expect(chargePolicyOptions).not.toContain(option);
        }
      }
      expect(STOREFRONT_PAYMENT_METHOD_OPTIONS.has('customer_balance')).toBe(false);
    });
  });

  describe('createPaymentIntent — per-cart behavior rules', () => {
    beforeEach(() => mockCartPaymentReads());

    const mockConfigWithRules = (
      rules: Record<string, Record<string, unknown>> | undefined,
      overrides: Partial<ReturnType<typeof Config.getConfig>> = {},
    ) => {
      jest.spyOn(Config, 'getConfig').mockReturnValue({
        projectKey: 'test-project',
        stripeCaptureMethod: 'automatic',
        // Same reasoning as mockConfig above: the production default is 'deferred', never undefined.
        // Cases that need the global pi_first pass it through `overrides`.
        stripePaymentFlow: 'deferred',
        stripePaymentBehaviorRules: rules,
        ...overrides,
      } as ReturnType<typeof Config.getConfig>);
    };

    const arrange = (cart = mockGetCartResult()) => {
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(cart);
      jest.spyOn(StripeCustomerService.prototype, 'getCtCustomer').mockResolvedValue(mockCtCustomerData);
      jest.spyOn(DefaultCartService.prototype, 'getPaymentAmount').mockResolvedValue(mockGetPaymentAmount);
      jest
        .spyOn(CtPaymentCreationService.prototype, 'handleCtPaymentCreation')
        .mockResolvedValue(mockGetPaymentResult.id);
      return jest.spyOn(Stripe.prototype.paymentIntents, 'create').mockResolvedValue(mockStripeCreatePaymentResult);
    };

    const paramsOf = (createMock: ReturnType<typeof arrange>) =>
      createMock.mock.calls[0][0] as Stripe.PaymentIntentCreateParams;

    test('a matching rule overrides capture_method', async () => {
      mockConfigWithRules({ MX: { captureMethod: 'manual' } });
      const createMock = arrange(mockGetCartWithCountry('MX'));

      await stripePaymentService.createPaymentIntent();

      expect(paramsOf(createMock).capture_method).toBe('manual');
    });

    test('a non-matching rule leaves capture_method at the global value', async () => {
      mockConfigWithRules({ MX: { captureMethod: 'manual' } });
      const createMock = arrange(mockGetCartWithCountry('DE'));

      await stripePaymentService.createPaymentIntent();

      expect(paramsOf(createMock).capture_method).toBe('automatic');
    });

    test('a rule reached via store.key overrides capture_method', async () => {
      mockConfigWithRules({ 'store-mx': { captureMethod: 'manual' } });
      const createMock = arrange(mockGetCartWithStoreKey('store-mx'));

      await stripePaymentService.createPaymentIntent();

      expect(paramsOf(createMock).capture_method).toBe('manual');
    });

    test('a rule keyed on a shipping-only country does NOT apply', async () => {
      // The shopper must not be able to select their own behavior rule by editing the shipping
      // address — the express shippingaddresschange handler writes it straight to the CT cart.
      mockConfigWithRules({ BR: { captureMethod: 'manual' } });
      const createMock = arrange(mockGetCartWithShippingCountryOnly('BR'));

      await stripePaymentService.createPaymentIntent();

      expect(paramsOf(createMock).capture_method).toBe('automatic');
    });

    test('a rule blanking setupFutureUsage removes the value but keeps the key', async () => {
      mockConfigWithRules(
        { DE: { setupFutureUsage: '' } },
        { stripeSavedPaymentMethodConfig: { payment_method_save_usage: 'off_session' } },
      );
      const createMock = arrange(mockGetCartWithCountry('DE'));

      await stripePaymentService.createPaymentIntent();

      const params = paramsOf(createMock);
      expect(Object.keys(params)).toContain('setup_future_usage');
      expect(params.setup_future_usage).toBeUndefined();
    });

    test.each(['none', 'null', 'undefined'])('setupFutureUsage %p is treated as "do not send"', async (value) => {
      mockConfigWithRules(
        { DE: { setupFutureUsage: value } },
        { stripeSavedPaymentMethodConfig: { payment_method_save_usage: 'off_session' } },
      );
      const createMock = arrange(mockGetCartWithCountry('DE'));

      await stripePaymentService.createPaymentIntent();

      expect(paramsOf(createMock).setup_future_usage).toBeUndefined();
    });

    test('a rule can raise setupFutureUsage when the global value is unset', async () => {
      mockConfigWithRules({ DE: { setupFutureUsage: 'on_session' } });
      const createMock = arrange(mockGetCartWithCountry('DE'));

      await stripePaymentService.createPaymentIntent();

      expect(paramsOf(createMock).setup_future_usage).toBe('on_session');
    });

    // An invalid setupFutureUsage no longer reaches this layer: getPaymentBehaviorConfig rejects
    // it at startup. See config.spec.ts, "should abort startup when setupFutureUsage is not a
    // recognized value".

    test('a rule that says nothing about setupFutureUsage passes the global value through untouched', async () => {
      // Structural byte-identity: the no-rule branch must return the global value without
      // normalizing it, so an odd global value keeps flowing exactly as it did pre-refactor.
      mockConfigWithRules(
        { DE: { captureMethod: 'manual' } },
        { stripeSavedPaymentMethodConfig: { payment_method_save_usage: 'off_session' } },
      );
      const createMock = arrange(mockGetCartWithCountry('DE'));

      await stripePaymentService.createPaymentIntent();

      expect(paramsOf(createMock).setup_future_usage).toBe('off_session');
    });

    test('undefined rules map leaves every param at its global value', async () => {
      mockConfigWithRules(undefined);
      const createMock = arrange(mockGetCartWithCountry('MX'));

      await stripePaymentService.createPaymentIntent();

      expect(paramsOf(createMock).capture_method).toBe('automatic');
    });

    describe('flowType / pi_first', () => {
      test('a rule with flowType pi_first suppresses setup_future_usage', async () => {
        mockConfigWithRules(
          { DE: { flowType: 'pi_first' } },
          { stripeSavedPaymentMethodConfig: { payment_method_save_usage: 'off_session' } },
        );
        const createMock = arrange(mockGetCartWithCountry('DE'));

        await stripePaymentService.createPaymentIntent();

        expect(paramsOf(createMock).setup_future_usage).toBeUndefined();
      });

      test('a rule with flowType pi_first outranks a setupFutureUsage in the same rule', async () => {
        // The rule asks for both. pi_first wins, because Stripe would reject the payment methods
        // pi_first exists for if setup_future_usage were present.
        mockConfigWithRules({ DE: { flowType: 'pi_first', setupFutureUsage: 'on_session' } });
        const createMock = arrange(mockGetCartWithCountry('DE'));

        await stripePaymentService.createPaymentIntent();

        expect(paramsOf(createMock).setup_future_usage).toBeUndefined();
      });

      test('the global STRIPE_PAYMENT_FLOW pi_first suppresses setup_future_usage with no rule at all', async () => {
        mockConfigWithRules(undefined, {
          stripePaymentFlow: 'pi_first',
          stripeSavedPaymentMethodConfig: { payment_method_save_usage: 'off_session' },
        });
        const createMock = arrange(mockGetCartWithCountry('DE'));

        await stripePaymentService.createPaymentIntent();

        expect(paramsOf(createMock).setup_future_usage).toBeUndefined();
      });

      test('a rule with flowType deferred overrides a global pi_first and restores the value', async () => {
        mockConfigWithRules(
          { DE: { flowType: 'deferred' } },
          {
            stripePaymentFlow: 'pi_first',
            stripeSavedPaymentMethodConfig: { payment_method_save_usage: 'off_session' },
          },
        );
        const createMock = arrange(mockGetCartWithCountry('DE'));

        await stripePaymentService.createPaymentIntent();

        expect(paramsOf(createMock).setup_future_usage).toBe('off_session');
      });

      test('a non-matching flowType rule leaves setup_future_usage at the global value', async () => {
        mockConfigWithRules(
          { MX: { flowType: 'pi_first' } },
          { stripeSavedPaymentMethodConfig: { payment_method_save_usage: 'off_session' } },
        );
        const createMock = arrange(mockGetCartWithCountry('DE'));

        await stripePaymentService.createPaymentIntent();

        expect(paramsOf(createMock).setup_future_usage).toBe('off_session');
      });

      test('logs a rule-sourced discard, naming the rule key', async () => {
        // The suppression is invisible to the shopper, so this log is the only trace. Asserted rather
        // than assumed, because a merchant setting both fields on one rule loses the mandate silently.
        mockConfigWithRules({ DE: { flowType: 'pi_first', setupFutureUsage: 'off_session' } });
        arrange(mockGetCartWithCountry('DE'));

        await stripePaymentService.createPaymentIntent();

        expect(Logger.log.info).toHaveBeenCalledWith(
          'PaymentIntent setup_future_usage is discarded because the cart resolves to pi_first.',
          expect.objectContaining({ valueSource: 'rule', ruleKey: 'DE', discardedValue: 'off_session' }),
        );
      });

      test('logs a global-sourced discard WITHOUT a rule key, when the rule only carries flowType', async () => {
        // The distinguishing case. The previous test sets both fields on one rule, so it cannot tell
        // provenance apart. Here the rule supplies only flowType and the discarded value comes from
        // STRIPE_SAVED_PAYMENT_METHODS_CONFIG — naming 'DE' would send an operator to inspect a rule
        // that never carried a setupFutureUsage at all.
        mockConfigWithRules(
          { DE: { flowType: 'pi_first' } },
          { stripeSavedPaymentMethodConfig: { payment_method_save_usage: 'off_session' } },
        );
        arrange(mockGetCartWithCountry('DE'));

        await stripePaymentService.createPaymentIntent();

        const discardLog = jest
          .mocked(Logger.log.info)
          .mock.calls.find(
            ([message]) =>
              message === 'PaymentIntent setup_future_usage is discarded because the cart resolves to pi_first.',
          );
        expect(discardLog).toBeDefined();
        expect(discardLog![1]).toEqual(
          expect.objectContaining({ valueSource: 'global', discardedValue: 'off_session' }),
        );
        expect(discardLog![1]).not.toHaveProperty('ruleKey');
      });

      test('a rule whose setupFutureUsage is a disabling spelling leaves nothing to discard', async () => {
        // resolveSetupFutureUsage already returns undefined for '', 'none', 'null', 'undefined', so
        // the discard log must not fire — this pins the boundary the valueSource condition mirrors.
        mockConfigWithRules(
          { DE: { flowType: 'pi_first', setupFutureUsage: 'none' } },
          { stripeSavedPaymentMethodConfig: { payment_method_save_usage: 'off_session' } },
        );
        arrange(mockGetCartWithCountry('DE'));

        await stripePaymentService.createPaymentIntent();

        expect(Logger.log.info).not.toHaveBeenCalledWith(
          'PaymentIntent setup_future_usage is discarded because the cart resolves to pi_first.',
          expect.anything(),
        );
      });

      test('does not log a discard when there was no value to discard', async () => {
        mockConfigWithRules({ DE: { flowType: 'pi_first' } });
        arrange(mockGetCartWithCountry('DE'));

        await stripePaymentService.createPaymentIntent();

        expect(Logger.log.info).not.toHaveBeenCalledWith(
          'PaymentIntent setup_future_usage is discarded because the cart resolves to pi_first.',
          expect.anything(),
        );
      });

      test('pi_first changes the VALUE of setup_future_usage but never the param KEY SET', async () => {
        // Extends the release gate in its own spirit: suppression must not reshape the object.
        // toEqual treats a key with an undefined value as absent, so the key set is asserted
        // separately or dropping the key entirely would pass silently.
        mockConfigWithRules(
          { DE: { flowType: 'pi_first' } },
          { stripeSavedPaymentMethodConfig: { payment_method_save_usage: 'off_session' } },
        );
        const createMock = arrange(mockGetCartWithCountry('DE'));

        await stripePaymentService.createPaymentIntent();

        const params = paramsOf(createMock);
        expect(Object.keys(params)).toContain('setup_future_usage');
        expect(params.setup_future_usage).toBeUndefined();
      });
    });
  });

  /**
   * Bank transfer (customer_balance) PaymentIntent params — SB3-207 P3.
   *
   * Every expectation here was measured against the Stripe API on 2026-08-05 before being written.
   * The release gate above still owns the "no bank transfer involved" case; this suite owns the
   * eligible case AND the negatives that keep the rail off carts that did not earn it.
   */
  describe('createPaymentIntent — bank transfer (customer_balance)', () => {
    beforeEach(() => mockCartPaymentReads());

    const mockBankTransferConfig = (
      rules: Record<string, Record<string, unknown>> | undefined,
      overrides: Partial<ReturnType<typeof Config.getConfig>> = {},
    ) => {
      jest.spyOn(Config, 'getConfig').mockReturnValue({
        projectKey: 'test-project',
        stripeCaptureMethod: 'automatic',
        stripePaymentFlow: 'deferred',
        stripePaymentBehaviorRules: rules,
        ...overrides,
      } as ReturnType<typeof Config.getConfig>);
    };

    /**
     * The guest case is spelled `'guest'` rather than `undefined` deliberately. A default parameter
     * fires on an EXPLICIT `undefined` too, so `arrangeBankTransfer(cart, 'USD', undefined)` would
     * silently arrange a fully-customered cart and then assert the negative — a test that passes while
     * proving nothing. Caught exactly that way in review. A sentinel makes the guest case
     * unrepresentable-as-an-accident.
     */
    const arrangeBankTransfer = (
      cart = mockGetCartWithCountry('US'),
      currencyCode = 'USD',
      customer: Customer | 'guest' = mockCtCustomerData,
    ) => {
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(cart);
      jest
        .spyOn(StripeCustomerService.prototype, 'getCtCustomer')
        .mockResolvedValue(customer === 'guest' ? undefined : customer);
      jest
        .spyOn(DefaultCartService.prototype, 'getPaymentAmount')
        .mockResolvedValue({ ...mockGetPaymentAmount, currencyCode });
      jest
        .spyOn(CtPaymentCreationService.prototype, 'handleCtPaymentCreation')
        .mockResolvedValue(mockGetPaymentResult.id);
      return jest.spyOn(Stripe.prototype.paymentIntents, 'create').mockResolvedValue(mockStripeCreatePaymentResult);
    };

    const paramsOfBankTransfer = (createMock: ReturnType<typeof arrangeBankTransfer>) =>
      createMock.mock.calls[0][0] as Stripe.PaymentIntentCreateParams;

    describe('the EUR IBAN override', () => {
      test('sets the EU variant and the configured country for a EUR cart', async () => {
        mockBankTransferConfig({ DE: { euBankTransferCountry: 'DE' } });
        const createMock = arrangeBankTransfer(mockGetCartWithCountry('DE'), 'EUR');

        await stripePaymentService.createPaymentIntent();

        expect(paramsOfBankTransfer(createMock).payment_method_options?.customer_balance).toEqual({
          funding_type: 'bank_transfer',
          bank_transfer: { type: 'eu_bank_transfer', eu_bank_transfer: { country: 'DE' } },
        });
      });

      test('adds a key INSIDE payment_method_options and never to the params object', async () => {
        // The release gate restated: this feature widens payment_method_options, it does not reshape
        // the PaymentIntent params. If BASE_KEYS moves, default behavior moved with it.
        mockBankTransferConfig({ DE: { euBankTransferCountry: 'DE' } });
        const createMock = arrangeBankTransfer(mockGetCartWithCountry('DE'), 'EUR');

        await stripePaymentService.createPaymentIntent();

        expect(Object.keys(paramsOfBankTransfer(createMock)).sort()).toEqual(
          [
            'amount',
            'automatic_payment_methods',
            'capture_method',
            'currency',
            'customer',
            'metadata',
            'payment_method_options',
            'setup_future_usage',
          ].sort(),
        );
      });

      test('leaves capture_method and setup_future_usage exactly as configured', async () => {
        // The forces are GONE. A market that wants the rail sets captureMethod itself; the connector no
        // longer rewrites a merchant's capture policy to restore a rail they never asked for, which
        // would have changed capture for every other method on the same cart.
        mockBankTransferConfig(
          { DE: { euBankTransferCountry: 'DE' } },
          {
            stripeCaptureMethod: 'manual',
            stripeSavedPaymentMethodConfig: { payment_method_save_usage: 'off_session' },
          },
        );
        const createMock = arrangeBankTransfer(mockGetCartWithCountry('DE'), 'EUR');

        await stripePaymentService.createPaymentIntent();

        const params = paramsOfBankTransfer(createMock);
        expect(params.capture_method).toBe('manual');
        expect(params.setup_future_usage).toBe('off_session');
      });

      test('preserves automatic_async rather than downgrading it', async () => {
        // Measured 2026-08-05: a PaymentIntent with capture_method 'automatic_async' still resolves
        // customer_balance in payment_method_types, so there was never anything to correct.
        mockBankTransferConfig({ DE: { euBankTransferCountry: 'DE' } }, { stripeCaptureMethod: 'automatic_async' });
        const createMock = arrangeBankTransfer(mockGetCartWithCountry('DE'), 'EUR');

        await stripePaymentService.createPaymentIntent();

        expect(paramsOfBankTransfer(createMock).capture_method).toBe('automatic_async');
      });
    });

    describe('the carts Stripe is left to decide for', () => {
      // None of these is an error or a disabled feature: bank transfer still works on every one of
      // them, using the variant Stripe derives from the currency. What they share is that the connector
      // sends no customer_balance options, because there is no IBAN country to impose.
      test('a USD cart gets no options at all — Stripe derives us_bank_transfer', async () => {
        mockBankTransferConfig(undefined);
        const createMock = arrangeBankTransfer();

        await stripePaymentService.createPaymentIntent();

        expect(paramsOfBankTransfer(createMock).payment_method_options).not.toHaveProperty('customer_balance');
      });

      test('a EUR cart with no configured country gets no options — Stripe defaults to an IE IBAN', async () => {
        // This used to THROW, refusing a checkout Stripe would have completed.
        mockBankTransferConfig({ DE: { captureMethod: 'automatic' } });
        const createMock = arrangeBankTransfer(mockGetCartWithCountry('DE'), 'EUR');

        await stripePaymentService.createPaymentIntent();

        expect(paramsOfBankTransfer(createMock).payment_method_options).not.toHaveProperty('customer_balance');
      });

      test('a USD cart in a market configured for EUR does not receive the EU variant', async () => {
        // One store-key rule can match carts in several currencies. Sending eu_bank_transfer on a USD
        // PaymentIntent would be a 400 from Stripe.
        mockBankTransferConfig({ US: { euBankTransferCountry: 'DE' } });
        const createMock = arrangeBankTransfer();

        await stripePaymentService.createPaymentIntent();

        expect(paramsOfBankTransfer(createMock).payment_method_options).not.toHaveProperty('customer_balance');
      });

      test('a guest cart is untouched, and is left for Stripe to reject if it offers the rail', async () => {
        // customer_balance requires a customer at Stripe's end. The connector no longer models that as
        // its own eligibility rule — it simply has no IBAN to impose on a cart with no configured
        // country, and Stripe will not surface the rail without a customer anyway.
        mockBankTransferConfig({ US: { euBankTransferCountry: 'DE' } });
        const createMock = arrangeBankTransfer(mockGetCartWithCountry('US'), 'USD', 'guest');

        await stripePaymentService.createPaymentIntent();

        expect(paramsOfBankTransfer(createMock).payment_method_options).not.toHaveProperty('customer_balance');
      });

      test('a rule reachable ONLY through the shopper-typed billing country stays off (KI-046)', async () => {
        // Still the whole reason euBankTransferCountry resolves through resolveTrustedPaymentBehavior.
        // If this ever passes, a shopper chooses which of the merchant's bank accounts they wire to by
        // typing a billing country.
        mockBankTransferConfig({ DE: { euBankTransferCountry: 'DE' } });
        const createMock = arrangeBankTransfer(mockGetCartWithBillingCountryOnly('DE'), 'EUR');

        await stripePaymentService.createPaymentIntent();

        expect(paramsOfBankTransfer(createMock).payment_method_options).not.toHaveProperty('customer_balance');
      });

      test('a rule reachable only through the shipping country stays off', async () => {
        mockBankTransferConfig({ DE: { euBankTransferCountry: 'DE' } });
        const createMock = arrangeBankTransfer(mockGetCartWithShippingCountryOnly('DE'), 'EUR');

        await stripePaymentService.createPaymentIntent();

        expect(paramsOfBankTransfer(createMock).payment_method_options).not.toHaveProperty('customer_balance');
      });
    });

    describe('the client cannot dictate the IBAN', () => {
      test('discards a client-supplied customer_balance instead of honouring it', async () => {
        // The browser holds the client_secret and can post arbitrary paymentMethodOptions, so an
        // unguarded merge would let it choose the destination account. It is dropped, not merged.
        mockBankTransferConfig(undefined);
        const createMock = arrangeBankTransfer();

        await stripePaymentService.createPaymentIntent({
          paymentMethodOptions: {
            customer_balance: {
              funding_type: 'bank_transfer',
              bank_transfer: { type: 'eu_bank_transfer', eu_bank_transfer: { country: 'NL' } },
            },
          },
        });

        expect(paramsOfBankTransfer(createMock).payment_method_options).not.toHaveProperty('customer_balance');
      });

      test('replaces the client customer_balance with the merchant rule — no deep merge', async () => {
        // A deep merge would leave the client's nested eu_bank_transfer.country underneath the
        // merchant's bank_transfer.type, which is exactly the value being protected.
        mockBankTransferConfig({ DE: { euBankTransferCountry: 'DE' } });
        const createMock = arrangeBankTransfer(mockGetCartWithCountry('DE'), 'EUR');

        await stripePaymentService.createPaymentIntent({
          paymentMethodOptions: {
            customer_balance: {
              funding_type: 'bank_transfer',
              bank_transfer: { type: 'eu_bank_transfer', eu_bank_transfer: { country: 'NL' } },
              requested_address_types: ['iban'],
            },
          },
        });

        expect(paramsOfBankTransfer(createMock).payment_method_options?.customer_balance).toEqual({
          funding_type: 'bank_transfer',
          bank_transfer: { type: 'eu_bank_transfer', eu_bank_transfer: { country: 'DE' } },
        });
      });

      test('creates the PaymentIntent rather than rejecting the checkout', async () => {
        // Previously an unrecognised customer_balance threw before paymentIntents.create. Dropping the
        // key changes no outcome the shopper can see, so refusing the sale was the wrong trade.
        mockBankTransferConfig(undefined);
        const createMock = arrangeBankTransfer();

        await stripePaymentService.createPaymentIntent({
          paymentMethodOptions: { customer_balance: { funding_type: 'bank_transfer' } },
        });

        expect(createMock).toHaveBeenCalled();
      });

      test('logs the discard with the cart id and never the options themselves', async () => {
        mockBankTransferConfig(undefined);
        arrangeBankTransfer();

        await stripePaymentService.createPaymentIntent({
          paymentMethodOptions: { customer_balance: { funding_type: 'bank_transfer' } },
        });

        expect(Logger.log.warn).toHaveBeenCalledWith(
          'Discarded a client-supplied customer_balance payment method option.',
          { cartId: expect.any(String) },
        );
      });

      test('leaves other payment methods the client configured untouched', async () => {
        mockBankTransferConfig({ DE: { euBankTransferCountry: 'DE' } });
        const createMock = arrangeBankTransfer(mockGetCartWithCountry('DE'), 'EUR');

        await stripePaymentService.createPaymentIntent({
          paymentMethodOptions: {
            customer_balance: { funding_type: 'bank_transfer' },
            pix: { expires_after_seconds: 3600 },
          },
        });

        expect(paramsOfBankTransfer(createMock).payment_method_options?.pix).toEqual({
          expires_after_seconds: 3600,
        });
      });
    });
  });

  describe('method initializeCartPayment', () => {
    test('should return the configuration element and create in the cart a payment "Authorization" as "Initial"', async () => {
      const getCartMock = jest.spyOn(CartClient, 'getCartExpanded').mockResolvedValue(mockGetCartResult());
      const getPaymentAmountMock = jest
        .spyOn(DefaultCartService.prototype, 'getPaymentAmount')
        .mockResolvedValue(mockGetPaymentAmount);
      const paymentModeMock = jest
        .spyOn(StripeSubscriptionService.prototype, 'getPaymentMode')
        .mockReturnValue('payment');
      const result = await stripePaymentService.initializeCartPayment('paymentElement');

      expect(result.cartInfo.currency).toStrictEqual(mockGetPaymentAmount.currencyCode);
      expect(result.cartInfo.amount).toStrictEqual(mockGetPaymentAmount.centAmount);
      expect(result).toBeDefined();

      // Or check that the relevant mocks have been called
      expect(getCartMock).toHaveBeenCalled();
      expect(getPaymentAmountMock).toHaveBeenCalled();
      expect(paymentModeMock).toHaveBeenCalled();
      expect(Logger.log.info).toHaveBeenCalled();
    });

    describe('flowType in the response', () => {
      // flowType must reach the /config-element response, not just be resolved internally:
      // ConfigElementResponseSchema is the Fastify 200 response schema, so a field the schema does
      // not declare is stripped from the wire. See dtos/stripe-payment.dto.ts.

      const arrangeConfigElement = (cart = mockGetCartResult()) => {
        jest.spyOn(CartClient, 'getCartExpanded').mockResolvedValue(cart);
        jest.spyOn(DefaultCartService.prototype, 'getPaymentAmount').mockResolvedValue(mockGetPaymentAmount);
        jest.spyOn(StripeSubscriptionService.prototype, 'getPaymentMode').mockReturnValue('payment');
      };

      const mockConfigElementConfig = (overrides: Partial<ReturnType<typeof Config.getConfig>> = {}) => {
        jest.spyOn(Config, 'getConfig').mockReturnValue({
          stripeCaptureMethod: 'automatic',
          stripeSavedPaymentMethodConfig: {},
          stripeLayout: '{"type":"tabs","defaultCollapsed":false}',
          stripeCollectBillingAddress: 'auto',
          // The production default, never undefined — same reasoning as mockConfig further up.
          stripePaymentFlow: 'deferred',
          ...overrides,
        } as ReturnType<typeof Config.getConfig>);
      };

      test('defaults to deferred through the real config when nothing is configured', async () => {
        arrangeConfigElement();

        const result = await stripePaymentService.initializeCartPayment('paymentElement');

        expect(result.flowType).toBe('deferred');
      });

      test('reports the global STRIPE_PAYMENT_FLOW', async () => {
        mockConfigElementConfig({ stripePaymentFlow: 'pi_first' });
        arrangeConfigElement();

        const result = await stripePaymentService.initializeCartPayment('paymentElement');

        expect(result.flowType).toBe('pi_first');
      });

      test('a matching rule overrides the global flowType', async () => {
        mockConfigElementConfig({
          stripePaymentFlow: 'deferred',
          stripePaymentBehaviorRules: { DE: { flowType: 'pi_first' } },
        });
        arrangeConfigElement(mockGetCartWithCountry('DE'));

        const result = await stripePaymentService.initializeCartPayment('paymentElement');

        expect(result.flowType).toBe('pi_first');
      });

      test('a non-matching rule leaves flowType at the global value', async () => {
        mockConfigElementConfig({
          stripePaymentFlow: 'deferred',
          stripePaymentBehaviorRules: { MX: { flowType: 'pi_first' } },
        });
        arrangeConfigElement(mockGetCartWithCountry('DE'));

        const result = await stripePaymentService.initializeCartPayment('paymentElement');

        expect(result.flowType).toBe('deferred');
      });

      test('pi_first suppresses setupFutureUsage in the response', async () => {
        // Stripe rejects { clientSecret } together with setupFutureUsage on the Elements instance,
        // and the enabler builds elements() from this response.
        mockConfigElementConfig({
          stripePaymentFlow: 'pi_first',
          stripeSavedPaymentMethodConfig: { payment_method_save_usage: 'off_session' },
        });
        arrangeConfigElement();

        const result = await stripePaymentService.initializeCartPayment('paymentElement');

        expect(result.setupFutureUsage).toBeUndefined();
      });

      test('deferred passes setupFutureUsage through to the response', async () => {
        mockConfigElementConfig({
          stripePaymentFlow: 'deferred',
          stripeSavedPaymentMethodConfig: { payment_method_save_usage: 'off_session' },
        });
        arrangeConfigElement();

        const result = await stripePaymentService.initializeCartPayment('paymentElement');

        expect(result.setupFutureUsage).toBe('off_session');
      });

      // FU-SB3-208-5: Stripe.js rejects a confirmation whose Elements capture_method differs from the
      // PaymentIntent's, so this response must carry the capture method createPaymentIntent uses.
      test("a matching rule's captureMethod reaches the response and the log, as it reaches the PaymentIntent", async () => {
        mockConfigElementConfig({
          stripeCaptureMethod: 'automatic',
          stripePaymentBehaviorRules: { DE: { captureMethod: 'manual' } },
        });
        arrangeConfigElement(mockGetCartWithCountry('DE'));

        const result = await stripePaymentService.initializeCartPayment('paymentElement');

        expect(result.captureMethod).toBe('manual');
        expect(Logger.log.info).toHaveBeenCalledWith(
          'Cart and paymentElement config retrieved.',
          expect.objectContaining({ stripeCaptureMethod: 'manual', behaviorRuleApplied: true }),
        );
      });

      test('a non-matching rule leaves captureMethod at the global value', async () => {
        mockConfigElementConfig({
          stripeCaptureMethod: 'automatic',
          stripePaymentBehaviorRules: { MX: { captureMethod: 'manual' } },
        });
        arrangeConfigElement(mockGetCartWithCountry('DE'));

        const result = await stripePaymentService.initializeCartPayment('paymentElement');

        expect(result.captureMethod).toBe('automatic');
      });

      test('a rule selected by the billing country sets captureMethod but not flowType, as on the PaymentIntent', async () => {
        // captureMethod comes from the bounded half and flowType from the trusted half of
        // resolveCartBehavior, the same halves createPaymentIntent reads them from (KI-046, KI-048).
        mockConfigElementConfig({
          stripeCaptureMethod: 'automatic',
          stripePaymentFlow: 'deferred',
          stripePaymentBehaviorRules: { DE: { captureMethod: 'manual', flowType: 'pi_first' } },
        });
        arrangeConfigElement(mockGetCartWithBillingCountryOnly('DE'));

        const result = await stripePaymentService.initializeCartPayment('paymentElement');

        expect(result.captureMethod).toBe('manual');
        expect(result.flowType).toBe('deferred');
      });
    });
  });

  describe('method processStripeEvent', () => {
    test('should call updatePayment for a payment_intent succeeded manual event', async () => {
      const mockEvent: Stripe.Event = mockEvent__paymentIntent_succeeded_captureMethodManual;

      const test = {
        id: 'paymentId',
        pspReference: 'paymentIntentId',
        paymentMethod: 'payment',
        transactions: [
          {
            type: PaymentTransactions.AUTHORIZATION,
            state: PaymentStatus.FAILURE,
            amount: {
              centAmount: 1232,
              currencyCode: 'USD',
            },
          },
        ],
      };
      const mockStripeEventConverter = jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(test);
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));

      await stripePaymentService.processStripeEvent(mockEvent);

      expect(mockStripeEventConverter).toHaveBeenCalled();
      expect(updatePaymentMock).toHaveBeenCalledTimes(1);
    });

    test('should update payment for charge succeeded with empty transactions', async () => {
      const mockEvent: Stripe.Event = {
        ...mockEvent__charge_succeeded_notCaptured,
      };

      const mockUpdateData = {
        id: 'paymentId',
        pspReference: 'paymentIntentId',
        paymentMethod: 'payment',
        transactions: [],
      };

      const mockStripeEventConverter = jest
        .spyOn(StripeEventConverter.prototype, 'convert')
        .mockReturnValue(mockUpdateData);

      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValueOnce(Promise.resolve(mockGetPaymentResult))
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));

      const hasTransactionInStateMock = jest
        .spyOn(DefaultPaymentService.prototype, 'hasTransactionInState')
        .mockReturnValue(true);

      await stripePaymentService.processStripeEvent(mockEvent);

      expect(mockStripeEventConverter).toHaveBeenCalledWith(mockEvent);
      expect(updatePaymentMock).toHaveBeenCalled();
      expect(hasTransactionInStateMock).toHaveBeenCalled();
      expect(Logger.log.info).toHaveBeenCalledWith('Payment information updated', expect.any(Object));
    });

    test('should update payment for charge succeeded with empty transactions but no initial auth', async () => {
      // Mock a charge succeeded event
      const mockEvent: Stripe.Event = {
        ...mockEvent__charge_succeeded_notCaptured,
      };

      // Mock empty transactions to trigger the specific branch
      const mockUpdateData = {
        id: 'paymentId',
        pspReference: 'chargeId',
        paymentMethod: 'payment',
        transactions: [], // Empty transactions to trigger the if branch
      };

      // Set up mocks
      const mockStripeEventConverter = jest
        .spyOn(StripeEventConverter.prototype, 'convert')
        .mockReturnValue(mockUpdateData);

      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));

      const hasTransactionInStateMock = jest
        .spyOn(DefaultPaymentService.prototype, 'hasTransactionInState')
        .mockReturnValue(false); // No initial authorization present

      // Execute the method
      await stripePaymentService.processStripeEvent(mockEvent);

      // Verify mocks were called
      expect(mockStripeEventConverter).toHaveBeenCalledWith(mockEvent);
      expect(updatePaymentMock).toHaveBeenCalledTimes(1);
      expect(hasTransactionInStateMock).toHaveBeenCalled();

      // Verify we don't call updatePayment a second time
      expect(updatePaymentMock.mock.calls[0][0]).toEqual(mockUpdateData);

      expect(Logger.log.info).toHaveBeenCalledWith('Payment information updated', expect.any(Object));
    });

    test('should process payment_intent.succeeded as happy path when cart total matches and create order', async () => {
      const mockEvent: Stripe.Event = mockEvent__paymentIntent_succeeded_captureMethodManual;

      const test = {
        id: 'paymentId',
        pspReference: 'paymentIntentId',
        paymentMethod: 'payment',
        transactions: [],
      };
      // Fixture PI: amount = amount_received = 13200, currency 'mxn'. Cart total matches → order created.
      const mockCart = {
        id: 'mock-cart-id',
        version: 1,
        cartState: 'Frozen',
        totalPrice: { centAmount: 13200, currencyCode: 'mxn' },
      } as Cart;

      const mockStripeEventConverter = jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(test);
      jest.spyOn(DefaultCartService.prototype, 'getCartByPaymentId').mockResolvedValue(mockCart);
      jest.spyOn(Stripe.prototype.charges, 'retrieve').mockResolvedValue({} as Stripe.Response<Stripe.Charge>);
      const createOrderSpy = jest.spyOn(StripePaymentService.prototype, 'createOrder').mockResolvedValue();

      await stripePaymentService.processStripeEvent(mockEvent);

      expect(mockStripeEventConverter).toHaveBeenCalled();
      expect(createOrderSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          cart: expect.anything(),
          paymentIntentId: 'paymentIntentId',
        }),
      );
      expect(Logger.log.error).not.toHaveBeenCalledWith(
        expect.stringContaining('underpayment guard'),
        expect.any(Object),
      );
    });

    test('should use taxedPrice.totalGross over totalPrice when validating the succeeded amount', async () => {
      const mockEvent: Stripe.Event = mockEvent__paymentIntent_succeeded_captureMethodManual;

      const test = {
        id: 'paymentId',
        pspReference: 'paymentIntentId',
        paymentMethod: 'payment',
        transactions: [],
      };
      // totalPrice would mismatch (999), but taxedPrice.totalGross matches the PI (13200) → order created.
      const mockCart = {
        id: 'mock-cart-id',
        version: 1,
        cartState: 'Frozen',
        totalPrice: { centAmount: 999, currencyCode: 'mxn' },
        taxedPrice: { totalGross: { centAmount: 13200, currencyCode: 'mxn' } },
      } as Cart;

      jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(test);
      jest.spyOn(DefaultCartService.prototype, 'getCartByPaymentId').mockResolvedValue(mockCart);
      jest.spyOn(Stripe.prototype.charges, 'retrieve').mockResolvedValue({} as Stripe.Response<Stripe.Charge>);
      const createOrderSpy = jest.spyOn(StripePaymentService.prototype, 'createOrder').mockResolvedValue();

      await stripePaymentService.processStripeEvent(mockEvent);

      expect(createOrderSpy).toHaveBeenCalled();
    });

    test('should NOT create an order when the paid amount does not match the current cart total (underpayment guard)', async () => {
      const mockEvent: Stripe.Event = mockEvent__paymentIntent_succeeded_captureMethodManual;

      const test = {
        id: 'paymentId',
        pspReference: 'paymentIntentId',
        paymentMethod: 'payment',
        transactions: [],
      };
      // Cart was mutated to a larger total (99900) after the PI was created at 13200 → underpayment.
      const mockCart = {
        id: 'mock-cart-id',
        version: 1,
        cartState: 'Active',
        totalPrice: { centAmount: 99900, currencyCode: 'mxn' },
      } as Cart;

      jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(test);
      jest.spyOn(DefaultCartService.prototype, 'getCartByPaymentId').mockResolvedValue(mockCart);
      const chargesRetrieveSpy = jest
        .spyOn(Stripe.prototype.charges, 'retrieve')
        .mockResolvedValue({} as Stripe.Response<Stripe.Charge>);
      const createOrderSpy = jest.spyOn(StripePaymentService.prototype, 'createOrder').mockResolvedValue();

      await stripePaymentService.processStripeEvent(mockEvent);

      expect(createOrderSpy).not.toHaveBeenCalled();
      expect(chargesRetrieveSpy).not.toHaveBeenCalled();
      expect(Logger.log.error).toHaveBeenCalledWith(
        'payment_intent.succeeded: paid amount/currency does not match the current cart total — order NOT created (underpayment guard).',
        expect.objectContaining({
          ctCartId: 'mock-cart-id',
          stripeAmount: 13200,
          cartTotalCentAmount: 99900,
        }),
      );
    });

    // Characterisation of the pre-mutation guard's remaining branches. Before these, only a larger cart
    // total was driven, so the currency half, the settlement-completeness half and the case-insensitive
    // currency match could each change without a failing test.
    describe('pre-mutation guard — every branch of the comparison', () => {
      const converted = {
        id: 'paymentId',
        pspReference: 'paymentIntentId',
        paymentMethod: 'payment',
        transactions: [],
      };
      const cartAt = (centAmount: number, currencyCode: string) =>
        ({ id: 'mock-cart-id', version: 1, cartState: 'Active', totalPrice: { centAmount, currencyCode } }) as Cart;
      const eventWith = (pi: Partial<Stripe.PaymentIntent>): Stripe.Event => ({
        ...mockEvent__paymentIntent_succeeded_captureMethodManual,
        data: { object: { ...mockEvent__paymentIntent_succeeded_captureMethodManual.data.object, ...pi } },
      });
      const run = async (event: Stripe.Event, cart: Cart) => {
        jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(converted);
        jest.spyOn(DefaultCartService.prototype, 'getCartByPaymentId').mockResolvedValue(cart);
        jest.spyOn(Stripe.prototype.charges, 'retrieve').mockResolvedValue({} as Stripe.Response<Stripe.Charge>);
        jest.spyOn(StripePaymentService.prototype, 'updateCartAddress').mockResolvedValue(cart);
        const createOrderSpy = jest.spyOn(StripePaymentService.prototype, 'createOrder').mockResolvedValue();
        await stripePaymentService.processStripeEvent(event);
        return createOrderSpy;
      };
      const GUARD_A =
        'payment_intent.succeeded: paid amount/currency does not match the current cart total — order NOT created (underpayment guard).';

      test('refuses an equal amount in a different currency', async () => {
        const createOrderSpy = await run(
          eventWith({ amount: 13200, amount_received: 13200, currency: 'mxn' }),
          cartAt(13200, 'usd'),
        );

        expect(createOrderSpy).not.toHaveBeenCalled();
        expect(Logger.log.error).toHaveBeenCalledWith(
          GUARD_A,
          expect.objectContaining({ stripeCurrency: 'mxn', cartCurrency: 'usd' }),
        );
      });

      test('refuses a payment that matches the cart but was not collected in full', async () => {
        const createOrderSpy = await run(
          eventWith({ amount: 13200, amount_received: 10000, currency: 'mxn' }),
          cartAt(13200, 'mxn'),
        );

        expect(createOrderSpy).not.toHaveBeenCalled();
        expect(Logger.log.error).toHaveBeenCalledWith(
          GUARD_A,
          expect.objectContaining({ stripeAmountReceived: 10000 }),
        );
      });

      test('matches the currency case-insensitively (Stripe lower-case, commercetools upper-case)', async () => {
        const createOrderSpy = await run(
          eventWith({ amount: 13200, amount_received: 13200, currency: 'mxn' }),
          cartAt(13200, 'MXN'),
        );

        expect(createOrderSpy).toHaveBeenCalled();
        expect(Logger.log.error).not.toHaveBeenCalledWith(GUARD_A, expect.anything());
      });
    });

    describe('version pin — the 409 that the confirm-freeze race produces', () => {
      const convertedPayment = {
        id: 'paymentId',
        pspReference: 'paymentIntentId',
        paymentMethod: 'payment',
        transactions: [],
      };
      const validatedCart = {
        id: 'mock-cart-id',
        version: 9,
        cartState: 'Active',
        taxMode: 'Platform',
        totalPrice: { centAmount: 13200, currencyCode: 'mxn' },
      } as Cart;

      /**
       * A realistic commercetools-SDK ConcurrentModification: the signal lives on `code`/`statusCode`,
       * NOT in the human `message` (which carries neither "ConcurrentModification" nor "409"). This is the
       * exact shape that defeated the old message-only 409 detection in the SB3-227 live repro.
       */
      const realConcurrentModificationError = () =>
        Object.assign(
          new Error('Object mock-cart-id has a different version than expected. Expected: 9 - Actual: 10.'),
          {
            code: 'ConcurrentModification',
            statusCode: 409,
          },
        );

      /** Order creation 409s once; `reread` is what commercetools holds on the retry. */
      const runWithConflict = async (reread: Cart, firstError: Error = realConcurrentModificationError()) => {
        jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(convertedPayment);
        jest.spyOn(DefaultCartService.prototype, 'getCartByPaymentId').mockResolvedValue(validatedCart);
        jest.spyOn(Stripe.prototype.charges, 'retrieve').mockResolvedValue({} as Stripe.Response<Stripe.Charge>);
        jest.spyOn(StripePaymentService.prototype, 'updateCartAddress').mockResolvedValue(validatedCart);
        jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(reread);
        const createOrderSpy = jest
          .spyOn(StripePaymentService.prototype, 'createOrder')
          .mockRejectedValueOnce(firstError)
          .mockResolvedValue();

        await stripePaymentService.processStripeEvent(mockEvent__paymentIntent_succeeded_captureMethodManual);
        return createOrderSpy;
      };

      // The regression that made the pin conditional in the first place: /confirmPayments freezes the cart
      // in a webhook-racing request, the pinned POST 409s, and a fully paid order used to be dropped.
      test('retries once and creates the order when the moved cart is still worth what was collected', async () => {
        const frozenByConfirm = { ...validatedCart, version: 10, cartState: 'Frozen' } as Cart;

        const createOrderSpy = await runWithConflict(frozenByConfirm);

        expect(createOrderSpy).toHaveBeenCalledTimes(2);
        expect(createOrderSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({ cart: frozenByConfirm, expectedVersion: 10 }),
        );
      });

      // ...and the case the pin exists for: the cart moved because it grew.
      test('does NOT retry into an order when the moved cart is no longer worth what was collected', async () => {
        const enlarged = {
          ...validatedCart,
          version: 11,
          totalPrice: { centAmount: 70000, currencyCode: 'mxn' },
        } as Cart;

        const createOrderSpy = await runWithConflict(enlarged);

        expect(createOrderSpy).toHaveBeenCalledTimes(1);
        expect(Logger.log.error).toHaveBeenCalledWith(
          expect.stringContaining('order NOT created (version pin)'),
          expect.objectContaining({ currentCartTotal: 70000, validatedCartVersion: 9, currentCartVersion: 11 }),
        );
      });

      // Kills the mutant that drops the currency comparison from the retry check.
      test('rejects the retry when the amount matches but the currency does not', async () => {
        const createOrderSpy = await runWithConflict({
          ...validatedCart,
          version: 10,
          totalPrice: { centAmount: 13200, currencyCode: 'usd' },
        } as Cart);

        expect(createOrderSpy).toHaveBeenCalledTimes(1);
      });

      /** Drives handlePaymentIntentSucceededFlow to the order-creation catch with `error` thrown by createOrder. */
      const runWithOrderCreationError = async (error: Error) => {
        jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(convertedPayment);
        jest.spyOn(DefaultCartService.prototype, 'getCartByPaymentId').mockResolvedValue(validatedCart);
        jest.spyOn(Stripe.prototype.charges, 'retrieve').mockResolvedValue({} as Stripe.Response<Stripe.Charge>);
        jest.spyOn(StripePaymentService.prototype, 'updateCartAddress').mockResolvedValue(validatedCart);
        return jest.spyOn(StripePaymentService.prototype, 'createOrder').mockRejectedValue(error);
      };

      test('TERMINAL order-creation error → logged as paid-without-order and returned, NOT re-thrown (SB3-227/ADR-015)', async () => {
        // A deterministic/permanent failure must NOT poison-retry for three days: it is logged as a
        // visible paid-without-order and the handler returns (HTTP 200 on this event). Realistic CT shape:
        // a validation 400 whose code is not retryable and whose message carries no retryable token.
        const terminalError = Object.assign(new Error('Address.state is not a valid value.'), {
          code: 'InvalidField',
          statusCode: 400,
        });
        const createOrderSpy = await runWithOrderCreationError(terminalError);

        await expect(
          stripePaymentService.processStripeEvent(mockEvent__paymentIntent_succeeded_captureMethodManual),
        ).resolves.not.toThrow();

        expect(createOrderSpy).toHaveBeenCalledTimes(1);
        expect(Logger.log.error).toHaveBeenCalledWith(
          expect.stringContaining('terminal error, NOT retrying'),
          expect.objectContaining({ ctCartId: validatedCart.id }),
        );
      });

      test('TRANSIENT order-creation error → re-thrown as PaidWithoutOrderError so Stripe retries (SB3-227/ADR-015)', async () => {
        // A transient/retryable failure (ADR-015 — here a 503) escapes createOrderPinned's 409-only internal
        // retry and must surface so the webhook returns non-2xx and Stripe redelivers. Realistic CT shape:
        // the 503 is carried on statusCode, not spelled out in the message.
        const transientError = Object.assign(new Error('Service Unavailable'), { statusCode: 503 });
        const createOrderSpy = await runWithOrderCreationError(transientError);

        await expect(
          stripePaymentService.processStripeEvent(mockEvent__paymentIntent_succeeded_captureMethodManual),
        ).rejects.toThrow('payment_intent.succeeded failed to create the order');

        // No in-process retry: 503 is not the 409 race createOrderPinned resolves.
        expect(createOrderSpy).toHaveBeenCalledTimes(1);
      });

      // SB3-287: the REAL rejection the shipped commercetools client produces, end to end through
      // processStripeEvent. A rejection is the webhook answering non-2xx (Stripe redelivers); a resolution is 200
      // (never redelivered). A 500, a 504, a network failure (a plain `{ body, error }` object with status 0, not
      // an Error) and the client's request timeout (an HttpError with no status) used to resolve, leaving a
      // captured payment with no order.
      describe('real commercetools client rejections (SB3-287)', () => {
        const { captureRealCtRejection } =
          jest.requireActual<typeof import('../utils/real-ct-errors')>('../utils/real-ct-errors');

        test.each(['500', '504', 'socket-reset', 'conn-refused', 'timeout', '503'] as const)(
          'a transient %s is re-thrown as PaidWithoutOrderError so Stripe redelivers',
          async (shape) => {
            const createOrderSpy = await runWithOrderCreationError((await captureRealCtRejection(shape)) as Error);

            await expect(
              stripePaymentService.processStripeEvent(mockEvent__paymentIntent_succeeded_captureMethodManual),
            ).rejects.toThrow('payment_intent.succeeded failed to create the order');
            expect(createOrderSpy).toHaveBeenCalledTimes(1);
          },
        );

        test('a validation 400 stays terminal: logged as paid-without-order and answered 200, no poison-retry', async () => {
          const createOrderSpy = await runWithOrderCreationError((await captureRealCtRejection('400')) as Error);

          await expect(
            stripePaymentService.processStripeEvent(mockEvent__paymentIntent_succeeded_captureMethodManual),
          ).resolves.not.toThrow();
          expect(createOrderSpy).toHaveBeenCalledTimes(1);
          expect(Logger.log.error).toHaveBeenCalledWith(
            expect.stringContaining('terminal error, NOT retrying'),
            expect.objectContaining({ ctCartId: validatedCart.id }),
          );
        });
      });

      test('a failing updateCartAddress does NOT lose the order — it is created from the original cart (SB3-227 Fix 1)', async () => {
        // The charge-address copy is best-effort. If it throws, the handler falls back to the un-mutated
        // cart and still creates the order; nothing is re-thrown.
        jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(convertedPayment);
        jest.spyOn(DefaultCartService.prototype, 'getCartByPaymentId').mockResolvedValue(validatedCart);
        jest.spyOn(Stripe.prototype.charges, 'retrieve').mockResolvedValue({} as Stripe.Response<Stripe.Charge>);
        jest
          .spyOn(StripePaymentService.prototype, 'updateCartAddress')
          .mockRejectedValue(new Error('InvalidField: Address.state — the CT 400 body echoes PII'));
        const createOrderSpy = jest.spyOn(StripePaymentService.prototype, 'createOrder').mockResolvedValue();

        await expect(
          stripePaymentService.processStripeEvent(mockEvent__paymentIntent_succeeded_captureMethodManual),
        ).resolves.not.toThrow();

        // Order created from the ORIGINAL (un-mutated) cart.
        expect(createOrderSpy).toHaveBeenCalledTimes(1);
        expect(createOrderSpy).toHaveBeenCalledWith(expect.objectContaining({ cart: validatedCart }));
        // The best-effort failure was logged, redacted (message only — no raw error object / PII body).
        expect(Logger.log.error).toHaveBeenCalledWith(
          expect.stringContaining('charge-address copy failed'),
          expect.objectContaining({ error: expect.objectContaining({ message: expect.any(String) }) }),
        );
      });
    });

    test('should NOT create an order when a post-guard shipping-address change inflates taxedPrice past the paid amount (post-address underpayment guard)', async () => {
      const mockEvent: Stripe.Event = mockEvent__paymentIntent_succeeded_captureMethodManual;

      const test = {
        id: 'paymentId',
        pspReference: 'paymentIntentId',
        paymentMethod: 'payment',
        transactions: [],
      };
      // Cart A (pre-mutation) matches the PI (amount = amount_received = 13200 mxn) → passes guard A.
      const cartA = {
        id: 'mock-cart-id',
        version: 1,
        cartState: 'Active',
        totalPrice: { centAmount: 13200, currencyCode: 'mxn' },
      } as Cart;
      // Cart B (post-updateCartAddress): shopper set a North-Carolina address, Platform tax recomputed
      // taxedPrice.totalGross to 15575 (+2375 on-top tax) — the reproduced shortfall. Order must NOT mint.
      const cartB = {
        id: 'mock-cart-id',
        version: 2,
        cartState: 'Frozen',
        taxMode: 'Platform',
        totalPrice: { centAmount: 13200, currencyCode: 'mxn' },
        taxedPrice: { totalGross: { centAmount: 15575, currencyCode: 'mxn' } },
      } as Cart;

      jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(test);
      jest.spyOn(DefaultCartService.prototype, 'getCartByPaymentId').mockResolvedValue(cartA);
      jest.spyOn(Stripe.prototype.charges, 'retrieve').mockResolvedValue({} as Stripe.Response<Stripe.Charge>);
      jest.spyOn(StripePaymentService.prototype, 'updateCartAddress').mockResolvedValue(cartB);
      const createOrderSpy = jest.spyOn(StripePaymentService.prototype, 'createOrder').mockResolvedValue();

      await stripePaymentService.processStripeEvent(mockEvent);

      expect(createOrderSpy).not.toHaveBeenCalled();
      // Exact-object assertion: any address field leaking into the log (PII) would fail this test.
      expect(Logger.log.error).toHaveBeenCalledWith(
        'payment_intent.succeeded: paid amount does not match the recalculated cart total after address update — order NOT created (post-address underpayment guard).',
        {
          ctCartId: 'mock-cart-id',
          paymentId: 'paymentId',
          pspReference: 'paymentIntentId',
          stripeAmountReceived: 13200,
          stripeCurrency: 'mxn',
          cartTaxMode: 'Platform',
          cartHasTaxedPrice: true,
          cartTotalBeforeAddress: 13200,
          cartTotalCentAmount: 15575,
        },
      );
    });

    test('should create the order pinned to the post-address cart version when the paid amount still matches (honest control)', async () => {
      const mockEvent: Stripe.Event = mockEvent__paymentIntent_succeeded_captureMethodManual;

      const test = {
        id: 'paymentId',
        pspReference: 'paymentIntentId',
        paymentMethod: 'payment',
        transactions: [],
      };
      const cartA = {
        id: 'mock-cart-id',
        version: 1,
        cartState: 'Active',
        totalPrice: { centAmount: 13200, currencyCode: 'mxn' },
      } as Cart;
      // Matching address at confirmation → recomputed total still equals the paid amount. Order mints,
      // pinned to cartB.version so it cannot be created from a cart that moved after validation.
      const cartB = {
        id: 'mock-cart-id',
        version: 7,
        cartState: 'Frozen',
        taxMode: 'Platform',
        totalPrice: { centAmount: 13200, currencyCode: 'mxn' },
        taxedPrice: { totalGross: { centAmount: 13200, currencyCode: 'mxn' } },
      } as Cart;

      jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(test);
      jest.spyOn(DefaultCartService.prototype, 'getCartByPaymentId').mockResolvedValue(cartA);
      jest.spyOn(Stripe.prototype.charges, 'retrieve').mockResolvedValue({} as Stripe.Response<Stripe.Charge>);
      jest.spyOn(StripePaymentService.prototype, 'updateCartAddress').mockResolvedValue(cartB);
      const createOrderSpy = jest.spyOn(StripePaymentService.prototype, 'createOrder').mockResolvedValue();

      await stripePaymentService.processStripeEvent(mockEvent);

      expect(createOrderSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          cart: cartB,
          paymentIntentId: 'paymentIntentId',
          expectedVersion: 7,
        }),
      );
      expect(Logger.log.error).not.toHaveBeenCalledWith(
        expect.stringContaining('post-address underpayment guard'),
        expect.any(Object),
      );
    });

    // Inverted deliberately. This case used to be a hard-fail: a Platform cart whose taxedPrice was not
    // computed was refused even when the amount matched, on the reasoning that totalPrice could mask
    // uncollected destination tax. But the pre-mutation guard accepts that same cart against that same
    // number, so the rule dropped paid orders that had just been validated — money captured, no order, no
    // auto-refund, on carts that had done nothing. The guard now triggers on the total actually MOVING, so
    // this cart (13200 before, 13200 after) is not re-checked and the order is created. Under-collected tax
    // on a never-taxed cart is KI-056 and is not addressed by refusing orders here.
    test('should create the order when the post-address Platform cart still has no taxedPrice and the total did not move', async () => {
      const mockEvent: Stripe.Event = mockEvent__paymentIntent_succeeded_captureMethodManual;

      const test = {
        id: 'paymentId',
        pspReference: 'paymentIntentId',
        paymentMethod: 'payment',
        transactions: [],
      };
      const cartA = {
        id: 'mock-cart-id',
        version: 1,
        cartState: 'Active',
        totalPrice: { centAmount: 13200, currencyCode: 'mxn' },
      } as Cart;
      // Platform tax mode, taxedPrice still not computed, and the total is unchanged by the address write.
      const cartB = {
        id: 'mock-cart-id',
        version: 3,
        cartState: 'Frozen',
        taxMode: 'Platform',
        totalPrice: { centAmount: 13200, currencyCode: 'mxn' },
      } as Cart;

      jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(test);
      jest.spyOn(DefaultCartService.prototype, 'getCartByPaymentId').mockResolvedValue(cartA);
      jest.spyOn(Stripe.prototype.charges, 'retrieve').mockResolvedValue({} as Stripe.Response<Stripe.Charge>);
      jest.spyOn(StripePaymentService.prototype, 'updateCartAddress').mockResolvedValue(cartB);
      const createOrderSpy = jest.spyOn(StripePaymentService.prototype, 'createOrder').mockResolvedValue();

      await stripePaymentService.processStripeEvent(mockEvent);

      expect(createOrderSpy).toHaveBeenCalledWith(
        expect.objectContaining({ cart: cartB, paymentIntentId: 'paymentIntentId', expectedVersion: 3 }),
      );
      expect(Logger.log.error).not.toHaveBeenCalledWith(
        expect.stringContaining('post-address underpayment guard'),
        expect.any(Object),
      );
    });

    test('should still create the order for a Platform cart with no taxedPrice when the address did not change (no false paid-without-order)', async () => {
      const mockEvent: Stripe.Event = mockEvent__paymentIntent_succeeded_captureMethodManual;

      const test = {
        id: 'paymentId',
        pspReference: 'paymentIntentId',
        paymentMethod: 'payment',
        transactions: [],
      };
      // Platform cart with NO computed taxedPrice: guard A validated it against totalPrice (13200 == paid).
      // The charge carries no complete address → updateCartAddress no-ops and returns the SAME cart/version.
      // The total did not move, so the amount is not re-checked and this legitimate order is not blocked.
      // The version IS pinned — pinning is now unconditional, and the /confirmPayments freeze that races
      // this webhook is handled by the 409 retry rather than by declining to pin (see the retry tests).
      const cartA = {
        id: 'mock-cart-id',
        version: 5,
        cartState: 'Active',
        taxMode: 'Platform',
        totalPrice: { centAmount: 13200, currencyCode: 'mxn' },
      } as Cart;

      jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(test);
      jest.spyOn(DefaultCartService.prototype, 'getCartByPaymentId').mockResolvedValue(cartA);
      jest.spyOn(Stripe.prototype.charges, 'retrieve').mockResolvedValue({} as Stripe.Response<Stripe.Charge>);
      // No-op mutation: same cart, same version.
      jest.spyOn(StripePaymentService.prototype, 'updateCartAddress').mockResolvedValue(cartA);
      const createOrderSpy = jest.spyOn(StripePaymentService.prototype, 'createOrder').mockResolvedValue();

      await stripePaymentService.processStripeEvent(mockEvent);

      expect(createOrderSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          cart: cartA,
          paymentIntentId: 'paymentIntentId',
          expectedVersion: 5,
        }),
      );
      expect(Logger.log.error).not.toHaveBeenCalledWith(
        expect.stringContaining('post-address underpayment guard'),
        expect.any(Object),
      );
    });

    // Inverted deliberately. The no-op path used to skip the pin so the /confirmPayments freeze racing this
    // webhook could not 409 a legitimate order away. That protected the freeze race but left the window
    // open for every other concurrent write — a line item, a discount, a shipping method — on the path most
    // card checkouts take. The pin is now unconditional and the freeze race is resolved by re-reading and
    // re-deciding on 409, which keeps the honest order without leaving the window open.
    test('should PIN the version on the no-op path (the confirm-freeze race is handled by the 409 retry, not by skipping the pin)', async () => {
      const mockEvent: Stripe.Event = mockEvent__paymentIntent_succeeded_captureMethodManual;

      const test = {
        id: 'paymentId',
        pspReference: 'paymentIntentId',
        paymentMethod: 'payment',
        transactions: [],
      };
      // Honest one-time checkout: the charge address is incomplete (card Payment Element only collects
      // country+ZIP), so updateCartAddress no-ops and returns the SAME cart the pre-mutation guard already
      // validated (13200 == paid). The total did not move, so the amount is not re-checked — but the version
      // IS pinned.
      const cartNoop = {
        id: 'mock-cart-id',
        version: 9,
        cartState: 'Active',
        taxMode: 'Platform',
        taxedPrice: { totalGross: { centAmount: 13200, currencyCode: 'mxn' } },
        totalPrice: { centAmount: 13200, currencyCode: 'mxn' },
      } as Cart;

      jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(test);
      jest.spyOn(DefaultCartService.prototype, 'getCartByPaymentId').mockResolvedValue(cartNoop);
      jest.spyOn(Stripe.prototype.charges, 'retrieve').mockResolvedValue({} as Stripe.Response<Stripe.Charge>);
      // No-op mutation: same cart, same version (incomplete charge address).
      jest.spyOn(StripePaymentService.prototype, 'updateCartAddress').mockResolvedValue(cartNoop);
      const createOrderSpy = jest.spyOn(StripePaymentService.prototype, 'createOrder').mockResolvedValue();

      await stripePaymentService.processStripeEvent(mockEvent);

      expect(createOrderSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          cart: cartNoop,
          paymentIntentId: 'paymentIntentId',
          expectedVersion: 9,
        }),
      );
      expect(Logger.log.error).not.toHaveBeenCalledWith(
        expect.stringContaining('post-address underpayment guard'),
        expect.any(Object),
      );
    });

    test('should skip order creation on payment_intent.succeeded when the cart is already Ordered (idempotency)', async () => {
      const mockEvent: Stripe.Event = mockEvent__paymentIntent_succeeded_captureMethodManual;

      const test = {
        id: 'paymentId',
        pspReference: 'paymentIntentId',
        paymentMethod: 'payment',
        transactions: [],
      };
      const mockCart = {
        id: 'mock-cart-id',
        version: 1,
        cartState: 'Ordered',
        totalPrice: { centAmount: 13200, currencyCode: 'mxn' },
      } as Cart;

      jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(test);
      jest.spyOn(DefaultCartService.prototype, 'getCartByPaymentId').mockResolvedValue(mockCart);
      const createOrderSpy = jest.spyOn(StripePaymentService.prototype, 'createOrder').mockResolvedValue();

      await stripePaymentService.processStripeEvent(mockEvent);

      expect(createOrderSpy).not.toHaveBeenCalled();
      expect(Logger.log.info).toHaveBeenCalledWith(
        'payment_intent.succeeded for an already-ordered cart — skipping duplicate order creation.',
        expect.objectContaining({ ctCartId: 'mock-cart-id', paymentId: 'paymentId' }),
      );
      expect(Logger.log.error).not.toHaveBeenCalledWith(
        expect.stringContaining('underpayment guard'),
        expect.any(Object),
      );
    });

    const processingUpdateData = {
      id: 'paymentId',
      pspReference: 'pi_processing',
      paymentMethod: 'payment',
      transactions: [
        {
          type: PaymentTransactions.AUTHORIZATION,
          state: PaymentStatus.PENDING,
          amount: { centAmount: 13200, currencyCode: 'USD' },
        },
      ],
    };
    const processingEvent = {
      ...mockEvent__paymentIntent_succeeded_captureMethodManual,
      type: 'payment_intent.processing',
    } as Stripe.Event;

    test('payment_intent.processing: skips writing Pending when a successful Charge already exists (ordering guard)', async () => {
      jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(processingUpdateData);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(mockGetPaymentResult);
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockResolvedValue(mockGetPaymentResult);
      jest.spyOn(DefaultPaymentService.prototype, 'hasTransactionInState').mockReturnValue(true);

      await stripePaymentService.processStripeEvent(processingEvent);

      expect(updatePaymentMock).not.toHaveBeenCalled();
      expect(Logger.log.info).toHaveBeenCalledWith(
        'Skipping payment_intent.processing — payment already resolved or pending transaction exists',
        expect.any(Object),
      );
    });

    test('payment_intent.processing: skips (dedup) when a Pending Authorization already exists', async () => {
      jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(processingUpdateData);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(mockGetPaymentResult);
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockResolvedValue(mockGetPaymentResult);
      jest
        .spyOn(DefaultPaymentService.prototype, 'hasTransactionInState')
        .mockReturnValueOnce(false)
        .mockReturnValueOnce(true);

      await stripePaymentService.processStripeEvent(processingEvent);

      expect(updatePaymentMock).not.toHaveBeenCalled();
    });

    test('payment_intent.processing: writes Authorization/Pending when no prior transaction exists', async () => {
      jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(processingUpdateData);
      const getPaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'getPayment')
        .mockResolvedValue(mockGetPaymentResult);
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockResolvedValue(mockGetPaymentResult);
      jest.spyOn(DefaultPaymentService.prototype, 'hasTransactionInState').mockReturnValue(false);

      await stripePaymentService.processStripeEvent(processingEvent);

      expect(getPaymentMock).toHaveBeenCalled();
      expect(updatePaymentMock).toHaveBeenCalledTimes(1);
    });

    test('payment_intent.processing: re-throws on CT write failure (no silent swallow)', async () => {
      jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(processingUpdateData);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(mockGetPaymentResult);
      jest.spyOn(DefaultPaymentService.prototype, 'hasTransactionInState').mockReturnValue(false);
      jest.spyOn(DefaultPaymentService.prototype, 'updatePayment').mockRejectedValue(new Error('CT write failed'));

      await expect(stripePaymentService.processStripeEvent(processingEvent)).rejects.toThrow('CT write failed');
    });

    // -----------------------------------------------------------------------
    // Bank transfers (customer_balance) — SB3-207 Etapa 2
    // -----------------------------------------------------------------------
    const requiresActionUpdateData = {
      id: 'paymentId',
      pspReference: 'pi_bt_11111',
      paymentMethod: 'payment',
      transactions: [
        {
          type: PaymentTransactions.AUTHORIZATION,
          state: PaymentStatus.PENDING,
          amount: { centAmount: 12300, currencyCode: 'EUR' },
        },
      ],
    };
    const requiresActionEvent = {
      ...mockEvent__paymentIntent_succeeded_captureMethodManual,
      type: 'payment_intent.requires_action',
    } as Stripe.Event;

    const partiallyFundedUpdateData = {
      id: 'paymentId',
      pspReference: 'pi_bt_11111',
      paymentMethod: 'payment',
      pspInteraction: { response: '{"type":"payment_intent.partially_funded"}' },
      transactions: [],
    };
    const partiallyFundedEvent = {
      ...mockEvent__paymentIntent_succeeded_captureMethodManual,
      type: 'payment_intent.partially_funded',
    } as Stripe.Event;

    test('requires_action: skips writing Pending when a successful Charge already exists', async () => {
      jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(requiresActionUpdateData);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(mockGetPaymentResult);
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockResolvedValue(mockGetPaymentResult);
      jest.spyOn(DefaultPaymentService.prototype, 'hasTransactionInState').mockReturnValue(true);

      await stripePaymentService.processStripeEvent(requiresActionEvent);

      expect(updatePaymentMock).not.toHaveBeenCalled();
      expect(Logger.log.info).toHaveBeenCalledWith(
        'Skipping payment_intent.requires_action — payment already resolved or pending transaction exists',
        expect.any(Object),
      );
    });

    // Out-of-order redelivery: succeeded lands first, the late requires_action must not
    // write a second Pending authorization.
    test('requires_action: skips (dedup) when a Pending Authorization already exists', async () => {
      jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(requiresActionUpdateData);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(mockGetPaymentResult);
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockResolvedValue(mockGetPaymentResult);
      jest
        .spyOn(DefaultPaymentService.prototype, 'hasTransactionInState')
        .mockReturnValueOnce(false)
        .mockReturnValueOnce(true);

      await stripePaymentService.processStripeEvent(requiresActionEvent);

      expect(updatePaymentMock).not.toHaveBeenCalled();
    });

    test('requires_action: writes Authorization/Pending when no prior transaction exists', async () => {
      jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(requiresActionUpdateData);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(mockGetPaymentResult);
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockResolvedValue(mockGetPaymentResult);
      jest.spyOn(DefaultPaymentService.prototype, 'hasTransactionInState').mockReturnValue(false);

      await stripePaymentService.processStripeEvent(requiresActionEvent);

      expect(updatePaymentMock).toHaveBeenCalledTimes(1);
      expect(updatePaymentMock).toHaveBeenCalledWith(
        expect.objectContaining({
          transaction: expect.objectContaining({
            type: PaymentTransactions.AUTHORIZATION,
            state: PaymentStatus.PENDING,
            amount: { centAmount: 12300, currencyCode: 'EUR' },
          }),
        }),
      );
    });

    // A PaymentIntent with no ct_payment_id was not created by this connector. Before the
    // guard, requires_action would throw inside getPayment, re-throw, return 500, and Stripe
    // would retry for three days — potentially disabling the whole webhook endpoint.
    test('requires_action: skips (no retry) when the PaymentIntent carries no ct_payment_id', async () => {
      jest
        .spyOn(StripeEventConverter.prototype, 'convert')
        .mockReturnValue({ ...requiresActionUpdateData, id: undefined as unknown as string });
      const getPaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'getPayment')
        .mockResolvedValue(mockGetPaymentResult);
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockResolvedValue(mockGetPaymentResult);

      await expect(stripePaymentService.processStripeEvent(requiresActionEvent)).resolves.toBeUndefined();

      expect(getPaymentMock).not.toHaveBeenCalled();
      expect(updatePaymentMock).not.toHaveBeenCalled();
      expect(Logger.log.warn).toHaveBeenCalledWith(
        'Skipping event: the PaymentIntent carries no commercetools payment id in its metadata',
        expect.any(Object),
      );
    });

    test('requires_action: re-throws on CT write failure so Stripe retries', async () => {
      jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(requiresActionUpdateData);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(mockGetPaymentResult);
      jest.spyOn(DefaultPaymentService.prototype, 'hasTransactionInState').mockReturnValue(false);
      jest.spyOn(DefaultPaymentService.prototype, 'updatePayment').mockRejectedValue(new Error('CT write failed'));

      await expect(stripePaymentService.processStripeEvent(requiresActionEvent)).rejects.toThrow('CT write failed');
    });

    test('partially_funded: persists the pspInteraction so the event leaves an audit trail', async () => {
      jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(partiallyFundedUpdateData);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(mockGetPaymentResult);
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockResolvedValue(mockGetPaymentResult);
      jest.spyOn(DefaultPaymentService.prototype, 'hasTransactionInState').mockReturnValue(false);

      await stripePaymentService.processStripeEvent(partiallyFundedEvent);

      expect(updatePaymentMock).toHaveBeenCalledTimes(1);
      expect(updatePaymentMock).toHaveBeenCalledWith(expect.objectContaining({ pspReference: 'pi_bt_11111' }));
      expect(updatePaymentMock.mock.calls[0][0]).not.toHaveProperty('transaction');
    });

    // ***** RELEASE GATE *****
    // The zero-transaction branch contains a nested fixup that promotes an
    // Authorization/Initial to Success for the FULL amountPlanned. That fixup is correct
    // for charge.succeeded and catastrophic for partially_funded: the money sits in the
    // customer cash balance, not on the platform balance. If anyone collapses the inner
    // condition back into the outer one, this test must fail.
    test('RELEASE GATE: partially_funded never promotes an Initial Authorization to Success', async () => {
      jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(partiallyFundedUpdateData);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(mockGetPaymentResult);
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockResolvedValue(mockGetPaymentResult);
      // An Authorization/Initial IS present — the exact condition the fixup looks for.
      jest.spyOn(DefaultPaymentService.prototype, 'hasTransactionInState').mockReturnValue(true);

      await stripePaymentService.processStripeEvent(partiallyFundedEvent);

      expect(updatePaymentMock).toHaveBeenCalledTimes(1);
      const wroteSuccessAuthorization = updatePaymentMock.mock.calls.some((call) => {
        const transaction = (call[0] as { transaction?: { type: string; state: string } }).transaction;
        return transaction?.type === PaymentTransactions.AUTHORIZATION && transaction?.state === PaymentStatus.SUCCESS;
      });
      expect(wroteSuccessAuthorization).toBe(false);
    });

    test('partially_funded: swallows CT write failures (no retry storm on a frequent event)', async () => {
      jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(partiallyFundedUpdateData);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(mockGetPaymentResult);
      jest.spyOn(DefaultPaymentService.prototype, 'hasTransactionInState').mockReturnValue(false);
      jest.spyOn(DefaultPaymentService.prototype, 'updatePayment').mockRejectedValue(new Error('CT write failed'));

      await expect(stripePaymentService.processStripeEvent(partiallyFundedEvent)).resolves.toBeUndefined();
    });

    test('regression: a non-processing event (card succeeded) still swallows CT write errors', async () => {
      const cardUpdateData = {
        id: 'paymentId',
        pspReference: 'pi_card',
        paymentMethod: 'payment',
        transactions: [
          {
            type: PaymentTransactions.CHARGE,
            state: PaymentStatus.SUCCESS,
            amount: { centAmount: 13200, currencyCode: 'USD' },
          },
        ],
      };
      jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(cardUpdateData);
      jest.spyOn(DefaultPaymentService.prototype, 'updatePayment').mockRejectedValue(new Error('CT write failed'));

      await expect(
        stripePaymentService.processStripeEvent(mockEvent__paymentIntent_succeeded_captureMethodManual),
      ).resolves.toBeUndefined();
    });

    const succeededUpdateData = {
      id: 'paymentId',
      pspReference: 'pi_succeeded',
      paymentMethod: 'payment',
      transactions: [
        {
          type: PaymentTransactions.CHARGE,
          state: PaymentStatus.SUCCESS,
          amount: { centAmount: 13200, currencyCode: 'USD' },
        },
      ],
    };
    const succeededEvent = {
      ...mockEvent__paymentIntent_succeeded_captureMethodManual,
      type: 'payment_intent.succeeded',
    } as Stripe.Event;

    test('payment_intent.succeeded: transitions a lingering Pending authorization to Success', async () => {
      jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(succeededUpdateData);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(mockGetPaymentResult);
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockResolvedValue(mockGetPaymentResult);
      // Authorization/Pending exists → should be transitioned to Success
      jest.spyOn(DefaultPaymentService.prototype, 'hasTransactionInState').mockReturnValue(true);
      jest
        .spyOn(
          StripePaymentService.prototype as unknown as { handlePaymentIntentSucceededFlow: () => Promise<void> },
          'handlePaymentIntentSucceededFlow',
        )
        .mockResolvedValue(undefined);

      await stripePaymentService.processStripeEvent(succeededEvent);

      expect(updatePaymentMock).toHaveBeenCalledWith(
        expect.objectContaining({
          transaction: expect.objectContaining({
            type: PaymentTransactions.AUTHORIZATION,
            state: PaymentStatus.SUCCESS,
          }),
        }),
      );
    });

    test('regression: payment_intent.succeeded without a Pending authorization does not write an extra Authorization (card path)', async () => {
      jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(succeededUpdateData);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(mockGetPaymentResult);
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockResolvedValue(mockGetPaymentResult);
      // No Authorization/Pending (card never went through processing) → no-op
      jest.spyOn(DefaultPaymentService.prototype, 'hasTransactionInState').mockReturnValue(false);
      jest
        .spyOn(
          StripePaymentService.prototype as unknown as { handlePaymentIntentSucceededFlow: () => Promise<void> },
          'handlePaymentIntentSucceededFlow',
        )
        .mockResolvedValue(undefined);

      await stripePaymentService.processStripeEvent(succeededEvent);

      expect(updatePaymentMock).not.toHaveBeenCalledWith(
        expect.objectContaining({
          transaction: expect.objectContaining({
            type: PaymentTransactions.AUTHORIZATION,
            state: PaymentStatus.SUCCESS,
          }),
        }),
      );
    });

    // Crypto failure-path: a payment that reached processing (Authorization/Pending) and then
    // fails must resolve the Pending authorization to Failure. The converter's event→Failure
    // mapping is covered in stripeEvent.converter.spec.ts; these lock in that the service
    // actually writes Authorization/Failure for both crypto failure events (payment_failed and
    // canceled/expiration), i.e. no guard silently skips them.
    const failedUpdateData = {
      id: 'paymentId',
      pspReference: 'pi_failed',
      paymentMethod: 'payment',
      transactions: [
        {
          type: PaymentTransactions.AUTHORIZATION,
          state: PaymentStatus.FAILURE,
          amount: { centAmount: 13200, currencyCode: 'USD' },
        },
      ],
    };

    test('payment_intent.payment_failed: writes Authorization/Failure (resolves a Pending authorization from crypto processing)', async () => {
      const paymentFailedEvent = {
        ...mockEvent__paymentIntent_succeeded_captureMethodManual,
        type: 'payment_intent.payment_failed',
      } as Stripe.Event;
      jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(failedUpdateData);
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockResolvedValue(mockGetPaymentResult);
      jest
        .spyOn(
          StripePaymentService.prototype as unknown as {
            unfreezeCartOnPaymentCancelOrFailed: () => Promise<void>;
          },
          'unfreezeCartOnPaymentCancelOrFailed',
        )
        .mockResolvedValue(undefined);

      await stripePaymentService.processStripeEvent(paymentFailedEvent);

      expect(updatePaymentMock).toHaveBeenCalledWith(
        expect.objectContaining({
          transaction: expect.objectContaining({
            type: PaymentTransactions.AUTHORIZATION,
            state: PaymentStatus.FAILURE,
          }),
        }),
      );
    });

    test('payment_intent.canceled (crypto expiration): writes Authorization/Failure to resolve a Pending authorization', async () => {
      const canceledUpdateData = {
        id: 'paymentId',
        pspReference: 'pi_canceled',
        paymentMethod: 'payment',
        transactions: [
          {
            type: PaymentTransactions.AUTHORIZATION,
            state: PaymentStatus.FAILURE,
            amount: { centAmount: 13200, currencyCode: 'USD' },
          },
          {
            type: PaymentTransactions.CANCEL_AUTHORIZATION,
            state: PaymentStatus.SUCCESS,
            amount: { centAmount: 13200, currencyCode: 'USD' },
          },
        ],
      };
      const canceledEvent = {
        ...mockEvent__paymentIntent_succeeded_captureMethodManual,
        type: 'payment_intent.canceled',
      } as Stripe.Event;
      jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(canceledUpdateData);
      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockResolvedValue(mockGetPaymentResult);
      jest
        .spyOn(
          StripePaymentService.prototype as unknown as {
            unfreezeCartOnPaymentCancelOrFailed: () => Promise<void>;
          },
          'unfreezeCartOnPaymentCancelOrFailed',
        )
        .mockResolvedValue(undefined);

      await stripePaymentService.processStripeEvent(canceledEvent);

      expect(updatePaymentMock).toHaveBeenCalledWith(
        expect.objectContaining({
          transaction: expect.objectContaining({
            type: PaymentTransactions.AUTHORIZATION,
            state: PaymentStatus.FAILURE,
          }),
        }),
      );
      expect(updatePaymentMock).toHaveBeenCalledWith(
        expect.objectContaining({
          transaction: expect.objectContaining({
            type: PaymentTransactions.CANCEL_AUTHORIZATION,
            state: PaymentStatus.SUCCESS,
          }),
        }),
      );
    });
  });

  describe('method processStripeEventMultipleCaptured', () => {
    test('should calculate incremental capture amount and update payment', async () => {
      const mockEvent: Stripe.Event = {
        id: 'evt_multicapture',
        object: 'event',
        type: 'charge.updated',
        created: Date.now(),
        api_version: '2024-04-10',
        livemode: false,
        pending_webhooks: 0,
        request: null,
        data: {
          object: {
            id: 'ch_123',
            object: 'charge',
            amount_captured: 50000, // Total captured now
            captured: false, // Not captured yet for multicapture processing
            currency: 'usd',
            balance_transaction: 'txn_123',
          } as Stripe.Charge,
          previous_attributes: {
            amount_captured: 30000, // Previously captured
          } as Partial<Stripe.Charge>,
        },
      } as Stripe.Event;

      const mockUpdateData = {
        id: 'paymentId',
        pspReference: 'ch_123',
        paymentMethod: 'card',
        transactions: [
          {
            type: PaymentTransactions.CHARGE,
            state: PaymentStatus.SUCCESS,
            amount: { centAmount: 50000, currencyCode: 'USD' },
            interactionId: 'ch_123',
          },
        ],
      };

      const mockStripeEventConverter = jest
        .spyOn(StripeEventConverter.prototype, 'convert')
        .mockReturnValue(mockUpdateData);

      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));

      await stripePaymentService.processStripeEventMultipleCaptured(mockEvent);

      expect(mockStripeEventConverter).toHaveBeenCalledWith(mockEvent);
      expect(updatePaymentMock).toHaveBeenCalledTimes(1);

      // Verify the incremental amount was calculated correctly (50000 - 30000 = 20000)
      const updateCall = updatePaymentMock.mock.calls[0][0];
      expect(updateCall.transaction?.amount.centAmount).toBe(20000);
      expect(updateCall.transaction?.interactionId).toBe('txn_123');
      expect(updateCall.pspReference).toBe('txn_123');
    });

    test('should skip processing if charge is not captured', async () => {
      const mockEvent: Stripe.Event = {
        id: 'evt_not_captured',
        object: 'event',
        type: 'charge.updated',
        created: Date.now(),
        api_version: '2024-04-10',
        livemode: false,
        pending_webhooks: 0,
        request: null,
        data: {
          object: {
            id: 'ch_123',
            object: 'charge',
            amount_captured: 0,
            captured: false, // Not captured
            currency: 'usd',
            balance_transaction: null,
          } as Stripe.Charge,
          previous_attributes: {} as Partial<Stripe.Charge>,
        },
      } as Stripe.Event;

      const mockUpdateData = {
        id: 'paymentId',
        pspReference: 'ch_123',
        paymentMethod: 'card',
        transactions: [],
      };

      const mockStripeEventConverter = jest
        .spyOn(StripeEventConverter.prototype, 'convert')
        .mockReturnValue(mockUpdateData);

      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));

      await stripePaymentService.processStripeEventMultipleCaptured(mockEvent);

      expect(mockStripeEventConverter).toHaveBeenCalledWith(mockEvent);
      expect(updatePaymentMock).not.toHaveBeenCalled();
    });

    test('should skip processing if amount_captured did not increase', async () => {
      const mockEvent: Stripe.Event = {
        id: 'evt_no_increase',
        object: 'event',
        type: 'charge.updated',
        created: Date.now(),
        api_version: '2024-04-10',
        livemode: false,
        pending_webhooks: 0,
        request: null,
        data: {
          object: {
            id: 'ch_123',
            object: 'charge',
            amount_captured: 30000, // Same as before
            captured: true,
            currency: 'usd',
            balance_transaction: 'txn_123',
          } as Stripe.Charge,
          previous_attributes: {
            amount_captured: 30000, // Same amount
          } as Partial<Stripe.Charge>,
        },
      } as Stripe.Event;

      const mockUpdateData = {
        id: 'paymentId',
        pspReference: 'ch_123',
        paymentMethod: 'card',
        transactions: [],
      };

      const mockStripeEventConverter = jest
        .spyOn(StripeEventConverter.prototype, 'convert')
        .mockReturnValue(mockUpdateData);

      const updatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));

      await stripePaymentService.processStripeEventMultipleCaptured(mockEvent);

      expect(mockStripeEventConverter).toHaveBeenCalledWith(mockEvent);
      expect(updatePaymentMock).not.toHaveBeenCalled();
    });
  });

  describe('cart freeze timing (KI-044 / KI-047)', () => {
    /**
     * The mount-time freeze is gone and the amount is now checked against the live cart. The two are
     * one change: removing the freeze without the amount check would trade a stuck cart for an
     * underpayment window, because the PaymentIntent keeps the total it was created with.
     */
    // A Payment this connector created (its paymentInterface, its API client as creator): a confirmation refuses any
    // other, whatever the multi-account mode (ADR-008 Addendum).
    const matchingPayment = {
      ...mockGetPaymentResult,
      interfaceId: 'paymentId',
      paymentMethodInfo: { ...mockGetPaymentResult.paymentMethodInfo, paymentInterface: 'stripe' },
      createdBy: { clientId: Config.getConfig().clientId },
    };

    const arrangeConfirm = (cartAmount = matchingPayment.amountPlanned) => {
      // The PaymentIntent names the session's cart, as every PaymentIntent the connector creates does (KI-076).
      const cart = { ...mockGetCartResult(), totalPrice: cartAmount, taxedPrice: undefined } as Cart;
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(cart);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(matchingPayment);
      jest.spyOn(DefaultPaymentService.prototype, 'updatePayment').mockResolvedValue({} as Payment);
      jest.spyOn(Stripe.prototype.paymentIntents, 'retrieve').mockResolvedValue({
        ...mockStripeRetrievePaymentResult,
        status: 'succeeded',
        amount: matchingPayment.amountPlanned.centAmount,
        currency: matchingPayment.amountPlanned.currencyCode.toLowerCase(),
        metadata: { ...mockStripeRetrievePaymentResult.metadata, cart_id: cart.id },
      } as Stripe.Response<Stripe.PaymentIntent>);
      return jest.spyOn(CartClient, 'freezeCart').mockResolvedValue(mockGetCartResult());
    };

    test('does NOT freeze the cart when the PaymentIntent is created', async () => {
      mockCartPaymentReads();
      // Under pi_first this runs on page mount. Freezing here left abandoned carts unusable forever.
      const freeze = jest.spyOn(CartClient, 'freezeCart').mockResolvedValue(mockGetCartResult());
      jest.spyOn(Config, 'getConfig').mockReturnValue({
        projectKey: 'test-project',
        stripeCaptureMethod: 'automatic',
        stripePaymentFlow: 'pi_first',
      } as ReturnType<typeof Config.getConfig>);
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(mockGetCartWithCountry('US'));
      jest.spyOn(StripeCustomerService.prototype, 'getCtCustomer').mockResolvedValue(mockCtCustomerData);
      jest.spyOn(DefaultCartService.prototype, 'getPaymentAmount').mockResolvedValue({
        centAmount: 33915,
        currencyCode: 'USD',
      });
      jest.spyOn(CtPaymentCreationService.prototype, 'handleCtPaymentCreation').mockResolvedValue('ct-payment-id');
      jest.spyOn(Stripe.prototype.paymentIntents, 'create').mockResolvedValue({
        id: 'pi_1',
        client_secret: 'cs_1',
      } as Stripe.Response<Stripe.PaymentIntent>);

      await stripePaymentService.createPaymentIntent();

      expect(freeze).not.toHaveBeenCalled();
    });

    test('freezes the cart at confirmation instead', async () => {
      const freeze = arrangeConfirm();

      await stripePaymentService.updatePaymentIntentStripeSuccessful('paymentId', 'paymentReference');

      expect(freeze).toHaveBeenCalled();
    });

    test('rejects a confirmation whose cart total moved after the PaymentIntent was created', async () => {
      // THE underpayment case. Stripe still holds the old amount; the cart is now worth more. Before
      // this change both sides of the comparison were the same stale snapshot, so it passed.
      arrangeConfirm({
        centAmount: matchingPayment.amountPlanned.centAmount + 5000,
        currencyCode: matchingPayment.amountPlanned.currencyCode,
      });

      await expect(
        stripePaymentService.updatePaymentIntentStripeSuccessful('paymentId', 'paymentReference'),
      ).rejects.toThrow('amount/currency mismatch');
    });

    test('confirms normally when the webhook already settled the payment', async () => {
      // THE regression that reached the browser as a stuck spinner. This endpoint races
      // payment_intent.succeeded; when the webhook wins, the cart is already fully paid. The first
      // attempt at this used ctCartService.getPaymentAmount, which validates payability and throws
      // InvalidOperation in exactly that state — observed with cartAmount and paidAmount both 12300.
      // Reading the cart's own total has no such opinion, so a redundant confirmation is harmless.
      const paidCart = {
        ...mockGetCartResult(),
        totalPrice: matchingPayment.amountPlanned,
        taxedPrice: undefined,
      } as Cart;
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(paidCart);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(matchingPayment);
      jest.spyOn(DefaultPaymentService.prototype, 'updatePayment').mockResolvedValue({} as Payment);
      jest.spyOn(CartClient, 'freezeCart').mockResolvedValue(mockGetCartResult());
      jest.spyOn(Stripe.prototype.paymentIntents, 'retrieve').mockResolvedValue({
        ...mockStripeRetrievePaymentResult,
        status: 'succeeded',
        amount: matchingPayment.amountPlanned.centAmount,
        currency: matchingPayment.amountPlanned.currencyCode.toLowerCase(),
        metadata: { ...mockStripeRetrievePaymentResult.metadata, cart_id: paidCart.id },
      } as Stripe.Response<Stripe.PaymentIntent>);
      // The failure mode being guarded: if anything here calls getPaymentAmount again, it throws.
      const paymentAmount = jest
        .spyOn(DefaultCartService.prototype, 'getPaymentAmount')
        .mockRejectedValue(new Error('InvalidOperation: cart already paid'));

      await expect(
        stripePaymentService.updatePaymentIntentStripeSuccessful('paymentId', 'paymentReference'),
      ).resolves.toBeDefined();
      expect(paymentAmount).not.toHaveBeenCalled();
    });

    test('uses the taxed gross total when tax has been calculated', async () => {
      // commercetools charges taxedPrice.totalGross once tax exists; comparing against totalPrice
      // there would reject every taxed cart.
      const gross = { centAmount: matchingPayment.amountPlanned.centAmount, currencyCode: 'GBP' };
      const taxedCart = {
        ...mockGetCartResult(),
        totalPrice: { centAmount: 1, currencyCode: 'GBP' },
        taxedPrice: { totalGross: gross },
      } as unknown as Cart;
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(taxedCart);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(matchingPayment);
      jest.spyOn(DefaultPaymentService.prototype, 'updatePayment').mockResolvedValue({} as Payment);
      jest.spyOn(CartClient, 'freezeCart').mockResolvedValue(mockGetCartResult());
      jest.spyOn(Stripe.prototype.paymentIntents, 'retrieve').mockResolvedValue({
        ...mockStripeRetrievePaymentResult,
        status: 'succeeded',
        amount: gross.centAmount,
        currency: 'gbp',
        metadata: { ...mockStripeRetrievePaymentResult.metadata, cart_id: taxedCart.id },
      } as Stripe.Response<Stripe.PaymentIntent>);

      await expect(
        stripePaymentService.updatePaymentIntentStripeSuccessful('paymentId', 'paymentReference'),
      ).resolves.toBeDefined();
    });

    test('does not fail the payment when the freeze itself fails', async () => {
      // The shopper already authorised. Refusing over a cart-state write would be the worse outcome,
      // and the amount was validated immediately before.
      arrangeConfirm();
      jest.spyOn(CartClient, 'freezeCart').mockRejectedValue(new Error('CT unavailable'));

      await expect(
        stripePaymentService.updatePaymentIntentStripeSuccessful('paymentId', 'paymentReference'),
      ).resolves.toBeDefined();
    });

    describe('bank transfer freezes on its own path', () => {
      // Bank transfer never reaches the confirm gate: its confirm returns requires_action, which is
      // not in the status allowlist, and the enabler does not call the endpoint. Verified 2026-08-06.
      const event = (metadata: Record<string, string>) =>
        ({
          type: 'payment_intent.requires_action',
          data: { object: { id: 'pi_bt', metadata } },
        }) as unknown as Stripe.Event;

      test('freezes the cart named in the PaymentIntent metadata', async () => {
        jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(mockGetCartResult());
        jest.spyOn(CartClient, 'isCartFrozen').mockReturnValue(false);
        const freeze = jest.spyOn(CartClient, 'freezeCart').mockResolvedValue(mockGetCartResult());

        await stripePaymentService.freezeCartForBankTransfer(event({ cart_id: 'cart-1' }));

        expect(freeze).toHaveBeenCalled();
      });

      test('is idempotent — an already frozen cart is left alone', async () => {
        // Stripe redelivers webhooks; a second freeze attempt must not churn the cart version.
        jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(mockGetCartResult());
        jest.spyOn(CartClient, 'isCartFrozen').mockReturnValue(true);
        const freeze = jest.spyOn(CartClient, 'freezeCart').mockResolvedValue(mockGetCartResult());

        await stripePaymentService.freezeCartForBankTransfer(event({ cart_id: 'cart-1' }));

        expect(freeze).not.toHaveBeenCalled();
      });

      test('skips, without throwing, when the PaymentIntent carries no cart id', async () => {
        const freeze = jest.spyOn(CartClient, 'freezeCart').mockResolvedValue(mockGetCartResult());

        await expect(stripePaymentService.freezeCartForBankTransfer(event({}))).resolves.toBeUndefined();
        expect(freeze).not.toHaveBeenCalled();
      });
    });
  });

  describe('method createOrder', () => {
    test('should create an order and update the payment intent and subscription metadata', async () => {
      const mockCreateOrder = jest.spyOn(OrderClient, 'createOrderFromCart').mockResolvedValue(orderMock);
      await stripePaymentService.createOrder({
        cart: mockGetCartResult(),
        paymentIntentId: 'paymentIntentId',
        subscriptionId: 'subscriptionId',
      });
      expect(mockCreateOrder).toHaveBeenCalled();
    });
  });

  describe('method processSubscriptionEventPaid', () => {
    // SB3-250: the customer-ownership guard has its own suite (order-creation spec); these tests are about what
    // follows it, so the paying Stripe customer is the order's customer here.
    beforeEach(() => {
      jest.spyOn(StripeSubscriptionService.prototype as never, 'paidByOwner').mockResolvedValue(true as never);
    });

    test('should process subscription invoice.paid successfully updating the payment state', async () => {
      const mockEvent: Stripe.Event = mockEvent__invoice_paid__Expanded_Paymnet_intent__amount_paid;
      const mockedCart = mockGetCartResult();
      const spiedStripeInvoiceExpandedMock = jest
        .spyOn(CtPaymentCreationService.prototype, 'getStripeInvoiceExpanded')
        .mockReturnValue(Promise.resolve(mockStripeInvoicesRetrievedExpanded));
      const spiedPaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'getPayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));
      const spiedFindPaymentInterfaceIdMock = jest
        .spyOn(DefaultPaymentService.prototype, 'findPaymentsByInterfaceId')
        .mockResolvedValue([]);
      const spiedHasTransactionInState = jest
        .spyOn(DefaultPaymentService.prototype, 'hasTransactionInState')
        .mockReturnValue(true);
      const spiedGetCartMock = jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(mockedCart);
      const spiedHandleCtPaymentSubscription = jest
        .spyOn(CtPaymentCreationService.prototype, 'handleCtPaymentSubscription')
        .mockResolvedValue('paymentIdUpdated');
      const spiedGetOrderByPaymentId = jest
        .spyOn(StripePaymentService.prototype, 'addPaymentToOrder')
        .mockResolvedValue(undefined);
      const spiedUpdatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));

      await subscriptionService.processSubscriptionEventPaid(mockEvent);

      const mockedInvoice = mockEvent.data.object as Stripe.Invoice;
      const mockedSubscription = (mockedInvoice as unknown as StripeInvoiceExpanded).parent?.subscription_details
        ?.subscription as Stripe.Subscription;
      const mockedPaymentIntent = mockedInvoice.payment_intent as Stripe.PaymentIntent;
      expect(spiedStripeInvoiceExpandedMock).toHaveBeenCalled();

      expect(spiedPaymentMock).toHaveBeenCalled();
      expect(spiedPaymentMock).toHaveBeenCalledWith({
        id: mockedSubscription.metadata.ct_payment_id,
      });

      expect(spiedFindPaymentInterfaceIdMock).toHaveBeenCalled();
      expect(spiedFindPaymentInterfaceIdMock).toHaveBeenCalledWith({
        interfaceId: mockedPaymentIntent.id,
      });
      expect(spiedFindPaymentInterfaceIdMock).toHaveBeenCalled();
      expect(await spiedFindPaymentInterfaceIdMock.mock.results[0].value).toEqual([]);

      expect(spiedHasTransactionInState).toHaveBeenCalled();
      const calls = spiedHasTransactionInState.mock.calls;
      expect(calls).toContainEqual([
        {
          payment: mockGetPaymentResult,
          transactionType: PaymentTransactions.CHARGE,
          states: [PaymentStatus.PENDING],
        },
      ]);
      expect(spiedHasTransactionInState.mock.results[0].value).toBe(true);

      expect(spiedGetCartMock).toHaveBeenCalledTimes(0);

      expect(spiedHandleCtPaymentSubscription).toHaveBeenCalledTimes(0);
      expect(spiedHandleCtPaymentSubscription).toHaveBeenCalledTimes(0);

      expect(spiedGetOrderByPaymentId).toHaveBeenCalledTimes(0);

      for (const call of spiedUpdatePaymentMock.mock.calls) {
        const updateData = call[0];
        expect(updateData.pspReference).toMatch(/^(in_|sub_|pi_)/);
        if (updateData.transaction) {
          expect(updateData.transaction).toHaveProperty('type');
          expect(updateData.transaction).toHaveProperty('state');
          expect(updateData.transaction).toHaveProperty('amount');
          expect(updateData.transaction.amount.centAmount).toBe(mockedInvoice.amount_paid);
          expect(updateData.transaction).toHaveProperty('interactionId');
          expect(updateData.transaction.interactionId).toMatch(/^(in_)/);
          expect(
            (updateData.transaction.type === PaymentTransactions.AUTHORIZATION &&
              updateData.transaction.state === PaymentStatus.SUCCESS) ||
              (updateData.transaction.type === PaymentTransactions.CHARGE &&
                updateData.transaction.state === PaymentStatus.SUCCESS),
          ).toBe(true);
        }
      }
    });

    test('should process subscription invoice.paid successfully creating a new payment in the order', async () => {
      const mockEvent: Stripe.Event = mockEvent__invoice_paid__Expanded_Paymnet_intent__amount_paid;
      // Recurring cycle: first-cycle invoices (subscription_create) no longer take the clone-order path
      const mockRecurringInvoiceExpanded = {
        ...mockStripeInvoicesRetrievedExpanded,
        billing_reason: 'subscription_cycle' as Stripe.Invoice.BillingReason,
      };
      const spiedStripeInvoiceExpandedMock = jest
        .spyOn(CtPaymentCreationService.prototype, 'getStripeInvoiceExpanded')
        .mockReturnValue(Promise.resolve(mockRecurringInvoiceExpanded));
      const spiedPaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'getPayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));
      const spiedFindPaymentInterfaceIdMock = jest
        .spyOn(DefaultPaymentService.prototype, 'findPaymentsByInterfaceId')
        .mockResolvedValue([]);
      const spiedHasTransactionInState = jest
        .spyOn(DefaultPaymentService.prototype, 'hasTransactionInState')
        .mockReturnValue(false);
      const spiedHandleSubscriptionPaymentCreateNewOrder = jest
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .spyOn(StripeSubscriptionService.prototype as any, 'handleSubscriptionPaymentCreateNewOrder')
        .mockResolvedValue(undefined);
      const spiedUpdatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));

      await subscriptionService.processSubscriptionEventPaid(mockEvent);

      expect(spiedStripeInvoiceExpandedMock).toHaveBeenCalledWith((mockEvent.data.object as Stripe.Invoice).id, {});
      expect(spiedPaymentMock).toHaveBeenCalled();
      expect(spiedFindPaymentInterfaceIdMock).toHaveBeenCalled();
      expect(spiedHasTransactionInState).toHaveBeenCalledWith({
        payment: mockGetPaymentResult,
        transactionType: 'Charge',
        states: ['Pending'],
      });

      expect(spiedHandleSubscriptionPaymentCreateNewOrder).toHaveBeenCalledWith(
        expect.any(Object),
        mockRecurringInvoiceExpanded,
        expect.objectContaining({
          paymentMethod: expect.any(String),
          pspReference: expect.any(String),
          transactions: expect.any(Array),
        }),
        'Paid',
        {},
      );

      expect(spiedUpdatePaymentMock).toHaveBeenCalled();
    });

    test('should process subscription invoice.paid successfully creating a update in the current payment', async () => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const Config = require('../../src/config/config');
      jest.spyOn(Config, 'getConfig').mockReturnValue({
        ...Config.getConfig(),
        subscriptionPaymentHandling: 'addPaymentToOrder',
      } as ReturnType<typeof Config.getConfig>);

      const mockEvent: Stripe.Event = mockEvent__invoice_paid__Expanded_Paymnet_intent__amount_paid;
      const mockedCart = mockGetCartResult();
      // Recurring cycle: first-cycle invoices (subscription_create) no longer take the add-to-order path
      const mockRecurringInvoiceExpanded = {
        ...mockStripeInvoicesRetrievedExpanded,
        billing_reason: 'subscription_cycle' as Stripe.Invoice.BillingReason,
      };
      const spiedStripeInvoiceExpandedMock = jest
        .spyOn(CtPaymentCreationService.prototype, 'getStripeInvoiceExpanded')
        .mockReturnValue(Promise.resolve(mockRecurringInvoiceExpanded));
      const spiedPaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'getPayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));
      const spiedFindPaymentInterfaceIdMock = jest
        .spyOn(DefaultPaymentService.prototype, 'findPaymentsByInterfaceId')
        .mockResolvedValue([]);
      const spiedHasTransactionInState = jest
        .spyOn(DefaultPaymentService.prototype, 'hasTransactionInState')
        .mockReturnValue(false);
      const spiedGetCartMock = jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(mockedCart);
      const spiedHandleCtPaymentSubscription = jest
        .spyOn(CtPaymentCreationService.prototype, 'handleCtPaymentSubscription')
        .mockResolvedValue('paymentIdUpdated');
      const spiedHandleSubscriptionPaymentAddToOrder = jest
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .spyOn(StripeSubscriptionService.prototype as any, 'handleSubscriptionPaymentAddToOrder')
        .mockResolvedValue(undefined);
      const spiedUpdatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));

      await subscriptionService.processSubscriptionEventPaid(mockEvent);

      expect(spiedStripeInvoiceExpandedMock).toHaveBeenCalledWith((mockEvent.data.object as Stripe.Invoice).id, {});
      expect(spiedPaymentMock).toHaveBeenCalled();
      expect(spiedFindPaymentInterfaceIdMock).toHaveBeenCalled();
      expect(spiedHasTransactionInState).toHaveBeenCalledWith({
        payment: mockGetPaymentResult,
        transactionType: 'Charge',
        states: ['Pending'],
      });

      expect(spiedGetCartMock).toHaveBeenCalled();
      expect(spiedHandleCtPaymentSubscription).toHaveBeenCalledWith({
        cart: mockedCart,
        amountPlanned: expect.objectContaining({
          currencyCode: 'USD',
          centAmount: expect.any(Number),
        }),
        interactionId: expect.any(String),
      });
      expect(spiedHandleSubscriptionPaymentAddToOrder).toHaveBeenCalled();
      expect(spiedUpdatePaymentMock).toHaveBeenCalled();
    });

    test('should process subscription invoice.payment_failed successfully creating an update in the failed payment', async () => {
      const mockEvent: Stripe.Event = mockEvent__invoice_paid__Expanded_Paymnet_intent__amount_paid;
      const mockedCart = mockGetCartResult();
      const spiedStripeInvoiceExpandedMock = jest
        .spyOn(CtPaymentCreationService.prototype, 'getStripeInvoiceExpanded')
        .mockReturnValue(Promise.resolve(mockStripeInvoicesRetrievedExpanded));
      const spiedPaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'getPayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));
      const spiedFindPaymentInterfaceIdMock = jest
        .spyOn(DefaultPaymentService.prototype, 'findPaymentsByInterfaceId')
        .mockResolvedValue(mockFindPaymentsByInterfaceId__Charge_Failure);
      const spiedHasTransactionInState = jest
        .spyOn(DefaultPaymentService.prototype, 'hasTransactionInState')
        .mockReturnValue(false);
      const spiedGetCartMock = jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(mockedCart);
      const spiedHandleCtPaymentSubscription = jest
        .spyOn(CtPaymentCreationService.prototype, 'handleCtPaymentSubscription')
        .mockResolvedValue('paymentIdUpdated');
      const spiedGetOrderByPaymentId = jest
        .spyOn(StripePaymentService.prototype, 'addPaymentToOrder')
        .mockResolvedValue(undefined);
      const spiedUpdatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));

      await subscriptionService.processSubscriptionEventPaid(mockEvent);

      const mockedInvoice = mockEvent.data.object as Stripe.Invoice;
      const mockedSubscription = (mockedInvoice as unknown as StripeInvoiceExpanded).parent?.subscription_details
        ?.subscription as Stripe.Subscription;
      const mockedPaymentIntent = mockedInvoice.payment_intent as Stripe.PaymentIntent;
      expect(spiedStripeInvoiceExpandedMock).toHaveBeenCalled();

      expect(spiedPaymentMock).toHaveBeenCalled();
      expect(spiedPaymentMock).toHaveBeenCalledWith({
        id: mockedSubscription.metadata.ct_payment_id,
      });

      expect(spiedFindPaymentInterfaceIdMock).toHaveBeenCalled();
      expect(spiedFindPaymentInterfaceIdMock).toHaveBeenCalledWith({
        interfaceId: mockedPaymentIntent.id,
      });
      expect(spiedFindPaymentInterfaceIdMock).toHaveBeenCalled();
      expect(await spiedFindPaymentInterfaceIdMock.mock.results[0].value).toEqual(
        mockFindPaymentsByInterfaceId__Charge_Failure,
      );

      expect(spiedHasTransactionInState).toHaveBeenCalled();
      expect(spiedHasTransactionInState.mock.calls[0][0]).toMatchObject({
        payment: {
          id: 'failedPaymentId',
          transactions: expect.arrayContaining([
            expect.objectContaining({
              type: 'Charge',
              state: 'Failure',
            }),
          ]),
        },
        transactionType: 'Charge',
        states: ['Pending'],
      });
      expect(spiedHasTransactionInState.mock.results[0].value).toBe(false);
      expect(spiedGetCartMock).toHaveBeenCalledTimes(0);
      expect(spiedHandleCtPaymentSubscription).toHaveBeenCalledTimes(0);
      expect(spiedHandleCtPaymentSubscription).toHaveBeenCalledTimes(0);
      expect(spiedGetOrderByPaymentId).toHaveBeenCalledTimes(0);

      for (const call of spiedUpdatePaymentMock.mock.calls) {
        const updateData = call[0];
        expect(updateData.pspReference).toMatch(/^(in_|sub_|pi_)/);
        if (updateData.transaction) {
          expect(updateData.transaction).toHaveProperty('type');
          expect(updateData.transaction).toHaveProperty('state');
          expect(updateData.transaction).toHaveProperty('amount');
          expect(updateData.transaction.amount.centAmount).toBe(mockedInvoice.amount_paid);
          expect(updateData.transaction).toHaveProperty('interactionId');
          expect(updateData.transaction.interactionId).toMatch(/^(pi_)/);
          expect(
            (updateData.transaction.type === PaymentTransactions.AUTHORIZATION &&
              updateData.transaction.state === PaymentStatus.SUCCESS) ||
              (updateData.transaction.type === PaymentTransactions.CHARGE &&
                updateData.transaction.state === PaymentStatus.SUCCESS),
          ).toBe(true);
        }
      }
    });
  });

  describe('method processSubscriptionEventFailed', () => {
    test('should process subscription invoice.payment_failed successfully creating an update in the failed payment', async () => {
      const mockEvent: Stripe.Event = mockEvent__invoice_paid__Expanded_Paymnet_intent__amount_paid;
      const mockedCart = mockGetCartResult();
      // A failed invoice is still open in Stripe; a paid one has no failure to record (late events, SB3-292).
      const spiedStripeInvoiceExpandedMock = jest
        .spyOn(CtPaymentCreationService.prototype, 'getStripeInvoiceExpanded')
        .mockReturnValue(Promise.resolve({ ...mockStripeInvoicesRetrievedExpanded, status: 'open' }));
      const spiedPaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'getPayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));
      const spiedFindPaymentInterfaceIdMock = jest
        .spyOn(DefaultPaymentService.prototype, 'findPaymentsByInterfaceId')
        .mockResolvedValue(mockFindPaymentsByInterfaceId__Charge_Failure);
      const spiedHasTransactionInState = jest
        .spyOn(DefaultPaymentService.prototype, 'hasTransactionInState')
        .mockReturnValue(false);
      const spiedGetCartMock = jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(mockedCart);
      const spiedHandleCtPaymentSubscription = jest
        .spyOn(CtPaymentCreationService.prototype, 'handleCtPaymentSubscription')
        .mockResolvedValue('paymentIdUpdated');
      const spiedGetOrderByPaymentId = jest
        .spyOn(StripePaymentService.prototype, 'addPaymentToOrder')
        .mockResolvedValue(undefined);
      const spiedUpdatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));

      await subscriptionService.processSubscriptionEventFailed(mockEvent);

      const mockedInvoice = mockEvent.data.object as Stripe.Invoice;
      const mockedSubscription = (mockedInvoice as unknown as StripeInvoiceExpanded).parent?.subscription_details
        ?.subscription as Stripe.Subscription;
      const mockedPaymentIntent = mockedInvoice.payment_intent as Stripe.PaymentIntent;
      expect(spiedStripeInvoiceExpandedMock).toHaveBeenCalled();

      expect(spiedPaymentMock).toHaveBeenCalled();
      expect(spiedPaymentMock).toHaveBeenCalledWith({
        id: mockedSubscription.metadata.ct_payment_id,
      });

      expect(spiedFindPaymentInterfaceIdMock).toHaveBeenCalled();
      expect(spiedFindPaymentInterfaceIdMock).toHaveBeenCalledWith({
        interfaceId: mockedPaymentIntent.id,
      });
      expect(spiedFindPaymentInterfaceIdMock).toHaveBeenCalled();
      expect(await spiedFindPaymentInterfaceIdMock.mock.results[0].value).toEqual(
        mockFindPaymentsByInterfaceId__Charge_Failure,
      );

      expect(spiedHasTransactionInState).toHaveBeenCalled();
      expect(spiedHasTransactionInState.mock.calls[0][0]).toMatchObject({
        payment: {
          id: 'failedPaymentId',
          transactions: expect.arrayContaining([
            expect.objectContaining({
              type: 'Charge',
              state: 'Failure',
            }),
          ]),
        },
        transactionType: 'Charge',
        states: ['Pending'],
      });
      expect(spiedHasTransactionInState.mock.results[0].value).toBe(false);
      expect(spiedGetCartMock).toHaveBeenCalledTimes(0);
      expect(spiedHandleCtPaymentSubscription).toHaveBeenCalledTimes(0);
      expect(spiedHandleCtPaymentSubscription).toHaveBeenCalledTimes(0);
      expect(spiedGetOrderByPaymentId).toHaveBeenCalledTimes(0);

      for (const call of spiedUpdatePaymentMock.mock.calls) {
        const updateData = call[0];
        expect(updateData.pspReference).toMatch(/^(in_|sub_|pi_)/);
        if (updateData.transaction) {
          expect(updateData.transaction).toHaveProperty('type');
          expect(updateData.transaction).toHaveProperty('state');
          expect(updateData.transaction).toHaveProperty('amount');
          expect(updateData.transaction.amount.centAmount).toBe(mockedInvoice.amount_paid);
          expect(updateData.transaction).toHaveProperty('interactionId');
          expect(updateData.transaction.interactionId).toMatch(/^(pi_)/);
          expect(
            (updateData.transaction.type === PaymentTransactions.AUTHORIZATION &&
              updateData.transaction.state === PaymentStatus.SUCCESS) ||
              (updateData.transaction.type === PaymentTransactions.CHARGE &&
                updateData.transaction.state === PaymentStatus.SUCCESS),
          ).toBe(true);
        }
      }
    });
  });

  describe('method processSubscriptionEventUpcoming', () => {
    test('should process subscription invoice.upcoming successfully creating an update in the upcoming payment', async () => {
      const mockEvent: Stripe.Event = mockEvent__invoice_paid__Expanded_Paymnet_intent__amount_paid;
      const spiedStripeInvoiceExpandedMock = jest
        .spyOn(CtPaymentCreationService.prototype, 'getStripeInvoiceExpanded')
        .mockReturnValue(Promise.resolve(mockStripeInvoicesRetrievedExpanded));
      const spiedPaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'getPayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));
      const spiedFindPaymentInterfaceIdMock = jest
        .spyOn(DefaultPaymentService.prototype, 'findPaymentsByInterfaceId')
        .mockResolvedValue([]);
      const spiedHasTransactionInState = jest
        .spyOn(DefaultPaymentService.prototype, 'hasTransactionInState')
        .mockReturnValue(false);
      const spiedHandleSubscriptionPaymentCreateNewOrder = jest
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .spyOn(StripeSubscriptionService.prototype as any, 'handleSubscriptionPaymentCreateNewOrder')
        .mockResolvedValue(undefined);
      const spiedUpdatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));

      await subscriptionService.processSubscriptionEventUpcoming(mockEvent);

      // The processSubscriptionEventUpcoming method doesn't call getStripeInvoiceExpanded
      // It only retrieves the subscription and synchronizes price
      expect(spiedStripeInvoiceExpandedMock).not.toHaveBeenCalled();
      expect(spiedPaymentMock).not.toHaveBeenCalled();
      expect(spiedFindPaymentInterfaceIdMock).not.toHaveBeenCalled();
      expect(spiedHasTransactionInState).not.toHaveBeenCalled();
      expect(spiedHandleSubscriptionPaymentCreateNewOrder).not.toHaveBeenCalled();
      expect(spiedUpdatePaymentMock).not.toHaveBeenCalled();
    });
  });

  describe('method processSubscriptionEventChargedRefund', () => {
    // SB3-250: the customer-ownership guard has its own suite (order-creation spec); these tests are about what
    // follows it, so the paying Stripe customer is the order's customer here.
    beforeEach(() => {
      jest.spyOn(StripeSubscriptionService.prototype as never, 'paidByOwner').mockResolvedValue(true as never);
    });

    test('should process subscription charge.succeeded successfully creating an update in the payment', async () => {
      // Use the correct mock event type for processSubscriptionEventCharged (charge.succeeded)
      const mockEvent: Stripe.Event = mockEvent__charge_succeeded__with_invoice;
      const mockedCart = mockGetCartResult();
      const spiedStripeInvoiceExpandedMock = jest
        .spyOn(CtPaymentCreationService.prototype, 'getStripeInvoiceExpanded')
        .mockReturnValue(Promise.resolve(mockStripeInvoicesRetrievedExpanded));
      const spiedPaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'getPayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));
      const spiedFindPaymentInterfaceIdMock = jest
        .spyOn(DefaultPaymentService.prototype, 'findPaymentsByInterfaceId')
        .mockResolvedValue(mockFindPaymentsByInterfaceId__Charge_Failure);
      const spiedHasTransactionInState = jest
        .spyOn(DefaultPaymentService.prototype, 'hasTransactionInState')
        .mockReturnValue(false);
      const spiedGetCartMock = jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(mockedCart);
      const spiedHandleCtPaymentSubscription = jest
        .spyOn(CtPaymentCreationService.prototype, 'handleCtPaymentSubscription')
        .mockResolvedValue('paymentIdUpdated');
      const spiedGetOrderByPaymentId = jest
        .spyOn(StripePaymentService.prototype, 'addPaymentToOrder')
        .mockResolvedValue(undefined);
      const spiedUpdatePaymentMock = jest
        .spyOn(DefaultPaymentService.prototype, 'updatePayment')
        .mockReturnValue(Promise.resolve(mockGetPaymentResult));

      await subscriptionService.processSubscriptionEventCharged(mockEvent);

      // The charge event contains invoice ID as string, which is used to retrieve the expanded invoice
      const mockedCharge = mockEvent.data.object as Stripe.Charge;
      expect(spiedStripeInvoiceExpandedMock).toHaveBeenCalledWith(mockedCharge.invoice, {});

      // The expanded invoice contains the subscription with metadata
      const mockedSubscription = (mockStripeInvoicesRetrievedExpanded as unknown as StripeInvoiceExpanded).parent
        ?.subscription_details?.subscription as Stripe.Subscription;
      expect(spiedPaymentMock).toHaveBeenCalled();
      expect(spiedPaymentMock).toHaveBeenCalledWith({
        id: mockedSubscription.metadata.ct_payment_id,
      });

      // The idempotency guard in handleSubscriptionPaymentCreateNewOrder looks up existing payments
      // by the cycle PaymentIntent before cloning; the payment id resolution itself still comes from
      // subscription metadata (not this lookup).
      expect(spiedFindPaymentInterfaceIdMock).toHaveBeenCalled();

      expect(spiedHasTransactionInState).toHaveBeenCalled();
      expect(spiedHasTransactionInState.mock.calls[0][0]).toMatchObject({
        payment: mockGetPaymentResult,
        transactionType: 'Charge',
        states: ['Pending'],
      });
      expect(spiedHasTransactionInState.mock.results[0].value).toBe(false);
      expect(spiedGetCartMock).toHaveBeenCalledTimes(0);
      expect(spiedHandleCtPaymentSubscription).toHaveBeenCalledTimes(0);
      expect(spiedHandleCtPaymentSubscription).toHaveBeenCalledTimes(0);
      expect(spiedGetOrderByPaymentId).toHaveBeenCalledTimes(0);

      for (const call of spiedUpdatePaymentMock.mock.calls) {
        const updateData = call[0];
        expect(updateData.pspReference).toMatch(/^(in_|sub_|pi_)/);
        if (updateData.transaction) {
          expect(updateData.transaction).toHaveProperty('type');
          expect(updateData.transaction).toHaveProperty('state');
          expect(updateData.transaction).toHaveProperty('amount');
          expect(updateData.transaction.amount.centAmount).toBe(mockStripeInvoicesRetrievedExpanded.amount_paid);
          expect(updateData.transaction).toHaveProperty('interactionId');
          expect(updateData.transaction.interactionId).toMatch(/^(pi_)/);
          expect(
            (updateData.transaction.type === PaymentTransactions.AUTHORIZATION &&
              updateData.transaction.state === PaymentStatus.SUCCESS) ||
              (updateData.transaction.type === PaymentTransactions.CHARGE &&
                updateData.transaction.state === PaymentStatus.SUCCESS),
          ).toBe(true);
        }
      }
    });
  });

  describe('updateCartAddress method', () => {
    // A cart that has NOT yet been given a complete shipping address, so the charge-address copy
    // actually runs (SB3-227 only copies onto a cart that is still missing one). customerEmail is
    // retained so the copied address can carry a contact email.
    const cartWithoutShippingAddress = (): Cart => ({
      ...mockGetCartResult(),
      cartState: 'Active',
      shippingAddress: undefined,
    });

    test('should update cart address using shipping details when available (SB3-227 name/key mapping)', async () => {
      const mockCart = cartWithoutShippingAddress();

      // Mock shipping details in the Stripe charge
      const mockCharge = {
        billing_details: {
          name: 'John Doe Billing',
          address: {
            country: 'US',
            city: 'NYC',
            postal_code: '10001',
            state: 'NY',
            line1: '123 Billing St',
          },
        },
        shipping: {
          name: 'John Doe Shipping',
          address: {
            country: 'GB',
            city: 'London',
            postal_code: 'SW1A 1AA',
            state: 'Greater London',
            line1: '10 Downing Street',
          },
        },
      } as Stripe.Charge;

      // SB3-227: the full name is split into firstName/lastName, the email is carried from the cart,
      // and `key` is NOT the human name (it is omitted).
      const expectedActions = [
        {
          action: 'setShippingAddress' as const,
          address: {
            firstName: 'John',
            lastName: 'Doe Shipping',
            email: 'test@example.com',
            country: 'GB',
            city: 'London',
            postalCode: 'SW1A 1AA',
            state: 'Greater London',
            streetName: '10 Downing Street',
          },
        },
      ];

      // Mock updateCartById function
      const updateCartByIdMock = jest
        .spyOn(CartClient, 'updateCartById')
        .mockResolvedValue({ ...mockCart, shippingAddress: expectedActions[0].address });

      // Call the method
      const result = await stripePaymentService.updateCartAddress(mockCharge, mockCart);

      // Verify cart update was called with correct actions
      expect(updateCartByIdMock).toHaveBeenCalledWith(mockCart, expectedActions);

      // The address key must NOT be the shopper's full name (the SB3-227 bug).
      const sentAddress = updateCartByIdMock.mock.calls[0][1][0] as { address: { key?: string } };
      expect(sentAddress.address.key).toBeUndefined();

      // Verify returned cart
      expect(result).toEqual({ ...mockCart, shippingAddress: expectedActions[0].address });
    });

    test('should use billing details when shipping is not available', async () => {
      const mockCart = cartWithoutShippingAddress();

      // Mock charge with only billing details (no shipping)
      const mockCharge = {
        billing_details: {
          name: 'Jane Smith',
          address: {
            country: 'US',
            city: 'Chicago',
            postal_code: '60601',
            state: 'IL',
            line1: '456 Billing Ave',
          },
        },
        // No shipping property
      } as Stripe.Charge;

      // Mapped via SB3-227 rules (firstName/lastName split, carried email, no name-in-key).
      const expectedActions = [
        {
          action: 'setShippingAddress' as const,
          address: {
            firstName: 'Jane',
            lastName: 'Smith',
            email: 'test@example.com',
            country: 'US',
            city: 'Chicago',
            postalCode: '60601',
            state: 'IL',
            streetName: '456 Billing Ave',
          },
        },
      ];

      // Mock updateCartById function
      const updateCartByIdMock = jest
        .spyOn(CartClient, 'updateCartById')
        .mockResolvedValue({ ...mockCart, shippingAddress: expectedActions[0].address });

      // Call the method
      const result = await stripePaymentService.updateCartAddress(mockCharge, mockCart);

      // Verify cart update was called with correct actions
      expect(updateCartByIdMock).toHaveBeenCalledWith(mockCart, expectedActions);

      // Verify returned cart
      expect(result).toEqual({ ...mockCart, shippingAddress: expectedActions[0].address });
    });

    test('should split a multi-token name into firstName/lastName and not write the full name into key (SB3-227)', async () => {
      const mockCart = cartWithoutShippingAddress();

      const mockCharge = {
        shipping: {
          name: 'John Q Doe',
          address: {
            country: 'US',
            city: 'Seattle',
            postal_code: '98101',
            state: 'WA',
            line1: '400 Broad St',
            line2: 'Suite 200',
          },
        },
      } as Stripe.Charge;

      const updateCartByIdMock = jest
        .spyOn(CartClient, 'updateCartById')
        .mockImplementation(async (cart) => cart as Cart);

      await stripePaymentService.updateCartAddress(mockCharge, mockCart);

      expect(updateCartByIdMock).toHaveBeenCalledTimes(1);
      const sentAddress = updateCartByIdMock.mock.calls[0][1][0] as {
        address: { firstName?: string; lastName?: string; key?: string; additionalStreetInfo?: string };
      };
      expect(sentAddress.address.firstName).toBe('John');
      expect(sentAddress.address.lastName).toBe('Q Doe');
      // The human name must never land in the CT address key.
      expect(sentAddress.address.key).toBeUndefined();
      expect(sentAddress.address.key).not.toBe('John Q Doe');
      // Stripe line2 (apt/suite) belongs in additionalStreetInfo, not streetNumber.
      expect(sentAddress.address.additionalStreetInfo).toBe('Suite 200');
    });

    test('should return the cart unchanged when it already has a complete shipping address (SB3-227 safer default)', async () => {
      // mockGetCartResult() already carries a complete, merchant-validated shipping address.
      const mockCart = mockGetCartResult();
      const mockCharge = {
        shipping: {
          name: 'Wallet Name',
          address: {
            country: 'US',
            city: 'Seattle',
            postal_code: '98101',
            state: 'WA',
            line1: '400 Broad St',
          },
        },
      } as Stripe.Charge;

      const updateCartByIdMock = jest.spyOn(CartClient, 'updateCartById');

      // opt-in skip (the one-time succeeded path). The validated checkout address must be preserved.
      const result = await stripePaymentService.updateCartAddress(mockCharge, mockCart, {
        preserveExistingAddress: true,
      });

      // The validated checkout address must be preserved: no update is issued.
      expect(updateCartByIdMock).not.toHaveBeenCalled();
      expect(result).toBe(mockCart);
    });

    test('a DE cart with a complete validated address but NO state still skips the copy (SB3-227 Fix 2)', async () => {
      // Fix 2: hasCompleteCartShippingAddress must not hard-require `state`. A validated DE/GB address
      // (country/city/postalCode/streetName, no state) must count as complete so the wallet copy is
      // skipped and does not overwrite it.
      const mockCart = {
        ...mockGetCartResult(),
        shippingAddress: {
          country: 'DE',
          city: 'Berlin',
          postalCode: '10115',
          streetName: 'Torstrasse 1',
          // no state — legitimately absent for DE
        },
      } as Cart;
      const mockCharge = {
        shipping: {
          name: 'Wallet Name',
          address: {
            country: 'US',
            city: 'Seattle',
            postal_code: '98101',
            state: 'WA',
            line1: '400 Broad St',
          },
        },
      } as Stripe.Charge;

      const updateCartByIdMock = jest.spyOn(CartClient, 'updateCartById');

      const result = await stripePaymentService.updateCartAddress(mockCharge, mockCart, {
        preserveExistingAddress: true,
      });

      expect(updateCartByIdMock).not.toHaveBeenCalled();
      expect(result).toBe(mockCart);
    });

    test('without preserveExistingAddress the skip guards do NOT fire — the subscription paths still copy (SB3-227 Fix 3 scope)', async () => {
      // Fix 3: the skip guards are scoped to the one-time succeeded caller. The subscription/invoice
      // paths call updateCartAddress WITHOUT the option, so even a cart that already has a complete
      // shipping address still gets the charge copied.
      const mockCart = mockGetCartResult(); // already has a complete shipping address
      const mockCharge = {
        shipping: {
          name: 'John Q Doe',
          address: {
            country: 'US',
            city: 'Seattle',
            postal_code: '98101',
            state: 'WA',
            line1: '400 Broad St',
          },
        },
      } as Stripe.Charge;

      const updateCartByIdMock = jest
        .spyOn(CartClient, 'updateCartById')
        .mockImplementation(async (cart) => cart as Cart);

      // No options → subscription-path behaviour: the copy runs regardless of flag / cart completeness.
      await stripePaymentService.updateCartAddress(mockCharge, mockCart);

      expect(updateCartByIdMock).toHaveBeenCalledTimes(1);
    });

    test('should no-op when the charge address has no state (regression — hasCompleteAddress is false)', async () => {
      const mockCart = cartWithoutShippingAddress();
      const mockCharge = {
        shipping: {
          name: 'John Doe',
          address: {
            country: 'US',
            city: 'Seattle',
            postal_code: '98101',
            // no state
            line1: '400 Broad St',
          },
        },
      } as Stripe.Charge;

      const updateCartByIdMock = jest.spyOn(CartClient, 'updateCartById');

      const result = await stripePaymentService.updateCartAddress(mockCharge, mockCart);

      expect(updateCartByIdMock).not.toHaveBeenCalled();
      expect(result).toBe(mockCart);
    });

    test('should return cart unchanged when address details are missing', async () => {
      const mockCart = mockGetCartResult();

      // Mock charge with minimal details (incomplete address)
      const mockCharge = {
        billing_details: {
          // No name
          address: {
            // No details - missing required fields: country, state, city, postal_code, line1
          },
        },
        // No shipping property
      } as Stripe.Charge;

      // Mock updateCartById function
      const updateCartByIdMock = jest.spyOn(CartClient, 'updateCartById');

      // Call the method
      const result = await stripePaymentService.updateCartAddress(mockCharge, mockCart);

      // Verify updateCartById was NOT called (incomplete address should not trigger an update)
      expect(updateCartByIdMock).not.toHaveBeenCalled();

      // Verify returned cart is the original cart unchanged
      expect(result).toEqual(mockCart);
    });
  });
});

/**
 * SB3-208 (ADR-030): every Stripe write of this service carries a key derived from what it acts on,
 * so a retry is deduplicated by Stripe and a legitimately different request gets a key of its own.
 */
describe('stripe-payment.service — derived idempotency keys', () => {
  const opts: StripePaymentServiceOptions = {
    ctCartService: paymentSDK.ctCartService,
    ctPaymentService: paymentSDK.ctPaymentService,
    ctOrderService: paymentSDK.ctOrderService,
  };
  const stripePaymentService: StripePaymentService = new StripePaymentService(opts);

  type CtPayment = typeof mockGetPaymentResult;
  type CtTransaction = CtPayment['transactions'][number];

  const transaction = (type: CtTransaction['type'], state: CtTransaction['state']): CtTransaction => ({
    id: `${type}-${state}-${Math.random()}`,
    type,
    state,
    amount: { type: 'centPrecision', currencyCode: 'USD', centAmount: 500, fractionDigits: 2 },
  });

  const paymentWith = (transactions: CtTransaction[], overrides: Partial<CtPayment> = {}): CtPayment => ({
    ...mockGetPaymentResult,
    id: 'ct-payment-1',
    interfaceId: 'pi_1',
    amountPlanned: { type: 'centPrecision', currencyCode: 'USD', centAmount: 1000, fractionDigits: 2 },
    transactions,
    ...overrides,
  });

  const keyOf = (mock: { mock: { calls: unknown[][] } }, call = 0, argument = 2) =>
    (mock.mock.calls[call][argument] as { idempotencyKey: string }).idempotencyKey;

  beforeEach(() => {
    jest.resetAllMocks();
    // SB3-250: a purchase checks the stored Stripe customer in Stripe before using it; this is that customer.
    Stripe.prototype.customers = {
      retrieve: jest
        .fn()
        .mockResolvedValue({ id: mockStripeCustomerId, metadata: { ct_customer_id: mockCtCustomerId } }),
    } as unknown as Stripe.CustomersResource;
    jest.spyOn(Context, 'getCartIdFromContext').mockReturnValue('session-cart-id');
    Stripe.prototype.paymentIntents = {
      create: jest.fn(),
      update: jest.fn(),
      cancel: jest.fn(),
      capture: jest.fn(),
      retrieve: jest.fn(),
    } as unknown as Stripe.PaymentIntentsResource;
    Stripe.prototype.refunds = { create: jest.fn() } as unknown as Stripe.RefundsResource;
    Stripe.prototype.subscriptions = { update: jest.fn() } as unknown as Stripe.SubscriptionsResource;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('capture', () => {
    const arrangeCapture = () => {
      setupMockConfig({ stripeEnableMultiOperations: 'true' });
      jest
        .spyOn(Stripe.prototype.paymentIntents, 'retrieve')
        .mockResolvedValue({ ...mockStripeCapturePaymentResult, amount_received: 0 });
      return jest.spyOn(Stripe.prototype.paymentIntents, 'capture').mockResolvedValue(mockStripeCapturePaymentResult);
    };

    test('keys on the payment, the amount, the Charge transactions recorded and the authorization state', async () => {
      const capture = arrangeCapture();

      await stripePaymentService.capturePayment({
        payment: paymentWith([transaction('Authorization', 'Success')]),
        amount: { centAmount: 500, currencyCode: 'USD' },
      });

      expect(keyOf(capture)).toBe('capture-ct-payment-1-500-0-p0s1f0');
    });

    test('a second partial capture of the same amount, after the first is recorded, gets another key', async () => {
      const capture = arrangeCapture();

      await stripePaymentService.capturePayment({
        payment: paymentWith([transaction('Authorization', 'Success')]),
        amount: { centAmount: 500, currencyCode: 'USD' },
      });
      await stripePaymentService.capturePayment({
        payment: paymentWith([transaction('Authorization', 'Success'), transaction('Charge', 'Success')]),
        amount: { centAmount: 500, currencyCode: 'USD' },
      });

      expect(keyOf(capture, 1)).toBe('capture-ct-payment-1-500-1-p0s1f0');
      expect(keyOf(capture, 1)).not.toBe(keyOf(capture, 0));
    });

    test('Authorization Pending -> Success (same transaction, state changed in place) changes the key', async () => {
      const capture = arrangeCapture();
      const authorization = transaction('Authorization', 'Pending');

      await stripePaymentService.capturePayment({
        payment: paymentWith([authorization]),
        amount: { centAmount: 500, currencyCode: 'USD' },
      });
      await stripePaymentService.capturePayment({
        payment: paymentWith([{ ...authorization, state: 'Success' }]),
        amount: { centAmount: 500, currencyCode: 'USD' },
      });

      expect(keyOf(capture, 0)).toBe('capture-ct-payment-1-500-0-p1s0f0');
      expect(keyOf(capture, 1)).toBe('capture-ct-payment-1-500-0-p0s1f0');
    });

    test('a retry with no state change keeps the key', async () => {
      const capture = arrangeCapture();
      const payment = paymentWith([transaction('Authorization', 'Success')]);

      await stripePaymentService.capturePayment({ payment, amount: { centAmount: 500, currencyCode: 'USD' } });
      await stripePaymentService.capturePayment({ payment, amount: { centAmount: 500, currencyCode: 'USD' } });

      expect(keyOf(capture, 1)).toBe(keyOf(capture, 0));
    });
  });

  describe('cancel', () => {
    test('keys on the payment and the authorization state', async () => {
      const cancel = jest
        .spyOn(Stripe.prototype.paymentIntents, 'cancel')
        .mockResolvedValue(mockStripeCancelPaymentResult);

      await stripePaymentService.cancelPayment({ payment: paymentWith([transaction('Authorization', 'Success')]) });

      expect(cancel).toHaveBeenCalledWith('pi_1', {}, { idempotencyKey: 'cancel-ct-payment-1-p0s1f0' });
    });

    test('the authorization state changing gives another key; a retry with no state change keeps it', async () => {
      const cancel = jest
        .spyOn(Stripe.prototype.paymentIntents, 'cancel')
        .mockResolvedValue(mockStripeCancelPaymentResult);
      const authorization = transaction('Authorization', 'Pending');

      await stripePaymentService.cancelPayment({ payment: paymentWith([authorization]) });
      await stripePaymentService.cancelPayment({ payment: paymentWith([authorization]) });
      await stripePaymentService.cancelPayment({ payment: paymentWith([{ ...authorization, state: 'Success' }]) });

      expect(keyOf(cancel, 1)).toBe(keyOf(cancel, 0));
      expect(keyOf(cancel, 2)).not.toBe(keyOf(cancel, 0));
    });
  });

  describe('refund', () => {
    test('keeps its exact current format', async () => {
      setupMockConfig({ stripeEnableMultiOperations: 'true' });
      const refund = jest.spyOn(Stripe.prototype.refunds, 'create').mockResolvedValue(mockStripeCreateRefundResult);

      await stripePaymentService.refundPayment({
        payment: paymentWith([transaction('Charge', 'Success'), transaction('Refund', 'Success')]),
        amount: { centAmount: 300, currencyCode: 'USD' },
      });

      expect(keyOf(refund, 0, 1)).toBe('refund-ct-payment-1-300-1');
    });
  });

  describe('payment (PaymentIntent creation)', () => {
    const arrangeCreate = ({
      cartPayments = [] as CtPayment[],
      amount = mockGetPaymentAmount,
      paymentIntentId = 'pi_new',
    } = {}) => {
      jest.spyOn(Context, 'getCartIdFromContext').mockReturnValue('session-cart-id');
      jest.spyOn(Config, 'getConfig').mockReturnValue({
        projectKey: 'test-project',
        stripeCaptureMethod: 'automatic',
        stripePaymentFlow: 'deferred',
      } as ReturnType<typeof Config.getConfig>);
      const cart = {
        ...mockGetCartResult(),
        id: 'cart-1',
        version: 3,
        paymentInfo: { payments: cartPayments.map((p) => ({ id: p.id, typeId: 'payment' as const })) },
      };
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(cart);
      jest.spyOn(StripeCustomerService.prototype, 'getCtCustomer').mockResolvedValue(mockCtCustomerData);
      jest.spyOn(DefaultCartService.prototype, 'getPaymentAmount').mockResolvedValue(amount);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockImplementation(async ({ id }) => {
        const found = cartPayments.find((p) => p.id === id);
        if (!found) throw new Error(`payment ${id} not found`);
        return found;
      });
      const handleCreation = jest
        .spyOn(CtPaymentCreationService.prototype, 'handleCtPaymentCreation')
        .mockResolvedValue('ct-payment-new');
      const updateMetadata = jest
        .spyOn(CtPaymentCreationService.prototype, 'updatePaymentMetadata')
        .mockResolvedValue(undefined);
      const create = jest
        .spyOn(Stripe.prototype.paymentIntents, 'create')
        .mockResolvedValue({ ...mockStripeCreatePaymentResult, id: paymentIntentId });
      // The resource's create is already a mock, so spyOn returns that same mock: forget an earlier arrange's calls.
      create.mockClear();
      return { cart, create, handleCreation, updateMetadata };
    };

    test('keys on the cart, the ended attempts and a digest of the params, with no cart version', async () => {
      const { create } = arrangeCreate();

      await stripePaymentService.createPaymentIntent();
      await stripePaymentService.createPaymentIntent();

      expect(keyOf(create, 0, 1)).toMatch(/^payment-intent-cart-1-0-[0-9a-f]{32}$/);
      expect(keyOf(create, 1, 1)).toBe(keyOf(create, 0, 1));
    });

    test('a new attempt after a cancelled or failed one (Authorization Failure) gets another key', async () => {
      const first = arrangeCreate();
      await stripePaymentService.createPaymentIntent();
      const firstKey = keyOf(first.create, 0, 1);
      jest.restoreAllMocks();

      const ended = paymentWith([transaction('Authorization', 'Failure')], {
        id: 'ct-payment-ended',
        interfaceId: 'pi_old',
      });
      const second = arrangeCreate({ cartPayments: [ended] });
      await stripePaymentService.createPaymentIntent();

      expect(keyOf(second.create, 0, 1)).toMatch(/^payment-intent-cart-1-1-[0-9a-f]{32}$/);
      expect(keyOf(second.create, 0, 1)).not.toBe(firstKey);
    });

    test('a changed amount gives another key', async () => {
      const first = arrangeCreate();
      await stripePaymentService.createPaymentIntent();
      const firstKey = keyOf(first.create, 0, 1);
      jest.restoreAllMocks();

      const second = arrangeCreate({ amount: { ...mockGetPaymentAmount, centAmount: 150001 } });
      await stripePaymentService.createPaymentIntent();

      expect(keyOf(second.create, 0, 1)).not.toBe(firstKey);
    });

    test('a replayed PaymentIntent the cart already has reuses its payment and repeats the metadata write', async () => {
      const existing = paymentWith([transaction('Authorization', 'Initial')], {
        id: 'ct-payment-existing',
        interfaceId: 'pi_replayed',
      });
      const { cart, handleCreation, updateMetadata } = arrangeCreate({
        cartPayments: [existing],
        paymentIntentId: 'pi_replayed',
      });

      const result = await stripePaymentService.createPaymentIntent();

      expect(handleCreation).not.toHaveBeenCalled();
      expect(updateMetadata).toHaveBeenCalledWith({
        cart,
        ctPaymentId: 'ct-payment-existing',
        paymentIntentId: 'pi_replayed',
        target: {},
      });
      expect(result.paymentReference).toBe('ct-payment-existing');
    });

    const UNREADABLE_WARNING =
      'A payment of the cart could not be read; this PaymentIntent is created with a random idempotency key, so deduplication is off for it.';
    const RANDOM_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

    test('a cart payment that cannot be read turns deduplication off: a random key, with a warning', async () => {
      const { cart, create, handleCreation } = arrangeCreate();
      cart.paymentInfo = { payments: [{ id: 'unreadable', typeId: 'payment' }] };

      const result = await stripePaymentService.createPaymentIntent();

      expect(keyOf(create, 0, 1)).toMatch(RANDOM_KEY);
      expect(Logger.log.warn).toHaveBeenCalledWith(
        UNREADABLE_WARNING,
        expect.objectContaining({ ctCartId: 'cart-1', ctPaymentId: 'unreadable' }),
      );
      expect(handleCreation).toHaveBeenCalled();
      expect(result.paymentReference).toBe('ct-payment-new');
    });

    test('a live attempt whose payment cannot be read gets a random key, so its PaymentIntent is not replayed', async () => {
      // First mount: the cart has no payment yet, and the derived key creates pi_live.
      const first = arrangeCreate({ paymentIntentId: 'pi_live' });
      await stripePaymentService.createPaymentIntent();
      const derivedKey = keyOf(first.create, 0, 1);
      jest.restoreAllMocks();

      // Remount: the cart now carries pi_live's payment, still live, and reading it fails. Left out of the
      // count, it would give the same derived key and Stripe would replay pi_live.
      const live = paymentWith([transaction('Authorization', 'Initial')], {
        id: 'ct-payment-live',
        interfaceId: 'pi_live',
      });
      const second = arrangeCreate({ cartPayments: [live] });
      jest
        .spyOn(DefaultPaymentService.prototype, 'getPayment')
        .mockRejectedValue(new Error('commercetools unavailable'));
      await stripePaymentService.createPaymentIntent();
      await stripePaymentService.createPaymentIntent();

      const key = keyOf(second.create, 0, 1);
      expect(key).toMatch(RANDOM_KEY);
      expect(key).not.toBe(derivedKey);
      expect(keyOf(second.create, 1, 1)).not.toBe(key);
      expect(second.updateMetadata).not.toHaveBeenCalled();
      expect(second.handleCreation).toHaveBeenCalledTimes(2);
      expect(Logger.log.warn).toHaveBeenCalledWith(
        UNREADABLE_WARNING,
        expect.objectContaining({ ctCartId: 'cart-1', ctPaymentId: 'ct-payment-live' }),
      );
    });
  });

  describe('metadata (order id)', () => {
    test('the PaymentIntent and subscription order-id writes key on the object and the value written', async () => {
      jest.spyOn(OrderClient, 'createOrderFromCart').mockResolvedValue(orderMock);
      const updatePaymentIntent = jest.spyOn(Stripe.prototype.paymentIntents, 'update');
      const updateSubscription = jest.spyOn(Stripe.prototype.subscriptions, 'update');

      await stripePaymentService.createOrder({
        cart: mockGetCartResult(),
        paymentIntentId: 'pi_1',
        subscriptionId: 'sub_1',
      });
      await stripePaymentService.createOrder({
        cart: mockGetCartResult(),
        paymentIntentId: 'pi_1',
        subscriptionId: 'sub_1',
      });

      expect(keyOf(updatePaymentIntent)).toMatch(/^payment-intent-metadata-pi_1-[0-9a-f]{32}$/);
      expect(keyOf(updateSubscription)).toMatch(/^subscription-metadata-sub_1-[0-9a-f]{32}$/);
      expect(keyOf(updatePaymentIntent, 1)).toBe(keyOf(updatePaymentIntent, 0));
      expect(keyOf(updateSubscription, 1)).toBe(keyOf(updateSubscription, 0));
    });
  });
});

/**
 * SB3-208 (ADR-029): a new purchase runs on its store's account, every later operation on the account recorded
 * on the payment, and a webhook writes only to a payment of the account it was verified for.
 */
describe('stripe-payment.service — multi-account mode (SB3-208)', () => {
  const opts: StripePaymentServiceOptions = {
    ctCartService: paymentSDK.ctCartService,
    ctPaymentService: paymentSDK.ctPaymentService,
    ctOrderService: paymentSDK.ctOrderService,
  };
  const service: StripePaymentService = new StripePaymentService(opts);

  type CtPayment = typeof mockGetPaymentResult;
  const USD_1000 = { type: 'centPrecision', currencyCode: 'USD', centAmount: 1000, fractionDigits: 2 } as const;
  const amount = { centAmount: 1000, currencyCode: 'USD' };

  let setClient: FakeStripeClient;
  let loadConfiguration: jest.SpiedFunction<typeof ConfigurationStore.loadConfiguration>;

  const configure = (overrides: Record<string, unknown> = {}) =>
    jest.spyOn(Config, 'getConfig').mockReturnValue({
      projectKey: 'test-project',
      stripeCaptureMethod: 'automatic',
      stripePaymentFlow: 'deferred',
      multiAccountEnabled: true,
      clientId: CONNECTOR_CLIENT_ID,
      stripeEnableMultiOperations: false,
      ...overrides,
    } as unknown as ReturnType<typeof Config.getConfig>);

  const withMultiOperations = (multiOperations: boolean) =>
    loadConfiguration.mockResolvedValue(
      snapshotOf({ sets: [{ ...EU_SET, capabilities: { multiOperations } }, MX_SET] }),
    );

  /** A Payment of PaymentIntent pi_1, authorized, recording this account (undefined: none). */
  const ctPayment = (account?: unknown, overrides: Partial<CtPayment> = {}): CtPayment =>
    recordedOn(
      {
        ...mockGetPaymentResult,
        id: 'payment-1',
        interfaceId: 'pi_1',
        amountPlanned: USD_1000,
        transactions: [],
        ...overrides,
      },
      account,
    );

  const linesTagged = (tag: string) =>
    (Logger.log.error as jest.Mock).mock.calls.filter(([message]) => String(message).includes(tag));

  beforeEach(() => {
    jest.resetAllMocks();
    // SB3-250: a purchase checks the stored Stripe customer in Stripe before using it; this is that customer.
    Stripe.prototype.customers = {
      retrieve: jest
        .fn()
        .mockResolvedValue({ id: mockStripeCustomerId, metadata: { ct_customer_id: mockCtCustomerId } }),
    } as unknown as Stripe.CustomersResource;
    jest.spyOn(Context, 'getCartIdFromContext').mockReturnValue('session-cart-id');
    Stripe.prototype.paymentIntents = {
      create: jest.fn(),
      update: jest.fn(),
      cancel: jest.fn(),
      capture: jest.fn(),
      retrieve: jest.fn(),
    } as unknown as Stripe.PaymentIntentsResource;
    Stripe.prototype.refunds = { create: jest.fn(), list: jest.fn() } as unknown as Stripe.RefundsResource;
    Stripe.prototype.subscriptions = { update: jest.fn() } as unknown as Stripe.SubscriptionsResource;
    Stripe.prototype.charges = { retrieve: jest.fn() } as unknown as Stripe.ChargesResource;
    Stripe.prototype.balanceTransactions = { list: jest.fn() } as unknown as Stripe.BalanceTransactionsResource;
    configure();
    loadConfiguration = jest.spyOn(ConfigurationStore, 'loadConfiguration').mockResolvedValue(snapshotOf());
    setClient = fakeStripeClient();
    jest.spyOn(StripeClient, 'stripeClientForSet').mockReturnValue(setClient as unknown as Stripe);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('PaymentIntent creation', () => {
    const arrange = ({ cart = mockGetCartWithStoreKey('store-de'), handled = true } = {}) => {
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(cart);
      jest.spyOn(StripeCustomerService.prototype, 'getCtCustomer').mockResolvedValue(mockCtCustomerData);
      jest.spyOn(DefaultCartService.prototype, 'getPaymentAmount').mockResolvedValue(mockGetPaymentAmount);
      jest
        .spyOn(DefaultPaymentService.prototype, 'getPayment')
        .mockResolvedValue({ ...mockGetPaymentResult, id: 'paymentId' });
      const findOrCreate = jest
        .spyOn(StripeCustomerService.prototype, 'retrieveOrCreateStripeCustomerId')
        .mockResolvedValue('cus_1Connected');
      const handle = jest.spyOn(CtPaymentCreationService.prototype, 'handleCtPaymentCreation');
      if (handled) handle.mockResolvedValue('payment-new');
      setClient.paymentIntents.create.mockResolvedValue({ ...mockStripeCreatePaymentResult, id: 'pi_new' } as never);
      return { cart, findOrCreate, handle };
    };
    const createdParams = (call = 0) =>
      setClient.paymentIntents.create.mock.calls[call][0] as Stripe.PaymentIntentCreateParams;

    test("on the store's connected account: its customer, its client and header, its key, its Payment", async () => {
      const { cart, findOrCreate, handle } = arrange();

      await service.createPaymentIntent();

      expect(findOrCreate).toHaveBeenCalledWith(cart, mockCtCustomerData, undefined, CONNECTED_TARGET);
      expect(createdParams()).toEqual(
        expect.objectContaining({
          customer: 'cus_1Connected',
          metadata: expect.objectContaining({ ct_store_key: 'store-de', cart_id: cart.id }),
        }),
      );
      expect(setClient.paymentIntents.create).toHaveBeenCalledWith(expect.anything(), {
        idempotencyKey: expect.stringMatching(new RegExp(`^payment-intent-${cart.id}-0-[0-9a-f]{32}-acct_1Connected$`)),
        stripeAccount: 'acct_1Connected',
      });
      expect(handle).toHaveBeenCalledWith(
        expect.objectContaining({ interactionId: 'pi_new', target: CONNECTED_TARGET }),
      );
      expect(Stripe.prototype.paymentIntents.create).not.toHaveBeenCalled();
      expect(Logger.log.info).toHaveBeenCalledWith(
        'Stripe PaymentIntent created.',
        expect.objectContaining({ storeKey: 'store-de', account: 'acct_1Connected' }),
      );
    });

    test('a refused store: no customer, no PaymentIntent on any account, no Payment', async () => {
      const { findOrCreate, handle } = arrange({ cart: mockGetCartWithStoreKey('store-x') });

      await expect(service.createPaymentIntent()).rejects.toBeInstanceOf(ErrorInvalidOperation);

      expect(findOrCreate).not.toHaveBeenCalled();
      expect(setClient.paymentIntents.create).not.toHaveBeenCalled();
      expect(Stripe.prototype.paymentIntents.create).not.toHaveBeenCalled();
      expect(handle).not.toHaveBeenCalled();
    });

    // The saved customer id is replaced only when Stripe says it no longer exists (shared with subscriptions).
    test('a saved customer that cannot be checked fails the purchase: nothing replaced, no PaymentIntent, no Payment', async () => {
      const { findOrCreate, handle } = arrange();
      findOrCreate.mockRestore();
      jest.spyOn(StripeCustomerService.prototype, 'getCtCustomer').mockResolvedValue({
        ...mockCtCustomerData,
        custom: {
          type: { typeId: 'type', id: 'mock-type-id' },
          fields: { stripeConnector_stripeCustomerIdsByAccount: JSON.stringify({ acct_1Connected: 'cus_1Saved' }) },
        },
      });
      const save = jest.spyOn(StripeCustomerService.prototype, 'saveStripeCustomerId');
      setClient.customers.retrieve.mockRejectedValue(
        Object.assign(new Error('Stripe unavailable'), { type: 'StripeAPIError', statusCode: 500 }),
      );

      await expect(service.createPaymentIntent()).rejects.toBeDefined();

      expect(setClient.customers.retrieve).toHaveBeenCalledWith('cus_1Saved', { stripeAccount: 'acct_1Connected' });
      expect(setClient.customers.search).not.toHaveBeenCalled();
      expect(setClient.customers.create).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      expect(setClient.paymentIntents.create).not.toHaveBeenCalled();
      expect(handle).not.toHaveBeenCalled();
    });

    describe('a Stripe Tax calculation, which lives in the default account', () => {
      const withTax = (storeKey: string, references: string[]): Cart => {
        const cart = mockGetCartWithStoreKey(storeKey);
        return {
          ...cart,
          custom: {
            type: { typeId: 'type', id: 'type-id' },
            fields: { ...cart.custom?.fields, connectorStripeTax_calculationReferences: references },
          },
        } as Cart;
      };

      test('from a store on another account: refused before any Stripe call, with one line naming no reference', async () => {
        const { findOrCreate, handle } = arrange({ cart: withTax('store-de', ['taxcalc_1']) });

        await expect(service.createPaymentIntent()).rejects.toBeInstanceOf(ErrorInvalidOperation);

        expect(findOrCreate).not.toHaveBeenCalled();
        expect(setClient.paymentIntents.create).not.toHaveBeenCalled();
        expect(Stripe.prototype.paymentIntents.create).not.toHaveBeenCalled();
        expect(handle).not.toHaveBeenCalled();
        expect(linesTagged('[STRIPE_TAX_CALCULATION_ACCOUNT_NOT_SUPPORTED]')).toEqual([
          [expect.any(String), { storeKey: 'store-de', set: 'eu' }],
        ]);
        expect(JSON.stringify((Logger.log.error as jest.Mock).mock.calls)).not.toContain('taxcalc_1');
      });

      test('from a store on another account with more than one calculation: none is sent, so nothing is refused', async () => {
        arrange({ cart: withTax('store-de', ['taxcalc_1', 'taxcalc_2']) });

        await service.createPaymentIntent();

        expect(createdParams()).not.toHaveProperty('hooks');
        expect(linesTagged('[STRIPE_TAX_CALCULATION_ACCOUNT_NOT_SUPPORTED]')).toEqual([]);
      });

      test('from a store on the default account: sent as today', async () => {
        loadConfiguration.mockResolvedValue(snapshotOf({ defaultAccountForUnmappedStores: true }));
        arrange({ cart: withTax('store-unmapped', ['taxcalc_1']) });
        const create = jest
          .spyOn(Stripe.prototype.paymentIntents, 'create')
          .mockResolvedValue(mockStripeCreatePaymentResult);

        await service.createPaymentIntent();

        const [params] = create.mock.calls[0] as [Stripe.PaymentIntentCreateParams];
        expect(params).toHaveProperty('hooks.inputs.tax.calculation', 'taxcalc_1');
        expect(linesTagged('[STRIPE_TAX_CALCULATION_ACCOUNT_NOT_SUPPORTED]')).toEqual([]);
      });

      test('with the switch off: sent as today', async () => {
        configure({ multiAccountEnabled: false });
        arrange({ cart: withTax('store-de', ['taxcalc_1']) });
        const create = jest
          .spyOn(Stripe.prototype.paymentIntents, 'create')
          .mockResolvedValue(mockStripeCreatePaymentResult);

        await service.createPaymentIntent();

        const [params] = create.mock.calls[0] as [Stripe.PaymentIntentCreateParams];
        expect(params).toHaveProperty('hooks.inputs.tax.calculation', 'taxcalc_1');
        expect(loadConfiguration).not.toHaveBeenCalled();
      });
    });

    test("with the switch off: the default client, the stored customer id, today's key, no store key", async () => {
      configure({ multiAccountEnabled: false });
      const { findOrCreate } = arrange();
      const create = jest
        .spyOn(Stripe.prototype.paymentIntents, 'create')
        .mockResolvedValue(mockStripeCreatePaymentResult);

      await service.createPaymentIntent();

      expect(findOrCreate).not.toHaveBeenCalled();
      expect(loadConfiguration).not.toHaveBeenCalled();
      const [params, options] = create.mock.calls[0] as [Stripe.PaymentIntentCreateParams, Stripe.RequestOptions];
      expect(params.customer).toBe(mockStripeCustomerId);
      expect(params.metadata).not.toHaveProperty('ct_store_key');
      expect(options).toEqual({ idempotencyKey: expect.not.stringMatching(/acct_/) });
      expect(setClient.paymentIntents.create).not.toHaveBeenCalled();
    });

    test.each([
      ["the set's capability on, the environment flag off", true, false, { request_multicapture: 'if_available' }],
      ["the set's capability off, the environment flag on", false, true, {}],
    ])('request_multicapture follows %s', async (_, capability, envFlag, card) => {
      configure({ stripeEnableMultiOperations: envFlag });
      withMultiOperations(capability);
      arrange();

      await service.createPaymentIntent();

      expect(createdParams().payment_method_options?.card).toEqual(card);
    });

    test('a customer found or created at PaymentIntent time does not by itself save the card', async () => {
      arrange();

      await service.createPaymentIntent();

      expect(createdParams()).toHaveProperty('customer', 'cus_1Connected');
      expect(createdParams().setup_future_usage).toBeUndefined();
    });

    test("with an off_session rule for the store, the card is saved with exactly the rule's value", async () => {
      loadConfiguration.mockResolvedValue(
        snapshotOf({ rules: { stores: { 'store-de': { setupFutureUsage: 'off_session' } }, countries: {} } }),
      );
      arrange();

      await service.createPaymentIntent();

      expect(createdParams().setup_future_usage).toBe('off_session');
    });

    // SB3-208 (ADR-029): with the switch on, the rules come from the rules document only.
    describe('per-store rules from the rules document', () => {
      const deInStoreDe = (): Cart =>
        ({ ...mockGetCartWithCountry('DE'), store: { typeId: 'store', key: 'store-de' } }) as Cart;
      const withRules = (rules: Partial<ConfigurationStore.ConfigurationSnapshot['rules']>) =>
        loadConfiguration.mockResolvedValue(snapshotOf({ rules: { stores: {}, countries: {}, ...rules } }));
      const arrangeConfigElement = (cart: Cart) => {
        jest.spyOn(CartClient, 'getCartExpanded').mockResolvedValue(cart);
        jest.spyOn(DefaultCartService.prototype, 'getPaymentAmount').mockResolvedValue(mockGetPaymentAmount);
        jest.spyOn(StripeSubscriptionService.prototype, 'getPaymentMode').mockReturnValue('payment');
      };
      const configElementConfig = {
        stripeSavedPaymentMethodConfig: {},
        stripeLayout: '{"type":"tabs","defaultCollapsed":false}',
        stripeCollectBillingAddress: 'auto',
      };
      /** Rules in force nowhere: the snapshot a container with no valid rules document has ever produced. */
      const noValidRules = () =>
        loadConfiguration.mockResolvedValue({
          ...snapshotOf({ rulesInForce: false }),
          refuseAll: 'no valid rules document',
        });

      test("a store rule's captureMethod reaches the PaymentIntent", async () => {
        withRules({ stores: { 'store-de': { captureMethod: 'manual' } } });
        arrange();

        await service.createPaymentIntent();

        expect(createdParams().capture_method).toBe('manual');
      });

      test("the /config-element response takes a store rule's flowType", async () => {
        configure(configElementConfig);
        withRules({ stores: { 'store-de': { flowType: 'pi_first' } } });
        arrangeConfigElement(mockGetCartWithStoreKey('store-de'));

        const result = await service.initializeCartPayment('paymentElement');

        expect(result.flowType).toBe('pi_first');
      });

      test("the /config-element response takes a store rule's captureMethod, the PaymentIntent's", async () => {
        // FU-SB3-208-5: with the flat value here and the rule's on the PaymentIntent, Stripe.js refused
        // to confirm a payment of a store whose rule sets manual capture.
        configure({ ...configElementConfig, stripeCaptureMethod: 'automatic' });
        withRules({ stores: { 'store-de': { captureMethod: 'manual' } } });
        arrangeConfigElement(mockGetCartWithStoreKey('store-de'));

        const result = await service.initializeCartPayment('paymentElement');

        expect(result.captureMethod).toBe('manual');
      });

      test('a field the matched store rule leaves out takes the environment default, never the country rule', async () => {
        configure({ ...configElementConfig, stripePaymentFlow: 'deferred' });
        withRules({ stores: { 'store-de': { captureMethod: 'manual' } }, countries: { DE: { flowType: 'pi_first' } } });
        arrange({ cart: deInStoreDe() });
        arrangeConfigElement(deInStoreDe());

        await service.createPaymentIntent();
        const result = await service.initializeCartPayment('paymentElement');

        expect(createdParams().capture_method).toBe('manual');
        expect(result.flowType).toBe('deferred');
      });

      test('rules not in force on a new cart: /config-element is refused before any Stripe call', async () => {
        configure(configElementConfig);
        noValidRules();
        arrangeConfigElement(mockGetCartWithStoreKey('store-de'));

        await expect(service.initializeCartPayment('paymentElement')).rejects.toBeInstanceOf(ErrorInvalidOperation);

        expect(linesTagged('[STRIPE_RULES_UNAVAILABLE]')).toHaveLength(1);
        expect(DefaultCartService.prototype.getPaymentAmount).not.toHaveBeenCalled();
        expect(setClient.paymentIntents.create).not.toHaveBeenCalled();
        expect(Stripe.prototype.paymentIntents.create).not.toHaveBeenCalled();
      });

      // A cart that already has a Payment is not refused by refuseAll (it stays on its recorded account), so it is
      // the rules check that refuses it, never the environment defaults that pay it.
      test('rules not in force on a cart with a Payment: the account resolves, the PaymentIntent is refused', async () => {
        noValidRules();
        const cart = withPayments(mockGetCartWithStoreKey('store-de'), ['payment-1']);
        const { findOrCreate, handle } = arrange({ cart });
        jest
          .spyOn(DefaultPaymentService.prototype, 'getPayment')
          .mockResolvedValue(ownPayment('payment-1', 'acct_1Connected'));
        const resolveCartTarget = jest.spyOn(StripeCustomerService.prototype, 'resolveCartTarget');

        await expect(service.createPaymentIntent()).rejects.toBeInstanceOf(ErrorInvalidOperation);

        await expect(resolveCartTarget.mock.results[0].value).resolves.toEqual(CONNECTED_TARGET);
        expect(linesTagged('[STRIPE_RULES_UNAVAILABLE]')).toEqual([
          [expect.any(String), { ctCartId: CART_ID, storeKey: 'store-de' }],
        ]);
        expect(findOrCreate).not.toHaveBeenCalled();
        expect(setClient.paymentIntents.create).not.toHaveBeenCalled();
        expect(Stripe.prototype.paymentIntents.create).not.toHaveBeenCalled();
        expect(handle).not.toHaveBeenCalled();
      });
    });

    test("a replayed PaymentIntent keeps the cart's Payment and rewrites its metadata on the same account", async () => {
      const { handle } = arrange();
      jest
        .spyOn(DefaultPaymentService.prototype, 'getPayment')
        .mockResolvedValue({ ...mockGetPaymentResult, id: 'paymentId', interfaceId: 'pi_replayed' });
      setClient.paymentIntents.create.mockResolvedValue({
        ...mockStripeCreatePaymentResult,
        id: 'pi_replayed',
      } as never);
      const updateMetadata = jest
        .spyOn(CtPaymentCreationService.prototype, 'updatePaymentMetadata')
        .mockResolvedValue();

      const result = await service.createPaymentIntent();

      expect(result.paymentReference).toBe('paymentId');
      expect(handle).not.toHaveBeenCalled();
      expect(updateMetadata).toHaveBeenCalledWith(
        expect.objectContaining({ ctPaymentId: 'paymentId', paymentIntentId: 'pi_replayed', target: CONNECTED_TARGET }),
      );
    });

    // A cart that already has a Payment stays on the account of its first attempt (ADR-029, Reassigning a store), so a
    // retry after its store was reassigned replays the same PaymentIntent instead of opening a second one there.
    test('a one-time retry after the store was reassigned: same account, same key, same PaymentIntent, same Payment', async () => {
      const firstCart = withPayments(mockGetCartWithStoreKey('store-de'));
      const { handle } = arrange({ cart: firstCart });
      handle.mockResolvedValue('payment-1');
      setClient.paymentIntents.create.mockResolvedValue({ ...mockStripeCreatePaymentResult, id: 'pi_first' } as never);

      await service.createPaymentIntent();

      // store-de now routes to acct_1Other; the cart carries the Payment of its first attempt, on acct_1Connected.
      loadConfiguration.mockResolvedValue(snapshotOf({ stores: REASSIGNED_STORES }));
      const retriedCart = withPayments(firstCart, ['payment-1']);
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(retriedCart);
      jest
        .spyOn(DefaultPaymentService.prototype, 'getPayment')
        .mockResolvedValue({ ...ownPayment('payment-1', 'acct_1Connected'), interfaceId: 'pi_first' });
      const updateMetadata = jest
        .spyOn(CtPaymentCreationService.prototype, 'updatePaymentMetadata')
        .mockResolvedValue();
      const findOrCreate = jest
        .spyOn(StripeCustomerService.prototype, 'retrieveOrCreateStripeCustomerId')
        .mockResolvedValue('cus_1Connected');

      const result = await service.createPaymentIntent();

      const [firstParams, firstOptions] = setClient.paymentIntents.create.mock.calls[0];
      const [retryParams, retryOptions] = setClient.paymentIntents.create.mock.calls[1];
      expect(retryOptions).toEqual(firstOptions);
      expect(retryOptions).toEqual({
        idempotencyKey: expect.stringMatching(/-acct_1Connected$/),
        stripeAccount: 'acct_1Connected',
      });
      expect(retryParams).toEqual(firstParams);
      expect(findOrCreate).toHaveBeenCalledWith(retriedCart, mockCtCustomerData, undefined, CONNECTED_TARGET);
      expect(result.paymentReference).toBe('payment-1');
      expect(handle).toHaveBeenCalledTimes(1);
      expect(updateMetadata).toHaveBeenCalledWith(
        expect.objectContaining({ ctPaymentId: 'payment-1', paymentIntentId: 'pi_first', target: CONNECTED_TARGET }),
      );
      expect(JSON.stringify(setClient.paymentIntents.create.mock.calls)).not.toContain('acct_1Other');
    });

    test('two Payments sharing one PaymentIntent, from two concurrent creations, record the same account', async () => {
      arrange({ handled: false });
      const createPayment = jest
        .spyOn(DefaultPaymentService.prototype, 'createPayment')
        .mockResolvedValueOnce({ ...mockGetPaymentResult, id: 'payment-a' })
        .mockResolvedValueOnce({ ...mockGetPaymentResult, id: 'payment-b' });
      jest.spyOn(DefaultCartService.prototype, 'addPayment').mockResolvedValue(mockGetCartResult());
      setClient.paymentIntents.update.mockResolvedValue({} as never);

      await Promise.all([service.createPaymentIntent(), service.createPaymentIntent()]);

      const recorded = createPayment.mock.calls.map(
        ([draft]) =>
          (draft as { transactions: { custom?: { fields: Record<string, string> } }[] }).transactions[0].custom?.fields
            .stripeConnector_stripeAccountId,
      );
      expect(recorded).toEqual(['acct_1Connected', 'acct_1Connected']);
      expect(createdParams(0)).toEqual(createdParams(1));
    });
  });

  // SB3-208: Stripe.js must act on the account the cart pays into
  // (ADR-029, "Per-store rules and the browser's key").
  describe('the browser key (GET /operations/config)', () => {
    const ENV = { mockEnvironment: 'TEST', stripePublishableKey: 'pk_test_env' };
    const arrangeConfig = (
      cart: Cart,
      { stores = undefined as typeof REASSIGNED_STORES | undefined, defaultAccountForUnmappedStores = false } = {},
    ) => {
      configure(ENV);
      loadConfiguration.mockResolvedValue(
        snapshotOf({
          sets: [
            { ...EU_SET, publishableKey: 'pk_test_eu' },
            { ...MX_SET, publishableKey: 'pk_test_mx' },
          ],
          ...(stores ? { stores } : {}),
          defaultAccountForUnmappedStores,
        }),
      );
      return jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(cart);
    };

    test('with the switch off: no cart read, and exactly the environment and the environment key', async () => {
      const getCart = arrangeConfig(withPayments(mockGetCartWithStoreKey('store-de')));
      configure({ ...ENV, multiAccountEnabled: false });

      const result = await service.config();

      expect(result).toStrictEqual({ environment: 'TEST', publishableKey: 'pk_test_env' });
      expect(getCart).not.toHaveBeenCalled();
      expect(loadConfiguration).not.toHaveBeenCalled();
    });

    test("a connected account of a platform set: the platform set's key and the connected account", async () => {
      const getCart = arrangeConfig(withPayments(mockGetCartWithStoreKey('store-de')));

      const result = await service.config();

      expect(result).toStrictEqual({
        environment: 'TEST',
        publishableKey: 'pk_test_eu',
        stripeAccount: 'acct_1Connected',
      });
      expect(getCart).toHaveBeenCalledWith({ id: 'session-cart-id' });
    });

    test('a standalone set: its own key, and no stripeAccount', async () => {
      arrangeConfig(withPayments(mockGetCartWithStoreKey('store-mx')));

      const result = await service.config();

      expect(result).toStrictEqual({ environment: 'TEST', publishableKey: 'pk_test_mx' });
      expect(result).not.toHaveProperty('stripeAccount');
    });

    test('an unmapped store on the default account: the environment key, and no stripeAccount', async () => {
      arrangeConfig(withPayments(mockGetCartWithStoreKey('store-unmapped')), { defaultAccountForUnmappedStores: true });

      const result = await service.config();

      expect(result).toStrictEqual({ environment: 'TEST', publishableKey: 'pk_test_env' });
      expect(result).not.toHaveProperty('stripeAccount');
    });

    test("a cart with a Payment after its store was reassigned: the account of the cart's Payment, not the store's", async () => {
      arrangeConfig(withPayments(mockGetCartWithStoreKey('store-de'), ['payment-1']), { stores: REASSIGNED_STORES });
      jest
        .spyOn(DefaultPaymentService.prototype, 'getPayment')
        .mockResolvedValue(ownPayment('payment-1', 'acct_1Connected'));

      const result = await service.config();

      expect(result).toStrictEqual({
        environment: 'TEST',
        publishableKey: 'pk_test_eu',
        stripeAccount: 'acct_1Connected',
      });
    });

    describe('a store moved to another credential set', () => {
      // store-de moved from the eu platform set (acct_1Connected, pk_test_eu) to the mx standalone set
      // (acct_1Merchant, pk_test_mx). The key and the account must both follow the cart's account: a key of one set
      // with an account of another would point Stripe.js at an account that key cannot act on.
      const MOVED_TO_MX: typeof STORES = {
        ...STORES,
        'store-de': { status: 'routed', setRef: 'mx', account: 'acct_1Merchant' },
      };

      test("a cart with a Payment on the old set's account: the old set's key and that account", async () => {
        arrangeConfig(withPayments(mockGetCartWithStoreKey('store-de'), ['payment-1']), { stores: MOVED_TO_MX });
        jest
          .spyOn(DefaultPaymentService.prototype, 'getPayment')
          .mockResolvedValue(ownPayment('payment-1', 'acct_1Connected'));

        const result = await service.config();

        expect(result).toStrictEqual({
          environment: 'TEST',
          publishableKey: 'pk_test_eu',
          stripeAccount: 'acct_1Connected',
        });
      });

      test("a new cart of the same store: the new set's key, and no stripeAccount", async () => {
        arrangeConfig(withPayments(mockGetCartWithStoreKey('store-de')), { stores: MOVED_TO_MX });

        const result = await service.config();

        expect(result).toStrictEqual({ environment: 'TEST', publishableKey: 'pk_test_mx' });
        expect(result).not.toHaveProperty('stripeAccount');
      });
    });

    test('a refused store: the call fails, and no key is returned', async () => {
      arrangeConfig(withPayments(mockGetCartWithStoreKey('store-x')));

      await expect(service.config()).rejects.toBeInstanceOf(ErrorInvalidOperation);
    });
  });

  describe('confirmation', () => {
    /** The session's cart is CART_ID. A Payment the connector created for cart, recording this account (undefined: none). */
    const confirmed = (account?: unknown, cartId: string | null = CART_ID): CtPayment =>
      ({ ...ownPayment('payment-1', account, cartId), interfaceId: 'pi_1', amountPlanned: USD_1000 }) as CtPayment;
    const arrangeConfirm = (payment: CtPayment) => {
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue({
        ...mockGetCartWithStoreKey('store-de'),
        id: CART_ID,
        totalPrice: USD_1000,
        taxedPrice: undefined,
      } as Cart);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(payment);
      jest.spyOn(CartClient, 'freezeCart').mockResolvedValue(mockGetCartResult());
      return jest.spyOn(DefaultPaymentService.prototype, 'updatePayment').mockResolvedValue(mockGetPaymentResult);
    };
    const succeeded = { ...mockStripeRetrievePaymentResult, status: 'succeeded', amount: 1000, currency: 'usd' };
    /** A legacy Payment: this connector's, with nothing recorded on its initial transaction. */
    const legacy = (): CtPayment => confirmed(undefined, null);

    test('a store reassigned mid-checkout does not strand the payment: the retrieve uses the recorded account', async () => {
      // The Payment was created while store-de routed to acct_1Connected; it now routes to acct_1Other.
      loadConfiguration.mockResolvedValue(
        snapshotOf({ stores: { 'store-de': { status: 'routed', setRef: 'eu', account: 'acct_1Other' } } }),
      );
      const update = arrangeConfirm(confirmed('acct_1Connected'));
      setClient.paymentIntents.retrieve.mockResolvedValue(succeeded as never);

      const result = await service.updatePaymentIntentStripeSuccessful('pi_1', 'payment-1');

      expect(result).toBe(PaymentModificationStatus.APPROVED);
      expect(setClient.paymentIntents.retrieve.mock.calls).toEqual([['pi_1', { stripeAccount: 'acct_1Connected' }]]);
      expect(update).toHaveBeenCalled();
    });

    // Only a purchase reads rules, so confirming an existing Payment is never refused by them.
    test('with no valid rules document, the confirmation of a Payment on its recorded account still succeeds', async () => {
      loadConfiguration.mockResolvedValue({
        ...snapshotOf({ rulesInForce: false }),
        refuseAll: 'no valid rules document',
      });
      const update = arrangeConfirm(confirmed('acct_1Connected'));
      setClient.paymentIntents.retrieve.mockResolvedValue(succeeded as never);

      const result = await service.updatePaymentIntentStripeSuccessful('pi_1', 'payment-1');

      expect(result).toBe(PaymentModificationStatus.APPROVED);
      expect(setClient.paymentIntents.retrieve.mock.calls).toEqual([['pi_1', { stripeAccount: 'acct_1Connected' }]]);
      expect(update).toHaveBeenCalled();
      expect(linesTagged('[STRIPE_RULES_UNAVAILABLE]')).toEqual([]);
    });

    test('a recorded account no longer configured rejects the confirmation before any Stripe call', async () => {
      const update = arrangeConfirm(confirmed('acct_1Gone'));

      await expect(service.updatePaymentIntentStripeSuccessful('pi_1', 'payment-1')).rejects.toThrow(
        'the payment account is not configured',
      );

      expect(setClient.paymentIntents.retrieve).not.toHaveBeenCalled();
      expect(Stripe.prototype.paymentIntents.retrieve).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      expect(Logger.log.error).toHaveBeenCalledWith(
        expect.stringContaining('cannot be used'),
        expect.objectContaining({ reason: 'account-not-configured', account: 'acct_1Gone' }),
      );
    });

    // With the switch on, a Payment of this cart is tied by what it records, so its PaymentIntent's cart_id is not read.
    // With it off, nothing is recorded and the PaymentIntent's cart_id is the tie, so it names the session's cart here.
    test.each([
      ['the switch on and no account recorded', true, () => confirmed(undefined), 'cart-a'],
      ['the switch off, whatever is recorded', false, () => confirmed('acct_1Connected'), CART_ID],
      ['the switch off, whatever cart is recorded', false, () => confirmed('acct_1Connected', 'cart-a'), CART_ID],
      ['the switch off, a legacy Payment', false, () => legacy(), CART_ID],
    ])('with %s, the default client with the old arguments', async (_, enabled, payment, piCartId) => {
      configure({ multiAccountEnabled: enabled });
      arrangeConfirm(payment());
      const retrieve = jest
        .spyOn(Stripe.prototype.paymentIntents, 'retrieve')
        .mockResolvedValue({ ...succeeded, metadata: { cart_id: piCartId } } as never);

      await expect(service.updatePaymentIntentStripeSuccessful('pi_1', 'payment-1')).resolves.toBe(
        PaymentModificationStatus.APPROVED,
      );

      expect(retrieve.mock.calls).toEqual([['pi_1']]);
      expect(setClient.paymentIntents.retrieve).not.toHaveBeenCalled();
      expect(Logger.log.error).not.toHaveBeenCalled();
    });

    // KI-076 / SB3-283. With the switch off, nothing ties a Payment to a cart in commercetools, so the PaymentIntent's
    // cart_id metadata, written at its creation and writable only with the secret key, is the tie: the rule a legacy
    // Payment follows with the switch on (ADR-008 Addendum). Reproduced live before this check: a session of cart C,
    // whose total equalled payment B's PaymentIntent, confirmed payment B and got 200 approved.
    describe('with the switch off, the PaymentIntent must name the session cart', () => {
      test.each([
        ['a Payment of another cart, whose PaymentIntent names that cart', () => confirmed(undefined, 'cart-b')],
        ['a legacy Payment, whose PaymentIntent names another cart', () => legacy()],
      ])('%s: refused after the one retrieve, nothing written or frozen, one line', async (_, payment) => {
        configure({ multiAccountEnabled: false });
        const update = arrangeConfirm(payment());
        const retrieve = jest
          .spyOn(Stripe.prototype.paymentIntents, 'retrieve')
          .mockResolvedValue({ ...succeeded, metadata: { cart_id: 'cart-b' } } as never);
        const piUpdate = jest.spyOn(Stripe.prototype.paymentIntents, 'update');

        await expect(service.updatePaymentIntentStripeSuccessful('pi_1', 'payment-1')).rejects.toThrow(
          'the payment does not belong to this cart',
        );

        expect(retrieve.mock.calls).toEqual([['pi_1']]);
        expect(piUpdate).not.toHaveBeenCalled();
        expect(setClient.paymentIntents.retrieve).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
        expect(CartClient.freezeCart).not.toHaveBeenCalled();
        expect(linesTagged('[STRIPE_PAYMENT_NOT_OF_THIS_CART]')).toEqual([
          [expect.any(String), { ctCartId: CART_ID, paymentReference: 'payment-1', paymentIntentId: 'pi_1' }],
        ]);
      });

      test('a PaymentIntent carrying no cart_id: refused, nothing written', async () => {
        configure({ multiAccountEnabled: false });
        const update = arrangeConfirm(confirmed(undefined));
        const retrieve = jest
          .spyOn(Stripe.prototype.paymentIntents, 'retrieve')
          .mockResolvedValue({ ...succeeded, metadata: {} } as never);

        await expect(service.updatePaymentIntentStripeSuccessful('pi_1', 'payment-1')).rejects.toThrow(
          'the payment does not belong to this cart',
        );

        expect(retrieve.mock.calls).toEqual([['pi_1']]);
        expect(update).not.toHaveBeenCalled();
        expect(CartClient.freezeCart).not.toHaveBeenCalled();
        expect(linesTagged('[STRIPE_PAYMENT_NOT_OF_THIS_CART]')).toEqual([
          [expect.any(String), { ctCartId: CART_ID, paymentReference: 'payment-1', paymentIntentId: 'pi_1' }],
        ]);
      });

      // The cart_id tie binds the PaymentIntent, not the Payment: the Payment is bound to it only by its interfaceId,
      // which any back-end client of the merchant can write. So the Payment must also be this connector's (ADR-008
      // Addendum), as a legacy one is with the mode on.
      test.each([
        [
          'made by another API client',
          () => ({ ...confirmed(undefined), createdBy: { clientId: 'other-backend-client' } }),
        ],
        ['with no recorded creator', () => ({ ...confirmed(undefined), createdBy: undefined })],
        [
          'carrying another paymentInterface',
          () => ({ ...confirmed(undefined), paymentMethodInfo: { paymentInterface: 'giftcard-connector' } }),
        ],
      ])(
        "a Payment %s, naming the caller's PaymentIntent: refused before any Stripe call, nothing written, one line",
        async (_, payment) => {
          configure({ multiAccountEnabled: false });
          const update = arrangeConfirm(payment() as CtPayment);
          const retrieve = jest
            .spyOn(Stripe.prototype.paymentIntents, 'retrieve')
            .mockResolvedValue({ ...succeeded, metadata: { cart_id: CART_ID } } as never);
          const piUpdate = jest.spyOn(Stripe.prototype.paymentIntents, 'update');

          await expect(service.updatePaymentIntentStripeSuccessful('pi_1', 'payment-1')).rejects.toThrow(
            'the payment does not belong to this cart',
          );

          expect(retrieve).not.toHaveBeenCalled();
          expect(piUpdate).not.toHaveBeenCalled();
          expect(update).not.toHaveBeenCalled();
          expect(CartClient.freezeCart).not.toHaveBeenCalled();
          expect(linesTagged('[STRIPE_PAYMENT_NOT_OF_THIS_CART]')).toEqual([
            [expect.any(String), { ctCartId: CART_ID, paymentReference: 'payment-1', paymentIntentId: 'pi_1' }],
          ]);
        },
      );

      test("the session cart's own payment: approved, written and frozen, as before", async () => {
        configure({ multiAccountEnabled: false });
        const update = arrangeConfirm(confirmed(undefined));
        const retrieve = jest
          .spyOn(Stripe.prototype.paymentIntents, 'retrieve')
          .mockResolvedValue({ ...succeeded, metadata: { cart_id: CART_ID } } as never);

        await expect(service.updatePaymentIntentStripeSuccessful('pi_1', 'payment-1')).resolves.toBe(
          PaymentModificationStatus.APPROVED,
        );

        expect(retrieve.mock.calls).toEqual([['pi_1']]);
        expect(update).toHaveBeenCalled();
        expect(CartClient.freezeCart).toHaveBeenCalled();
        expect(linesTagged('[STRIPE_PAYMENT_NOT_OF_THIS_CART]')).toEqual([]);
      });
    });

    // A legacy Payment (this connector's, nothing recorded on it) is on the default account; its cart is known only
    // from the PaymentIntent's cart_id metadata, read from the retrieve the confirmation already makes.
    describe('with the switch on, a legacy Payment', () => {
      test('on its own cart: confirmed on the default client, one retrieve, the old arguments', async () => {
        const update = arrangeConfirm(legacy());
        const retrieve = jest
          .spyOn(Stripe.prototype.paymentIntents, 'retrieve')
          .mockResolvedValue({ ...succeeded, metadata: { cart_id: CART_ID } } as never);

        await expect(service.updatePaymentIntentStripeSuccessful('pi_1', 'payment-1')).resolves.toBe(
          PaymentModificationStatus.APPROVED,
        );

        expect(retrieve.mock.calls).toEqual([['pi_1']]);
        expect(setClient.paymentIntents.retrieve).not.toHaveBeenCalled();
        expect(update).toHaveBeenCalled();
        expect(linesTagged('[STRIPE_PAYMENT_NOT_OF_THIS_CART]')).toEqual([]);
      });

      test.each([
        ['moved to another cart (its PaymentIntent names that cart)', { cart_id: 'cart-a' }],
        ['whose PaymentIntent carries no cart_id', {}],
      ])('%s: refused after the one retrieve, nothing written, one line', async (_, metadata) => {
        const update = arrangeConfirm(legacy());
        const retrieve = jest
          .spyOn(Stripe.prototype.paymentIntents, 'retrieve')
          .mockResolvedValue({ ...succeeded, metadata } as never);

        await expect(service.updatePaymentIntentStripeSuccessful('pi_1', 'payment-1')).rejects.toThrow(
          'the payment does not belong to this cart',
        );

        expect(retrieve).toHaveBeenCalledTimes(1);
        expect(setClient.paymentIntents.retrieve).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
        expect(CartClient.freezeCart).not.toHaveBeenCalled();
        expect(linesTagged('[STRIPE_PAYMENT_NOT_OF_THIS_CART]')).toEqual([
          [expect.any(String), { ctCartId: CART_ID, paymentReference: 'payment-1', paymentIntentId: 'pi_1' }],
        ]);
      });
    });
    // A Payment counts for a cart only if the connector created it for that cart (ADR-029): a shopper can move an
    // uncharged Payment between their own carts, which would carry one cart's account to another.
    describe('with the switch on, a Payment that is not the connector Payment of the session cart is refused', () => {
      test.each([
        ['moved from another cart', () => confirmed('acct_1Connected', 'cart-a')],
        ['of the default account, moved from another cart', () => confirmed(undefined, 'cart-a')],
        ['recording an account but no cart (not legacy)', () => confirmed('acct_1Connected', null)],
        [
          'made by a shopper',
          () => ({ ...confirmed('acct_1Connected'), createdBy: { clientId: 'storefront-client' } }),
        ],
        [
          'carrying another paymentInterface',
          () => ({ ...confirmed('acct_1Connected'), paymentMethodInfo: { paymentInterface: 'giftcard-connector' } }),
        ],
      ])('%s: no Stripe call on any client, nothing written, one line', async (_, payment) => {
        const update = arrangeConfirm(payment() as CtPayment);

        await expect(service.updatePaymentIntentStripeSuccessful('pi_1', 'payment-1')).rejects.toThrow(
          'the payment does not belong to this cart',
        );

        expect(setClient.paymentIntents.retrieve).not.toHaveBeenCalled();
        expect(Stripe.prototype.paymentIntents.retrieve).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
        expect(loadConfiguration).not.toHaveBeenCalled();
        expect(linesTagged('[STRIPE_PAYMENT_NOT_OF_THIS_CART]')).toEqual([
          [expect.any(String), { ctCartId: CART_ID, paymentReference: 'payment-1', paymentIntentId: 'pi_1' }],
        ]);
      });
    });
  });

  describe('backoffice operations', () => {
    const notAPaymentIntent = () => Object.assign(new Error('No such payment_intent'), { code: 'resource_missing' });

    test('capture: retrieve and capture on the recorded account, the account in the key', async () => {
      setClient.paymentIntents.retrieve.mockResolvedValue({
        ...mockStripeCapturePaymentResult,
        amount_received: 0,
      } as never);
      setClient.paymentIntents.capture.mockResolvedValue(mockStripeCapturePaymentResult as never);

      const result = await service.capturePayment({ payment: ctPayment('acct_1Connected'), amount });

      expect(result.outcome).toBe(PaymentModificationStatus.APPROVED);
      expect(setClient.paymentIntents.retrieve).toHaveBeenCalledWith('pi_1', { stripeAccount: 'acct_1Connected' });
      expect(setClient.paymentIntents.capture).toHaveBeenCalledWith(
        'pi_1',
        { amount_to_capture: 1000 },
        { idempotencyKey: 'capture-payment-1-1000-0-p0s1f0-acct_1Connected', stripeAccount: 'acct_1Connected' },
      );
      expect(Logger.log.info).toHaveBeenCalledWith(
        'Payment modification completed.',
        expect.objectContaining({ account: 'acct_1Connected' }),
      );
    });

    test('capture with no account recorded: the default account, with the old arguments', async () => {
      const retrieve = jest
        .spyOn(Stripe.prototype.paymentIntents, 'retrieve')
        .mockResolvedValue({ ...mockStripeCapturePaymentResult, amount_received: 0 });
      const capture = jest
        .spyOn(Stripe.prototype.paymentIntents, 'capture')
        .mockResolvedValue(mockStripeCapturePaymentResult);

      await service.capturePayment({ payment: ctPayment(), amount });

      expect(retrieve.mock.calls).toEqual([['pi_1']]);
      expect(capture).toHaveBeenCalledWith(
        'pi_1',
        { amount_to_capture: 1000 },
        { idempotencyKey: 'capture-payment-1-1000-0-p0s1f0' },
      );
      expect(StripeClient.stripeClientForSet).not.toHaveBeenCalled();
    });

    test("cancel on the recorded account: the set's client, the header, the account in the key", async () => {
      setClient.paymentIntents.cancel.mockResolvedValue(mockStripeCancelPaymentResult as never);

      const result = await service.cancelPayment({ payment: ctPayment('acct_1Connected') });

      expect(result.outcome).toBe(PaymentModificationStatus.APPROVED);
      expect(setClient.paymentIntents.cancel).toHaveBeenCalledWith(
        'pi_1',
        {},
        { idempotencyKey: 'cancel-payment-1-p0s1f0-acct_1Connected', stripeAccount: 'acct_1Connected' },
      );
    });

    test("refund on a set's own account: no header, the account in the key; multi-operations no longer applies", async () => {
      configure({ stripeEnableMultiOperations: false });
      loadConfiguration.mockResolvedValue(
        snapshotOf({ sets: [EU_SET, { ...MX_SET, capabilities: { multiOperations: true } }] }),
      );
      setClient.refunds.create.mockResolvedValue(mockStripeCreateRefundResult as never);

      const result = await service.refundPayment({ payment: ctPayment('acct_1Merchant'), amount });

      expect(result.outcome).toBe(PaymentModificationStatus.RECEIVED);
      expect(setClient.refunds.create).toHaveBeenCalledWith(
        { payment_intent: 'pi_1', amount: 1000, metadata: { ct_payment_id: 'payment-1' } },
        { idempotencyKey: 'refund-payment-1-1000-0-acct_1Merchant' },
      );
      expect(Logger.log.info).toHaveBeenCalledWith(
        'Payment modification completed.',
        expect.objectContaining({ account: 'acct_1Merchant' }),
      );
    });

    test.each([
      ['malformed', 'not-an-account', 'invalid-recorded-account'],
      ['no longer configured', 'acct_1Gone', 'account-not-configured'],
    ])('a %s recorded account rejects capture, cancel and refund with no Stripe call', async (_, account, reason) => {
      const payment = ctPayment(account);

      const outcomes = [
        await service.capturePayment({ payment, amount }),
        await service.cancelPayment({ payment }),
        await service.refundPayment({ payment, amount }),
      ];

      expect(outcomes).toEqual([
        { outcome: PaymentModificationStatus.REJECTED, pspReference: 'pi_1' },
        { outcome: PaymentModificationStatus.REJECTED, pspReference: 'pi_1' },
        { outcome: PaymentModificationStatus.REJECTED, pspReference: 'pi_1' },
      ]);
      for (const resource of [setClient.paymentIntents, Stripe.prototype.paymentIntents]) {
        expect(resource.retrieve).not.toHaveBeenCalled();
        expect(resource.capture).not.toHaveBeenCalled();
        expect(resource.cancel).not.toHaveBeenCalled();
      }
      expect(setClient.refunds.create).not.toHaveBeenCalled();
      expect(Stripe.prototype.refunds.create).not.toHaveBeenCalled();
      for (const operation of ['capture', 'cancel', 'refund']) {
        expect(Logger.log.error).toHaveBeenCalledWith(expect.stringContaining('cannot be used'), {
          operation,
          paymentId: 'payment-1',
          reason,
          account,
        });
      }
    });

    test('a Stripe resource_missing on the recorded account is a visible rejection naming the account', async () => {
      setClient.paymentIntents.retrieve.mockRejectedValue(notAPaymentIntent());

      const result = await service.capturePayment({ payment: ctPayment('acct_1Connected'), amount });

      expect(result).toEqual({ outcome: PaymentModificationStatus.REJECTED, pspReference: 'pi_1' });
      expect(Logger.log.error).toHaveBeenCalledWith(
        'Error capturing payment in Stripe',
        expect.objectContaining({ paymentId: 'payment-1', account: 'acct_1Connected' }),
      );
    });

    test("a partial capture follows the set's capability, not the environment flag: allowed and sent as non-final", async () => {
      configure({ stripeEnableMultiOperations: false });
      withMultiOperations(true);
      setClient.paymentIntents.retrieve.mockResolvedValue({
        ...mockStripeCapturePaymentResult,
        amount_received: 0,
      } as never);
      setClient.paymentIntents.capture.mockResolvedValue(mockStripeCapturePaymentResult as never);

      const result = await service.capturePayment({
        payment: ctPayment('acct_1Connected'),
        amount: { centAmount: 500, currencyCode: 'USD' },
      });

      expect(result.outcome).toBe(PaymentModificationStatus.APPROVED);
      expect(setClient.paymentIntents.capture).toHaveBeenCalledWith(
        'pi_1',
        { amount_to_capture: 500, final_capture: false },
        expect.anything(),
      );
      expect(Logger.log.info).toHaveBeenCalledWith(
        'Payment modification completed.',
        expect.objectContaining({ multiOperationsEnabled: true }),
      );
    });

    test("a partial capture with the set's capability off is refused even with the environment flag on", async () => {
      configure({ stripeEnableMultiOperations: true });
      withMultiOperations(false);
      setClient.paymentIntents.retrieve.mockResolvedValue({
        ...mockStripeCapturePaymentResult,
        amount_received: 0,
      } as never);

      const result = await service.capturePayment({
        payment: ctPayment('acct_1Connected'),
        amount: { centAmount: 500, currencyCode: 'USD' },
      });

      expect(result.outcome).toBe(PaymentModificationStatus.REJECTED);
      expect(setClient.paymentIntents.capture).not.toHaveBeenCalled();
    });

    test('through the second of two Payments sharing one PaymentIntent, a capture and a refund Stripe refuses are REJECTED cleanly', async () => {
      const second = ctPayment('acct_1Connected', { id: 'payment-2' });
      setClient.paymentIntents.retrieve.mockResolvedValue({
        ...mockStripeCapturePaymentResult,
        amount_received: 1000,
      } as never);
      setClient.paymentIntents.capture.mockRejectedValue(
        Object.assign(new Error('This PaymentIntent could not be captured because it has a status of succeeded.'), {
          code: 'payment_intent_unexpected_state',
        }),
      );
      setClient.refunds.create.mockRejectedValue(
        Object.assign(new Error('Refund amount is greater than unrefunded amount on charge.'), {
          code: 'amount_too_large',
        }),
      );

      const capture = await service.capturePayment({ payment: second, amount });
      const refund = await service.refundPayment({ payment: second, amount });

      expect(capture).toEqual({ outcome: PaymentModificationStatus.REJECTED, pspReference: 'pi_1' });
      expect(refund).toEqual({ outcome: PaymentModificationStatus.REJECTED, pspReference: 'pi_1' });
      // Keyed on the second Payment, so Stripe judges a real request and never replays the first one's answer.
      expect(
        (setClient.paymentIntents.capture.mock.calls[0][2] as { idempotencyKey: string }).idempotencyKey,
      ).toContain('payment-2');
    });
  });

  describe('webhooks', () => {
    const event = (type: string, object: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
      ({
        id: 'evt_1',
        type,
        data: {
          object: { id: 'pi_1', metadata: { ct_payment_id: 'payment-1', ct_store_key: 'store-de' }, ...object },
          ...extra,
        },
      }) as unknown as Stripe.Event;
    const converted = {
      id: 'payment-1',
      pspReference: 'pi_1',
      paymentMethod: 'card',
      transactions: [{ type: 'Authorization', state: 'Failure', amount: { centAmount: 1000, currencyCode: 'USD' } }],
    };
    const mismatch = (
      eventType: string,
      paymentAccount: string | null,
      eventAccount: string | null = 'acct_1Connected',
    ) => [
      expect.stringContaining('[STRIPE_ACCOUNT_MISMATCH]'),
      { eventId: 'evt_1', eventType, paymentId: 'payment-1', storeKey: 'store-de', eventAccount, paymentAccount },
    ];

    const warnedTagged = (tag: string) =>
      (Logger.log.warn as jest.Mock).mock.calls.filter(([message]) => String(message).includes(tag));

    let getPayment: jest.SpiedFunction<typeof DefaultPaymentService.prototype.getPayment>;
    let update: jest.SpiedFunction<typeof DefaultPaymentService.prototype.updatePayment>;
    const recorded = (account?: unknown) => getPayment.mockResolvedValue(ctPayment(account));

    beforeEach(() => {
      jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(structuredClone(converted) as never);
      getPayment = jest.spyOn(DefaultPaymentService.prototype, 'getPayment');
      update = jest.spyOn(DefaultPaymentService.prototype, 'updatePayment').mockResolvedValue(mockGetPaymentResult);
      jest.spyOn(DefaultCartService.prototype, 'getCartByPaymentId').mockResolvedValue(mockGetCartResult());
    });

    test('an event about a payment of another account writes nothing, answers normally and says so', async () => {
      recorded('acct_1Other');

      await expect(
        service.processStripeEvent(event('payment_intent.canceled'), CONNECTED_TARGET),
      ).resolves.toBeUndefined();

      expect(update).not.toHaveBeenCalled();
      expect(linesTagged('[STRIPE_ACCOUNT_MISMATCH]')).toEqual([mismatch('payment_intent.canceled', 'acct_1Other')]);
    });

    test('an event of the recorded account is processed, and only the Payment it names is written, never another sharing its PaymentIntent', async () => {
      recorded('acct_1Connected');

      await service.processStripeEvent(event('payment_intent.canceled'), CONNECTED_TARGET);

      expect(getPayment.mock.calls.every(([{ id }]) => id === 'payment-1')).toBe(true);
      expect(update).toHaveBeenCalledTimes(1);
      expect(update).toHaveBeenCalledWith(expect.objectContaining({ id: 'payment-1' }));
      expect(linesTagged('[STRIPE_ACCOUNT_MISMATCH]')).toEqual([]);
    });

    test('no account recorded is the default account: a default-account event proceeds, a connected one does not', async () => {
      recorded(undefined);

      await service.processStripeEvent(event('payment_intent.canceled'), {});
      expect(update).toHaveBeenCalledTimes(1);

      await service.processStripeEvent(event('payment_intent.canceled'), CONNECTED_TARGET);
      expect(update).toHaveBeenCalledTimes(1);
      expect(linesTagged('[STRIPE_ACCOUNT_MISMATCH]')).toEqual([mismatch('payment_intent.canceled', null)]);
    });

    test('a default-account event about a payment recorded on a connected account is a mismatch', async () => {
      recorded('acct_1Connected');

      await service.processStripeEvent(event('payment_intent.canceled'), {});

      expect(update).not.toHaveBeenCalled();
      expect(linesTagged('[STRIPE_ACCOUNT_MISMATCH]')).toEqual([
        mismatch('payment_intent.canceled', 'acct_1Connected', null),
      ]);
    });

    test('with the switch off, nothing is read for the check and the event is processed as before', async () => {
      configure({ multiAccountEnabled: false });

      await service.processStripeEvent(event('payment_intent.canceled'), {});

      expect(getPayment).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledTimes(1);
    });

    test('a recorded value that is not a string belongs to no account: even a default-account event is a mismatch', async () => {
      recorded(42);

      await expect(service.processStripeEvent(event('payment_intent.canceled'), {})).resolves.toBeUndefined();

      expect(update).not.toHaveBeenCalled();
      expect(linesTagged('[STRIPE_ACCOUNT_MISMATCH]')).toEqual([
        mismatch('payment_intent.canceled', 'unreadable', null),
      ]);
    });

    describe('a Payment that cannot be read for the check because of a transient failure is retried on every path, never answered 200', () => {
      const unreadable = () =>
        getPayment.mockRejectedValue(Object.assign(new Error('Service Unavailable'), { httpErrorStatus: 503 }));

      test.each([
        'payment_intent.succeeded',
        'payment_intent.canceled',
        'payment_intent.processing',
        'charge.refunded',
      ])('processStripeEvent, %s', async (type) => {
        unreadable();

        await expect(service.processStripeEvent(event(type), CONNECTED_TARGET)).rejects.toThrow('could not be read');
        expect(update).not.toHaveBeenCalled();
      });

      test('processStripeRefundEvent', async () => {
        unreadable();
        setClient.refunds.retrieve.mockResolvedValue({
          id: 're_1',
          object: 'refund',
          amount: 500,
          currency: 'usd',
          status: 'succeeded',
          payment_intent: 'pi_1',
          metadata: { ct_payment_id: 'payment-1' },
        } as never);

        await expect(
          service.processStripeRefundEvent(event('refund.updated', { id: 're_1' }), CONNECTED_TARGET),
        ).rejects.toThrow('could not be read');
        expect(update).not.toHaveBeenCalled();
      });

      test('processStripeEventMultipleCaptured', async () => {
        unreadable();

        await expect(
          service.processStripeEventMultipleCaptured(event('charge.updated', { id: 'ch_1' }), CONNECTED_TARGET),
        ).rejects.toThrow('could not be read');
        expect(update).not.toHaveBeenCalled();
      });

      test('freezeCartForBankTransfer', async () => {
        unreadable();
        const freeze = jest.spyOn(CartClient, 'freezeCart').mockResolvedValue(mockGetCartResult());

        await expect(
          service.freezeCartForBankTransfer(
            event('payment_intent.requires_action', { metadata: { cart_id: 'cart-1', ct_payment_id: 'payment-1' } }),
            CONNECTED_TARGET,
          ),
        ).rejects.toThrow('could not be read');
        expect(freeze).not.toHaveBeenCalled();
      });

      test('a real mismatch is still answered normally', async () => {
        recorded('acct_1Other');

        await expect(
          service.processStripeEvent(event('payment_intent.succeeded'), CONNECTED_TARGET),
        ).resolves.toBeUndefined();
      });

      test('payment_intent.partially_funded keeps its exclusion from redelivery: answered normally, nothing written', async () => {
        unreadable();

        await expect(
          service.processStripeEvent(event('payment_intent.partially_funded'), CONNECTED_TARGET),
        ).resolves.toBeUndefined();
        expect(update).not.toHaveBeenCalled();
      });

      test('the bank-transfer cart freeze keeps the payment_intent.partially_funded exclusion too: answered normally, the cart not frozen', async () => {
        unreadable();
        const freeze = jest.spyOn(CartClient, 'freezeCart').mockResolvedValue(mockGetCartResult());

        await expect(
          service.freezeCartForBankTransfer(
            event('payment_intent.partially_funded', { metadata: { cart_id: 'cart-1', ct_payment_id: 'payment-1' } }),
            CONNECTED_TARGET,
          ),
        ).resolves.toBeUndefined();
        expect(freeze).not.toHaveBeenCalled();
      });

      const readFailedLine = (eventType: string, status: number | null) => [
        expect.stringContaining('[STRIPE_ACCOUNT_CHECK_READ_FAILED]'),
        {
          eventId: 'evt_1',
          eventType,
          paymentId: 'payment-1',
          stripePaymentIntentId: 'pi_1',
          account: 'acct_1Connected',
          status,
        },
      ];

      // Decided by the structured status, never the message: only a payment that does not exist is terminal, every
      // other failure is redelivered. The id is URI-encoded into the read's path, so a malformed id is a 404; a 400 on
      // this read is the token endpoint refusing the credentials or their scope, a credential fault like a 401 or 403.
      test.each([
        ['a 503', Object.assign(new Error('Service Unavailable'), { httpErrorStatus: 503 }), 503],
        ['a 500', Object.assign(new Error('Internal Server Error'), { httpErrorStatus: 500 }), 500],
        ['a 504', Object.assign(new Error('Gateway Timeout'), { httpErrorStatus: 504 }), 504],
        [
          'a network error, status 0, with its code only in cause',
          Object.assign(new Error('fetch failed'), {
            code: 'CommercetoolsAPIError',
            httpErrorStatus: 0,
            cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
          }),
          0,
        ],
        ['a 401', Object.assign(new Error('invalid_token'), { code: 'invalid_token', httpErrorStatus: 401 }), 401],
        [
          'a 403',
          Object.assign(new Error('Insufficient scope'), { code: 'insufficient_scope', httpErrorStatus: 403 }),
          403,
        ],
        [
          'a 400 from the token endpoint, a credential or scope fault',
          Object.assign(new Error('invalid_scope'), { code: 'CommercetoolsAPIError', httpErrorStatus: 400 }),
          400,
        ],
        ['a failure with no status at all', new Error('socket hang up'), null],
      ])(
        '%s is redelivered, writes nothing, and its line carries the status, never the message',
        async (_, error, status) => {
          getPayment.mockRejectedValue(error);

          await expect(service.processStripeEvent(event('payment_intent.succeeded'), CONNECTED_TARGET)).rejects.toThrow(
            'could not be read',
          );
          expect(update).not.toHaveBeenCalled();
          expect(warnedTagged('[STRIPE_ACCOUNT_CHECK_READ_FAILED]')).toEqual([
            readFailedLine('payment_intent.succeeded', status),
          ]);
          expect(linesTagged('[STRIPE_PAYMENT_NOT_FOUND]')).toEqual([]);
        },
      );
    });

    describe('a Payment that does not exist is terminal: nothing written, answered normally, its own line', () => {
      const notFoundError = (id = 'payment-1') =>
        Object.assign(new Error(`The Resource with ID '${id}' was not found.`), {
          code: 'ResourceNotFound',
          httpErrorStatus: 404,
        });
      const notFound = () => getPayment.mockRejectedValue(notFoundError());
      const notFoundLine = (
        eventType: string,
        failure = 'not_found',
        status: number | null = 404,
        stripePaymentIntentId: string | null = 'pi_1',
      ) => [
        expect.stringContaining('[STRIPE_PAYMENT_NOT_FOUND]'),
        {
          eventId: 'evt_1',
          eventType,
          paymentId: 'payment-1',
          stripePaymentIntentId,
          account: 'acct_1Connected',
          failure,
          status,
        },
      ];

      test('payment_intent.succeeded is logged at error: a charge with no commercetools Payment is money taken without a record', async () => {
        notFound();

        await expect(
          service.processStripeEvent(event('payment_intent.succeeded'), CONNECTED_TARGET),
        ).resolves.toBeUndefined();

        expect(update).not.toHaveBeenCalled();
        expect(linesTagged('[STRIPE_PAYMENT_NOT_FOUND]')).toEqual([notFoundLine('payment_intent.succeeded')]);
        expect(warnedTagged('[STRIPE_PAYMENT_NOT_FOUND]')).toEqual([]);
      });

      test.each(['payment_intent.canceled', 'payment_intent.processing', 'payment_intent.partially_funded'])(
        'processStripeEvent, %s, is logged at warn',
        async (type) => {
          notFound();

          await expect(service.processStripeEvent(event(type), CONNECTED_TARGET)).resolves.toBeUndefined();

          expect(update).not.toHaveBeenCalled();
          expect(warnedTagged('[STRIPE_PAYMENT_NOT_FOUND]')).toEqual([notFoundLine(type)]);
          expect(linesTagged('[STRIPE_PAYMENT_NOT_FOUND]')).toEqual([]);
        },
      );

      test('processStripeRefundEvent names the PaymentIntent of the refund', async () => {
        notFound();
        setClient.refunds.retrieve.mockResolvedValue({
          id: 're_1',
          object: 'refund',
          amount: 500,
          currency: 'usd',
          status: 'succeeded',
          payment_intent: 'pi_1',
          metadata: { ct_payment_id: 'payment-1' },
        } as never);

        await expect(
          service.processStripeRefundEvent(
            event('refund.updated', { id: 're_1', payment_intent: 'pi_1' }),
            CONNECTED_TARGET,
          ),
        ).resolves.toBeUndefined();

        expect(update).not.toHaveBeenCalled();
        expect(warnedTagged('[STRIPE_PAYMENT_NOT_FOUND]')).toEqual([notFoundLine('refund.updated')]);
      });

      test('processStripeEventMultipleCaptured', async () => {
        notFound();

        await expect(
          service.processStripeEventMultipleCaptured(event('charge.updated', { id: 'ch_1' }), CONNECTED_TARGET),
        ).resolves.toBeUndefined();
        expect(update).not.toHaveBeenCalled();
      });

      test('freezeCartForBankTransfer', async () => {
        notFound();
        const freeze = jest.spyOn(CartClient, 'freezeCart').mockResolvedValue(mockGetCartResult());

        await expect(
          service.freezeCartForBankTransfer(
            event('payment_intent.requires_action', { metadata: { cart_id: 'cart-1', ct_payment_id: 'payment-1' } }),
            CONNECTED_TARGET,
          ),
        ).resolves.toBeUndefined();
        expect(freeze).not.toHaveBeenCalled();
      });

      test('a not-found whose message happens to carry a retryable-looking number is still terminal', async () => {
        getPayment.mockRejectedValue(notFoundError('a5029f00-4090-4503-9429-000000000000'));

        await expect(
          service.processStripeEvent(event('payment_intent.canceled'), CONNECTED_TARGET),
        ).resolves.toBeUndefined();
        expect(warnedTagged('[STRIPE_PAYMENT_NOT_FOUND]')).toEqual([notFoundLine('payment_intent.canceled')]);
      });
    });

    test('the paid flow reads the charge and writes the order id on the event account', async () => {
      recorded('acct_1Connected');
      const cart = {
        id: 'cart-1',
        version: 1,
        cartState: 'Active',
        totalPrice: { centAmount: 13200, currencyCode: 'USD' },
      } as Cart;
      jest.spyOn(DefaultCartService.prototype, 'getCartByPaymentId').mockResolvedValue(cart);
      jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue({ ...converted, transactions: [] });
      setClient.charges.retrieve.mockResolvedValue({} as never);
      jest.spyOn(StripePaymentService.prototype, 'updateCartAddress').mockResolvedValue(cart);
      const createOrder = jest.spyOn(StripePaymentService.prototype, 'createOrder').mockResolvedValue();

      await service.processStripeEvent(
        event('payment_intent.succeeded', {
          amount: 13200,
          amount_received: 13200,
          currency: 'usd',
          latest_charge: 'ch_1',
          capture_method: 'automatic',
        }),
        CONNECTED_TARGET,
      );

      expect(setClient.charges.retrieve).toHaveBeenCalledWith('ch_1', { stripeAccount: 'acct_1Connected' });
      expect(Stripe.prototype.charges.retrieve).not.toHaveBeenCalled();
      expect(createOrder).toHaveBeenCalledWith(expect.objectContaining({ target: CONNECTED_TARGET }));
    });

    test('a multicapture lookup lists balance transactions on the event account', async () => {
      recorded('acct_1Connected');
      setClient.balanceTransactions.list.mockResolvedValue({ data: [] } as never);

      await service.processStripeEvent(
        event('payment_intent.canceled', {
          capture_method: 'manual',
          latest_charge: 'ch_1',
          payment_method_options: { card: { request_multicapture: 'if_available' } },
        }),
        CONNECTED_TARGET,
      );

      expect(setClient.balanceTransactions.list).toHaveBeenCalledWith(
        { source: 'ch_1', limit: 10 },
        { stripeAccount: 'acct_1Connected' },
      );
    });

    test('createOrder writes the order id on the target account, the account in both keys', async () => {
      jest.spyOn(OrderClient, 'createOrderFromCart').mockResolvedValue(orderMock);
      setClient.paymentIntents.update.mockResolvedValue({} as never);
      setClient.subscriptions.update.mockResolvedValue({} as never);

      await service.createOrder({
        cart: mockGetCartResult(),
        paymentIntentId: 'pi_1',
        subscriptionId: 'sub_1',
        target: OWN_TARGET,
      });

      expect(setClient.paymentIntents.update).toHaveBeenCalledWith('pi_1', expect.anything(), {
        idempotencyKey: expect.stringMatching(/^payment-intent-metadata-pi_1-[0-9a-f]{32}-acct_1Merchant$/),
      });
      expect(setClient.subscriptions.update).toHaveBeenCalledWith('sub_1', expect.anything(), {
        idempotencyKey: expect.stringMatching(/^subscription-metadata-sub_1-[0-9a-f]{32}-acct_1Merchant$/),
      });
      expect(Stripe.prototype.paymentIntents.update).not.toHaveBeenCalled();
    });

    describe('bank transfer cart freeze', () => {
      const requiresAction = (metadata: Record<string, string>) =>
        ({
          id: 'evt_1',
          type: 'payment_intent.requires_action',
          data: { object: { id: 'pi_1', metadata } },
        }) as unknown as Stripe.Event;
      let getCart: jest.SpiedFunction<typeof DefaultCartService.prototype.getCart>;
      let freeze: jest.SpiedFunction<typeof CartClient.freezeCart>;

      beforeEach(() => {
        getCart = jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(mockGetCartResult());
        freeze = jest.spyOn(CartClient, 'freezeCart').mockResolvedValue(mockGetCartResult());
      });

      test('a payment of another account: its cart is not frozen, and each checked handler says so once', async () => {
        recorded('acct_1Other');
        const pending = requiresAction({ cart_id: 'cart-1', ct_payment_id: 'payment-1', ct_store_key: 'store-de' });

        await service.processStripeEvent(pending, CONNECTED_TARGET);
        await service.freezeCartForBankTransfer(pending, CONNECTED_TARGET);

        expect(getCart).not.toHaveBeenCalled();
        expect(freeze).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
        expect(linesTagged('[STRIPE_ACCOUNT_MISMATCH]')).toEqual([
          mismatch('payment_intent.requires_action', 'acct_1Other'),
          mismatch('payment_intent.requires_action', 'acct_1Other'),
        ]);
      });

      test("a payment of the event account: the payment's own cart is frozen", async () => {
        recorded('acct_1Connected');
        const cart = { ...mockGetCartResult(), id: 'cart-1' };
        const byPayment = jest.spyOn(DefaultCartService.prototype, 'getCartByPaymentId').mockResolvedValue(cart);

        await service.freezeCartForBankTransfer(
          requiresAction({ cart_id: 'cart-1', ct_payment_id: 'payment-1' }),
          CONNECTED_TARGET,
        );

        expect(byPayment).toHaveBeenCalledWith({ paymentId: 'payment-1' });
        expect(getCart).not.toHaveBeenCalled();
        expect(freeze).toHaveBeenCalledWith(cart);
      });

      test("a PaymentIntent naming another cart than its payment's: nothing is frozen, and it is a mismatch", async () => {
        recorded('acct_1Connected');
        jest
          .spyOn(DefaultCartService.prototype, 'getCartByPaymentId')
          .mockResolvedValue({ ...mockGetCartResult(), id: 'cart-of-the-payment' });

        await expect(
          service.freezeCartForBankTransfer(
            requiresAction({ cart_id: 'cart-of-another-store', ct_payment_id: 'payment-1', ct_store_key: 'store-de' }),
            CONNECTED_TARGET,
          ),
        ).resolves.toBeUndefined();

        expect(getCart).not.toHaveBeenCalled();
        expect(freeze).not.toHaveBeenCalled();
        expect(linesTagged('[STRIPE_ACCOUNT_MISMATCH]')).toEqual([
          [
            expect.stringContaining('names a cart that is not the cart of the payment'),
            {
              eventId: 'evt_1',
              eventType: 'payment_intent.requires_action',
              paymentId: 'payment-1',
              storeKey: 'store-de',
              eventCartId: 'cart-of-another-store',
              paymentCartId: 'cart-of-the-payment',
            },
          ],
        ]);
      });

      test('with the switch on, a PaymentIntent naming no payment freezes nothing; with it off, as before', async () => {
        const noPayment = requiresAction({ cart_id: 'cart-1' });

        await service.freezeCartForBankTransfer(noPayment, CONNECTED_TARGET);
        expect(freeze).not.toHaveBeenCalled();
        expect(Logger.log.warn).toHaveBeenCalledWith(
          expect.stringContaining('no commercetools payment id'),
          expect.objectContaining({ stripePaymentIntentId: 'pi_1' }),
        );

        configure({ multiAccountEnabled: false });
        await service.freezeCartForBankTransfer(noPayment);
        expect(freeze).toHaveBeenCalledTimes(1);
      });
    });

    test('a refund of another account writes nothing and is not retried', async () => {
      recorded('acct_1Other');
      setClient.refunds.retrieve.mockResolvedValue({
        ...{
          id: 're_1',
          object: 'refund',
          amount: 500,
          currency: 'usd',
          status: 'succeeded',
          payment_intent: 'pi_1',
          metadata: { ct_payment_id: 'payment-1' },
        },
        status: 'failed',
      } as never);
      const refundFailed = event('refund.failed', {
        id: 're_1',
        metadata: { ct_payment_id: 'payment-1', ct_store_key: 'store-de' },
      });

      await expect(service.processStripeRefundEvent(refundFailed, CONNECTED_TARGET)).resolves.toBeUndefined();

      expect(update).not.toHaveBeenCalled();
      expect(linesTagged('[STRIPE_ACCOUNT_MISMATCH]')).toEqual([mismatch('refund.failed', 'acct_1Other')]);
    });

    test('a refund of the event account is read on that account and recorded with its own id and amount', async () => {
      recorded('acct_1Connected');
      setClient.refunds.retrieve.mockResolvedValue({
        id: 're_1',
        object: 'refund',
        amount: 500,
        currency: 'usd',
        status: 'succeeded',
        payment_intent: 'pi_1',
        metadata: { ct_payment_id: 'payment-1' },
      } as never);

      await service.processStripeRefundEvent(event('refund.created', { id: 're_1' }), CONNECTED_TARGET);

      expect(setClient.refunds.retrieve).toHaveBeenCalledWith('re_1', undefined, { stripeAccount: 'acct_1Connected' });
      expect(update).toHaveBeenCalledTimes(1);
      expect(update).toHaveBeenCalledWith({
        id: 'payment-1',
        transaction: {
          type: 'Refund',
          state: 'Success',
          amount: { centAmount: 500, currencyCode: 'USD' },
          interactionId: 're_1',
        },
      });
    });

    test('a multicapture event of another account writes nothing', async () => {
      recorded('acct_1Other');
      const captured = event(
        'charge.updated',
        { id: 'ch_1', captured: false, amount_captured: 500, currency: 'usd', balance_transaction: 'txn_1' },
        { previous_attributes: { amount_captured: 0 } },
      );

      await service.processStripeEventMultipleCaptured(captured, CONNECTED_TARGET);

      expect(update).not.toHaveBeenCalled();
      expect(linesTagged('[STRIPE_ACCOUNT_MISMATCH]')).toEqual([mismatch('charge.updated', 'acct_1Other')]);
    });
  });
});

// SB3-285 (SAT-38591): commercetools keeps ISK and UGX in whole units (fractionDigits 0) while Stripe's API takes
// both in a two-decimal representation (5 ISK = 500). Passing centAmount through made Stripe collect 1% of the cart
// and the guard, comparing the same raw integer on both sides, created the full-value order. Reproduced live
// 2026-12-02 against 1d8299f: a 50,000 ISK cart settled 500 ISK and produced a Paid order.
describe('stripe-payment.service — Stripe amount scaling for ISK/UGX (SB3-285)', () => {
  const opts: StripePaymentServiceOptions = {
    ctCartService: paymentSDK.ctCartService,
    ctPaymentService: paymentSDK.ctPaymentService,
    ctOrderService: paymentSDK.ctOrderService,
  };
  const stripePaymentService: StripePaymentService = new StripePaymentService(opts);

  const money = (centAmount: number, currencyCode: string, fractionDigits: number) => ({
    type: 'centPrecision' as const,
    centAmount,
    currencyCode,
    fractionDigits,
  });

  beforeEach(() => {
    jest.resetAllMocks();
    jest.spyOn(Context, 'getCartIdFromContext').mockReturnValue('session-cart-id');
    Stripe.prototype.paymentIntents = {
      create: jest.fn(),
      update: jest.fn(),
      cancel: jest.fn(),
      capture: jest.fn(),
      retrieve: jest.fn(),
    } as unknown as Stripe.PaymentIntentsResource;
    Stripe.prototype.refunds = { create: jest.fn(), list: jest.fn() } as unknown as Stripe.RefundsResource;
    Stripe.prototype.charges = { retrieve: jest.fn() } as unknown as Stripe.ChargesResource;
    // SB3-250: a purchase checks the stored Stripe customer in Stripe before using it; this is that customer.
    Stripe.prototype.customers = {
      retrieve: jest
        .fn()
        .mockResolvedValue({ id: mockStripeCustomerId, metadata: { ct_customer_id: mockCtCustomerId } }),
    } as unknown as Stripe.CustomersResource;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('PaymentIntent creation', () => {
    const arrangeCreate = (amount: ReturnType<typeof money>) => {
      jest.spyOn(Config, 'getConfig').mockReturnValue({
        projectKey: 'test-project',
        stripeCaptureMethod: 'automatic',
        stripePaymentFlow: 'deferred',
      } as ReturnType<typeof Config.getConfig>);
      mockCartPaymentReads();
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(mockGetCartResult());
      jest.spyOn(StripeCustomerService.prototype, 'getCtCustomer').mockResolvedValue(mockCtCustomerData);
      jest.spyOn(DefaultCartService.prototype, 'getPaymentAmount').mockResolvedValue(amount);
      jest
        .spyOn(CtPaymentCreationService.prototype, 'handleCtPaymentCreation')
        .mockResolvedValue(mockGetPaymentResult.id);
      return jest.spyOn(Stripe.prototype.paymentIntents, 'create').mockResolvedValue(mockStripeCreatePaymentResult);
    };

    test.each([
      ['ISK', 50000, 5000000, 0],
      ['UGX', 500000, 50000000, 0],
      ['MGA', 1000000, 10000, 2],
    ])('a %s cart of %i is sent to Stripe as %i', async (currencyCode, centAmount, stripeAmount, fractionDigits) => {
      const create = arrangeCreate(money(centAmount, currencyCode, fractionDigits));

      await stripePaymentService.createPaymentIntent();

      expect((create.mock.calls[0][0] as Stripe.PaymentIntentCreateParams).amount).toBe(stripeAmount);
    });

    test.each([
      ['USD', 2, 150000],
      ['JPY', 0, 5000],
    ])('a %s cart is sent unchanged', async (currencyCode, fractionDigits, centAmount) => {
      const create = arrangeCreate(money(centAmount, currencyCode, fractionDigits));

      await stripePaymentService.createPaymentIntent();

      expect((create.mock.calls[0][0] as Stripe.PaymentIntentCreateParams).amount).toBe(centAmount);
    });
  });

  describe('payment_intent.succeeded guard', () => {
    const converted = { id: 'paymentId', pspReference: 'paymentIntentId', paymentMethod: 'payment', transactions: [] };
    const run = async (pi: Partial<Stripe.PaymentIntent>, totalPrice: ReturnType<typeof money>) => {
      const event: Stripe.Event = {
        ...mockEvent__paymentIntent_succeeded_captureMethodManual,
        data: { object: { ...mockEvent__paymentIntent_succeeded_captureMethodManual.data.object, ...pi } },
      };
      const cart = { id: 'mock-cart-id', version: 1, cartState: 'Active', totalPrice } as unknown as Cart;
      jest.spyOn(StripeEventConverter.prototype, 'convert').mockReturnValue(converted);
      jest.spyOn(DefaultCartService.prototype, 'getCartByPaymentId').mockResolvedValue(cart);
      jest.spyOn(Stripe.prototype.charges, 'retrieve').mockResolvedValue({} as Stripe.Response<Stripe.Charge>);
      jest.spyOn(StripePaymentService.prototype, 'updateCartAddress').mockResolvedValue(cart);
      const createOrderSpy = jest.spyOn(StripePaymentService.prototype, 'createOrder').mockResolvedValue();
      await stripePaymentService.processStripeEvent(event);
      return createOrderSpy;
    };

    test('refuses the order when Stripe collected 1% of an ISK cart (the reported under-collection)', async () => {
      const createOrder = await run({ amount: 50000, amount_received: 50000, currency: 'isk' }, money(50000, 'ISK', 0));

      expect(createOrder).not.toHaveBeenCalled();
    });

    test('refuses the order when Stripe collected 1% of a UGX cart', async () => {
      const createOrder = await run(
        { amount: 500000, amount_received: 500000, currency: 'ugx' },
        money(500000, 'UGX', 0),
      );

      expect(createOrder).not.toHaveBeenCalled();
    });

    test('creates the order when Stripe collected the full ISK value', async () => {
      const createOrder = await run(
        { amount: 5000000, amount_received: 5000000, currency: 'isk' },
        money(50000, 'ISK', 0),
      );

      expect(createOrder).toHaveBeenCalled();
    });

    test('refuses the order when Stripe collected 100x an MGA cart (the reverse direction)', async () => {
      const createOrder = await run(
        { amount: 1000000, amount_received: 1000000, currency: 'mga' },
        money(1000000, 'MGA', 2),
      );

      expect(createOrder).not.toHaveBeenCalled();
    });

    test('creates the order when Stripe collected the MGA cart in whole ariary', async () => {
      const createOrder = await run(
        { amount: 10000, amount_received: 10000, currency: 'mga' },
        money(1000000, 'MGA', 2),
      );

      expect(createOrder).toHaveBeenCalled();
    });

    test('JPY is unchanged: the same integer on both sides creates the order', async () => {
      const createOrder = await run({ amount: 5000, amount_received: 5000, currency: 'jpy' }, money(5000, 'JPY', 0));

      expect(createOrder).toHaveBeenCalled();
    });
  });

  describe('backoffice operations', () => {
    const paymentIn = (currencyCode: string, centAmount: number, transactions: { type: string; state: string }[]) =>
      ({
        ...mockGetPaymentResult,
        id: 'ct-payment-1',
        interfaceId: 'pi_1',
        amountPlanned: money(centAmount, currencyCode, currencyCode === 'USD' ? 2 : 0),
        transactions: transactions.map((tx, i) => ({
          id: `tx-${i}`,
          ...tx,
          amount: money(centAmount, currencyCode, currencyCode === 'USD' ? 2 : 0),
        })),
      }) as unknown as typeof mockGetPaymentResult;

    const arrangeCapture = () => {
      setupMockConfig({ stripeEnableMultiOperations: 'true' });
      jest
        .spyOn(Stripe.prototype.paymentIntents, 'retrieve')
        .mockResolvedValue({ ...mockStripeCapturePaymentResult, amount_received: 0 });
      return jest.spyOn(Stripe.prototype.paymentIntents, 'capture').mockResolvedValue(mockStripeCapturePaymentResult);
    };

    test.each([
      ['ISK', 50000, 5000000],
      ['UGX', 500000, 50000000],
    ])(
      'a capture of %s %i asks Stripe for %i and keeps its idempotency key in commercetools units',
      async (currencyCode, centAmount, stripeAmount) => {
        const capture = arrangeCapture();

        await stripePaymentService.capturePayment({
          payment: paymentIn(currencyCode, centAmount, [{ type: 'Authorization', state: 'Success' }]),
          amount: { centAmount, currencyCode },
        });

        expect((capture.mock.calls[0][1] as Stripe.PaymentIntentCaptureParams).amount_to_capture).toBe(stripeAmount);
        expect((capture.mock.calls[0][2] as { idempotencyKey: string }).idempotencyKey).toMatch(
          new RegExp(`^capture-ct-payment-1-${centAmount}-`),
        );
      },
    );

    test.each([
      ['ISK', 50000, 5000000],
      ['UGX', 500000, 50000000],
    ])('a refund of %s %i asks Stripe for %i', async (currencyCode, centAmount, stripeAmount) => {
      setupMockConfig({ stripeEnableMultiOperations: 'true' });
      const refund = jest.spyOn(Stripe.prototype.refunds, 'create').mockResolvedValue(mockStripeCreateRefundResult);

      await stripePaymentService.refundPayment({
        payment: paymentIn(currencyCode, centAmount, [{ type: 'Charge', state: 'Success' }]),
        amount: { centAmount, currencyCode },
      });

      expect((refund.mock.calls[0][0] as Stripe.RefundCreateParams).amount).toBe(stripeAmount);
      expect((refund.mock.calls[0][1] as { idempotencyKey: string }).idempotencyKey).toBe(
        `refund-ct-payment-1-${centAmount}-0`,
      );
    });

    // SB3-285 (ADR-031 §5): the request's currencyCode is a free string from the operations body. A payment and its
    // PaymentIntent have one currency, so a capture or refund naming another one is refused before Stripe is called;
    // the amount is scaled by the payment's currency in any case.
    test.each([
      ['an ISK payment, request says USD', 'ISK', 'USD', 50000],
      ['a USD payment, request says ISK', 'USD', 'ISK', 1000],
    ])('a refund on %s is rejected without calling Stripe', async (_case, paymentCurrency, requestCurrency, cent) => {
      setupMockConfig({ stripeEnableMultiOperations: 'true' });
      const refund = jest.spyOn(Stripe.prototype.refunds, 'create').mockResolvedValue(mockStripeCreateRefundResult);

      const result = await stripePaymentService.refundPayment({
        payment: paymentIn(paymentCurrency, cent, [{ type: 'Charge', state: 'Success' }]),
        amount: { centAmount: cent, currencyCode: requestCurrency },
      });

      expect(result.outcome).toBe(PaymentModificationStatus.REJECTED);
      expect(refund).not.toHaveBeenCalled();
    });

    test.each([
      ['an ISK payment, request says USD', 'ISK', 'USD', 50000],
      ['a USD payment, request says ISK', 'USD', 'ISK', 1000],
    ])('a capture on %s is rejected without calling Stripe', async (_case, paymentCurrency, requestCurrency, cent) => {
      const capture = arrangeCapture();

      const result = await stripePaymentService.capturePayment({
        payment: paymentIn(paymentCurrency, cent, [{ type: 'Authorization', state: 'Success' }]),
        amount: { centAmount: cent, currencyCode: requestCurrency },
      });

      expect(result.outcome).toBe(PaymentModificationStatus.REJECTED);
      expect(capture).not.toHaveBeenCalled();
    });

    // SB3-307 (R-160): MGA divides, so a fraction of an ariary must be rounded in the operation's direction, and
    // partial operations must add up to what Stripe holds. A 100.50 MGA payment is a PaymentIntent of 101.
    describe('MGA with a fraction of an ariary', () => {
      const mgaPayment = (transactions: { type: string; state: string }[]) =>
        ({
          ...paymentIn('MGA', 10050, transactions),
          amountPlanned: money(10050, 'MGA', 2),
        }) as unknown as typeof mockGetPaymentResult;
      const chargeWith = (amountCaptured: number, amountRefunded: number) =>
        jest.spyOn(Stripe.prototype.paymentIntents, 'retrieve').mockResolvedValue({
          ...mockStripeCapturePaymentResult,
          latest_charge: { id: 'ch_1', amount_captured: amountCaptured, amount_refunded: amountRefunded },
        } as unknown as Stripe.Response<Stripe.PaymentIntent>);

      test('two partial refunds of 50.25 send 50 then the 51 left, so they add up to the 101 collected', async () => {
        setupMockConfig({ stripeEnableMultiOperations: 'true' });
        const refund = jest.spyOn(Stripe.prototype.refunds, 'create').mockResolvedValue(mockStripeCreateRefundResult);

        chargeWith(101, 0);
        await stripePaymentService.refundPayment({
          payment: mgaPayment([{ type: 'Charge', state: 'Success' }]),
          amount: { centAmount: 5025, currencyCode: 'MGA' },
        });
        chargeWith(101, 50);
        await stripePaymentService.refundPayment({
          payment: mgaPayment([
            { type: 'Charge', state: 'Success' },
            { type: 'Refund', state: 'Success' },
          ]),
          amount: { centAmount: 5025, currencyCode: 'MGA' },
        });

        expect((refund.mock.calls[0][0] as Stripe.RefundCreateParams).amount).toBe(50);
        expect((refund.mock.calls[1][0] as Stripe.RefundCreateParams).amount).toBe(51);
      });

      test('a partial refund that does not close the payment never returns more than asked (rounded down)', async () => {
        setupMockConfig({ stripeEnableMultiOperations: 'true' });
        const refund = jest.spyOn(Stripe.prototype.refunds, 'create').mockResolvedValue(mockStripeCreateRefundResult);
        chargeWith(101, 0);

        await stripePaymentService.refundPayment({
          payment: mgaPayment([{ type: 'Charge', state: 'Success' }]),
          amount: { centAmount: 2075, currencyCode: 'MGA' },
        });

        expect((refund.mock.calls[0][0] as Stripe.RefundCreateParams).amount).toBe(20);
      });

      // R-232 (SB3-307): the capture clamp and the closing refund absorb only the rounding — at most one ariary over
      // what is still capturable or refundable. A larger request goes to Stripe as asked and Stripe refuses it; it is
      // never shrunk to fit and reported done.
      const capturableWith = (amountReceived: number, amountCapturable: number) =>
        jest.spyOn(Stripe.prototype.paymentIntents, 'retrieve').mockResolvedValue({
          ...mockStripeCapturePaymentResult,
          amount_received: amountReceived,
          amount_capturable: amountCapturable,
        } as Stripe.Response<Stripe.PaymentIntent>);
      const captureOf = async (centAmount: number) => {
        const capture = jest
          .spyOn(Stripe.prototype.paymentIntents, 'capture')
          .mockResolvedValue(mockStripeCapturePaymentResult);
        await stripePaymentService.capturePayment({
          payment: mgaPayment([{ type: 'Authorization', state: 'Success' }]),
          amount: { centAmount, currencyCode: 'MGA' },
        });
        return (capture.mock.calls[0][1] as Stripe.PaymentIntentCaptureParams).amount_to_capture;
      };
      const refundOf = async (centAmount: number) => {
        const refund = jest.spyOn(Stripe.prototype.refunds, 'create').mockResolvedValue(mockStripeCreateRefundResult);
        await stripePaymentService.refundPayment({
          payment: mgaPayment([{ type: 'Charge', state: 'Success' }]),
          amount: { centAmount, currencyCode: 'MGA' },
        });
        return (refund.mock.calls[0][0] as Stripe.RefundCreateParams).amount;
      };

      test('R-232: an oversized MGA capture (20000 against 101 capturable) is not clamped; Stripe refuses it', async () => {
        setupMockConfig({ stripeEnableMultiOperations: 'true' });
        capturableWith(0, 101);

        expect(await captureOf(2000000)).toBe(20000);
      });

      test('R-232: a capture two ariary over what is capturable is sent as asked, not clamped', async () => {
        setupMockConfig({ stripeEnableMultiOperations: 'true' });
        capturableWith(0, 50);

        expect(await captureOf(5150)).toBe(52);
      });

      test('R-232: nothing capturable left → the capture is sent as asked (no clamp to zero)', async () => {
        setupMockConfig({ stripeEnableMultiOperations: 'true' });
        capturableWith(101, 0);

        expect(await captureOf(5025)).toBe(51);
      });

      test('R-232: the fourth capture of 25.25 (26 against 23 capturable) is sent as asked: past one ariary, Stripe refuses it (KI-084 limit)', async () => {
        setupMockConfig({ stripeEnableMultiOperations: 'true' });
        capturableWith(78, 23);

        expect(await captureOf(2525)).toBe(26);
      });

      test('R-232: an oversized MGA refund (1,000,000 MGA against 101 refundable) is not turned into a closing refund', async () => {
        setupMockConfig({ stripeEnableMultiOperations: 'true' });
        chargeWith(101, 0);

        expect(await refundOf(100000000)).toBe(1000000);
      });

      test('R-232: a refund two ariary over what is refundable is not a closing refund (rounded down, Stripe refuses it)', async () => {
        setupMockConfig({ stripeEnableMultiOperations: 'true' });
        chargeWith(101, 50);

        expect(await refundOf(5250)).toBe(52);
      });

      test('R-232: a refund that reaches what is refundable within the fraction closes it (50.25 against 51 → 51)', async () => {
        setupMockConfig({ stripeEnableMultiOperations: 'true' });
        chargeWith(101, 50);

        expect(await refundOf(5025)).toBe(51);
      });

      // R-232, review of PR #438 (R-001): only the fraction is absorbed. A whole-ariary request one over what is left is
      // a real excess and goes to Stripe as asked.
      test('R-232 (fails before): a whole-ariary capture one over what is capturable (102.00 against 101) is not clamped', async () => {
        setupMockConfig({ stripeEnableMultiOperations: 'true' });
        capturableWith(0, 101);

        expect(await captureOf(10200)).toBe(102);
      });

      test('R-232 (fails before): a whole-ariary refund one over what is refundable (51.00 against 50) is not a closing refund', async () => {
        setupMockConfig({ stripeEnableMultiOperations: 'true' });
        chargeWith(101, 51);

        expect(await refundOf(5100)).toBe(51);
      });

      test('R-232 (preservation): a capture whose fraction alone exceeds what is capturable (50.75 against 50) takes the 50', async () => {
        setupMockConfig({ stripeEnableMultiOperations: 'true' });
        capturableWith(51, 50);

        expect(await captureOf(5075)).toBe(50);
      });

      test('R-232 (preservation): a whole-ariary refund of exactly what is refundable (51.00 against 51) closes it', async () => {
        setupMockConfig({ stripeEnableMultiOperations: 'true' });
        chargeWith(101, 50);

        expect(await refundOf(5100)).toBe(51);
      });

      test('R-232: the third of three captures of 10.01 (11 against 9 capturable) is sent as asked: the limit starts at three', async () => {
        setupMockConfig({ stripeEnableMultiOperations: 'true' });
        capturableWith(22, 9);

        expect(await captureOf(1001)).toBe(11);
      });

      // R-234 (SB3-307, ADR-031 §6): where the Stripe amount depends on the live state, a retry after a lost response —
      // or a distinct operation sharing the key (KI-051, KI-060) — can compute another amount under the same key, and
      // Stripe refuses the key (measured in test mode 2026-12-14: `idempotency_error`). Whether the earlier operation
      // went through cannot be told apart from another one made under that key, so the answer stays REJECTED, nothing
      // is executed twice, and a warning tells the operator to check the payment in Stripe.
      // The real error classes (the module is mocked here): the shape the code reads is the library's own.
      const StripeErrors = (jest.requireActual('stripe') as { errors: typeof Stripe.errors }).errors;
      const idempotencyMismatch = () =>
        new StripeErrors.StripeIdempotencyError({
          type: 'idempotency_error',
          message: 'Keys for idempotent requests can only be used with the same parameters they were first used with.',
        });

      test('R-234: a refund retried under its key with another amount is REJECTED with a warning, never executed twice', async () => {
        setupMockConfig({ stripeEnableMultiOperations: 'true' });
        const refund = jest.spyOn(Stripe.prototype.refunds, 'create');
        refund.mockResolvedValueOnce(mockStripeCreateRefundResult);
        refund.mockRejectedValueOnce(idempotencyMismatch());
        const payment = mgaPayment([
          { type: 'Charge', state: 'Success' },
          { type: 'Refund', state: 'Success' },
        ]);

        chargeWith(101, 50); // 51 refundable: 50.25 closes it → 51
        await stripePaymentService.refundPayment({ payment, amount: { centAmount: 5025, currencyCode: 'MGA' } });
        // The response was lost; the refund went through, the webhook has not recorded it: the retry computes 50.
        chargeWith(101, 101);
        const retry = await stripePaymentService.refundPayment({
          payment,
          amount: { centAmount: 5025, currencyCode: 'MGA' },
        });

        const [first, second] = refund.mock.calls;
        expect((second[1] as Stripe.RequestOptions).idempotencyKey).toBe(
          (first[1] as Stripe.RequestOptions).idempotencyKey,
        );
        expect((first[0] as Stripe.RefundCreateParams).amount).toBe(51);
        expect((second[0] as Stripe.RefundCreateParams).amount).toBe(50);
        expect((first[0] as Stripe.RefundCreateParams).metadata).toEqual({ ct_payment_id: payment.id });
        expect(Stripe.prototype.refunds.list).not.toHaveBeenCalled();
        expect(retry.outcome).toBe(PaymentModificationStatus.REJECTED);
        expect(Logger.log.warn).toHaveBeenCalledWith(
          expect.stringContaining('check the payment in Stripe'),
          expect.objectContaining({ paymentId: payment.id, requestedCentAmount: 5025, stripeAmount: 50, sequence: 1 }),
        );
      });

      test('R-234: a capture refused for its key with another amount is REJECTED with a warning', async () => {
        setupMockConfig({ stripeEnableMultiOperations: 'true' });
        jest.spyOn(Stripe.prototype.paymentIntents, 'capture').mockRejectedValue(idempotencyMismatch());
        capturableWith(51, 50);

        const result = await stripePaymentService.capturePayment({
          payment: mgaPayment([{ type: 'Authorization', state: 'Success' }]),
          amount: { centAmount: 5025, currencyCode: 'MGA' },
        });

        expect(result.outcome).toBe(PaymentModificationStatus.REJECTED);
        expect(Logger.log.warn).toHaveBeenCalledWith(
          expect.stringContaining('capture was refused'),
          expect.objectContaining({ requestedCentAmount: 5025, stripeAmount: 50, sequence: 0 }),
        );
      });

      test('R-234: a key still in use by another request is not reported as a reused key', async () => {
        setupMockConfig({ stripeEnableMultiOperations: 'true' });
        jest.spyOn(Stripe.prototype.refunds, 'create').mockRejectedValue(
          new StripeErrors.StripeInvalidRequestError({
            type: 'invalid_request_error',
            code: 'idempotency_key_in_use',
            message: 'There is currently another in-progress request using this Idempotent Key.',
          }),
        );
        chargeWith(101, 0);

        const result = await stripePaymentService.refundPayment({
          payment: mgaPayment([{ type: 'Charge', state: 'Success' }]),
          amount: { centAmount: 5025, currencyCode: 'MGA' },
        });

        expect(result.outcome).toBe(PaymentModificationStatus.REJECTED);
        expect(Logger.log.warn).not.toHaveBeenCalledWith(
          expect.stringContaining('check the payment in Stripe'),
          expect.anything(),
        );
      });

      test('R-234 residual (ADR-030): two equal partial captures under one key get Stripe replaying the first', async () => {
        // KI-051: the first partial never reaches commercetools, so the second has the same sequence and the same
        // amount → the same key and the same params. Stripe replays the first capture's response; the second reports
        // APPROVED and captures nothing. Documented in ADR-031 §6 and KI-084.
        setupMockConfig({ stripeEnableMultiOperations: 'true' });
        const capture = jest
          .spyOn(Stripe.prototype.paymentIntents, 'capture')
          .mockResolvedValue(mockStripeCapturePaymentResult);
        const payment = mgaPayment([{ type: 'Authorization', state: 'Success' }]);

        capturableWith(0, 101);
        await stripePaymentService.capturePayment({ payment, amount: { centAmount: 3000, currencyCode: 'MGA' } });
        capturableWith(30, 71);
        const second = await stripePaymentService.capturePayment({
          payment,
          amount: { centAmount: 3000, currencyCode: 'MGA' },
        });

        expect(capture.mock.calls[1][1]).toEqual(capture.mock.calls[0][1]);
        expect((capture.mock.calls[1][2] as Stripe.RequestOptions).idempotencyKey).toBe(
          (capture.mock.calls[0][2] as Stripe.RequestOptions).idempotencyKey,
        );
        expect(second.outcome).toBe(PaymentModificationStatus.APPROVED);
      });

      test('R-234: a currency that does not round gets no reused-key warning and unchanged refund params', async () => {
        setupMockConfig({ stripeEnableMultiOperations: 'true' });
        const refund = jest.spyOn(Stripe.prototype.refunds, 'create').mockRejectedValue(idempotencyMismatch());

        await stripePaymentService.refundPayment({
          payment: paymentIn('ISK', 50000, [{ type: 'Charge', state: 'Success' }]),
          amount: { centAmount: 50000, currencyCode: 'ISK' },
        });

        expect((refund.mock.calls[0][0] as Stripe.RefundCreateParams).metadata).toEqual({
          ct_payment_id: 'ct-payment-1',
        });
        expect(Logger.log.warn).not.toHaveBeenCalledWith(
          expect.stringContaining('check the payment in Stripe'),
          expect.anything(),
        );
      });

      test('two partial captures of 50.25 send 51 then the 50 still capturable', async () => {
        setupMockConfig({ stripeEnableMultiOperations: 'true' });
        const retrieve = jest.spyOn(Stripe.prototype.paymentIntents, 'retrieve');
        retrieve.mockResolvedValueOnce({
          ...mockStripeCapturePaymentResult,
          amount_received: 0,
          amount_capturable: 101,
        } as Stripe.Response<Stripe.PaymentIntent>);
        retrieve.mockResolvedValueOnce({
          ...mockStripeCapturePaymentResult,
          amount_received: 51,
          amount_capturable: 50,
        } as Stripe.Response<Stripe.PaymentIntent>);
        const capture = jest
          .spyOn(Stripe.prototype.paymentIntents, 'capture')
          .mockResolvedValue(mockStripeCapturePaymentResult);

        await stripePaymentService.capturePayment({
          payment: mgaPayment([{ type: 'Authorization', state: 'Success' }]),
          amount: { centAmount: 5025, currencyCode: 'MGA' },
        });
        await stripePaymentService.capturePayment({
          payment: mgaPayment([
            { type: 'Authorization', state: 'Success' },
            { type: 'Charge', state: 'Success' },
          ]),
          amount: { centAmount: 5025, currencyCode: 'MGA' },
        });

        expect((capture.mock.calls[0][1] as Stripe.PaymentIntentCaptureParams).amount_to_capture).toBe(51);
        expect((capture.mock.calls[1][1] as Stripe.PaymentIntentCaptureParams).amount_to_capture).toBe(50);
      });
    });

    test('a refund is rejected when neither the request nor the payment names a currency', async () => {
      setupMockConfig({ stripeEnableMultiOperations: 'true' });
      const refund = jest.spyOn(Stripe.prototype.refunds, 'create').mockResolvedValue(mockStripeCreateRefundResult);

      const result = await stripePaymentService.refundPayment({
        payment: paymentIn('', 1000, [{ type: 'Charge', state: 'Success' }]),
        amount: { centAmount: 1000, currencyCode: '' },
      });

      expect(result.outcome).toBe(PaymentModificationStatus.REJECTED);
      expect(refund).not.toHaveBeenCalled();
    });

    test('the currency comparison ignores case: a refund on an ISK payment naming "isk" goes through', async () => {
      setupMockConfig({ stripeEnableMultiOperations: 'true' });
      const refund = jest.spyOn(Stripe.prototype.refunds, 'create').mockResolvedValue(mockStripeCreateRefundResult);

      await stripePaymentService.refundPayment({
        payment: paymentIn('ISK', 50000, [{ type: 'Charge', state: 'Success' }]),
        amount: { centAmount: 50000, currencyCode: 'isk' },
      });

      expect((refund.mock.calls[0][0] as Stripe.RefundCreateParams).amount).toBe(5000000);
    });
  });

  describe('/confirmPayments gate', () => {
    const arrangeGate = (piAmount: number) => {
      const isk = money(50000, 'ISK', 0);
      // A Payment this connector created (SB3-283: with multi-account off it must be, and its PaymentIntent's cart_id
      // must name the cart).
      const payment = {
        ...mockGetPaymentResult,
        interfaceId: 'paymentId',
        amountPlanned: isk,
        paymentMethodInfo: { ...mockGetPaymentResult.paymentMethodInfo, paymentInterface: 'stripe' },
        createdBy: { clientId: Config.getConfig().clientId },
      };
      const cart = { ...mockGetCartResult(), totalPrice: isk, taxedPrice: undefined } as Cart;
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(cart);
      jest.spyOn(DefaultPaymentService.prototype, 'getPayment').mockResolvedValue(payment);
      jest.spyOn(CartClient, 'freezeCart').mockResolvedValue(mockGetCartResult());
      jest.spyOn(DefaultPaymentService.prototype, 'updatePayment').mockResolvedValue(mockGetPaymentResult);
      jest.spyOn(Stripe.prototype.paymentIntents, 'retrieve').mockResolvedValue({
        ...mockStripeRetrievePaymentResult,
        status: 'succeeded',
        amount: piAmount,
        currency: 'isk',
        metadata: { ...mockStripeRetrievePaymentResult.metadata, cart_id: cart.id },
      } as Stripe.Response<Stripe.PaymentIntent>);
    };

    test('approves a 50,000 ISK cart paid with a 5,000,000 PaymentIntent', async () => {
      arrangeGate(5000000);

      await expect(
        stripePaymentService.updatePaymentIntentStripeSuccessful('paymentId', 'paymentReference'),
      ).resolves.toBe(PaymentModificationStatus.APPROVED);
    });

    test('rejects a 50,000 ISK cart paid with the pre-fix 50,000 PaymentIntent', async () => {
      arrangeGate(50000);

      await expect(
        stripePaymentService.updatePaymentIntentStripeSuccessful('paymentId', 'paymentReference'),
      ).rejects.toThrow('amount/currency mismatch');
    });
  });

  describe('Elements cartInfo', () => {
    test('the amount handed to Elements for a 50,000 ISK cart is 5,000,000', async () => {
      jest.spyOn(CartClient, 'getCartExpanded').mockResolvedValue(mockGetCartResult());
      jest.spyOn(DefaultCartService.prototype, 'getPaymentAmount').mockResolvedValue(money(50000, 'ISK', 0));
      jest.spyOn(StripeSubscriptionService.prototype, 'getPaymentMode').mockReturnValue('payment');
      jest.spyOn(Config, 'getConfig').mockReturnValue({
        stripeCaptureMethod: 'automatic',
        stripeSavedPaymentMethodConfig: {},
        stripeLayout: '{"type":"tabs","defaultCollapsed":false}',
        stripeCollectBillingAddress: 'auto',
        stripePaymentFlow: 'deferred',
      } as ReturnType<typeof Config.getConfig>);

      const result = await stripePaymentService.initializeCartPayment('paymentElement');

      expect(result.cartInfo).toEqual(expect.objectContaining({ amount: 5000000, currency: 'ISK' }));
    });
  });
});
