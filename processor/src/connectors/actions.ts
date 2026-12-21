import { FieldDefinition, Type, TypeAddFieldDefinitionAction } from '@commercetools/platform-sdk';
import {
  launchpadPurchaseOrderCustomType,
  stripeCustomerIdCustomType,
  stripeCustomerIdsByAccountCustomType,
  stripeCustomerIdsByAccountFieldName,
  transactionStripeAccountCustomType,
  productTypeSubscription,
  typeLineItem,
} from '../custom-types/custom-types';
import { log } from '../libs/logger';
import Stripe from 'stripe';
import { stripeApi } from '../clients/stripe.client';
import { WEBHOOK_ENABLED_EVENTS } from '../clients/stripe-webhook-endpoints';
import {
  createCustomType,
  getTypeByKey,
  getTypesByResourceTypeId,
  updateCustomTypeByKey,
} from '../services/commerce-tools/custom-type-client';
import {
  createProductType,
  deleteProductType,
  getProductsByProductTypeId,
  getProductTypeByKey,
  updateProductType,
} from '../services/commerce-tools/product-type-client';
import {
  addOrUpdateCustomType,
  deleteOrUpdateCustomType,
  hasField,
} from '../services/commerce-tools/custom-type-helper';
import { redactError } from '../utils';

export async function handleRequest({
  loggerId,
  startMessage,
  throwError = true,
  fn,
}: {
  loggerId: string;
  startMessage: string;
  throwError?: boolean;
  fn: () => void | Promise<void>;
}): Promise<void> {
  try {
    log.info(`${loggerId} ${startMessage}`);
    await fn();
  } catch (error) {
    log.error(loggerId, { error: redactError(error) });
    if (throwError) {
      throw error;
    }
  }
}

export async function createLaunchpadPurchaseOrderNumberCustomType(): Promise<void> {
  const getRes = await getTypeByKey(launchpadPurchaseOrderCustomType.key);
  if (getRes) {
    log.info('Launchpad purchase order number custom type already exists. Skipping creation.');
  }
}

// The event list and the set URL live in clients/stripe-webhook-endpoints.ts, where the admin endpoint takes them
// too, so the credentials module never imports the deploy scripts. Import them from there, not from here.

/** The events of WEBHOOK_ENABLED_EVENTS an endpoint does not receive; none for an endpoint that receives every event. */
export const missingWebhookEvents = (enabledEvents: readonly string[]): string[] =>
  enabledEvents.includes('*') ? [] : WEBHOOK_ENABLED_EVENTS.filter((event) => !enabledEvents.includes(event));

/**
 * Brings the default account's webhook endpoint to this deployment, and fails the deploy when it cannot (KI-042).
 *
 * It is updated when its URL is not the deployed one OR it lacks any event this connector handles. Before, only a URL
 * change updated it, so an event added to WEBHOOK_ENABLED_EVENTS never reached an endpoint deployed earlier — and
 * refunds are recorded from refund.created / refund.updated (ADR-034), so an endpoint without them would record none.
 * Events the merchant added are kept: the update sends the union of what the endpoint has and the connector's list.
 *
 * Every failure throws: the endpoint cannot be read, it is disabled, the update fails, or it still lacks an event afterwards.
 * A deploy that cannot guarantee the events would otherwise succeed and lose them silently (KI-004).
 */
export async function ensureDefaultWebhookEndpoint(weId: string, weAppUrl: string): Promise<void> {
  log.info(`[ENSURE_WEBHOOK_ENDPOINT] Checking webhook endpoint[${weId}] against url[${weAppUrl}].`);
  const endpoints = stripeApi().webhookEndpoints;
  const current = await endpoints.retrieve(weId);
  if (current.status === 'disabled') {
    // Fails the deploy and leaves the endpoint unchanged, as ADR-029 does for a credential set's endpoint
    // (endpoint-disabled). Not re-enabled: who disabled it, and why, is not known here. A disabled endpoint receives no
    // event and Stripe never resends the ones generated meanwhile, so no refund would be recorded (ADR-034 §6).
    throw new Error(
      `webhook endpoint ${weId} is disabled: it receives no event, so no refund would be recorded. Re-enable it in the Stripe Dashboard, or point STRIPE_WEBHOOK_ID at the endpoint in use, then deploy again`,
    );
  }
  const enabled = current.enabled_events ?? [];
  const missing = missingWebhookEvents(enabled);
  if (current.url === weAppUrl && missing.length === 0) {
    log.info(`[ENSURE_WEBHOOK_ENDPOINT] Webhook endpoint[${weId}] is up to date.`);
    return;
  }

  const updated = await endpoints.update(weId, {
    url: weAppUrl,
    enabled_events: (enabled.includes('*')
      ? ['*']
      : [...new Set([...enabled, ...WEBHOOK_ENABLED_EVENTS])]) as Stripe.WebhookEndpointUpdateParams.EnabledEvent[],
  });
  const stillMissing = missingWebhookEvents(updated.enabled_events ?? []);
  if (stillMissing.length > 0) {
    throw new Error(`webhook endpoint ${weId} still lacks the events ${stillMissing.join(', ')} after the update`);
  }
  log.info(`[ENSURE_WEBHOOK_ENDPOINT] Webhook endpoint[${weId}] updated.`, {
    urlChanged: current.url !== weAppUrl,
    addedEvents: missing,
  });
}

export async function createCustomerCustomType(): Promise<void> {
  await handleRequest({
    loggerId: '[CREATE_CUSTOMER_CUSTOM_TYPE]',
    startMessage: 'Starting the process for creating "Customer" Custom Type.',
    fn: async () => await addOrUpdateCustomType(stripeCustomerIdCustomType),
  });
}

/** The multi-account fields. Post-deploy calls this only with multi-account mode on, never at an upgrade. */
export async function createMultiAccountCustomTypes(): Promise<void> {
  await handleRequest({
    loggerId: '[CREATE_MULTI_ACCOUNT_CUSTOM_TYPES]',
    startMessage: 'Starting the process for creating the multi-account custom fields.',
    fn: async () => {
      // Every customer type gets the map, as it got the customer id: a customer holds one type, often the merchant's.
      // addOrUpdateCustomType matches a field by name only, so the type of a map field already there is checked first.
      await assertCustomerMapFieldType();
      await addOrUpdateCustomType(stripeCustomerIdsByAccountCustomType);
      await createTransactionCustomType();
    },
  });
}

// Only the map field: the customer id field predates multi-account mode and is not judged by this deploy.
async function assertCustomerMapFieldType(): Promise<void> {
  const wanted = (stripeCustomerIdsByAccountCustomType.fieldDefinitions ?? []).filter(
    ({ name }) => name === stripeCustomerIdsByAccountFieldName,
  );
  for (const type of await getTypesByResourceTypeId('customer')) {
    assertSameFieldTypes(type, wanted, 'Fix the field on that type: the connector reads and writes it as String.');
  }
}

// By its own key only: the connector sets this type on the transactions it creates, so no merchant
// transaction type needs the field, and none is read or changed (KI-065).
async function createTransactionCustomType(): Promise<void> {
  const draft = transactionStripeAccountCustomType;
  const existing = await getTypeByKey(draft.key);
  if (!existing) {
    await createCustomType(draft);
    log.info(`Custom Type "${draft.key}" created successfully.`);
    return;
  }
  if (!existing.resourceTypeIds.includes('transaction')) {
    throw new Error(
      `Custom Type "${draft.key}" exists for ${existing.resourceTypeIds.join(', ')}, not transaction. ` +
        'Set CT_CUSTOM_TYPE_STRIPE_TRANSACTION_KEY to another key.',
    );
  }
  assertSameFieldTypes(
    existing,
    draft.fieldDefinitions ?? [],
    'Set CT_CUSTOM_TYPE_STRIPE_TRANSACTION_KEY to another key, or fix the field on that type.',
  );
  const actions: TypeAddFieldDefinitionAction[] = (draft.fieldDefinitions ?? [])
    .filter(({ name }) => !hasField(existing, name))
    .map((fieldDefinition) => ({ action: 'addFieldDefinition', fieldDefinition }));
  if (!actions.length) {
    log.info(`Custom Type "${draft.key}" already contains all required fields. Skipping update.`);
    return;
  }
  await updateCustomTypeByKey({ key: existing.key, version: existing.version, actions });
}

// A field present with another type would pass the deploy and fail every later write of it; a field's type
// cannot be changed in place, so the deploy fails here, naming the type, the field and what to do.
function assertSameFieldTypes(existing: Type, wantedFields: readonly FieldDefinition[], remedy: string): void {
  for (const wanted of wantedFields) {
    const found = existing.fieldDefinitions.find(({ name }) => name === wanted.name);
    if (found && found.type.name !== wanted.type.name) {
      throw new Error(
        `Custom Type "${existing.key}": field "${wanted.name}" is ${found.type.name}, not ${wanted.type.name}. ${remedy}`,
      );
    }
  }
}

export async function createLineItemCustomType(): Promise<void> {
  await handleRequest({
    loggerId: '[CREATE_LINE_ITEM_CUSTOM_TYPE]',
    startMessage: 'Starting the process for creating "Line Item" Custom Type.',
    fn: async () => await addOrUpdateCustomType(typeLineItem),
  });
}

export async function removeLineItemCustomType(): Promise<void> {
  await handleRequest({
    loggerId: '[REMOVE_LINE_ITEM_CUSTOM_TYPE]',
    startMessage: 'Starting the process for removing "Line Item" Custom Type.',
    fn: async () => await deleteOrUpdateCustomType(typeLineItem),
  });
}

export async function removeCustomerCustomType(): Promise<void> {
  await handleRequest({
    loggerId: '[REMOVE_CUSTOMER_CUSTOM_TYPE]',
    startMessage: 'Starting the process for removing "Customer" Custom Type.',
    fn: async () => {
      await deleteOrUpdateCustomType(stripeCustomerIdCustomType);
    },
  });
}

export async function createProductTypeSubscription(): Promise<void> {
  await handleRequest({
    loggerId: '[CREATE_PRODUCT_TYPE_SUBSCRIPTION]',
    startMessage: 'Starting the process for creating Product Type "Subscription".',
    fn: async () => {
      const productType = await getProductTypeByKey(productTypeSubscription.key!);
      if (productType) {
        log.info(`Product type "${productTypeSubscription.key}" already exists. Checking if update is needed...`);

        const existingAttributes = productType.attributes || [];
        const desiredAttributes = productTypeSubscription.attributes || [];

        const attributesAreEqual = JSON.stringify(existingAttributes) === JSON.stringify(desiredAttributes);

        if (!attributesAreEqual) {
          log.info('Product type subscription attributes differ from desired. Updating attributes...');

          const products = await getProductsByProductTypeId(productType.id);
          if (products.length > 0) {
            log.warn(
              `Cannot update product type "${productTypeSubscription.key}" because it is used by ${products.length} product(s). Skipping update.`,
            );
            return;
          }
          try {
            const updatedProductType = await updateProductType(productTypeSubscription, productType);
            log.info(`Product type ${updatedProductType.key} subscription attributes updated successfully.`);
          } catch (error) {
            log.error(`Failed to update product type "${productTypeSubscription.key}":`, { error: redactError(error) });
            throw error;
          }
        } else {
          log.info('Product type subscription already exists and attributes are the same. Skipping update.');
        }
      } else {
        log.info(`Product type "${productTypeSubscription.key}" does not exist. Creating new product type...`);
        try {
          const newProductType = await createProductType(productTypeSubscription);
          log.info(`Product Type "${newProductType.key}" created successfully.`);
        } catch (error) {
          log.error(`Failed to create product type "${productTypeSubscription.key}":`, { error: redactError(error) });
          throw error;
        }
      }
    },
  });
}

export async function removeProductTypeSubscription(): Promise<void> {
  await handleRequest({
    loggerId: '[REMOVE_PRODUCT_TYPE_SUBSCRIPTION]',
    startMessage: 'Starting the process for removing Product Type "Subscription".',
    fn: async () => {
      const productTypeKey = productTypeSubscription.key!;
      const productType = await getProductTypeByKey(productTypeKey);
      if (!productType) {
        log.info(`Product Type "${productTypeKey}" is already deleted. Skipping deletion.`);
        return;
      }

      const products = await getProductsByProductTypeId(productType?.id);
      if (products.length) {
        log.warn(`Product Type "${productTypeKey}" is in use. Skipping deletion.`);
      } else {
        await deleteProductType({ key: productTypeKey, version: productType.version });
        log.info(`Product Type "${productTypeKey}" deleted successfully.`);
      }
    },
  });
}
