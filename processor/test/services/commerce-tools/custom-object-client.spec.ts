import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { paymentSDK } from '../../../src/payment-sdk';
import {
  getCustomObjectsInContainer,
  writeCustomObject,
} from '../../../src/services/commerce-tools/custom-object-client';

describe('CustomObjectClient testing', () => {
  beforeEach(() => {
    jest.setTimeout(10000);
    jest.resetAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('getCustomObjectsInContainer', () => {
    it('queries one container at the page limit, asks for the total and returns the whole page', async () => {
      const page = { limit: 500, offset: 0, count: 1, total: 1, results: [{ key: 'routing' }] };
      const executeMock = jest.fn().mockReturnValue(Promise.resolve({ body: page }));
      const getMock = jest.fn(() => ({ execute: executeMock }));
      const withContainerMock = jest.fn(() => ({ get: getMock }));
      const client = paymentSDK.ctAPI.client;
      client.customObjects = jest.fn(() => ({ withContainer: withContainerMock })) as never;

      const result = await getCustomObjectsInContainer('stripe-connector');

      expect(withContainerMock).toHaveBeenCalledWith({ container: 'stripe-connector' });
      expect(getMock).toHaveBeenCalledWith({ queryArgs: { limit: 500, withTotal: true } });
      // The page, not only its results: the caller compares the total with what came back.
      expect(result).toEqual(page);
    });
  });

  describe('writeCustomObject', () => {
    const draft = { container: 'stripe-connector', key: 'routing', value: { stores: {} }, version: 0 };

    it('posts the draft with its version and returns the stored object', async () => {
      const object = { id: 'id-1', version: 1, ...draft };
      const executeMock = jest.fn().mockReturnValue(Promise.resolve({ body: object }));
      const postMock = jest.fn(() => ({ execute: executeMock }));
      paymentSDK.ctAPI.client.customObjects = jest.fn(() => ({ post: postMock })) as never;

      const result = await writeCustomObject(draft);

      expect(postMock).toHaveBeenCalledWith({ body: draft });
      expect(result).toEqual(object);
    });

    it('lets a 409 reach the caller', async () => {
      const conflict = Object.assign(new Error('Object has a different version than expected.'), { statusCode: 409 });
      const executeMock = jest.fn().mockRejectedValue(conflict as never);
      paymentSDK.ctAPI.client.customObjects = jest.fn(() => ({ post: () => ({ execute: executeMock }) })) as never;

      await expect(writeCustomObject(draft)).rejects.toBe(conflict);
    });
  });
});
