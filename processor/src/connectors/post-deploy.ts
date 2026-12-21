import * as dotenv from 'dotenv';
dotenv.config();

import {
  createCustomerCustomType,
  createLaunchpadPurchaseOrderNumberCustomType,
  createLineItemCustomType,
  createMultiAccountCustomTypes,
  createProductTypeSubscription,
  ensureDefaultWebhookEndpoint,
} from './actions';
import { getConfig } from '../config/config';
import { log } from '../libs/logger';
import { reconcileWebhookEndpoints } from '../services/credentials/configuration-admin';
import { WEBHOOK_ENABLED_EVENTS } from '../clients/stripe-webhook-endpoints';

const STRIPE_WEBHOOKS_ROUTE = 'stripe/webhooks';
const CONNECT_SERVICE_URL = 'CONNECT_SERVICE_URL';
const STRIPE_WEBHOOK_ID = 'STRIPE_WEBHOOK_ID';
const ACCEPTED_APPLICATION_KEYS = 'STRIPE_ACCEPTED_APPLICATION_KEYS';
const msgError = 'Post-deploy failed:';
/** The refund events (refund.created, refund.updated, refund.failed) a hand-managed endpoint must send. */
const REFUND_EVENTS = WEBHOOK_ENABLED_EVENTS.filter((event) => event.startsWith('refund.'));

async function postDeploy(properties: Map<string, unknown>) {
  await createLaunchpadPurchaseOrderNumberCustomType();

  const applicationUrl = properties.get(CONNECT_SERVICE_URL) as string;
  const stripeWebhookId = (properties.get(STRIPE_WEBHOOK_ID) as string) ?? '';

  if (properties) {
    if (stripeWebhookId === '') {
      // Warn-only (ADR-034 §6): a merchant without STRIPE_WEBHOOK_ID manages the endpoint by hand, so the deploy cannot
      // check it. The line names the refund events, the ones a hand-kept endpoint is most likely to miss, because
      // without them no refund is ever recorded in commercetools.
      process.stderr.write(
        `${msgError} STRIPE_WEBHOOK_ID var is not assigned. Add the connector URL manually on the Stripe Webhook Dashboard and subscribe it to ${REFUND_EVENTS.join(', ')}: refunds are recorded only from these events (ADR-034), so without them no refund reaches commercetools.\n`,
      );
    } else {
      // URL and events, on every deploy; throws, failing the deploy, when the endpoint cannot be brought up to date
      // (KI-042): refunds are recorded only from events this endpoint must send (ADR-034).
      await ensureDefaultWebhookEndpoint(stripeWebhookId, `${applicationUrl}${STRIPE_WEBHOOKS_ROUTE}`);
    }
  }

  if (((properties.get(ACCEPTED_APPLICATION_KEYS) as string) ?? '').trim() === '') {
    // Warn-only (ADR-033): the deploy continues with the applicationKey audience check off.
    process.stderr.write(
      `Post-deploy warning: ${ACCEPTED_APPLICATION_KEYS} is not set. A commercetools session created for another application of this project is served when it declares no processorUrl (ADR-033). Set it to your storefront's applicationKey(s), comma-separated, to reject those sessions with 401.\n`,
    );
  }

  await createProductTypeSubscription();
  await createLineItemCustomType();
  await createCustomerCustomType();
  if (getConfig().multiAccountEnabled) {
    await createMultiAccountCustomTypes();
    await reconcileSetWebhookEndpoints();
  }
}

/**
 * Every credential set's webhook endpoint, after the default one. As with the default set's endpoint (ADR-034), a set's
 * endpoint that cannot be brought to this deployment fails the deploy, naming each set and why, so its events are never
 * lost unnoticed.
 */
async function reconcileSetWebhookEndpoints(): Promise<void> {
  const results = await reconcileWebhookEndpoints();
  const failed: string[] = [];
  for (const result of results) {
    if (result.status === 'failed') failed.push(`${result.ref} (${result.reason})`);
    else log.info(`[RECONCILE_WEBHOOK_ENDPOINTS] credential set ${result.ref}: endpoint ${result.status}.`);
  }
  if (failed.length > 0) {
    throw new Error(
      `the webhook endpoint of ${failed.length} credential set(s) could not be reconciled: ${failed.join(', ')}`,
    );
  }
}

export async function runPostDeployScripts() {
  try {
    const properties = new Map(Object.entries(process.env));
    await postDeploy(properties);
  } catch (error) {
    if (error instanceof Error) {
      process.stderr.write(`Post-deploy failed: ${error.message}\n`);
    }
    process.exitCode = 1;
  }
}

runPostDeployScripts();
