import { CustomObject, CustomObjectDraft, CustomObjectPagedQueryResponse } from '@commercetools/platform-sdk';
import { paymentSDK } from '../../payment-sdk';

const apiClient = paymentSDK.ctAPI.client;

/** The commercetools maximum page size. A container holding more is reported through `total`, never read past. */
const MAX_PAGE = 500;

/**
 * One page of every Custom Object of one container, with the total the caller compares against: a container
 * cut at the page limit must be told apart from one that holds fewer documents.
 */
export const getCustomObjectsInContainer = async (container: string): Promise<CustomObjectPagedQueryResponse> => {
  const response = await apiClient
    .customObjects()
    .withContainer({ container })
    .get({ queryArgs: { limit: MAX_PAGE, withTotal: true } })
    .execute();
  return response.body;
};

/**
 * Creates or replaces one Custom Object. With `version`, commercetools applies it only at that version and answers
 * 409 otherwise; version 0 is meant to create only. The caller handles the 409.
 */
export const writeCustomObject = async (draft: CustomObjectDraft): Promise<CustomObject> => {
  const response = await apiClient.customObjects().post({ body: draft }).execute();
  return response.body;
};
